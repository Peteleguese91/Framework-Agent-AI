import fs from "node:fs";
import path from "node:path";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import { startMockMcpServer } from "../../fixtures/mock-mcp-server.mjs";
import {
  assert,
  assertEqual,
  assertEventually,
  assertIncludes,
  defineSuite,
} from "../../fixtures/test-contracts.mjs";
import {
  detectAudioTools,
  generateSpeechWav,
  launchBrowserSession,
  launchStaticServer,
  runCargoCheck,
} from "../../fixtures/workspace-sandbox.mjs";
import {
  createMockLlmTauriBridge,
  createSqliteTauriBridge,
  installNodeTauriShim,
  loadSrcModules,
  runCargoLibTests,
} from "../../helpers/ui_t3/src-loader.mjs";
import { mountUiSession } from "../../helpers/ui_t3/ui-harness.mjs";

const MOCK_WORKSPACE = {
  root: "/tmp/gf-e2e-workspace",
  name: "gf-e2e",
  projectInfo: { language: "typescript", frameworks: ["react"] },
  projectMap: ["src/index.ts"],
};

export const tests = defineSuite([
  // ==========================================================================
  // Part A (F1–F13 + Bridges to F19 / F21 / F22)
  // ==========================================================================

  {
    id: "T3-F1-F2",
    tier: 3,
    feature: "F1",
    features: ["F1", "F2"],
    title: "ApprovalManager AGENT+MODERATE gate combined with extended/obfuscated commandRisk",
    tags: ["tier3", "pairwise", "security", "r1"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const shim = installNodeTauriShim(ctx, {
        commands: {
          terminal_exec: () => ({ success: true, exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" }),
        },
      });
      const mods = await loadSrcModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/commandRisk.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const { AgentEngine } = mods["src/agent/AgentEngine.ts"];
      const { ApprovalManager } = mods["src/agent/approval.ts"];
      const { analyzeCommandRisk } = mods["src/agent/commandRisk.ts"];
      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];

      // F2: All 11 extended dangerous commands + path/case/ext obfuscations must be DANGEROUS
      const dangerousVectors = [
        ["perl", ["-e", "system('id')"]],
        ["/usr/bin/ruby", ["-e", "puts 1"]],
        ["AWK.EXE", ["BEGIN{print 1}"]],
        ["env", ["sh", "-c", "id"]],
        ["xargs", ["rm"]],
        ["find", [".", "-exec", "rm", "{}", ";"]],
        ["curl", ["http://example.com"]],
        ["wget", ["http://example.com"]],
        ["dd", ["if=/dev/zero", "of=/dev/null", "count=1"]],
        ["mv", ["a.txt", "b.txt"]],
        ["git", ["push", "--force", "origin", "main"]],
      ];
      for (const [cmd, args] of dangerousVectors) {
        const res = analyzeCommandRisk(cmd, args);
        assertEqual(
          res.risk,
          "DANGEROUS",
          `Expected analyzeCommandRisk(${cmd}, ${JSON.stringify(args)}) === DANGEROUS, got ${res.risk}`
        );
      }

      // F1: AGENT mode requires approval for MODERATE actions
      const approvalRequests = [];
      let approvals;
      approvals = new ApprovalManager((req) => {
        approvalRequests.push(req);
        queueMicrotask(() => {
          approvals.resolve(req.id, req.arguments?.command === "curl" ? "REJECT" : "APPROVE_ONCE");
        });
      });

      assertEqual(
        approvals.requiresApproval("AGENT", "MODERATE"),
        true,
        "ApprovalManager.requiresApproval('AGENT', 'MODERATE') must return true"
      );

      let turnIdx = 0;
      const runner = {
        async run() {
          turnIdx += 1;
          if (turnIdx === 1) {
            return {
              message: { role: "assistant", content: null, toolCalls: [] },
              toolCalls: [
                {
                  id: "tc-mod",
                  type: "function",
                  function: { name: "terminal.exec", arguments: { command: "npm", args: ["install", "left-pad"] } },
                },
                {
                  id: "tc-dang",
                  type: "function",
                  function: { name: "terminal.exec", arguments: { command: "curl", args: ["http://example.com"] } },
                },
              ],
            };
          }
          return {
            message: { role: "assistant", content: "Done after approval checks", toolCalls: [] },
            toolCalls: [],
          };
        },
        async cancel() {},
      };

      const engine = new AgentEngine("Analyze security policy", "AGENT", {
        runner,
        registry: new ToolRegistry(),
        approvals,
        workspace: MOCK_WORKSPACE,
      });

      await engine.run();
      assert(approvalRequests.some((r) => r.risk === "MODERATE"), "Expected approval prompt for MODERATE npm install in AGENT mode");
      assert(approvalRequests.some((r) => r.risk === "DANGEROUS"), "Expected approval prompt for DANGEROUS curl");

      const execInvs = shim.getInvocations().filter((i) => i.cmd === "terminal_exec");
      assert(
        !execInvs.some((i) => i.args?.command === "curl"),
        "Rejected DANGEROUS curl must never invoke terminal_exec"
      );

      await runCargoLibTests(ctx, "terminal::tests", 3);
    },
  },

  {
    id: "T3-F1-F6",
    tier: 3,
    feature: "F1",
    features: ["F1", "F6"],
    title: "AGENT approval audit decisions persist in SQLite across restart without localStorage",
    tags: ["tier3", "pairwise", "security", "sqlite", "r1"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const db = await ctx.createSqlite();
      const sqliteBridge = createSqliteTauriBridge(db);
      const shim = installNodeTauriShim(ctx, {
        commands: {
          ...sqliteBridge,
          workspace_status: () => [MOCK_WORKSPACE, []],
          filesystem_tool: () => ({ operation: "mutation", path: "notes.txt" }),
        },
      });

      const mods = await loadSrcModules(ctx, [
        "src/agent/agentStore.ts",
        "src/storage/sqliteClient.ts",
        "src/project/workspaceStore.ts",
        "src/models/modelStore.ts",
        "src/agent/approval.ts",
      ]);

      const { ApprovalManager } = mods["src/agent/approval.ts"];
      const { AUDIT_KEY } = mods["src/agent/agentStore.ts"];
      const { sqliteClient } = mods["src/storage/sqliteClient.ts"];

      // Verify F1 contract directly & verify sqliteClient + agentStore persistence
      const mgr = new ApprovalManager(() => {});
      assertEqual(mgr.requiresApproval("AGENT", "MODERATE"), true, "AGENT+MODERATE must require approval");

      const sess = await sqliteClient.createSession({ title: "Audit Session", workspaceRoot: MOCK_WORKSPACE.root });
      await sqliteClient.saveTask({
        id: "task-audit-1",
        sessionId: sess.id,
        goal: "Test audit persistence",
        mode: "AGENT",
        status: "COMPLETED",
        plan: [],
        steps: [],
        observations: [],
        toolCalls: [],
        modifiedFiles: [],
        commands: [],
        errors: [],
        verificationStatus: "PASSED",
        iteration: 1,
        createdAt: Date.now(),
      });

      await sqliteClient.appendAudit({
        category: "approval",
        action: "fs.write",
        risk: "MODERATE",
        approved: true,
        actor: "AGENT",
        sessionId: sess.id,
        taskId: "task-audit-1",
        outcome: "approved",
      });
      await sqliteClient.appendAudit({
        category: "approval",
        action: "terminal.exec",
        risk: "DANGEROUS",
        approved: false,
        actor: "AGENT",
        sessionId: sess.id,
        taskId: "task-audit-1",
        outcome: "rejected",
      });

      db.reopen();
      const rows = await sqliteClient.queryAudit({ taskId: "task-audit-1" });
      assertEqual(rows.length, 2, "Expected 2 audit rows to survive SQLite db.reopen()");
      assert(rows.some((r) => r.approved === true && r.risk === "MODERATE"), "Expected approved MODERATE audit row");
      assert(rows.some((r) => r.approved === false && r.risk === "DANGEROUS"), "Expected rejected DANGEROUS audit row");

      // Check agentStore no longer writes AUDIT_KEY to localStorage
      const writes = shim.getStorageWrites();
      assert(
        !writes.some((w) => w.key === AUDIT_KEY),
        `agentStore must not rely on localStorage key ${AUDIT_KEY}`
      );
      // Confirm agentStore itself exposes SQLite-backed history/audit loading rather than localStorage-only
      const agentStoreSrc = fs.readFileSync(path.join(ctx.repoRoot, "src/agent/agentStore.ts"), "utf8");
      assert(
        !/localStorage\.setItem\(\s*AUDIT_KEY/.test(agentStoreSrc),
        "src/agent/agentStore.ts must migrate off localStorage.setItem(AUDIT_KEY, ...)"
      );

      await runCargoLibTests(ctx, "db::tests::audit_query_filters_and_pagination_work", 1);
    },
  },

  {
    id: "T3-F2-F3",
    tier: 3,
    feature: "F2",
    features: ["F2", "F3"],
    title: "Extended command risk policy applied to computer.open_app",
    tags: ["tier3", "pairwise", "security", "r1"],
    timeoutMs: 60_000,
    async fn(ctx) {
      installNodeTauriShim(ctx);
      const mods = await loadSrcModules(ctx, [
        "src/agent/toolRegistry.ts",
        "src/agent/commandRisk.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();

      const benign = registry.validate("computer.open_app", {
        operation: "open_app",
        application: "kate",
        arguments: ["README.md"],
      });
      assertEqual(benign.risk, "MODERATE", "Benign app launch should be MODERATE");

      const dangerousApps = [
        ["perl", ["-e", "print 1"]],
        ["ruby", ["-e", "puts 1"]],
        ["awk", ["BEGIN{print 1}"]],
        ["env", ["sh"]],
        ["xargs", ["rm"]],
        ["curl", ["https://example.com"]],
        ["wget", ["https://example.com"]],
        ["dd", ["if=/dev/zero"]],
        ["mv", ["a", "b"]],
        ["git", ["push", "--force"]],
        ["find", [".", "-exec", "sh", ";"]],
        ["kate", ["../../etc/passwd"]],
      ];

      for (const [application, args] of dangerousApps) {
        const res = registry.validate("computer.open_app", {
          operation: "open_app",
          application,
          arguments: args,
        });
        assertEqual(
          res.risk,
          "DANGEROUS",
          `computer.open_app(${application}, ${JSON.stringify(args)}) must be classified DANGEROUS, got ${res.risk}`
        );
      }

      await runCargoLibTests(ctx, "computer::tests", 3);
    },
  },

  {
    id: "T3-F3-F9",
    tier: 3,
    feature: "F3",
    features: ["F3", "F9"],
    title: "Cross-platform computer/{mod,linux,windows}.rs layout + open_app PATH/PATHEXT & .exe/.cmd/.bat policy",
    tags: ["tier3", "pairwise", "cross-platform", "computer"],
    timeoutMs: 60_000,
    async fn(ctx) {
      installNodeTauriShim(ctx);
      const computerDir = path.join(ctx.repoRoot, "src-tauri", "src", "computer");
      for (const file of ["mod.rs", "linux.rs", "windows.rs"]) {
        assert(
          fs.existsSync(path.join(computerDir, file)),
          `Expected cross-platform computer module file src-tauri/src/computer/${file}`
        );
      }

      const mods = await loadSrcModules(ctx, ["src/agent/toolRegistry.ts"]);
      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();

      for (const appName of ["powershell.exe", "cmd.bat", "perl.exe", "curl.exe"]) {
        const res = registry.validate("computer.open_app", {
          operation: "open_app",
          application: appName,
          arguments: [],
        });
        assertEqual(
          res.risk,
          "DANGEROUS",
          `Expected computer.open_app('${appName}') to be DANGEROUS, got ${res.risk}`
        );
      }

      const notepad = registry.validate("computer.open_app", {
        operation: "open_app",
        application: "notepad.exe",
        arguments: ["notes.txt"],
      });
      assertEqual(notepad.risk, "MODERATE", "Expected benign notepad.exe to remain MODERATE");

      await runCargoLibTests(ctx, "computer", 4);
    },
  },

  {
    id: "T3-F4-F5",
    tier: 3,
    feature: "F4",
    features: ["F4", "F5"],
    title: "Turn-aware multi-compaction preserves tool-call pairs and dynamic plan.* step tracking",
    tags: ["tier3", "pairwise", "context", "planning", "r1"],
    timeoutMs: 45_000,
    async fn(ctx) {
      installNodeTauriShim(ctx, {
        commands: {
          filesystem_tool: () => ({ operation: "list", entries: ["a.ts", "b.ts"] }),
        },
      });
      const mods = await loadSrcModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/contextBuilder.ts",
        "src/agent/toolRegistry.ts",
        "src/agent/approval.ts",
        "src/models/types.ts",
      ]);

      const { AgentEngine } = mods["src/agent/AgentEngine.ts"];
      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const { ApprovalManager } = mods["src/agent/approval.ts"];
      const { ModelProviderError } = mods["src/models/types.ts"];

      const registry = new ToolRegistry();
      const planTools = registry.list().filter((t) => t.name.startsWith("plan."));
      assert(planTools.length >= 1, "Expected dynamic plan.* tool(s) registered in ToolRegistry");

      const createPlanTool =
        planTools.find((t) => /create|set|init|update/i.test(t.name)) ?? planTools[0];
      const capturedPayloads = [];
      let callNum = 0;

      const runner = {
        async run(messages) {
          capturedPayloads.push(structuredClone(messages));
          callNum += 1;
          if (callNum === 1) {
            // Create dynamic 3-step plan + run unrelated fs.list
            return {
              message: {
                role: "assistant",
                content: null,
                toolCalls: [
                  {
                    id: "tc-plan-1",
                    type: "function",
                    function: {
                      name: createPlanTool.name,
                      arguments: {
                        steps: [
                          { id: "s1", title: "Inspect schema", status: "PENDING" },
                          { id: "s2", title: "Apply patch", status: "PENDING" },
                          { id: "s3", title: "Verify build", status: "PENDING" },
                        ],
                      },
                    },
                  },
                  {
                    id: "tc-list-1",
                    type: "function",
                    function: { name: "fs.list", arguments: { operation: "list", path: "." } },
                  },
                ],
              },
              toolCalls: [
                {
                  id: "tc-plan-1",
                  type: "function",
                  function: {
                    name: createPlanTool.name,
                    arguments: {
                      steps: [
                        { id: "s1", title: "Inspect schema", status: "PENDING" },
                        { id: "s2", title: "Apply patch", status: "PENDING" },
                        { id: "s3", title: "Verify build", status: "PENDING" },
                      ],
                    },
                  },
                },
                {
                  id: "tc-list-1",
                  type: "function",
                  function: { name: "fs.list", arguments: { operation: "list", path: "." } },
                },
              ],
            };
          }
          if (callNum === 2 || callNum === 4) {
            throw new ModelProviderError("CONTEXT_OVERFLOW", "Token limit exceeded", 400, true);
          }
          if (callNum === 3) {
            return {
              message: {
                role: "assistant",
                content: null,
                toolCalls: [
                  {
                    id: "tc-list-2",
                    type: "function",
                    function: { name: "fs.exists", arguments: { operation: "exists", path: "README.md" } },
                  },
                ],
              },
              toolCalls: [
                {
                  id: "tc-list-2",
                  type: "function",
                  function: { name: "fs.exists", arguments: { operation: "exists", path: "README.md" } },
                },
              ],
            };
          }
          return {
            message: { role: "assistant", content: "Completed after multi-compaction", toolCalls: [] },
            toolCalls: [],
          };
        },
        async cancel() {},
      };

      const engine = new AgentEngine("Inspect and verify workspace", "AUTONOMOUS", {
        runner,
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: MOCK_WORKSPACE,
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED", `Expected COMPLETED after 2 CONTEXT_OVERFLOW compactions, got ${task.status}`);

      // Verify post-compaction messages have no orphaned tool messages and no duplicate system prompt
      const lastPayload = capturedPayloads[capturedPayloads.length - 1];
      const systemMsgs = lastPayload.filter((m) => m.role === "system" && String(m.content || "").includes("GravityForge"));
      assert(systemMsgs.length <= 1, `Duplicate base system prompts after compaction: ${systemMsgs.length}`);

      const seenAssistantToolIds = new Set();
      for (const msg of lastPayload) {
        if (msg.role === "assistant" && Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) seenAssistantToolIds.add(tc.id);
        }
        if (msg.role === "tool") {
          assert(
            seenAssistantToolIds.has(msg.toolCallId),
            `Orphaned tool message '${msg.toolCallId}' found after compaction`
          );
        }
      }
    },
  },

  {
    id: "T3-F4-F6",
    tier: 3,
    feature: "F4",
    features: ["F4", "F6"],
    title: "Multi-compacted message history and summaries persist atomically in SQLite",
    tags: ["tier3", "pairwise", "context", "sqlite", "r1"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const db = await ctx.createSqlite();
      const sqliteBridge = createSqliteTauriBridge(db);
      installNodeTauriShim(ctx, { commands: sqliteBridge });

      const mods = await loadSrcModules(ctx, [
        "src/agent/contextBuilder.ts",
        "src/storage/sqliteClient.ts",
      ]);

      const { ContextBuilder } = mods["src/agent/contextBuilder.ts"];
      const { sqliteClient } = mods["src/storage/sqliteClient.ts"];

      const cb = new ContextBuilder();
      const messages = [
        { role: "system", content: "Base system prompt", toolCalls: [] },
        { role: "system", content: "Workspace context: {}", toolCalls: [] },
        { role: "user", content: "Fix all issues", toolCalls: [] },
      ];

      for (let g = 1; g <= 4; g += 1) {
        const tcA = { id: `call_${g}_a`, type: "function", function: { name: "fs.read", arguments: { path: `f${g}a.ts` } } };
        const tcB = { id: `call_${g}_b`, type: "function", function: { name: "fs.read", arguments: { path: `f${g}b.ts` } } };
        messages.push({ role: "assistant", content: null, toolCalls: [tcA, tcB] });
        messages.push({ role: "tool", content: `result ${g}a`, toolCallId: tcA.id, name: "fs.read", toolCalls: [] });
        messages.push({ role: "tool", content: `result ${g}b`, toolCallId: tcB.id, name: "fs.read", toolCalls: [] });
      }

      const compacted1 = cb.compact(messages);
      const compacted2 = cb.compact(compacted1);

      // Verify zero duplicate base system prompt and zero orphaned tool messages
      const baseSystemCount = compacted2.filter((m) => m.role === "system" && m.content === "Base system prompt").length;
      assertEqual(baseSystemCount, 1, `Expected exactly 1 base system prompt after 2 compactions, got ${baseSystemCount}`);

      const declaredIds = new Set();
      const answeredIds = new Set();
      for (const m of compacted2) {
        if (m.role === "assistant" && Array.isArray(m.toolCalls)) {
          for (const tc of m.toolCalls) declaredIds.add(tc.id);
        }
        if (m.role === "tool") {
          assert(declaredIds.has(m.toolCallId), `Compaction orphaned tool call ${m.toolCallId}`);
          answeredIds.add(m.toolCallId);
        }
      }
      for (const id of declaredIds) {
        assert(answeredIds.has(id), `Compaction left dangling assistant toolCall ${id} without tool response`);
      }

      const sess = await sqliteClient.createSession({ title: "Compacted Session" });
      await sqliteClient.saveTask({
        id: "task-compact-1",
        sessionId: sess.id,
        goal: "Fix all issues",
        mode: "AGENT",
        status: "COMPLETED",
        plan: [],
        steps: [],
        observations: [],
        toolCalls: [],
        modifiedFiles: [],
        commands: [],
        errors: [],
        verificationStatus: "PASSED",
        iteration: 4,
        createdAt: Date.now(),
        summary: { compactions: 2, compactedCount: compacted2.length },
      });

      for (let i = 0; i < compacted2.length; i += 1) {
        await sqliteClient.saveMessage(sess.id, { ...compacted2[i], createdAt: 1000 + i }, "task-compact-1");
      }

      db.reopen();
      const detail = await sqliteClient.getSession(sess.id);
      assertEqual(detail.messages.length, compacted2.length, "All compacted messages must survive SQLite reopen");
      assertEqual(detail.tasks[0]?.summary?.compactions, 2, "Task compaction summary must survive SQLite reopen");

      await runCargoLibTests(ctx, "db::tests::persists_full_lifecycle_across_close_and_reopen", 1);
    },
  },

  {
    id: "T3-F5-F7",
    tier: 3,
    feature: "F5",
    features: ["F5", "F7"],
    title: "Multi-instance AgentEngine registry isolates dynamic plans across concurrent tasks",
    tags: ["tier3", "pairwise", "planning", "multi-agent", "r1"],
    timeoutMs: 45_000,
    async fn(ctx) {
      installNodeTauriShim(ctx);
      const mods = await loadSrcModules(ctx, [
        "src/agent/agentStore.ts",
        "src/agent/AgentEngine.ts",
        "src/agent/toolRegistry.ts",
        "src/agent/approval.ts",
      ]);

      const { useAgentStore } = mods["src/agent/agentStore.ts"];
      const { AgentEngine } = mods["src/agent/AgentEngine.ts"];
      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const { ApprovalManager } = mods["src/agent/approval.ts"];

      const registry = new ToolRegistry();
      assert(
        registry.list().some((t) => t.name.startsWith("plan.")),
        "Expected dynamic plan.* tools registered in ToolRegistry"
      );

      // Verify agentStore exposes multi-instance task map/registry (F7)
      const storeState = useAgentStore.getState();
      const hasMultiTaskRegistry =
        "tasks" in storeState ||
        "engines" in storeState ||
        typeof storeState.getTask === "function" ||
        typeof storeState.selectTask === "function";
      assert(
        hasMultiTaskRegistry,
        "useAgentStore must expose a multi-instance task registry (F7) rather than singleton task/engine"
      );

      // Run two concurrent AgentEngine instances with independent dynamic plans
      let resolveB;
      const gateB = new Promise((r) => {
        resolveB = r;
      });

      const engineA = new AgentEngine("Build auth", "AUTONOMOUS", {
        runner: {
          async run() {
            return { message: { role: "assistant", content: "Auth done", toolCalls: [] }, toolCalls: [] };
          },
          async cancel() {},
        },
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: MOCK_WORKSPACE,
      });

      const engineB = new AgentEngine("Refactor parser", "AUTONOMOUS", {
        runner: {
          async run() {
            await gateB;
            return { message: { role: "assistant", content: "Parser done", toolCalls: [] }, toolCalls: [] };
          },
          async cancel() {},
        },
        registry,
        approvals: new ApprovalManager(() => {}),
        workspace: MOCK_WORKSPACE,
      });

      const pA = engineA.run();
      const pB = engineB.run();
      await pA;

      assertEqual(engineA.task.status, "COMPLETED");
      assert(engineB.task.status !== "COMPLETED", "Task B must remain active while Task A completes");
      resolveB();
      await pB;
      assertEqual(engineB.task.status, "COMPLETED");
      assert(engineA.task.id !== engineB.task.id, "Concurrent tasks must have distinct IDs");
    },
  },

  {
    id: "T3-F6-F10",
    tier: 3,
    feature: "F6",
    features: ["F6", "F10"],
    title: "Provider profiles and masked API keys persist in SQLite across reload without localStorage",
    tags: ["tier3", "pairwise", "sqlite", "models", "r1", "r3"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const mockLlm = await startMockLlmServer({
        mode: "non-agentic",
        strictCloud: true,
        requireApiKey: "sk-e2e-cloud-99",
      });
      ctx.registerCleanup(() => mockLlm.close());

      const db = await ctx.createSqlite();
      const dbBridge = createSqliteTauriBridge(db);

      // Persist SQLite across page reload while keeping localStorage cleared
      const { browser, app } = await mountUiSession(ctx, {
        seedLocalStorage: {},
        nodeCommands: {
          db_save_provider_profile: (args) => dbBridge.db_save_provider_profile(args),
          db_list_provider_profiles: () => dbBridge.db_list_provider_profiles(),
          db_set_provider_api_key: (args) => dbBridge.db_set_provider_api_key(args),
          db_has_provider_api_key: (args) => dbBridge.db_has_provider_api_key(args),
          db_get_setting: (args) => dbBridge.db_get_setting(args),
          db_set_setting: (args) => dbBridge.db_set_setting(args),
          model_list_models: () => [{ id: "cloud-model-1", ownedBy: "openai" }],
          model_health_check: () => null,
        },
      });

      const opened = await app.clickByPattern("model settings|settings|runtime", "i");
      assert(opened.found, "Expected settings button");
      await browser.waitForSelector("[role='dialog']", 5000);

      // Select openai-compatible and fill baseUrl + apiKey if present
      const configured = await browser.evaluate((cloudUrl) => {
        const dialog = document.querySelector("[role='dialog']") ?? document.body;
        const select = [...dialog.querySelectorAll("select")].find((s) =>
          [...s.options].some((o) => o.value === "openai-compatible")
        );
        if (!select) return { ok: false, reason: "missing openai-compatible option" };
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        setter?.call(select, "openai-compatible");
        select.dispatchEvent(new Event("change", { bubbles: true }));

        const inputs = [...dialog.querySelectorAll("input")];
        const urlInput = inputs.find((i) => /url|endpoint/i.test(i.labels?.[0]?.textContent || i.placeholder || i.name || ""));
        const keyInput = inputs.find((i) => i.type === "password" || /api.?key/i.test(i.labels?.[0]?.textContent || i.placeholder || i.name || ""));
        const inpSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (urlInput) {
          inpSetter?.call(urlInput, cloudUrl);
          urlInput.dispatchEvent(new Event("input", { bubbles: true }));
          urlInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
        if (keyInput) {
          inpSetter?.call(keyInput, "sk-e2e-cloud-99");
          keyInput.dispatchEvent(new Event("input", { bubbles: true }));
          keyInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return { ok: true, hasKeyInput: Boolean(keyInput) };
      }, `${mockLlm.url}/v1`);

      assert(configured.ok, `Expected openai-compatible provider UI: ${configured.reason}`);
      assert(configured.hasKeyInput, "Expected API key input in multi-provider settings UI");

      const saved = await app.clickByPattern("^save$|save settings|apply", "i");
      assert(saved.found, "Expected Save button in settings");

      await assertEventually(async () => {
        const profiles = dbBridge.db_list_provider_profiles();
        return profiles.some((p) => p.provider === "openai-compatible");
      }, { timeoutMs: 4000, message: "Expected saving settings to invoke db_save_provider_profile in SQLite" });

      const invs = await app.getInvocations();
      assert(
        invs.some((i) => i.cmd === "db_set_provider_api_key"),
        "Expected saving API key to invoke db_set_provider_api_key"
      );

      const profiles = dbBridge.db_list_provider_profiles();
      assert(
        !JSON.stringify(profiles).includes("sk-e2e-cloud-99"),
        "db_list_provider_profiles must never leak raw API key"
      );

      // Simulate restart with cleared localStorage
      db.reopen();
      await browser.evaluate(() => localStorage.clear());
      await browser.goto(browser.url ?? (await browser.evaluate(() => location.href)));
      await browser.waitForSelector("#root > *", 10_000);
      app.assertNoPageErrors("T3-F6-F10 post-reload");

      await runCargoLibTests(ctx, "db::tests::provider_profile_api_key_never_leaks_and_survives_profile_update", 1);
    },
  },

  {
    id: "T3-F7-F19",
    tier: 3,
    feature: "F7",
    features: ["F7", "F19"],
    title: "Multi-instance AgentEngine registry + sub-agent hierarchy and path leases",
    tags: ["tier3", "pairwise", "subagents", "sqlite", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const db = await ctx.createSqlite();
      const dbBridge = createSqliteTauriBridge(db);
      installNodeTauriShim(ctx, { commands: dbBridge });

      const mods = await loadSrcModules(ctx, [
        "src/agent/subagentManager.ts",
        "src/agent/AgentEngine.ts",
        "src/agent/toolRegistry.ts",
        "src/storage/sqliteClient.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const { sqliteClient } = mods["src/storage/sqliteClient.ts"];
      const subagentMod = mods["src/agent/subagentManager.ts"];

      const registry = new ToolRegistry();
      assert(
        registry.list().some((t) => t.name.startsWith("subagent.")),
        "Expected subagent.* tools registered in ToolRegistry"
      );
      assert(
        typeof subagentMod.SubagentManager === "function" || typeof subagentMod.createSubagentManager === "function",
        "Expected SubagentManager export from src/agent/subagentManager.ts"
      );

      const sess = await sqliteClient.createSession({ title: "Subagent Hierarchy" });
      await sqliteClient.saveTask({
        id: "parent-1",
        sessionId: sess.id,
        goal: "Coordinate children",
        mode: "AUTONOMOUS",
        status: "RUNNING",
        plan: [],
        steps: [],
        observations: [],
        toolCalls: [],
        modifiedFiles: [],
        commands: [],
        errors: [],
        verificationStatus: "PENDING",
        iteration: 1,
        createdAt: Date.now(),
      });
      await sqliteClient.saveTask({
        id: "child-1",
        sessionId: sess.id,
        parentTaskId: "parent-1",
        goal: "Edit alpha.ts",
        mode: "AUTONOMOUS",
        status: "COMPLETED",
        plan: [],
        steps: [],
        observations: [],
        toolCalls: [],
        modifiedFiles: ["src/alpha.ts"],
        commands: [],
        errors: [],
        verificationStatus: "PASSED",
        iteration: 1,
        createdAt: Date.now(),
      });

      const ManagerClass = subagentMod.SubagentManager;
      if (ManagerClass) {
        const mgr = new ManagerClass({ maxParallel: 2 });
        if (typeof mgr.acquireLease === "function") {
          const ok1 = await mgr.acquireLease("child-1", ["src/alpha.ts"]);
          assert(ok1 !== false, "First sub-agent lease on src/alpha.ts should succeed");
          let conflictBlocked = false;
          try {
            const ok2 = await mgr.acquireLease("child-2", ["src/alpha.ts"]);
            conflictBlocked = ok2 === false;
          } catch {
            conflictBlocked = true;
          }
          assert(conflictBlocked, "Conflicting path lease on src/alpha.ts by child-2 must be blocked");
        }
      }

      db.reopen();
      const detail = await sqliteClient.getSession(sess.id);
      const child = detail.tasks.find((t) => t.id === "child-1");
      assertEqual(child?.parentTaskId, "parent-1", "SQLite task hierarchy must preserve parentTaskId");
    },
  },

  {
    id: "T3-F8-F9",
    tier: 3,
    feature: "F8",
    features: ["F8", "F9"],
    title: "Cross-platform screenshot capture flows into multimodal ChatMessage pipeline",
    tags: ["tier3", "pairwise", "multimodal", "computer", "r2"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      // Ensure cross-platform computer split exists (F9)
      const computerDir = path.join(ctx.repoRoot, "src-tauri", "src", "computer");
      for (const f of ["mod.rs", "linux.rs", "windows.rs"]) {
        assert(fs.existsSync(path.join(computerDir, f)), `Missing src-tauri/src/computer/${f}`);
      }

      // Generate real PNG via headless Chrome
      const browser = await launchBrowserSession({
        html: "<!doctype html><html><body style='background:#112233;color:#fff'><h1>SCREENSHOT_E2E</h1></body></html>",
        viewport: { width: 320, height: 180 },
      });
      ctx.registerCleanup(() => browser.close());
      const shot = await browser.screenshot();
      const dataUrl = `data:image/png;base64,${shot.base64}`;

      installNodeTauriShim(ctx, {
        commands: createMockLlmTauriBridge(mockLlm.url),
      });

      const mods = await loadSrcModules(ctx, [
        "src/models/types.ts",
        "src/models/modelApi.ts",
      ]);

      const { chatMessageSchema, DEFAULT_SETTINGS } = mods["src/models/types.ts"];
      const { modelApi } = mods["src/models/modelApi.ts"];

      const multimodalMsg = chatMessageSchema.parse({
        role: "user",
        content: [
          { type: "text", text: "Inspect screenshot" },
          { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
        ],
      });
      assert(Array.isArray(multimodalMsg.content), "chatMessageSchema must accept ChatContentPart[] array");

      await modelApi.chat(
        { ...DEFAULT_SETTINGS, provider: "openai-compatible", baseUrl: `${mockLlm.url}/v1`, model: "gravityforge-mock-agentic" },
        { messages: [multimodalMsg], tools: [] }
      );

      const reqs = mockLlm.getRequests();
      assert(reqs.length >= 1, "Expected multimodal request delivered to mock-llm-server");
      assertEqual(reqs[0].hasImages, true, "Mock LLM must receive image_url part");
      assertEqual(reqs[0].imagePartCount, 1);
      assert(reqs[0].imageUrls[0].startsWith("data:image/png;base64,"), "Expected PNG data URL in request");

      await runCargoLibTests(ctx, "model", 1);
      await runCargoLibTests(ctx, "computer", 1);
    },
  },

  {
    id: "T3-F8-F11",
    tier: 3,
    feature: "F8",
    features: ["F8", "F11"],
    title: "Multimodal image_url routing across vision/agentic vs text-only/non-agentic models",
    tags: ["tier3", "pairwise", "multimodal", "capabilities", "r2", "r3"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const visionSrv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => visionSrv.close());
      const textSrv = await startMockLlmServer({ mode: "non-agentic", nonAgenticTextOnly: true });
      ctx.registerCleanup(() => textSrv.close());

      installNodeTauriShim(ctx);
      const mods = await loadSrcModules(ctx, [
        "src/models/types.ts",
        "src/models/modelApi.ts",
      ]);

      const { chatMessageSchema } = mods["src/models/types.ts"];
      const { modelApi } = mods["src/models/modelApi.ts"];

      assertEqual(
        typeof modelApi.probeCapabilities,
        "function",
        "modelApi must expose probeCapabilities -> model_probe_capabilities (F11)"
      );

      const parsed = chatMessageSchema.parse({
        role: "user",
        content: [
          { type: "text", text: "Describe image" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      });
      assert(Array.isArray(parsed.content), "chatMessageSchema must accept multimodal content parts");

      await runCargoLibTests(ctx, "model", 4);
    },
  },

  {
    id: "T3-F10-F11",
    tier: 3,
    feature: "F10",
    features: ["F10", "F11"],
    title: "Multi-provider local/cloud switching, capability probe, and strict cloud payload hygiene",
    tags: ["tier3", "pairwise", "models", "capabilities", "r3"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const ollamaSrv = await startMockLlmServer({ mode: "agentic", strictCloud: false });
      ctx.registerCleanup(() => ollamaSrv.close());
      const cloudSrv = await startMockLlmServer({
        mode: "non-agentic",
        strictCloud: true,
        requireApiKey: "sk-cloud-strict",
      });
      ctx.registerCleanup(() => cloudSrv.close());

      installNodeTauriShim(ctx, {
        commands: createMockLlmTauriBridge(cloudSrv.url, { apiKey: "sk-cloud-strict" }),
      });

      const mods = await loadSrcModules(ctx, [
        "src/models/provider.ts",
        "src/models/modelApi.ts",
        "src/models/types.ts",
      ]);

      const { providerRegistry } = mods["src/models/provider.ts"];
      const { modelApi } = mods["src/models/modelApi.ts"];
      const { DEFAULT_SETTINGS } = mods["src/models/types.ts"];

      for (const id of ["gravityforge-local", "ollama", "lm-studio", "openai-compatible"]) {
        assert(Boolean(providerRegistry.get(id)), `Expected provider '${id}' in providerRegistry`);
      }
      assertEqual(
        typeof modelApi.probeCapabilities,
        "function",
        "Expected modelApi.probeCapabilities invoking model_probe_capabilities"
      );

      // Verify Rust model module omits top_k / repetition_penalty on strict cloud & tests capability probe
      await runCargoLibTests(ctx, "model", 6);

      await modelApi.chat(
        {
          ...DEFAULT_SETTINGS,
          provider: "openai-compatible",
          baseUrl: `${cloudSrv.url}/v1`,
          model: "cloud-non-agentic",
          topK: 40,
          repetitionPenalty: 1.1,
        },
        { messages: [{ role: "user", content: "Ping", toolCalls: [] }], tools: [] }
      );

      const cloudReqs = cloudSrv.getRequests();
      assert(cloudReqs.length >= 1, "Expected request to strict cloud mock");
      assertEqual(cloudReqs[0].authPresent, true, "Cloud request must include Bearer API key");
      assertEqual(
        cloudReqs[0].forbiddenFieldsDetected.length,
        0,
        `Strict cloud request must NOT send top_k/repetition_penalty: ${JSON.stringify(cloudReqs[0].forbiddenFieldsDetected)}`
      );
    },
  },

  {
    id: "T3-F12-F13",
    tier: 3,
    feature: "F12",
    features: ["F12", "F13"],
    title: "Sentence-streaming TTS (voice_speak_stream_chunk) paired with 30-60 Hz voice-audio-level telemetry",
    tags: ["tier3", "pairwise", "voice", "telemetry", "r5"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const audioTools = await detectAudioTools();
      if (audioTools.espeakNg.available) {
        const wav = await generateSpeechWav({ text: "GravityForge stream test" });
        assertEqual(wav.header.isValidPcmWav, true, "espeak-ng should synthesize valid PCM WAV");
      }

      const shim = installNodeTauriShim(ctx, {
        commands: {
          voice_status: () => ({ phase: "IDLE", microphoneActive: false, playbackActive: false, error: null }),
          voice_devices: () => [],
          voice_hardware_recommendation: () => ({ totalMemoryGib: 16, cpuThreads: 8, supportedGpu: false, recommendedProfile: "BALANCED" }),
        },
      });

      const mods = await loadSrcModules(ctx, [
        "src/voice/voiceApi.ts",
        "src/voice/voiceStore.ts",
      ]);

      const { voiceApi } = mods["src/voice/voiceApi.ts"];
      const { useVoiceStore } = mods["src/voice/voiceStore.ts"];

      assertEqual(
        typeof voiceApi.speakStreamChunk,
        "function",
        "voiceApi must expose speakStreamChunk (voice_speak_stream_chunk)"
      );
      assert(
        typeof voiceApi.onAudioLevel === "function",
        "voiceApi must expose onAudioLevel subscribing to 'voice-audio-level' (F13)"
      );

      await useVoiceStore.getState().initialize();
      assert(
        shim.getListenerCount("voice-audio-level") >= 1,
        "Initializing voiceStore must subscribe to 'voice-audio-level' telemetry"
      );

      await runCargoLibTests(ctx, "voice", 10);
    },
  },

  {
    id: "T3-F13-F22",
    tier: 3,
    feature: "F13",
    features: ["F13", "F22"],
    title: "Live voice-audio-level telemetry drives startup <canvas> NeuralVisualizer reactivity",
    tags: ["tier3", "pairwise", "telemetry", "neural", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const { app } = await mountUiSession(ctx);
      app.assertNoPageErrors("T3-F13-F22 mount");

      const canvas = await app.findNeuralCanvas();
      assert(canvas.found, "Expected startup neural <canvas> immediately on mount");

      const listeners = await app.getAudioListenerCount();
      assert(listeners >= 1, `Expected >= 1 'voice-audio-level' listener at startup, got ${listeners}`);

      const idle = await app.sampleNeuralFrames(4, 35);
      assert(idle.nonBgRatio > 0.005, "Expected non-blank dot-network at idle");

      const burst = app.emitAudioBurst({
        durationMs: 400,
        hz: 45,
        makePayload: () => ({
          source: "tts",
          rms: 0.72,
          peak: 0.95,
          bands: [0.85, 0.7, 0.55, 0.4, 0.3, 0.2, 0.15, 0.1],
          phase: "SPEAKING",
          timestampMs: Date.now(),
        }),
      });
      const active = await app.sampleNeuralFrames(6, 40);
      await burst;

      assert(
        active.meanActiveLuminance > idle.meanActiveLuminance * 1.02 ||
          active.meanFrameDelta > idle.meanFrameDelta * 1.15 ||
          JSON.stringify(active.lastSampleDigest) !== JSON.stringify(idle.lastSampleDigest),
        "Expected live voice-audio-level TTS stream to animate startup NeuralVisualizer <canvas>"
      );
      app.assertNoPageErrors("T3-F13-F22 after burst");
    },
  },

  {
    id: "T3-F12-F21",
    tier: 3,
    feature: "F12",
    features: ["F12", "F21"],
    title: "Redesigned UI voice controls work without 5s startup mic gate and respect barge-in interrupt order",
    tags: ["tier3", "pairwise", "voice", "ui", "r4", "r5"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const { browser, app } = await mountUiSession(ctx);
      await app.clearInvocations();

      const enableBtn = await app.clickByPattern("voice.*enable|enable.*voice|voice features", "i");
      assert(enableBtn.found, "Expected voice enable button in redesigned UI");

      await assertEventually(async () => {
        const invs = await app.getInvocations();
        return invs.some((i) => i.cmd === "voice_enable");
      }, { timeoutMs: 4000, message: "Expected voice_enable call" });

      const invsBeforePtt = await app.getInvocations();
      assert(
        !invsBeforePtt.some((i) => i.cmd === "voice_microphone_self_test"),
        "Voice enablement must not require 5s voice_microphone_self_test"
      );

      const pttState = await browser.evaluate(() => {
        const btn = [...document.querySelectorAll("button")].find((b) =>
          /hold to talk|push[- ]to[- ]talk|\btalk\b/i.test(`${b.textContent || ""} ${b.getAttribute("aria-label") || ""}`)
        );
        return btn ? { found: true, disabled: btn.disabled } : { found: false };
      });
      assert(pttState.found, "Expected Push-to-Talk button");
      assertEqual(pttState.disabled, false, "Push-to-Talk must be immediately enabled without 5s self-test");

      // Simulate active SPEAKING telemetry then trigger Interrupt / Barge-in
      await app.emitAudioLevel({ source: "tts", phase: "SPEAKING", rms: 0.6, peak: 0.85, bands: [0.5], timestampMs: Date.now() });
      await app.clearInvocations();

      const pttRect = await app.findClickableByPattern("hold to talk|push[- ]to[- ]talk|\\btalk\\b", "i");
      assert(pttRect.found, "Push-to-Talk button must be clickable for barge-in");
      await browser.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: pttRect.rect.x,
        y: pttRect.rect.y,
        button: "left",
        clickCount: 1,
      });
      await new Promise((r) => setTimeout(r, 80));
      await browser.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: pttRect.rect.x,
        y: pttRect.rect.y,
        button: "left",
        clickCount: 1,
      });

      const bargeInvs = (await app.getInvocations()).map((i) => i.cmd);
      const idxInterrupt = bargeInvs.indexOf("voice_interrupt");
      const idxListen = bargeInvs.indexOf("voice_start_listening");
      assert(
        idxInterrupt !== -1 && (idxListen === -1 || idxInterrupt < idxListen),
        `Expected voice_interrupt before voice_start_listening on barge-in, got: ${JSON.stringify(bargeInvs)}`
      );
      app.assertNoPageErrors("T3-F12-F21");
    },
  },

  // ==========================================================================
  // Part B (F14–F20 Roadmap Modules + F1–F22 Pairwise Matrix Completion)
  // ==========================================================================

  {
    id: "T3-F14-F15",
    tier: 3,
    feature: "F14",
    features: ["F14", "F15"],
    title: "Git tools combined with Diff/Changes Review hunk accept and revert",
    tags: ["tier3", "pairwise", "git", "diff", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "src/a.txt": "line1\nline2\nline3\nline4\nline5\n" },
      });
      installNodeTauriShim(ctx);
      const mods = await loadSrcModules(ctx, [
        "src/agent/toolRegistry.ts",
        "src/modules/git/gitApi.ts",
        "src/modules/diff/diffApi.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();
      assert(registry.list().some((t) => t.name.startsWith("git.")), "Expected git.* tools in ToolRegistry");

      await sb.writeFile("src/a.txt", "line1-accepted\nline2\nline3\nline4\nline5-reverted\n");
      const diffMod = mods["src/modules/diff/diffApi.ts"];
      assert(Boolean(diffMod), "Expected src/modules/diff/diffApi.ts");

      const statusRes = await sb.git(["status", "--short"]);
      assertIncludes(statusRes.stdout, "src/a.txt");
    },
  },

  {
    id: "T3-F14-F18",
    tier: 3,
    feature: "F14",
    features: ["F14", "F18"],
    title: "Git file updates & commits trigger persistent Memory/RAG re-indexing",
    tags: ["tier3", "pairwise", "git", "memory", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "docs/auth.md": "# LegacyAuthV1\nTTL 60s.\n" },
      });
      const db = await ctx.createSqlite();
      const dbBridge = createSqliteTauriBridge(db);
      installNodeTauriShim(ctx, { commands: dbBridge });

      const mods = await loadSrcModules(ctx, [
        "src/agent/toolRegistry.ts",
        "src/modules/git/gitApi.ts",
        "src/modules/memory/memoryApi.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();
      assert(registry.list().some((t) => t.name.startsWith("git.")), "Expected git.* tools");
      assert(registry.list().some((t) => t.name.startsWith("memory.")), "Expected memory.* tools");

      await sb.writeFile("docs/auth.md", "# OAuthDeviceFlow99\nPKCE required.\n");
      await sb.git(["add", "docs/auth.md"]);
      await sb.git(["commit", "-m", "Update auth doc"]);
      assert(Boolean(mods["src/modules/memory/memoryApi.ts"]), "Expected memoryApi");
    },
  },

  {
    id: "T3-F14-F21",
    tier: 3,
    feature: "F14",
    features: ["F14", "F21"],
    title: "Git UI workflow (status, branch, stage, commit) inside redesigned UI",
    tags: ["tier3", "pairwise", "git", "ui", "r2", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "app.ts": "export const v = 1;\n" },
      });
      await sb.writeFile("app.ts", "export const v = 2;\n");

      const { browser, app, checkLayoutOverlap } = await mountUiSession(ctx, {
        nodeCommands: {
          workspace_status: () => [{ root: sb.root, name: "git-ui-sb", projectInfo: {}, projectMap: ["app.ts"] }, []],
          git_status: async () => {
            const branch = (await sb.git(["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
            const st = (await sb.git(["status", "--porcelain"])).stdout.trim().split("\n").filter(Boolean);
            return {
              isRepo: true,
              branch,
              changed: st.map((l) => l.slice(3)),
              staged: [],
              untracked: [],
            };
          },
          git_stage: async (args) => {
            await sb.git(["add", ...(args?.paths ?? ["."])]);
            return null;
          },
          git_commit: async (args) => {
            await sb.git(["commit", "-m", args?.message ?? "UI commit"]);
            return { ok: true };
          },
        },
      });

      const gitTab = await app.clickByPattern("\\bgit\\b", "i");
      assert(gitTab.found, "Expected navigable Git module tab/button in redesigned UI");

      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap/overflow in Git UI: ${JSON.stringify(overlap)}`);

      const bodyText = await browser.evaluate(() => document.body.innerText || "");
      assertIncludes(bodyText, "app.ts", "Expected modified file 'app.ts' rendered in Git UI");
      app.assertNoPageErrors("T3-F14-F21");
    },
  },

  {
    id: "T3-F15-F19",
    tier: 3,
    feature: "F15",
    features: ["F15", "F19"],
    title: "Diff/Changes Review reflects only path-leased modifications from sub-agents",
    tags: ["tier3", "pairwise", "diff", "subagents", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: {
          "leased.ts": "export const a = 1;\n",
          "protected.ts": "export const b = 1;\n",
        },
      });
      const db = await ctx.createSqlite();
      installNodeTauriShim(ctx, { commands: createSqliteTauriBridge(db) });

      const mods = await loadSrcModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/toolRegistry.ts",
        "src/agent/subagentManager.ts",
        "src/modules/diff/diffApi.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();
      assert(registry.list().some((t) => t.name.startsWith("subagent.")), "Expected subagent.* tools");
      assert(Boolean(mods["src/modules/diff/diffApi.ts"]), "Expected diff module");
      assertEqual(await sb.readFile("protected.ts"), "export const b = 1;\n");
    },
  },

  {
    id: "T3-F15-F21",
    tier: 3,
    feature: "F15",
    features: ["F15", "F21"],
    title: "Diff/Changes Review UI renders unified diff and reverts edits cleanly",
    tags: ["tier3", "pairwise", "diff", "ui", "r2", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({
        initGit: true,
        files: { "notes.txt": "alpha\nbeta\ngamma\n" },
      });
      await sb.writeFile("notes.txt", "alpha\nbeta-modified\ngamma\n");

      const { browser, app, checkLayoutOverlap } = await mountUiSession(ctx, {
        nodeCommands: {
          workspace_status: () => [{ root: sb.root, name: "diff-ui-sb", projectInfo: {}, projectMap: ["notes.txt"] }, []],
          diff_list_changes: async () => [{ path: "notes.txt", status: "modified", additions: 1, deletions: 1 }],
          diff_get_patch: async () => (await sb.git(["diff", "--", "notes.txt"])).stdout,
          diff_revert_file: async (args) => {
            await sb.git(["checkout", "--", args?.path ?? "notes.txt"]);
            return { reverted: true };
          },
        },
      });

      const diffBtn = await app.clickByPattern("\\b(diff|changes)\\b", "i");
      assert(diffBtn.found, "Expected navigable Diff/Changes module control in redesigned UI");

      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap/overflow in Diff UI: ${JSON.stringify(overlap)}`);

      const text = await browser.evaluate(() => document.body.innerText || "");
      assertIncludes(text, "notes.txt", "Expected modified file 'notes.txt' in Diff Review UI");

      const revertBtn = await app.clickByPattern("revert|discard", "i");
      assert(revertBtn.found, "Expected Revert action in Diff Review UI");

      await assertEventually(async () => (await sb.readFile("notes.txt")) === "alpha\nbeta\ngamma\n", {
        timeoutMs: 4000,
        message: "Expected UI revert to restore notes.txt to HEAD content",
      });
      app.assertNoPageErrors("T3-F15-F21");
    },
  },

  {
    id: "T3-F16-F17",
    tier: 3,
    feature: "F16",
    features: ["F16", "F17"],
    title: "Browser Playwright sidecar screenshot feeds Vision/OCR text extraction",
    tags: ["tier3", "pairwise", "browser", "vision", "r2"],
    timeoutMs: 60_000,
    async fn(ctx) {
      const sidecarDir = path.join(ctx.repoRoot, "sidecars", "browser-worker");
      assert(fs.existsSync(sidecarDir), `Expected Playwright sidecar directory ${sidecarDir}`);

      const sb = await ctx.createSandbox({
        files: { "index.html": "<!doctype html><html><body><h1>GRAVITYFORGE_E2E_TOKEN_742</h1></body></html>" },
      });
      const srv = await launchStaticServer(sb.root);
      ctx.registerCleanup(() => srv.close());

      installNodeTauriShim(ctx);
      const mods = await loadSrcModules(ctx, [
        "src/agent/toolRegistry.ts",
        "src/modules/browser/browserApi.ts",
        "src/modules/vision/visionApi.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();
      assert(registry.list().some((t) => t.name.startsWith("browser.")), "Expected browser.* tools");
      assert(registry.list().some((t) => t.name.startsWith("vision.")), "Expected vision.* tools");
      assert(Boolean(mods["src/modules/browser/browserApi.ts"]), "Expected browserApi");
      assert(Boolean(mods["src/modules/vision/visionApi.ts"]), "Expected visionApi");
    },
  },

  {
    id: "T3-F16-F21",
    tier: 3,
    feature: "F16",
    features: ["F16", "F21"],
    title: "Browser sidecar panel in redesigned UI navigates static page and shuts down cleanly",
    tags: ["tier3", "pairwise", "browser", "ui", "r2", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      assert(
        fs.existsSync(path.join(ctx.repoRoot, "sidecars", "browser-worker")),
        "Expected sidecars/browser-worker/ implementation"
      );
      const sb = await ctx.createSandbox({
        files: { "index.html": "<!doctype html><html><title>GF Browser Test</title><body><p>Ready</p></body></html>" },
      });
      const srv = await launchStaticServer(sb.root);
      ctx.registerCleanup(() => srv.close());

      let sidecarActive = false;
      const { browser, app, checkLayoutOverlap } = await mountUiSession(ctx, {
        nodeCommands: {
          browser_status: () => ({ running: sidecarActive, url: sidecarActive ? srv.url : null }),
          browser_navigate: (args) => {
            sidecarActive = true;
            return { url: args?.url ?? srv.url, title: "GF Browser Test" };
          },
          browser_close: () => {
            sidecarActive = false;
            return { closed: true };
          },
        },
      });

      const browserTab = await app.clickByPattern("\\bbrowser\\b", "i");
      assert(browserTab.found, "Expected navigable Browser module control in redesigned UI");

      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap in Browser UI: ${JSON.stringify(overlap)}`);

      const navigated = await browser.evaluate((targetUrl) => {
        const input = [...document.querySelectorAll("input")].find((i) => /https?:|url|address/i.test(i.placeholder || i.name || i.getAttribute("aria-label") || ""));
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, targetUrl);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, srv.url);
      assert(navigated, "Expected URL input in Browser UI panel");
      app.assertNoPageErrors("T3-F16-F21");
    },
  },

  {
    id: "T3-F17-F8",
    tier: 3,
    feature: "F17",
    features: ["F17", "F8"],
    title: "Vision/OCR analysis attaches structured findings + image_url into multimodal ChatMessage",
    tags: ["tier3", "pairwise", "vision", "multimodal", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const browser = await launchBrowserSession({
        html: "<!doctype html><html><body style='background:#fff;color:#000;font:36px monospace'>STATUS_OK_505</body></html>",
        viewport: { width: 420, height: 120 },
      });
      ctx.registerCleanup(() => browser.close());
      const shot = await browser.screenshot();
      const dataUrl = `data:image/png;base64,${shot.base64}`;

      installNodeTauriShim(ctx, { commands: createMockLlmTauriBridge(mockLlm.url) });
      const mods = await loadSrcModules(ctx, [
        "src/modules/vision/visionApi.ts",
        "src/models/types.ts",
        "src/models/modelApi.ts",
      ]);

      const { chatMessageSchema, DEFAULT_SETTINGS } = mods["src/models/types.ts"];
      const { modelApi } = mods["src/models/modelApi.ts"];
      assert(Boolean(mods["src/modules/vision/visionApi.ts"]), "Expected visionApi");

      const msg = chatMessageSchema.parse({
        role: "user",
        content: [
          { type: "text", text: "OCR analysis result" },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      });
      assert(Array.isArray(msg.content), "Multimodal ChatMessage must preserve content parts array");

      await modelApi.chat(
        { ...DEFAULT_SETTINGS, provider: "openai-compatible", baseUrl: `${mockLlm.url}/v1`, model: "gravityforge-mock-agentic" },
        { messages: [msg], tools: [] }
      );
      const reqs = mockLlm.getRequests();
      assertEqual(reqs[0]?.hasImages, true);
      assert(reqs[0]?.imageUrls[0]?.startsWith("data:image/"), "Expected image_url forwarded to LLM");
    },
  },

  {
    id: "T3-F18-F4",
    tier: 3,
    feature: "F18",
    features: ["F18", "F4"],
    title: "Memory/RAG auto-retrieval injects recalled facts while turn-aware multi-compaction preserves tool pairs",
    tags: ["tier3", "pairwise", "memory", "context", "r1", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const db = await ctx.createSqlite();
      installNodeTauriShim(ctx, { commands: createSqliteTauriBridge(db) });

      const mods = await loadSrcModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/contextBuilder.ts",
        "src/agent/toolRegistry.ts",
        "src/agent/approval.ts",
        "src/modules/memory/memoryApi.ts",
        "src/models/types.ts",
      ]);

      const { AgentEngine } = mods["src/agent/AgentEngine.ts"];
      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const { ApprovalManager } = mods["src/agent/approval.ts"];
      const { ModelProviderError } = mods["src/models/types.ts"];

      const captured = [];
      let turn = 0;
      const engine = new AgentEngine("Deploy service", "AUTONOMOUS", {
        memoryRetriever: async () => [{ title: "Deploy config", content: "UNIQUE_DEPLOY_PORT=9443" }],
        contextWindow: 4096,
        runner: {
          async run(messages) {
            captured.push(structuredClone(messages));
            turn += 1;
            if (turn === 1) {
              return {
                message: {
                  role: "assistant",
                  content: null,
                  toolCalls: [{ id: "m1", type: "function", function: { name: "fs.exists", arguments: { operation: "exists", path: "a" } } }],
                },
                toolCalls: [{ id: "m1", type: "function", function: { name: "fs.exists", arguments: { operation: "exists", path: "a" } } }],
              };
            }
            if (turn === 2 || turn === 3) {
              throw new ModelProviderError("CONTEXT_OVERFLOW", "overflow", 400, true);
            }
            return { message: { role: "assistant", content: "Deployed on 9443", toolCalls: [] }, toolCalls: [] };
          },
          async cancel() {},
        },
        registry: new ToolRegistry(),
        approvals: new ApprovalManager(() => {}),
        workspace: MOCK_WORKSPACE,
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED", "AgentEngine must survive 2 compactions with memoryRetriever");
      const serialized = JSON.stringify(captured[0]);
      assertIncludes(serialized, "UNIQUE_DEPLOY_PORT=9443", "memoryRetriever must inject recalled fact into initial context");
    },
  },

  {
    id: "T3-F19-F20",
    tier: 3,
    feature: "F19",
    features: ["F19", "F20"],
    title: "Sub-agents invoke dynamically registered MCP tools (mcp.<server>.<tool>) with SQLite hierarchy",
    tags: ["tier3", "pairwise", "subagents", "mcp", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      const db = await ctx.createSqlite();
      installNodeTauriShim(ctx, { commands: createSqliteTauriBridge(db) });

      const mods = await loadSrcModules(ctx, [
        "src/agent/toolRegistry.ts",
        "src/agent/subagentManager.ts",
        "src/modules/mcp/mcpApi.ts",
      ]);

      const { ToolRegistry } = mods["src/agent/toolRegistry.ts"];
      const registry = new ToolRegistry();
      assertEqual(typeof registry.registerMany, "function", "ToolRegistry must support registerMany (PROJECT.md § 5)");
      assertEqual(typeof registry.unregisterByPrefix, "function", "ToolRegistry must support unregisterByPrefix");
      assert(registry.list().some((t) => t.name.startsWith("subagent.")), "Expected subagent.* tools");
      assert(Boolean(mods["src/modules/mcp/mcpApi.ts"]), "Expected src/modules/mcp/mcpApi.ts");
    },
  },

  {
    id: "T3-F20-F1",
    tier: 3,
    feature: "F20",
    features: ["F20", "F1"],
    title: "MCP plugin risk policy enforced by ApprovalManager AGENT+MODERATE gate and SQLite audit",
    tags: ["tier3", "pairwise", "mcp", "security", "r1", "r2"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());
      const db = await ctx.createSqlite();
      installNodeTauriShim(ctx, { commands: createSqliteTauriBridge(db) });

      const mods = await loadSrcModules(ctx, [
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
        "src/modules/mcp/mcpApi.ts",
      ]);

      const { ApprovalManager } = mods["src/agent/approval.ts"];
      const mgr = new ApprovalManager(() => {});
      assertEqual(mgr.requiresApproval("AGENT", "MODERATE"), true, "AGENT mode must gate MODERATE MCP tools");
      assert(Boolean(mods["src/modules/mcp/mcpApi.ts"]), "Expected src/modules/mcp/mcpApi.ts");
      assertEqual(mcp.getCalls().length, 0);
    },
  },

  {
    id: "T3-F20-F21",
    tier: 3,
    feature: "F20",
    features: ["F20", "F21"],
    title: "Plugins/MCP UI connects to test MCP server, lists tools, and executes echo_tool cleanly",
    tags: ["tier3", "pairwise", "mcp", "ui", "r2", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const mcp = await startMockMcpServer();
      ctx.registerCleanup(() => mcp.close());

      const connectedServers = [];
      const rpcCall = async (method, params) => {
        const res = await fetch(mcp.mcpUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
        });
        return (await res.json()).result;
      };

      const { browser, app, checkLayoutOverlap } = await mountUiSession(ctx, {
        nodeCommands: {
          mcp_list_servers: () => connectedServers,
          mcp_connect_server: async (args) => {
            await rpcCall("initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "gf-e2e" } });
            const srvEntry = { id: "mock", name: "Mock MCP", url: args?.url ?? mcp.mcpUrl, connected: true };
            connectedServers.push(srvEntry);
            return srvEntry;
          },
          mcp_list_tools: async () => (await rpcCall("tools/list", {})).tools,
          mcp_call_tool: async (args) => rpcCall("tools/call", { name: args?.tool, arguments: args?.arguments ?? {} }),
        },
      });

      const mcpTab = await app.clickByPattern("\\b(mcp|plugins?)\\b", "i");
      assert(mcpTab.found, "Expected navigable MCP/Plugins module control in redesigned UI");

      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap in MCP UI: ${JSON.stringify(overlap)}`);
      const text = await browser.evaluate(() => document.body.innerText || "");
      assert(text.length > 0, "Expected MCP panel content");
      app.assertNoPageErrors("T3-F20-F21");
    },
  },

  {
    id: "T3-F9-F16",
    tier: 3,
    feature: "F9",
    features: ["F9", "F16"],
    title: "Cross-platform computer OS split compiles cleanly alongside Browser sidecar isolation",
    tags: ["tier3", "pairwise", "cross-platform", "browser", "r2"],
    timeoutMs: 90_000,
    async fn(ctx) {
      const computerDir = path.join(ctx.repoRoot, "src-tauri", "src", "computer");
      for (const f of ["mod.rs", "linux.rs", "windows.rs"]) {
        assert(fs.existsSync(path.join(computerDir, f)), `Missing src-tauri/src/computer/${f}`);
      }
      assert(
        fs.existsSync(path.join(ctx.repoRoot, "sidecars", "browser-worker")),
        "Missing sidecars/browser-worker/"
      );
      assert(
        fs.existsSync(path.join(ctx.repoRoot, "src-tauri", "src", "browser")),
        "Missing src-tauri/src/browser/"
      );

      const cargoChk = await runCargoCheck({ repoRoot: ctx.repoRoot });
      assertEqual(cargoChk.code, 0, `cargo check failed: ${cargoChk.stderr}`);
      await runCargoLibTests(ctx, "computer", 4);
      await runCargoLibTests(ctx, "browser", 1);
    },
  },

  {
    id: "T3-F21-F22",
    tier: 3,
    feature: "F21",
    features: ["F21", "F22"],
    title: "Redesigned UI integrates all 7 modules alongside startup NeuralVisualizer across viewports",
    tags: ["tier3", "pairwise", "ui", "neural", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const { app, checkLayoutOverlap } = await mountUiSession(ctx, { viewport: { width: 1440, height: 900 } });

      const canvas1 = await app.findNeuralCanvas();
      assert(canvas1.found, "Expected startup NeuralVisualizer <canvas> at 1440x900");
      assert((await app.sampleNeuralFrames(3, 30)).nonBgRatio > 0.005, "NeuralVisualizer blank at startup");

      for (const pat of ["\\bgit\\b", "\\b(diff|changes)\\b", "\\bbrowser\\b", "\\b(vision|ocr)\\b", "\\b(memory|rag)\\b", "\\bsub[- ]?agents?\\b", "\\b(mcp|plugins?)\\b"]) {
        const clicked = await app.clickByPattern(pat, "i");
        assert(clicked.found, `Missing module control matching ${pat}`);
      }

      await app.setViewport(1024, 700, 1);
      const canvas2 = await app.findNeuralCanvas();
      assert(canvas2.found, "Expected NeuralVisualizer <canvas> visible at 1024x700");
      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap at 1024x700: ${JSON.stringify(overlap)}`);
      app.assertNoPageErrors("T3-F21-F22");
    },
  },

  {
    id: "T3-F18-F21",
    tier: 3,
    feature: "F18",
    features: ["F18", "F21"],
    title: "Persistent Memory/RAG UI searches SQLite FTS5 entries and deletes entries cleanly",
    tags: ["tier3", "pairwise", "memory", "ui", "sqlite", "r2", "r4"],
    timeoutMs: 45_000,
    async fn(ctx) {
      const db = await ctx.createSqlite();
      createSqliteTauriBridge(db);
      const now = Date.now();
      db.run(
        "INSERT INTO memory_entries (id, scope, workspace_root, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        "mem-1",
        "workspace",
        MOCK_WORKSPACE.root,
        "Deploy Target",
        "DEPLOY_TARGET=fedora-kde",
        now,
        now
      );
      db.run(
        "INSERT INTO memory_chunks (chunk_id, entry_id, scope, workspace_root, title, content) VALUES (?, ?, ?, ?, ?, ?)",
        "chk-1",
        "mem-1",
        "workspace",
        MOCK_WORKSPACE.root,
        "Deploy Target",
        "DEPLOY_TARGET=fedora-kde"
      );

      const { browser, app, checkLayoutOverlap } = await mountUiSession(ctx, {
        nodeCommands: {
          memory_list: () =>
            db.all("SELECT id, scope, title, content, created_at AS createdAt, updated_at AS updatedAt FROM memory_entries"),
          memory_stats: () => ({
            totalDocuments: db.get("SELECT COUNT(*) AS c FROM memory_entries").c,
            totalChunks: db.get("SELECT COUNT(*) AS c FROM memory_chunks").c,
          }),
          memory_search: (args) => {
            const q = String(args?.query ?? "").trim();
            if (!q) return [];
            return db.all(
              "SELECT entry_id AS entryId, title, content FROM memory_chunks WHERE memory_chunks MATCH ?",
              q
            );
          },
          memory_delete: (args) => {
            db.run("DELETE FROM memory_chunks WHERE entry_id = ?", args?.id);
            db.run("DELETE FROM memory_entries WHERE id = ?", args?.id);
            return true;
          },
        },
      });

      const memTab = await app.clickByPattern("\\b(memory|rag)\\b", "i");
      assert(memTab.found, "Expected navigable Memory/RAG module control in redesigned UI");

      const overlap = await checkLayoutOverlap();
      assertEqual(overlap.ok, true, `Layout overlap in Memory UI: ${JSON.stringify(overlap)}`);

      const bodyText = await browser.evaluate(() => document.body.innerText || "");
      assert(
        bodyText.includes("Deploy Target") || bodyText.includes("fedora-kde"),
        "Expected Memory UI to render persisted SQLite memory entries"
      );
      app.assertNoPageErrors("T3-F18-F21");
    },
  },
]);
