import fs from "node:fs";
import {
  assert,
  assertDeepEqual,
  assertEqual,
  assertEventually,
  assertIncludes,
  assertMatches,
  defineSuite,
} from "../../fixtures/test-contracts.mjs";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import { runCargoTest } from "../../fixtures/workspace-sandbox.mjs";
import {
  createNodeTauriController,
  installLocalStorageSpy,
  loadTsModules,
  makeTestWorkspaceInfo,
} from "../../helpers/r1/ts-loader.mjs";
import {
  assertInternalMessagesValid,
  assertWireMessagesValid,
  buildPlanToolPayload,
  createControllableStreamBridge,
  discoverPlanTools,
  registerMockLlmIpcBridge,
} from "../../helpers/r1/llm-ipc-bridge.mjs";
import {
  createSqliteIpcHandlers,
  createWorkspaceToolHandlers,
  startSqliteHttpBridge,
} from "../../helpers/r1/sqlite-ipc-bridge.mjs";
import {
  buildStorageSpyScript,
  createAgentStoreAdapter,
  createBaseUiCommands,
  createBrowserAgentUiCommands,
  createSqliteHttpBrowserCommands,
  launchGravityForgeUi,
} from "../../helpers/r1/ui-harness.mjs";

function makeProviderSettings(baseUrl, overrides = {}) {
  return {
    provider: "ollama",
    baseUrl,
    model: "gravityforge-mock-agentic",
    temperature: 0.2,
    topP: 0.9,
    topK: 20,
    repetitionPenalty: 1.05,
    contextLength: 32_768,
    maxOutputTokens: 1024,
    timeoutMs: 30_000,
    retryOnce: false,
    capabilities: {
      supportsTools: true,
      supportsVision: false,
      supportsStreaming: true,
      supportsReasoning: false,
      contextWindow: 32_768,
      maxOutputTokens: 1024,
    },
    ...overrides,
  };
}

function makeScriptedRunner(turns) {
  let idx = 0;
  return {
    async run() {
      const next = turns[Math.min(idx, turns.length - 1)];
      idx += 1;
      return typeof next === "function" ? await next() : structuredClone(next);
    },
    async cancel() {},
  };
}

export const tests = defineSuite([
  // ==========================================================================
  // F1: ApprovalManager AGENT+MODERATE (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F1-T1-01",
    tier: 1,
    feature: "F1",
    title: "ApprovalManager.requiresApproval returns true for AGENT+MODERATE and enforces full matrix",
    tags: ["r1", "security", "f1"],
    async fn(ctx) {
      const { approval } = await loadTsModules(ctx, ["src/agent/approval.ts"]);
      const mgr = new approval.ApprovalManager(() => {});
      assertEqual(mgr.requiresApproval("AGENT", "SAFE"), false, "AGENT+SAFE must not require approval");
      assertEqual(mgr.requiresApproval("AGENT", "MODERATE"), true, "AGENT+MODERATE must require approval");
      assertEqual(mgr.requiresApproval("AGENT", "DANGEROUS"), true, "AGENT+DANGEROUS must require approval");
      assertEqual(mgr.requiresApproval("AUTONOMOUS", "SAFE"), false, "AUTONOMOUS+SAFE must not require approval");
      assertEqual(mgr.requiresApproval("AUTONOMOUS", "MODERATE"), false, "AUTONOMOUS+MODERATE must not require approval");
      assertEqual(mgr.requiresApproval("AUTONOMOUS", "DANGEROUS"), true, "AUTONOMOUS+DANGEROUS must require approval");
    },
  },
  {
    id: "F1-T1-02",
    tier: 1,
    feature: "F1",
    title: "ApprovalManager.authorize suspends AGENT+MODERATE request and resolves true on APPROVE_ONCE",
    tags: ["r1", "security", "f1"],
    async fn(ctx) {
      const { approval } = await loadTsModules(ctx, ["src/agent/approval.ts"]);
      const notified = [];
      const mgr = new approval.ApprovalManager((req) => notified.push(req));

      let settled = false;
      const pending = mgr
        .authorize("AGENT", {
          id: "req-mod-1",
          tool: "fs.write",
          arguments: { path: "a.txt" },
          risk: "MODERATE",
          reason: "Moderate file mutation requires approval in AGENT mode",
        })
        .then((val) => {
          settled = true;
          return val;
        });

      await new Promise((r) => setTimeout(r, 15));
      assertEqual(notified.length, 1, "Listener must receive the pending MODERATE approval request");
      assertEqual(notified[0].id, "req-mod-1");
      assertEqual(notified[0].risk, "MODERATE");
      assertEqual(settled, false, "authorize() must suspend until explicitly resolved");

      mgr.resolve("req-mod-1", "APPROVE_ONCE");
      const allowed = await pending;
      assertEqual(allowed, true);
    },
  },
  {
    id: "F1-T1-03",
    tier: 1,
    feature: "F1",
    title: "AgentEngine in AGENT mode gates fs.write (MODERATE) via approval and passes approved:true to filesystem_tool IPC",
    tags: ["r1", "security", "f1", "ipc"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f1-write-" });
      sb.writeFile("a.txt", "old");
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const approvalEvents = [];
      const statuses = [];
      const approvals = new approval.ApprovalManager((req) => {
        approvalEvents.push(req);
        setTimeout(() => approvals.resolve(req.id, "APPROVE_ONCE"), 10);
      });

      const runner = makeScriptedRunner([
        {
          message: {
            role: "assistant",
            content: null,
            toolCalls: [
              {
                id: "call_w_1",
                type: "function",
                function: {
                  name: "fs.write",
                  arguments: { path: "a.txt", content: "new", expectedContent: "old" },
                },
              },
            ],
          },
          toolCalls: [
            {
              id: "call_w_1",
              type: "function",
              function: {
                name: "fs.write",
                arguments: { path: "a.txt", content: "new", expectedContent: "old" },
              },
            },
          ],
        },
        {
          message: {
            role: "assistant",
            content: null,
            toolCalls: [
              {
                id: "call_v_1",
                type: "function",
                function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } },
              },
            ],
          },
          toolCalls: [
            {
              id: "call_v_1",
              type: "function",
              function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } },
            },
          ],
        },
        {
          message: { role: "assistant", content: "Updated a.txt and verified.", toolCalls: [] },
          toolCalls: [],
        },
      ]);

      const events = [];
      const engine = new AgentEngine.AgentEngine("Update a.txt", "AGENT", {
        runner,
        registry: new toolRegistry.ToolRegistry(),
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
        onEvent: (ev, task) => {
          events.push(ev);
          statuses.push(task.status);
        },
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(approvalEvents.length, 1, "fs.write (MODERATE) in AGENT mode must request approval once");
      assertEqual(approvalEvents[0].tool, "fs.write");
      assertEqual(approvalEvents[0].risk, "MODERATE");
      assert(statuses.includes("WAITING_APPROVAL"), "Task must enter WAITING_APPROVAL");
      assert(events.some((e) => e.name === "agent.approval.requested" && e.risk === "MODERATE"));

      const fsCalls = tauri.getInvocations("filesystem_tool");
      assertEqual(fsCalls.length, 1);
      assertEqual(fsCalls[0].args.request.actor, "AGENT");
      assertEqual(fsCalls[0].args.request.approvalMode, "AGENT");
      assertEqual(fsCalls[0].args.request.approved, true);
      assertEqual(await sb.readFile("a.txt"), "new");
    },
  },
  {
    id: "F1-T1-04",
    tier: 1,
    feature: "F1",
    title: "AgentEngine in AGENT mode gates MODERATE terminal.exec (npm install) until approved",
    tags: ["r1", "security", "f1", "ipc"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f1-term-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const approvalEvents = [];
      const approvals = new approval.ApprovalManager((req) => {
        approvalEvents.push(req);
        setTimeout(() => approvals.resolve(req.id, "APPROVE_ONCE"), 10);
      });

      const call = {
        id: "call_npm_1",
        type: "function",
        function: { name: "terminal.exec", arguments: { command: "npm", args: ["install", "pkg"] } },
      };
      const runner = makeScriptedRunner([
        { message: { role: "assistant", content: null, toolCalls: [call] }, toolCalls: [call] },
        { message: { role: "assistant", content: "Package installed.", toolCalls: [] }, toolCalls: [] },
      ]);

      const engine = new AgentEngine.AgentEngine("Install pkg", "AGENT", {
        runner,
        registry: new toolRegistry.ToolRegistry(),
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(approvalEvents.length, 1);
      assertEqual(approvalEvents[0].tool, "terminal.exec");
      assertEqual(approvalEvents[0].risk, "MODERATE");

      const execCalls = tauri.getInvocations("terminal_exec");
      assertEqual(execCalls.length, 1);
      assertEqual(execCalls[0].args.request.approved, true);
      assertEqual(execCalls[0].args.request.approvalMode, "AGENT");
    },
  },
  {
    id: "F1-T1-05",
    tier: 1,
    feature: "F1",
    title: "Live UI displays approval dialog for AGENT+MODERATE fs.create and executes on Approve once",
    tags: ["r1", "security", "f1", "ui"],
    timeoutMs: 90_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f1-ui-" });
      const ws = makeTestWorkspaceInfo(sb.root);
      const modelSettings = makeProviderSettings("http://127.0.0.1:11434/v1");
      const commands = createBrowserAgentUiCommands(ws);

      const { browser } = await launchGravityForgeUi(ctx, {
        commands,
        seedLocalStorage: {
          "gravityforge.first-run.v1": "complete",
          "gravityforge.models.v1": JSON.stringify(modelSettings),
        },
        config: {
          workspaceInfo: ws,
          firstRunComplete: true,
          modelSettings,
          providerProfiles: [
            {
              id: "prof-ollama",
              name: "Ollama Mock",
              provider: "ollama",
              baseUrl: "http://127.0.0.1:11434/v1",
              model: "mock-agent",
              config: modelSettings,
              capabilities: modelSettings.capabilities,
              isDefault: true,
              hasApiKey: false,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          turns: [
            {
              content: "",
              toolCalls: [
                {
                  id: "call_ui_create_1",
                  type: "function",
                  function: { name: "fs.create", arguments: { path: "note.txt", content: "hello" } },
                },
              ],
            },
            {
              content: "",
              toolCalls: [
                {
                  id: "call_ui_verify_1",
                  type: "function",
                  function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } },
                },
              ],
            },
            { content: "Created note.txt", toolCalls: [] },
          ],
        },
        timeoutMs: 60_000,
      });

      await browser.waitForSelector(".desktop-menu .menu-title", 15_000);
      await browser.evaluate(() => {
        const run = [...document.querySelectorAll(".desktop-menu .menu-title")]
          .find((button) => button.textContent?.trim() === "Run");
        if (!run) throw new Error("Run menu not found");
        run.click();
      });
      await browser.waitForSelector('.menu-dropdown[aria-label="Run menu"]', 5_000);
      await browser.evaluate(() => {
        const items = [...document.querySelectorAll('.menu-dropdown[aria-label="Run menu"] [role="menuitem"]')];
        const agent = items.find((button) => /^Agent(?: Mode)?$/i.test(button.textContent?.trim() ?? ""));
        if (!agent) throw new Error(`Agent menu item not found; available: ${items.map((item) => item.textContent?.trim()).join(", ")}`);
        agent.click();
      });

      await browser.waitForSelector(".agent-panel .composer textarea", 10_000);
      await browser.type(".agent-panel .composer textarea", "Create note.txt");
      await browser.evaluate(() => {
        const btn = document.querySelector(".agent-panel .composer button");
        if (!btn) throw new Error("Composer submit button not found");
        btn.click();
      });

      await browser.waitForSelector('.approval-card[role="alertdialog"]', 10_000);
      const cardText = await browser.evaluate(
        () => document.querySelector('.approval-card[role="alertdialog"]')?.textContent ?? ""
      );
      assertIncludes(cardText, "MODERATE: fs.create");

      const beforeFs = await browser.evaluate(() =>
        window.__GF_E2E_TAURI__.getInvocations().filter((i) => i.cmd === "filesystem_tool")
      );
      assertEqual(beforeFs.length, 0, "filesystem_tool must NOT execute before user clicks Approve once");

      await browser.evaluate(() => {
        const btn = [...document.querySelectorAll('.approval-card button')].find((b) =>
          b.textContent?.includes("Approve once")
        );
        if (!btn) throw new Error("Approve once button not found");
        btn.click();
      });

      await assertEventually(async () => {
        const calls = await browser.evaluate(() =>
          window.__GF_E2E_TAURI__.getInvocations().filter((i) => i.cmd === "filesystem_tool")
        );
        return calls.length === 1;
      }, { timeoutMs: 8000, message: "filesystem_tool was not invoked after clicking Approve once" });

      const fsCalls = await browser.evaluate(() =>
        window.__GF_E2E_TAURI__.getInvocations().filter((i) => i.cmd === "filesystem_tool")
      );
      assertEqual(fsCalls[0].args.request.approved, true);
      assertEqual(fsCalls[0].args.request.approvalMode, "AGENT");
      assertEqual(browser.getPageErrors().length, 0, "Expected zero browser page errors");
    },
  },
  {
    id: "F1-T1-06",
    tier: 1,
    feature: "F1",
    title: "Rust backend Cargo suite (terminal::, filesystem::, computer::) compiles and passes F1 defense-in-depth tests",
    tags: ["r1", "security", "f1", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      for (const filter of ["terminal::", "filesystem::", "computer::"]) {
        const res = await runCargoTest({
          repoRoot: ctx.repoRoot,
          args: ["--lib", filter, "--", "--nocapture"],
          timeoutMs: 170_000,
        });
        assertEqual(res.timedOut, false, `cargo test ${filter} timed out`);
        assertEqual(res.code, 0, `cargo test ${filter} failed:\n${res.stdout}\n${res.stderr}`);
        assertMatches(res.stdout, /test result: ok\..*0 failed/u, `Expected 0 failed for ${filter}`);
      }
    },
  },

  // ==========================================================================
  // F2: Extended Command Risk (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F2-T1-01",
    tier: 1,
    feature: "F2",
    title: "analyzeCommandRisk classifies all 9 extended F2 executables as DANGEROUS",
    tags: ["r1", "security", "f2"],
    async fn(ctx) {
      const { commandRisk } = await loadTsModules(ctx, ["src/agent/commandRisk.ts"]);
      const cases = [
        ["perl", ["-e", "print 1"]],
        ["ruby", ["-e", "puts 1"]],
        ["awk", ["{print}", "f.txt"]],
        ["env", ["FOO=1", "id"]],
        ["xargs", ["echo"]],
        ["curl", ["https://example.com"]],
        ["wget", ["https://example.com"]],
        ["dd", ["if=a", "of=b"]],
        ["mv", ["a.txt", "b.txt"]],
      ];
      for (const [cmd, args] of cases) {
        const result = commandRisk.analyzeCommandRisk(cmd, args);
        assertEqual(result.risk, "DANGEROUS", `Expected ${cmd} to be DANGEROUS, got ${result.risk}`);
        assertEqual(result.outsideWorkspace, false);
        assert(typeof result.reason === "string" && result.reason.length > 0, `Expected reason for ${cmd}`);
      }
    },
  },
  {
    id: "F2-T1-02",
    tier: 1,
    feature: "F2",
    title: "analyzeCommandRisk classifies find -exec and git push --force (-f) as DANGEROUS",
    tags: ["r1", "security", "f2"],
    async fn(ctx) {
      const { commandRisk } = await loadTsModules(ctx, ["src/agent/commandRisk.ts"]);
      const cases = [
        ["find", [".", "-name", "*.ts", "-exec", "rm", "{}", "+"]],
        ["git", ["push", "--force"]],
        ["git", ["push", "-f"]],
        ["git", ["reset", "--hard"]],
        ["git", ["clean", "-fd"]],
      ];
      for (const [cmd, args] of cases) {
        const result = commandRisk.analyzeCommandRisk(cmd, args);
        assertEqual(
          result.risk,
          "DANGEROUS",
          `Expected ${cmd} ${args.join(" ")} to be DANGEROUS, got ${result.risk}`
        );
      }
    },
  },
  {
    id: "F2-T1-03",
    tier: 1,
    feature: "F2",
    title: "ToolRegistry.validate('terminal.exec', ...) propagates DANGEROUS for all 11 extended F2 commands",
    tags: ["r1", "security", "f2"],
    async fn(ctx) {
      const { toolRegistry } = await loadTsModules(ctx, ["src/agent/toolRegistry.ts"]);
      const registry = new toolRegistry.ToolRegistry();
      const commands = [
        { command: "perl", args: ["-e", "1"] },
        { command: "ruby", args: ["-e", "1"] },
        { command: "awk", args: ["{print}", "a.txt"] },
        { command: "env", args: ["id"] },
        { command: "xargs", args: ["echo"] },
        { command: "find", args: [".", "-exec", "rm", "{}", ";"] },
        { command: "curl", args: ["https://example.com"] },
        { command: "wget", args: ["https://example.com"] },
        { command: "dd", args: ["if=a", "of=b"] },
        { command: "mv", args: ["a", "b"] },
        { command: "git", args: ["push", "--force"] },
      ];
      for (const payload of commands) {
        const validated = registry.validate("terminal.exec", payload);
        assertEqual(validated.tool.name, "terminal.exec");
        assertEqual(
          validated.risk,
          "DANGEROUS",
          `Expected terminal.exec(${payload.command}) to validate as DANGEROUS`
        );
      }
    },
  },
  {
    id: "F2-T1-04",
    tier: 1,
    feature: "F2",
    title: "AgentEngine in AUTONOMOUS mode gates extended F2 terminal.exec commands (curl, perl, git push --force)",
    tags: ["r1", "security", "f2", "ipc"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f2-engine-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const requests = [];
      const approvals = new approval.ApprovalManager((req) => {
        requests.push(req);
        const cmd = req.arguments?.command;
        const decision = cmd === "curl" ? "REJECT" : "APPROVE_ONCE";
        setTimeout(() => approvals.resolve(req.id, decision), 10);
      });

      const makeCall = (id, command, args) => ({
        id,
        type: "function",
        function: { name: "terminal.exec", arguments: { command, args } },
      });

      const c1 = makeCall("c_curl", "curl", ["https://example.com"]);
      const c2 = makeCall("c_perl", "perl", ["-e", "print 1"]);
      const c3 = makeCall("c_git", "git", ["push", "--force"]);

      const runner = makeScriptedRunner([
        { message: { role: "assistant", content: null, toolCalls: [c1] }, toolCalls: [c1] },
        { message: { role: "assistant", content: null, toolCalls: [c2] }, toolCalls: [c2] },
        { message: { role: "assistant", content: null, toolCalls: [c3] }, toolCalls: [c3] },
        { message: { role: "assistant", content: "Done.", toolCalls: [] }, toolCalls: [] },
      ]);

      const engine = new AgentEngine.AgentEngine("Run extended commands", "AUTONOMOUS", {
        runner,
        registry: new toolRegistry.ToolRegistry(),
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(requests.length, 3, "All 3 extended F2 commands must trigger DANGEROUS approval");
      for (const req of requests) {
        assertEqual(req.risk, "DANGEROUS");
      }

      const ipcCalls = tauri.getInvocations("terminal_exec");
      assertEqual(ipcCalls.length, 2, "curl was rejected so only perl and git push --force execute");
      assertEqual(ipcCalls[0].args.request.command, "perl");
      assertEqual(ipcCalls[0].args.request.approved, true);
      assertEqual(ipcCalls[1].args.request.command, "git");
      assertEqual(ipcCalls[1].args.request.approved, true);
    },
  },
  {
    id: "F2-T1-05",
    tier: 1,
    feature: "F2",
    title: "Path-prefixed and Windows-extension executables classify as DANGEROUS",
    tags: ["r1", "security", "f2"],
    async fn(ctx) {
      const { commandRisk } = await loadTsModules(ctx, ["src/agent/commandRisk.ts"]);
      const cases = [
        ["/usr/bin/perl", ["-v"]],
        ["/bin/mv", ["a", "b"]],
        ["C:\\tools\\ruby.exe", ["-v"]],
        ["C:\\bin\\curl.cmd", ["https://x.test"]],
        ["./awk.bat", ["1"]],
      ];
      for (const [cmd, args] of cases) {
        const res = commandRisk.analyzeCommandRisk(cmd, args);
        assertEqual(res.risk, "DANGEROUS", `Expected ${cmd} to classify as DANGEROUS`);
      }
    },
  },
  {
    id: "F2-T1-06",
    tier: 1,
    feature: "F2",
    title: "Rust terminal:: Cargo tests compile and pass extended dangerous command checks",
    tags: ["r1", "security", "f2", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      const res = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "terminal::", "--", "--nocapture"],
        timeoutMs: 170_000,
      });
      assertEqual(res.timedOut, false);
      assertEqual(res.code, 0, `cargo test terminal:: failed:\n${res.stdout}\n${res.stderr}`);
      assertMatches(res.stdout, /test result: ok\..*0 failed/u);
    },
  },

  // ==========================================================================
  // F3: computer.open_app Risk Policy + PATH/PATHEXT (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F3-T1-01",
    tier: 1,
    feature: "F3",
    title: "ToolRegistry.validate('computer.open_app', ...) classifies all F2 dangerous executables & interpreters as DANGEROUS",
    tags: ["r1", "security", "f3"],
    async fn(ctx) {
      const { toolRegistry } = await loadTsModules(ctx, ["src/agent/toolRegistry.ts"]);
      const registry = new toolRegistry.ToolRegistry();
      const dangerousApps = [
        "perl", "ruby", "awk", "env", "xargs", "curl", "wget",
        "dd", "mv", "sh", "bash", "python3", "node", "rm",
      ];
      for (const app of dangerousApps) {
        const validated = registry.validate("computer.open_app", {
          operation: "open_app",
          application: app,
          arguments: [],
        });
        assertEqual(validated.tool.name, "computer.open_app");
        assertEqual(
          validated.risk,
          "DANGEROUS",
          `Expected computer.open_app('${app}') to be DANGEROUS, got ${validated.risk}`
        );
      }
    },
  },
  {
    id: "F3-T1-02",
    tier: 1,
    feature: "F3",
    title: "ToolRegistry.validate('computer.open_app', ...) classifies find -exec and git push --force as DANGEROUS",
    tags: ["r1", "security", "f3"],
    async fn(ctx) {
      const { toolRegistry } = await loadTsModules(ctx, ["src/agent/toolRegistry.ts"]);
      const registry = new toolRegistry.ToolRegistry();
      const findRes = registry.validate("computer.open_app", {
        application: "find",
        arguments: [".", "-exec", "rm", "{}", ";"],
      });
      const gitRes = registry.validate("computer.open_app", {
        application: "git",
        arguments: ["push", "--force"],
      });
      assertEqual(findRes.risk, "DANGEROUS", "computer.open_app('find -exec') must be DANGEROUS");
      assertEqual(gitRes.risk, "DANGEROUS", "computer.open_app('git push --force') must be DANGEROUS");
    },
  },
  {
    id: "F3-T1-03",
    tier: 1,
    feature: "F3",
    title: "ToolRegistry.validate('computer.open_app', ...) keeps benign desktop apps at MODERATE (never SAFE)",
    tags: ["r1", "security", "f3"],
    async fn(ctx) {
      const { toolRegistry } = await loadTsModules(ctx, ["src/agent/toolRegistry.ts"]);
      const registry = new toolRegistry.ToolRegistry();
      const benign = [
        { application: "kate", arguments: ["notes.txt"] },
        { application: "firefox", arguments: ["index.html"] },
        { application: "code", arguments: ["."] },
        { application: "notepad", arguments: [] },
      ];
      for (const input of benign) {
        const res = registry.validate("computer.open_app", input);
        assertEqual(res.risk, "MODERATE", `Expected benign app ${input.application} to remain MODERATE`);
      }
    },
  },
  {
    id: "F3-T1-04",
    tier: 1,
    feature: "F3",
    title: "AgentEngine in AUTONOMOUS mode runs computer.open_app('kate') unprompted, but gates computer.open_app('perl')",
    tags: ["r1", "security", "f3", "ipc"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f3-auto-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const requests = [];
      const approvals = new approval.ApprovalManager((req) => {
        requests.push(req);
        setTimeout(() => approvals.resolve(req.id, "REJECT"), 10);
      });

      const cKate = {
        id: "call_kate",
        type: "function",
        function: { name: "computer.open_app", arguments: { application: "kate", arguments: ["notes.txt"] } },
      };
      const cPerl = {
        id: "call_perl",
        type: "function",
        function: { name: "computer.open_app", arguments: { application: "perl", arguments: ["-e", "1"] } },
      };
      const cDisp = {
        id: "call_disp",
        type: "function",
        function: { name: "computer.get_displays", arguments: {} },
      };

      const runner = makeScriptedRunner([
        { message: { role: "assistant", content: null, toolCalls: [cKate] }, toolCalls: [cKate] },
        { message: { role: "assistant", content: null, toolCalls: [cPerl] }, toolCalls: [cPerl] },
        { message: { role: "assistant", content: null, toolCalls: [cDisp] }, toolCalls: [cDisp] },
        { message: { role: "assistant", content: "Opened kate; perl rejected.", toolCalls: [] }, toolCalls: [] },
      ]);

      const engine = new AgentEngine.AgentEngine("Open desktop apps", "AUTONOMOUS", {
        runner,
        registry: new toolRegistry.ToolRegistry(),
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(requests.length, 1, "Only perl must trigger approval in AUTONOMOUS mode");
      assertEqual(requests[0].risk, "DANGEROUS");
      assertEqual(requests[0].arguments.application, "perl");

      const compCalls = tauri.getInvocations("computer_execute");
      assertEqual(compCalls.length, 2, "kate and get_displays execute; rejected perl must not");
      assertEqual(compCalls[0].args.request.application, "kate");
      assertEqual(compCalls[0].args.approved, false);
    },
  },
  {
    id: "F3-T1-05",
    tier: 1,
    feature: "F3",
    title: "AgentEngine in AGENT mode gates both computer.open_app('kate') (MODERATE) and computer.open_app('curl') (DANGEROUS)",
    tags: ["r1", "security", "f3", "f1", "ipc"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f3-agent-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const requests = [];
      const approvals = new approval.ApprovalManager((req) => {
        requests.push(req);
        const decision = req.arguments?.application === "kate" ? "APPROVE_ONCE" : "REJECT";
        setTimeout(() => approvals.resolve(req.id, decision), 10);
      });

      const cKate = {
        id: "call_kate_2",
        type: "function",
        function: { name: "computer.open_app", arguments: { application: "kate", arguments: [] } },
      };
      const cCurl = {
        id: "call_curl_2",
        type: "function",
        function: { name: "computer.open_app", arguments: { application: "curl", arguments: ["https://x.test"] } },
      };
      const cDisp = {
        id: "call_disp_2",
        type: "function",
        function: { name: "computer.get_displays", arguments: {} },
      };

      const runner = makeScriptedRunner([
        { message: { role: "assistant", content: null, toolCalls: [cKate] }, toolCalls: [cKate] },
        { message: { role: "assistant", content: null, toolCalls: [cCurl] }, toolCalls: [cCurl] },
        { message: { role: "assistant", content: null, toolCalls: [cDisp] }, toolCalls: [cDisp] },
        { message: { role: "assistant", content: "Finished.", toolCalls: [] }, toolCalls: [] },
      ]);

      const engine = new AgentEngine.AgentEngine("Open kate and curl", "AGENT", {
        runner,
        registry: new toolRegistry.ToolRegistry(),
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(requests.length, 2, "Both kate (MODERATE) and curl (DANGEROUS) must require approval in AGENT mode");
      assertEqual(requests[0].risk, "MODERATE");
      assertEqual(requests[1].risk, "DANGEROUS");

      const compCalls = tauri.getInvocations("computer_execute");
      assertEqual(compCalls.length, 2);
      assertEqual(compCalls[0].args.request.application, "kate");
      assertEqual(compCalls[0].args.approved, true);
    },
  },
  {
    id: "F3-T1-06",
    tier: 1,
    feature: "F3",
    title: "Rust computer:: Cargo tests pass open_app risk policy and cross-platform PATH/PATHEXT resolution",
    tags: ["r1", "security", "f3", "rust"],
    timeoutMs: 180_000,
    async fn(ctx) {
      const res = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "computer::", "--", "--nocapture"],
        timeoutMs: 170_000,
      });
      assertEqual(res.timedOut, false);
      assertEqual(res.code, 0, `cargo test computer:: failed:\n${res.stdout}\n${res.stderr}`);
      assertMatches(res.stdout, /test result: ok\..*0 failed/u);
    },
  },

  // ==========================================================================
  // F4: Turn-Aware Multi-Compaction (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F4-T1-01",
    tier: 1,
    feature: "F4",
    title: "ContextBuilder.compact() preserves assistant(toolCalls)/tool(toolCallId) pairs atomically",
    tags: ["r1", "f4", "context"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-c1-" });
      const { contextBuilder } = await loadTsModules(ctx, ["src/agent/contextBuilder.ts"]);
      const builder = new contextBuilder.ContextBuilder();
      const base = builder.build(
        {
          id: "t1",
          goal: "Inspect files",
          mode: "AUTONOMOUS",
          status: "RUNNING",
          createdAt: 1,
          plan: [],
          steps: [],
          observations: [],
          toolCalls: [],
          modifiedFiles: [],
          commands: [],
          errors: [],
          verificationStatus: "PENDING",
          iteration: 0,
        },
        makeTestWorkspaceInfo(sb.root)
      );

      const history = [...base];
      for (let k = 1; k <= 6; k += 1) {
        const tcId = `call_pair_${k}`;
        history.push({
          role: "assistant",
          content: null,
          toolCalls: [{ id: tcId, type: "function", function: { name: "fs.read", arguments: { path: `f${k}.txt` } } }],
        });
        history.push({
          role: "tool",
          content: JSON.stringify({ file: `f${k}.txt`, body: "x".repeat(400) }),
          toolCallId: tcId,
          name: "fs.read",
          toolCalls: [],
        });
      }

      const compacted = builder.compact(history);
      assertInternalMessagesValid(compacted);
      assert(compacted.length < history.length, "Expected compaction to reduce message count");
    },
  },
  {
    id: "F4-T1-02",
    tier: 1,
    feature: "F4",
    title: "Multi-round compaction prevents duplicate system prompts and duplicate compaction notices",
    tags: ["r1", "f4", "context"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-c2-" });
      const { contextBuilder } = await loadTsModules(ctx, ["src/agent/contextBuilder.ts"]);
      const builder = new contextBuilder.ContextBuilder();
      let messages = builder.build(
        {
          id: "t2",
          goal: "Unique user goal 42",
          mode: "AUTONOMOUS",
          status: "RUNNING",
          createdAt: 1,
          plan: [],
          steps: [],
          observations: [],
          toolCalls: [],
          modifiedFiles: [],
          commands: [],
          errors: [],
          verificationStatus: "PENDING",
          iteration: 0,
        },
        makeTestWorkspaceInfo(sb.root)
      );

      for (let round = 1; round <= 3; round += 1) {
        for (let k = 1; k <= 3; k += 1) {
          const tcId = `call_r${round}_${k}`;
          messages.push({
            role: "assistant",
            content: null,
            toolCalls: [{ id: tcId, type: "function", function: { name: "fs.exists", arguments: { path: `r${round}_${k}.txt` } } }],
          });
          messages.push({
            role: "tool",
            content: `{"exists":true,"pad":"${"y".repeat(300)}"}`,
            toolCallId: tcId,
            name: "fs.exists",
            toolCalls: [],
          });
        }
        messages = builder.compact(messages);
      }

      assertInternalMessagesValid(messages);
      const userGoals = messages.filter((m) => m.role === "user" && m.content === "Unique user goal 42");
      assertEqual(userGoals.length, 1, "Initial user goal must appear exactly once after 3 compactions");
      const systemMsgs = messages.filter((m) => m.role === "system");
      const workspaceSystems = systemMsgs.filter((m) => String(m.content).startsWith("Workspace context:"));
      assertEqual(workspaceSystems.length, 1, "Workspace context system message must not duplicate");
      const compactionNotices = systemMsgs.filter((m) => /removed|compact|overflow/iu.test(String(m.content)));
      assert(compactionNotices.length <= 1, `Expected <= 1 compaction notice, got ${compactionNotices.length}`);
    },
  },
  {
    id: "F4-T1-03",
    tier: 1,
    feature: "F4",
    title: "AgentEngine + ProviderTurnRunner + mock-llm-server recovers from 3 sequential CONTEXT_OVERFLOW errors",
    tags: ["r1", "f4", "mock-llm", "http"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-multi-" });
      sb.writeFile("a.txt", "alpha");
      sb.writeFile("b.txt", "beta");
      sb.writeFile("c.txt", "gamma");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      mockLlm.enqueue(
        {
          toolCalls: [{ id: "call_ov_1", name: "fs.read", arguments: { path: "a.txt" } }],
        },
        { contextOverflow: true },
        {
          toolCalls: [{ id: "call_ov_2", name: "fs.read", arguments: { path: "b.txt" } }],
        },
        { contextOverflow: true },
        {
          toolCalls: [{ id: "call_ov_3", name: "fs.read", arguments: { path: "c.txt" } }],
        },
        { contextOverflow: true },
        {
          content: "Recovered across 3 overflows cleanly.",
          toolCalls: [],
        }
      );

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const settings = makeProviderSettings(mockLlm.baseUrlV1);
      const engine = new AgentEngine.AgentEngine("Read a, b, c despite overflows", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), settings),
        registry: new toolRegistry.ToolRegistry(),
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED", `Expected task completion after 3 overflows, got ${task.status}: ${task.errors.join("; ")}`);

      const reqs = mockLlm.getRequests();
      assert(reqs.length >= 7, `Expected >= 7 requests (4 turns + 3 overflow retries), got ${reqs.length}`);
      for (const req of reqs) {
        assertWireMessagesValid(req.body.messages);
      }
    },
  },
  {
    id: "F4-T1-04",
    tier: 1,
    feature: "F4",
    title: "Proactive token-estimation compaction triggers under tight contextWindow/maxOutputTokens without HTTP 400",
    tags: ["r1", "f4", "mock-llm", "tokens"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-proactive-" });
      for (let i = 1; i <= 5; i += 1) {
        sb.writeFile(`chunk${i}.txt`, `FILE_${i}_` + "Z".repeat(1600));
      }

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      for (let i = 1; i <= 5; i += 1) {
        mockLlm.enqueue({
          toolCalls: [{ id: `call_pro_${i}`, name: "fs.read", arguments: { path: `chunk${i}.txt` } }],
        });
      }
      mockLlm.enqueue({ content: "Processed all chunks within budget.", toolCalls: [] });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const settings = makeProviderSettings(mockLlm.baseUrlV1, {
        contextLength: 2048,
        maxOutputTokens: 512,
        capabilities: {
          supportsTools: true,
          supportsVision: false,
          supportsStreaming: true,
          supportsReasoning: false,
          contextWindow: 2048,
          maxOutputTokens: 512,
        },
      });

      const engine = new AgentEngine.AgentEngine("Read 5 large chunks within 2048 token window", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), settings),
        registry: new toolRegistry.ToolRegistry(),
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        contextWindow: 2048,
        maxOutputTokens: 512,
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const reqs = mockLlm.getRequests();
      assert(reqs.length === 6, `Expected 6 wire requests without HTTP 400 retries, got ${reqs.length}`);
      const lastWireChars = JSON.stringify(reqs[reqs.length - 1].body.messages).length;
      const rawAllChunksChars = 5 * 1600;
      assert(
        lastWireChars < rawAllChunksChars,
        `Expected proactive compaction to shrink wire payload (< ${rawAllChunksChars} chars), got ${lastWireChars}`
      );
      for (const req of reqs) {
        assertWireMessagesValid(req.body.messages);
      }
    },
  },
  {
    id: "F4-T1-05",
    tier: 1,
    feature: "F4",
    title: "End-to-end SSE streaming compaction preserves latest tool observation and completes accurately",
    tags: ["r1", "f4", "mock-llm", "sse"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-sse-" });
      sb.writeFile("old1.txt", "pad1-" + "A".repeat(400));
      sb.writeFile("old2.txt", "pad2-" + "B".repeat(400));
      sb.writeFile("latest.txt", "SECRET_TOKEN_MARKER_99");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      mockLlm.enqueue(
        { toolCalls: [{ id: "call_sse_1", name: "fs.read", arguments: { path: "old1.txt" } }] },
        { toolCalls: [{ id: "call_sse_2", name: "fs.read", arguments: { path: "old2.txt" } }] },
        { toolCalls: [{ id: "call_sse_3", name: "fs.read", arguments: { path: "latest.txt" } }] },
        { contextOverflow: true },
        { content: "Found MARKER_99 in latest.txt", toolCalls: [] }
      );

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const settings = makeProviderSettings(mockLlm.baseUrlV1);
      const engine = new AgentEngine.AgentEngine("Find marker in latest.txt", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), settings),
        registry: new toolRegistry.ToolRegistry(),
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertIncludes(task.finalResult ?? "", "MARKER_99");

      const reqs = mockLlm.getRequests();
      const postOverflowReq = reqs[reqs.length - 1];
      assertWireMessagesValid(postOverflowReq.body.messages);
      const hasLatestTool = postOverflowReq.body.messages.some(
        (m) => m.role === "tool" && m.tool_call_id === "call_sse_3" && String(m.content).includes("MARKER_99")
      );
      const hasParentAssistant = postOverflowReq.body.messages.some(
        (m) => m.role === "assistant" && m.tool_calls?.some((tc) => tc.id === "call_sse_3")
      );
      assert(hasLatestTool, "Latest tool observation MARKER_99 must survive compaction");
      assert(hasParentAssistant, "Parent assistant(tool_calls) for call_sse_3 must survive compaction");
    },
  },
  {
    id: "F4-T1-06",
    tier: 1,
    feature: "F4",
    title: "ContextBuilder exposes deterministic token estimation consistent with message size growth",
    tags: ["r1", "f4", "tokens"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f4-tok-" });
      const { contextBuilder } = await loadTsModules(ctx, ["src/agent/contextBuilder.ts"]);
      const builder = new contextBuilder.ContextBuilder();

      const estimateFn =
        (typeof builder.estimateTokens === "function" && ((msgs) => builder.estimateTokens(msgs))) ||
        (typeof builder.estimateMessagesTokens === "function" && ((msgs) => builder.estimateMessagesTokens(msgs))) ||
        (typeof contextBuilder.estimateTokens === "function" && ((msgs) => contextBuilder.estimateTokens(msgs))) ||
        (typeof contextBuilder.estimateMessagesTokens === "function" && ((msgs) => contextBuilder.estimateMessagesTokens(msgs)));

      assert(
        typeof estimateFn === "function",
        "ContextBuilder (or contextBuilder.ts) must expose a deterministic token estimation method (F4 requirement)"
      );

      const base = builder.build(
        {
          id: "tok-1",
          goal: "Check tokens",
          mode: "AUTONOMOUS",
          status: "RUNNING",
          createdAt: 1,
          plan: [],
          steps: [],
          observations: [],
          toolCalls: [],
          modifiedFiles: [],
          commands: [],
          errors: [],
          verificationStatus: "PENDING",
          iteration: 0,
        },
        makeTestWorkspaceInfo(sb.root)
      );
      const plus1Kb = [...base, { role: "user", content: "a".repeat(1024), toolCalls: [] }];
      const plus4Kb = [
        ...plus1Kb,
        { role: "assistant", content: null, toolCalls: [{ id: "c1", type: "function", function: { name: "fs.read", arguments: {} } }] },
        { role: "tool", content: "b".repeat(4096), toolCallId: "c1", name: "fs.read", toolCalls: [] },
      ];

      const tBase = estimateFn(base);
      const t1 = estimateFn(plus1Kb);
      const t4 = estimateFn(plus4Kb);
      const tBaseRepeat = estimateFn(base);

      assert(Number.isInteger(tBase) && tBase > 0, `Expected positive integer base token estimate, got ${tBase}`);
      assertEqual(tBase, tBaseRepeat, "Token estimation must be deterministic");
      assert(tBase < t1 && t1 < t4, `Expected monotonic growth: ${tBase} < ${t1} < ${t4}`);
    },
  },

  // ==========================================================================
  // F5: Dynamic Planning & Step Tracking (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F5-T1-01",
    tier: 1,
    feature: "F5",
    title: "ToolRegistry exposes plan.* tool(s) with valid JSON Schemas and SAFE/READ risk",
    tags: ["r1", "f5", "planner"],
    async fn(ctx) {
      const { toolRegistry } = await loadTsModules(ctx, ["src/agent/toolRegistry.ts"]);
      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);

      for (const def of planTools) {
        assert(typeof def.description === "string" && def.description.trim().length > 0, `${def.name} needs description`);
        assertEqual(def.parameters?.type, "object", `${def.name} parameters.type must be object`);
        assertEqual(def.riskLevel, "READ", `${def.name} riskLevel must be READ`);
      }

      const payload = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Audit module", status: "PENDING" },
          { id: "s2", title: "Verify behavior", status: "PENDING" },
        ],
      });
      const validated = registry.validate(payload.name, payload.arguments);
      assertEqual(validated.risk, "SAFE");
    },
  },
  {
    id: "F5-T1-02",
    tier: 1,
    feature: "F5",
    title: "Model creates dynamic task-specific plan via plan.* over mock-llm-server and emits agent.plan.updated",
    tags: ["r1", "f5", "mock-llm"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f5-dyn-" });
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);
      const createCall = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Audit auth.ts", status: "PENDING" },
          { id: "s2", title: "Patch token check", status: "PENDING" },
        ],
      });
      const finishS1 = buildPlanToolPayload(planTools, {
        kind: "update_step",
        stepId: "s1",
        status: "DONE",
        allSteps: [
          { id: "s1", title: "Audit auth.ts", status: "DONE" },
          { id: "s2", title: "Patch token check", status: "PENDING" },
        ],
      });
      const finishS2 = buildPlanToolPayload(planTools, {
        kind: "update_step",
        stepId: "s2",
        status: "DONE",
        allSteps: [
          { id: "s1", title: "Audit auth.ts", status: "DONE" },
          { id: "s2", title: "Patch token check", status: "DONE" },
        ],
      });

      mockLlm.enqueue(
        { toolCalls: [{ id: "call_p1", name: createCall.name, arguments: createCall.arguments }] },
        {
          toolCalls: [
            { id: "call_p2", name: finishS1.name, arguments: finishS1.arguments },
            { id: "call_p3", name: finishS2.name, arguments: finishS2.arguments },
          ],
        },
        { content: "Dynamic plan completed.", toolCalls: [] }
      );

      const events = [];
      const engine = new AgentEngine.AgentEngine("Fix auth token validation", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), makeProviderSettings(mockLlm.baseUrlV1)),
        registry,
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        onEvent: (ev) => events.push(ev),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertDeepEqual(
        task.steps.map((s) => s.title),
        ["Audit auth.ts", "Patch token check"]
      );
      assert(events.some((e) => e.name === "agent.plan.updated"), "Expected agent.plan.updated event");
    },
  },
  {
    id: "F5-T1-03",
    tier: 1,
    feature: "F5",
    title: "Executing non-plan read tools (fs.exists, fs.read) never auto-advances plan steps to DONE",
    tags: ["r1", "f5", "planner"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f5-noadv-" });
      sb.writeFile("a.txt", "content-a");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);
      const createCall = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Check a.txt", status: "PENDING" },
          { id: "s2", title: "Summarize a.txt", status: "PENDING" },
        ],
      });
      const completeBoth = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Check a.txt", status: "DONE" },
          { id: "s2", title: "Summarize a.txt", status: "DONE" },
        ],
      });

      let checkedAfterRead = false;
      const engine = new AgentEngine.AgentEngine("Inspect a.txt", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), makeProviderSettings(mockLlm.baseUrlV1)),
        registry,
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        onEvent: (ev, task) => {
          if (ev.name === "agent.tool.completed" && ev.tool === "fs.read") {
            checkedAfterRead = true;
            assert(
              task.steps.every((s) => s.status !== "DONE"),
              `Read tools must never auto-advance plan steps to DONE: ${JSON.stringify(task.steps)}`
            );
          }
        },
      });

      mockLlm.enqueue(
        { toolCalls: [{ id: "call_set_1", name: createCall.name, arguments: createCall.arguments }] },
        {
          toolCalls: [
            { id: "call_ex_1", name: "fs.exists", arguments: { path: "a.txt" } },
            { id: "call_rd_1", name: "fs.read", arguments: { path: "a.txt" } },
          ],
        },
        { toolCalls: [{ id: "call_done_1", name: completeBoth.name, arguments: completeBoth.arguments }] },
        { content: "Inspected a.txt", toolCalls: [] }
      );

      const task = await engine.run();
      assertEqual(checkedAfterRead, true);
      assertEqual(task.status, "COMPLETED");
    },
  },
  {
    id: "F5-T1-04",
    tier: 1,
    feature: "F5",
    title: "Explicit step lifecycle (PENDING -> RUNNING -> DONE) advances only via plan.* verification",
    tags: ["r1", "f5", "mock-llm"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f5-life-" });
      sb.writeFile("data.txt", "ok");

      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);

      const sCreate = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Step 1", status: "PENDING" },
          { id: "s2", title: "Step 2", status: "PENDING" },
        ],
      });
      const s1Run = buildPlanToolPayload(planTools, {
        kind: "update_step",
        stepId: "s1",
        status: "RUNNING",
        allSteps: [
          { id: "s1", title: "Step 1", status: "RUNNING" },
          { id: "s2", title: "Step 2", status: "PENDING" },
        ],
      });
      const s1Done = buildPlanToolPayload(planTools, {
        kind: "update_step",
        stepId: "s1",
        status: "DONE",
        verification: "Read data.txt",
        allSteps: [
          { id: "s1", title: "Step 1", status: "DONE", verification: "Read data.txt" },
          { id: "s2", title: "Step 2", status: "PENDING" },
        ],
      });
      const s2RunDone = buildPlanToolPayload(planTools, {
        kind: "update_step",
        stepId: "s2",
        status: "DONE",
        allSteps: [
          { id: "s1", title: "Step 1", status: "DONE" },
          { id: "s2", title: "Step 2", status: "DONE" },
        ],
      });

      const s1History = [];
      const engine = new AgentEngine.AgentEngine("Execute explicit steps", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), makeProviderSettings(mockLlm.baseUrlV1)),
        registry,
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        onTask: (task) => {
          const st = task.steps.find((s) => s.title === "Step 1")?.status;
          if (st && s1History[s1History.length - 1] !== st) {
            s1History.push(st);
          }
        },
      });

      mockLlm.enqueue(
        { toolCalls: [{ id: "c_l1", name: sCreate.name, arguments: sCreate.arguments }] },
        { toolCalls: [{ id: "c_l2", name: s1Run.name, arguments: s1Run.arguments }] },
        { toolCalls: [{ id: "c_l3", name: "fs.read", arguments: { path: "data.txt" } }] },
        { toolCalls: [{ id: "c_l4", name: s1Done.name, arguments: s1Done.arguments }] },
        { toolCalls: [{ id: "c_l5", name: s2RunDone.name, arguments: s2RunDone.arguments }] },
        { content: "All explicit steps done.", toolCalls: [] }
      );

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertIncludes(s1History, "PENDING");
      assertIncludes(s1History, "RUNNING");
      assertIncludes(s1History, "DONE");
      assert(
        s1History.indexOf("PENDING") < s1History.indexOf("RUNNING") &&
          s1History.indexOf("RUNNING") < s1History.indexOf("DONE"),
        `Expected PENDING -> RUNNING -> DONE sequence, got ${JSON.stringify(s1History)}`
      );
      assert(task.steps.every((s) => s.status === "DONE"));
    },
  },
  {
    id: "F5-T1-05",
    tier: 1,
    feature: "F5",
    title: "Mid-task dynamic plan revision (adding new step and marking obsolete step SKIPPED) succeeds",
    tags: ["r1", "f5", "planner"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f5-rev-" });
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);
      const initPlan = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Check config", status: "DONE" },
          { id: "s2", title: "Legacy step", status: "PENDING" },
        ],
      });
      const revisedPlan = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [
          { id: "s1", title: "Check config", status: "DONE" },
          { id: "s2", title: "Legacy step", status: "SKIPPED" },
          { id: "s3", title: "Modern replacement", status: "DONE" },
        ],
      });

      mockLlm.enqueue(
        { toolCalls: [{ id: "c_rev_1", name: initPlan.name, arguments: initPlan.arguments }] },
        { toolCalls: [{ id: "c_rev_2", name: revisedPlan.name, arguments: revisedPlan.arguments }] },
        { content: "Revised plan completed.", toolCalls: [] }
      );

      const engine = new AgentEngine.AgentEngine("Revise plan mid-task", "AUTONOMOUS", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), makeProviderSettings(mockLlm.baseUrlV1)),
        registry,
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertDeepEqual(
        task.steps.map((s) => ({ title: s.title, status: s.status })),
        [
          { title: "Check config", status: "DONE" },
          { title: "Legacy step", status: "SKIPPED" },
          { title: "Modern replacement", status: "DONE" },
        ]
      );
    },
  },
  {
    id: "F5-T1-06",
    tier: 1,
    feature: "F5",
    title: "plan.* tools execute in AGENT mode without triggering ApprovalManager user prompt",
    tags: ["r1", "f5", "approval"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f5-safe-" });
      const mockLlm = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => mockLlm.close());

      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createWorkspaceToolHandlers(sb));
      registerMockLlmIpcBridge(tauri, { baseUrl: mockLlm.baseUrlV1 });

      const { AgentEngine, approval, modelTurn, provider, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/modelTurn.ts",
        "src/models/provider.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const registry = new toolRegistry.ToolRegistry();
      const planTools = discoverPlanTools(registry);
      const setPlan = buildPlanToolPayload(planTools, {
        kind: "set",
        steps: [{ id: "s1", title: "Plan safely", status: "DONE" }],
      });

      const approvalsRequested = [];
      const approvals = new approval.ApprovalManager((req) => approvalsRequested.push(req));

      mockLlm.enqueue(
        { toolCalls: [{ id: "c_safe_1", name: setPlan.name, arguments: setPlan.arguments }] },
        { content: "Planned without prompt.", toolCalls: [] }
      );

      const engine = new AgentEngine.AgentEngine("Plan only", "AGENT", {
        runner: new modelTurn.ProviderTurnRunner(provider.providerRegistry.get("ollama"), makeProviderSettings(mockLlm.baseUrlV1)),
        registry,
        approvals,
        workspace: makeTestWorkspaceInfo(sb.root),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(approvalsRequested.length, 0, "plan.* tools must never prompt for approval in AGENT mode");
    },
  },

  // ==========================================================================
  // F6: SQLite Persistence (rusqlite) (6 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F6-T1-01",
    tier: 1,
    feature: "F6",
    title: "Rust rusqlite DbState passes WAL, FTS5, FK, and restart persistence tests",
    tags: ["r1", "sqlite", "rust", "cargo"],
    timeoutMs: 180_000,
    async fn(ctx) {
      const res = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "db::tests", "--", "--nocapture"],
        timeoutMs: 170_000,
      });
      assertEqual(res.timedOut, false);
      assertEqual(res.code, 0, `cargo test db::tests failed:\n${res.stdout}\n${res.stderr}`);
      assertMatches(res.stdout, /test result: ok\..*0 failed/u);
      assertIncludes(res.stdout, "pragmas_and_all_nine_tables_exist");
      assertIncludes(res.stdout, "fts5_memory_chunks_insert_and_match_works");
      assertIncludes(res.stdout, "persists_full_lifecycle_across_close_and_reopen");
    },
  },
  {
    id: "F6-T1-02",
    tier: 1,
    feature: "F6",
    title: "sqliteClient persists sessions, multimodal messages, tasks, and planSteps across DB reopen",
    tags: ["r1", "sqlite", "ipc"],
    async fn(ctx) {
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f6-sess-" });
      const handlers = createSqliteIpcHandlers(dbSandbox);
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(handlers);

      const { index } = await loadTsModules(ctx, ["src/storage/index.ts"]);
      const client = index.createSqliteClient();

      const session = await client.createSession({
        title: "Persistence Check",
        workspaceRoot: "/tmp/gf-ws",
      });

      const taskInput = {
        id: "task-persist-1",
        sessionId: session.id,
        goal: "Inspect image and code",
        mode: "AGENT",
        status: "RUNNING",
        modelProvider: "ollama",
        modelName: "qwen3-vl",
        plan: ["Capture", "Verify"],
        steps: [
          { id: "st-1", title: "Capture", status: "DONE", verification: "Captured PNG", stepOrder: 0, updatedAt: 1001 },
          { id: "st-2", title: "Verify", status: "RUNNING", verification: null, stepOrder: 1, updatedAt: 1002 },
        ],
        observations: [{ tool: "fs.read", status: "success", summary: "ok", truncated: false, durationMs: 4 }],
        toolCalls: [{ id: "tc-1", name: "fs.read", arguments: { path: "a.txt" }, risk: "SAFE", startedAt: 100 }],
        modifiedFiles: ["a.txt"],
        commands: [],
        errors: [],
        verificationStatus: "PENDING",
        iteration: 1,
        createdAt: 1000,
      };
      await client.saveTask(taskInput);

      await client.saveMessage(
        session.id,
        {
          role: "user",
          content: [
            { type: "text", text: "Check screenshot" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "low" } },
          ],
          toolCalls: [],
          createdAt: 1010,
        },
        taskInput.id
      );

      await client.updatePlanSteps(taskInput.id, [
        { id: "st-1", title: "Capture", status: "DONE", verification: "Captured PNG", stepOrder: 0, updatedAt: 1001 },
        { id: "st-2", title: "Verify", status: "DONE", verification: "Passed", stepOrder: 1, updatedAt: 1020 },
      ]);

      dbSandbox.reopen();
      const journalRows = await dbSandbox.queryCli("PRAGMA journal_mode;");
      assertEqual(journalRows[0]?.journal_mode, "wal");

      const sessions = await client.listSessions();
      assertEqual(sessions.length, 1);
      assertEqual(sessions[0].id, session.id);

      const detail = await client.getSession(session.id);
      assertEqual(detail.messages.length, 1);
      assert(Array.isArray(detail.messages[0].content), "Multimodal content array must survive reopen");
      assertEqual(detail.messages[0].content[1].type, "image_url");
      assertEqual(detail.tasks.length, 1);
      assertEqual(detail.tasks[0].steps[1].status, "DONE");
      assertEqual(detail.tasks[0].steps[1].verification, "Passed");
      assertEqual(detail.steps.length, 2);
    },
  },
  {
    id: "F6-T1-03",
    tier: 1,
    feature: "F6",
    title: "sqliteClient persists audit log entries with multi-filter query and pagination across reopen",
    tags: ["r1", "sqlite", "audit"],
    async fn(ctx) {
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f6-audit-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createSqliteIpcHandlers(dbSandbox));

      const { index } = await loadTsModules(ctx, ["src/storage/index.ts"]);
      const client = index.createSqliteClient();

      await client.appendAudit({
        id: "aud-1",
        category: "computer",
        action: "open_app",
        risk: "DANGEROUS",
        approved: false,
        actor: "AGENT",
        details: { app: "perl" },
        createdAt: 1000,
      });
      await client.appendAudit({
        id: "aud-2",
        category: "filesystem",
        action: "write",
        risk: "MODERATE",
        approved: true,
        actor: "AGENT",
        details: { path: "x.ts" },
        createdAt: 2000,
      });
      await client.appendAudit({
        id: "aud-3",
        category: "computer",
        action: "click",
        risk: "MODERATE",
        approved: true,
        actor: "AGENT",
        details: { x: 10, y: 20 },
        createdAt: 3000,
      });
      await client.appendAudit({
        id: "aud-4",
        category: "computer",
        action: "screenshot",
        risk: "SAFE",
        approved: null,
        actor: "USER",
        details: { display: 0 },
        createdAt: 4000,
      });

      dbSandbox.reopen();

      const agentComp = await client.queryAudit({ actor: "AGENT", category: "computer" });
      assertEqual(agentComp.length, 2);
      assertDeepEqual(
        agentComp.map((e) => e.id),
        ["aud-3", "aud-1"]
      );
      assertEqual(agentComp[0].approved, true);
      assertEqual(agentComp[1].approved, false);
      assertDeepEqual(agentComp[0].details, { x: 10, y: 20 });

      const paged = await client.queryAudit({ sinceMs: 1500, untilMs: 3500, limit: 1, offset: 1 });
      assertEqual(paged.length, 1);
      assertEqual(paged[0].id, "aud-2");
    },
  },
  {
    id: "F6-T1-04",
    tier: 1,
    feature: "F6",
    title: "sqliteClient persists settings and provider profiles with API key secrecy across reopen",
    tags: ["r1", "sqlite", "settings", "secrets"],
    async fn(ctx) {
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f6-sec-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands(createSqliteIpcHandlers(dbSandbox));

      const { index } = await loadTsModules(ctx, ["src/storage/index.ts"]);
      const client = index.createSqliteClient();

      await client.setSetting("editor.autosave", "delay");
      await client.setSetting("terminal.fontSize", 14);
      await client.saveProviderProfile({
        id: "prof-1",
        name: "Cloud OpenAI",
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o",
        isDefault: true,
      });
      await client.setProviderApiKey("prof-1", "sk-e2e-999");

      dbSandbox.reopen();

      assertEqual(await client.getSetting("editor.autosave"), "delay");
      assertEqual(await client.getSetting("terminal.fontSize"), 14);
      assertEqual(await client.hasProviderApiKey("prof-1"), true);

      const profiles = await client.listProviderProfiles();
      assertEqual(profiles.length, 1);
      assertEqual(profiles[0].hasApiKey, true);
      assert(
        !JSON.stringify(profiles).includes("sk-e2e-999"),
        "listProviderProfiles must NEVER expose raw API key"
      );
    },
  },
  {
    id: "F6-T1-05",
    tier: 1,
    feature: "F6",
    title: "useAgentStore persists task history & audit entries to SQLite via db_* IPC (zero localStorage)",
    tags: ["r1", "sqlite", "agent-store", "no-localstorage"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f6-agent-" });
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f6-agent-db-" });
      const spy = installLocalStorageSpy(ctx, { throwOnAccess: true });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands({
        ...createSqliteIpcHandlers(dbSandbox),
        ...createWorkspaceToolHandlers(sb),
      });

      const streamBridge = createControllableStreamBridge(tauri, async (stream) => {
        await stream.emitComplete({ content: "Workspace inspected.", toolCalls: [] });
      });

      const mods = await loadTsModules(ctx, [
        "src/agent/agentStore.ts",
        "src/models/modelStore.ts",
        "src/project/workspaceStore.ts",
      ]);

      mods.workspaceStore.useWorkspaceStore.setState({ workspace: makeTestWorkspaceInfo(sb.root) });
      mods.modelStore.useModelStore.setState({ settings: makeProviderSettings("http://127.0.0.1:11434/v1") });
      mods.agentStore.useAgentStore.getState().setMode("AUTONOMOUS");

      await mods.agentStore.useAgentStore.getState().start("Inspect workspace");
      assertEqual(streamBridge.streams.length, 1);
      assertEqual(spy.calls, 0, `useAgentStore must not access localStorage (saw ${spy.calls} calls)`);

      const dbSaveInvocations = tauri
        .getInvocations()
        .filter((i) => i.cmd === "db_save_task" || i.cmd === "db_append_audit");
      assert(
        dbSaveInvocations.length >= 1,
        "Expected useAgentStore to persist task/audit via db_save_task / db_append_audit IPC"
      );

      dbSandbox.reopen();
      const taskCount = dbSandbox.get("SELECT COUNT(*) AS cnt FROM tasks")?.cnt ?? 0;
      const auditCount = dbSandbox.get("SELECT COUNT(*) AS cnt FROM audit_log")?.cnt ?? 0;
      assert(taskCount >= 1, `Expected >= 1 persisted task row in SQLite, got ${taskCount}`);
      assert(auditCount >= 1, `Expected >= 1 persisted audit_log row in SQLite, got ${auditCount}`);

      const reloaded = await loadTsModules(ctx, ["src/agent/agentStore.ts"]);
      if (typeof reloaded.agentStore.useAgentStore.getState().initialize === "function") {
        await reloaded.agentStore.useAgentStore.getState().initialize();
      }
      const hydratedHistory = reloaded.agentStore.useAgentStore.getState().history ?? [];
      assert(
        hydratedHistory.some((item) => item.goal === "Inspect workspace"),
        "Reloaded useAgentStore must hydrate task history from SQLite"
      );
      assertEqual(spy.calls, 0);
    },
  },
  {
    id: "F6-T1-06",
    tier: 1,
    feature: "F6",
    title: "Browser UI session (Vite + Chrome CDP) persists settings via db_* IPC across reload without localStorage",
    tags: ["r1", "sqlite", "browser", "cdp", "no-localstorage"],
    timeoutMs: 90_000,
    async fn(ctx) {
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f6-ui-db-" });
      const bridge = await startSqliteHttpBridge(ctx, dbSandbox);
      const sb = await ctx.createSandbox({ prefix: "gf-f6-ui-ws-" });
      const ws = makeTestWorkspaceInfo(sb.root);

      const commands = {
        ...createBaseUiCommands(),
        ...createSqliteHttpBrowserCommands(),
        workspace_status: () => {
          const cfg = window.__GF_E2E_CONFIG__ || {};
          return [cfg.workspaceInfo || null, []];
        },
        model_list_models: () => [{ id: "llama3.2", ownedBy: "ollama" }],
        model_health_check: () => null,
      };

      const { vite, browser } = await launchGravityForgeUi(ctx, {
        commands,
        seedLocalStorage: {},
        preInitScript: buildStorageSpyScript(),
        config: {
          sqliteBridgeUrl: bridge.baseUrl,
          workspaceInfo: ws,
        },
        timeoutMs: 60_000,
      });

      await browser.waitForSelector('button[title="Model settings"]', 15_000);
      await browser.evaluate(() => {
        const modalClose = document.querySelector('button[aria-label="Close runtime settings"]');
        if (!modalClose) {
          document.querySelector('button[title="Model settings"]')?.click();
        }
      });
      await browser.waitForSelector(".model-settings", 10_000);

      await browser.evaluate(() => {
        const select = document.querySelector(".model-settings select");
        if (!select) throw new Error("Runtime select not found");
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
        setter.call(select, "ollama");
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });

      await browser.evaluate(() => {
        const saveBtn = [...document.querySelectorAll(".model-settings footer button")].find(
          (b) => b.textContent?.trim() === "Save"
        );
        if (!saveBtn) throw new Error("Save button not found");
        saveBtn.click();
      });

      await assertEventually(
        () =>
          bridge
            .getInvocations()
            .some((i) => i.cmd === "db_set_setting" || i.cmd === "db_save_provider_profile"),
        {
          timeoutMs: 4000,
          message: "Expected UI Save to invoke db_set_setting or db_save_provider_profile via SQLite IPC",
        }
      );

      const storageOpsBefore = await browser.evaluate(() => window.__GF_E2E_STORAGE_SPY__.getOps());
      assertEqual(
        storageOpsBefore.length,
        0,
        `Expected 0 localStorage accesses in UI, got: ${JSON.stringify(storageOpsBefore)}`
      );

      dbSandbox.reopen();
      await browser.goto(vite.url);
      await browser.waitForSelector('button[title="Model settings"]', 15_000);

      const storageOpsAfter = await browser.evaluate(() => window.__GF_E2E_STORAGE_SPY__.getOps());
      assertEqual(
        storageOpsAfter.length,
        0,
        `Expected 0 localStorage accesses on reload, got: ${JSON.stringify(storageOpsAfter)}`
      );

      const dbReads = bridge
        .getInvocations()
        .filter((i) => i.cmd === "db_get_setting" || i.cmd === "db_list_provider_profiles");
      assert(dbReads.length >= 1, "Expected UI reload to hydrate settings/profiles from SQLite IPC");
      assertEqual(browser.getPageErrors().length, 0);
    },
  },

  // ==========================================================================
  // F7: Multi-Instance AgentEngine Registry (5 Tier 1 Tests)
  // ==========================================================================
  {
    id: "F7-T1-01",
    tier: 1,
    feature: "F7",
    title: "Two AgentEngine instances run concurrently via Promise.all with isolated tasks and workspaces",
    tags: ["r1", "multi-engine", "concurrency"],
    async fn(ctx) {
      const sbA = await ctx.createSandbox({ prefix: "gf-f7-a-" });
      const sbB = await ctx.createSandbox({ prefix: "gf-f7-b-" });
      sbA.writeFile("a.txt", "beforeA");
      sbB.writeFile("b.txt", "beforeB");

      const tauri = createNodeTauriController(ctx);
      const handlersA = createWorkspaceToolHandlers(sbA);
      const handlersB = createWorkspaceToolHandlers(sbB);
      tauri.registerCommand("filesystem_tool", async (args) => {
        const p = args?.request?.action?.path;
        if (p === "a.txt") {
          await new Promise((r) => setTimeout(r, 30));
          return handlersA.filesystem_tool(args);
        }
        await new Promise((r) => setTimeout(r, 5));
        return handlersB.filesystem_tool(args);
      });
      tauri.registerCommand("terminal_exec", handlersA.terminal_exec);

      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      const makeEngine = (goal, file, resultText, ws) => {
        const runner = makeScriptedRunner([
          {
            message: {
              role: "assistant",
              content: null,
              toolCalls: [
                {
                  id: `w_${file}`,
                  type: "function",
                  function: {
                    name: "fs.write",
                    arguments: { path: file, content: `after_${file}`, expectedContent: file === "a.txt" ? "beforeA" : "beforeB" },
                  },
                },
              ],
            },
            toolCalls: [
              {
                id: `w_${file}`,
                type: "function",
                function: {
                  name: "fs.write",
                  arguments: { path: file, content: `after_${file}`, expectedContent: file === "a.txt" ? "beforeA" : "beforeB" },
                },
              },
            ],
          },
          {
            message: {
              role: "assistant",
              content: null,
              toolCalls: [{ id: `v_${file}`, type: "function", function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } } }],
            },
            toolCalls: [{ id: `v_${file}`, type: "function", function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } } }],
          },
          { message: { role: "assistant", content: resultText, toolCalls: [] }, toolCalls: [] },
        ]);
        return new AgentEngine.AgentEngine(goal, "AUTONOMOUS", {
          runner,
          registry: new toolRegistry.ToolRegistry(),
          approvals: new approval.ApprovalManager(() => {}),
          workspace: ws,
        });
      };

      const engA = makeEngine("Edit A", "a.txt", "Result A", makeTestWorkspaceInfo(sbA.root, "wsA"));
      const engB = makeEngine("Edit B", "b.txt", "Result B", makeTestWorkspaceInfo(sbB.root, "wsB"));
      const [taskA, taskB] = await Promise.all([engA.run(), engB.run()]);

      assert(taskA.id !== taskB.id, "Concurrent tasks must have distinct IDs");
      assertEqual(taskA.status, "COMPLETED");
      assertEqual(taskB.status, "COMPLETED");
      assertDeepEqual(taskA.modifiedFiles, ["a.txt"]);
      assertDeepEqual(taskB.modifiedFiles, ["b.txt"]);
      assertEqual(taskA.finalResult, "Result A");
      assertEqual(taskB.finalResult, "Result B");
      assertEqual(sbA.exists("b.txt"), false);
      assertEqual(sbB.exists("a.txt"), false);
    },
  },
  {
    id: "F7-T1-02",
    tier: 1,
    feature: "F7",
    title: "useAgentStore runs Task A & Task B concurrently without overwriting Task A's engine/state/events",
    tags: ["r1", "multi-engine", "agent-store"],
    async fn(ctx) {
      installLocalStorageSpy(ctx, { throwOnAccess: false });
      const sb = await ctx.createSandbox({ prefix: "gf-f7-store-" });
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f7-store-db-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands({
        ...createSqliteIpcHandlers(dbSandbox),
        ...createWorkspaceToolHandlers(sb),
      });

      const streamBridge = createControllableStreamBridge(tauri);
      const mods = await loadTsModules(ctx, [
        "src/agent/agentStore.ts",
        "src/models/modelStore.ts",
        "src/project/workspaceStore.ts",
      ]);

      mods.workspaceStore.useWorkspaceStore.setState({ workspace: makeTestWorkspaceInfo(sb.root) });
      mods.modelStore.useModelStore.setState({ settings: makeProviderSettings("http://127.0.0.1:11434/v1") });
      mods.agentStore.useAgentStore.getState().setMode("AUTONOMOUS");

      const adapter = createAgentStoreAdapter(mods.agentStore.useAgentStore);
      const pA = adapter.start("Goal Alpha");
      const streamA = await streamBridge.waitForStream((list) =>
        list.find((s) => JSON.stringify(s.messages).includes("Goal Alpha"))
      );

      const pB = adapter.start("Goal Beta");
      const streamB = await streamBridge.waitForStream((list) =>
        list.find((s) => JSON.stringify(s.messages).includes("Goal Beta"))
      );

      const tasksBefore = adapter.getTasksMap();
      assert(tasksBefore.size >= 2, `Expected >= 2 concurrent tasks in useAgentStore registry, got ${tasksBefore.size}`);

      await streamB.emitComplete({ content: "Result B", toolCalls: [] });
      await pB;
      await streamA.emitComplete({ content: "Result A", toolCalls: [] });
      await pA;

      const allTasks = [...adapter.getTasksMap().values()];
      const taskA = allTasks.find((t) => t.goal === "Goal Alpha");
      const taskB = allTasks.find((t) => t.goal === "Goal Beta");
      assert(taskA && taskB, "Both Task A and Task B must remain in store task registry");
      assert(taskA.id !== taskB.id);
      assertEqual(taskA.status, "COMPLETED");
      assertEqual(taskB.status, "COMPLETED");
      assertEqual(taskA.finalResult, "Result A");
      assertEqual(taskB.finalResult, "Result B");
    },
  },
  {
    id: "F7-T1-03",
    tier: 1,
    feature: "F7",
    title: "Independent per-task pause, resume, and stop routing in useAgentStore",
    tags: ["r1", "multi-engine", "lifecycle"],
    async fn(ctx) {
      installLocalStorageSpy(ctx, { throwOnAccess: false });
      const sb = await ctx.createSandbox({ prefix: "gf-f7-life-" });
      sb.writeFile("f.txt", "hi");
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f7-life-db-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands({
        ...createSqliteIpcHandlers(dbSandbox),
        ...createWorkspaceToolHandlers(sb),
      });

      const streamBridge = createControllableStreamBridge(tauri);
      const mods = await loadTsModules(ctx, [
        "src/agent/agentStore.ts",
        "src/models/modelStore.ts",
        "src/project/workspaceStore.ts",
      ]);

      mods.workspaceStore.useWorkspaceStore.setState({ workspace: makeTestWorkspaceInfo(sb.root) });
      mods.modelStore.useModelStore.setState({ settings: makeProviderSettings("http://127.0.0.1:11434/v1") });
      mods.agentStore.useAgentStore.getState().setMode("AUTONOMOUS");

      const adapter = createAgentStoreAdapter(mods.agentStore.useAgentStore);

      const pA = adapter.start("Pause Task A");
      const sA1 = await streamBridge.waitForStream((l) =>
        l.find((s) => JSON.stringify(s.messages).includes("Pause Task A"))
      );
      const pB = adapter.start("Run Task B");
      const sB1 = await streamBridge.waitForStream((l) =>
        l.find((s) => JSON.stringify(s.messages).includes("Run Task B"))
      );

      const tasks = [...adapter.getTasksMap().values()];
      const taskA = tasks.find((t) => t.goal === "Pause Task A");
      const taskB = tasks.find((t) => t.goal === "Run Task B");
      assert(taskA && taskB, "Both concurrent tasks must exist in registry");

      adapter.pause(taskA.id);
      assertEqual(adapter.getTask(taskA.id).status, "PAUSED");
      assertEqual(adapter.getTask(taskB.id).status, "RUNNING", "Pausing A must not pause B");

      await sA1.emitComplete({
        toolCalls: [{ id: "tc_a1", type: "function", function: { name: "fs.exists", arguments: { path: "f.txt" } } }],
      });
      await sB1.emitComplete({ content: "B finished first", toolCalls: [] });
      await pB;
      assertEqual(adapter.getTask(taskB.id).status, "COMPLETED");
      assertEqual(adapter.getTask(taskA.id).status, "PAUSED");

      adapter.resume(taskA.id);
      const sA2 = await streamBridge.waitForStream((l) =>
        l.find((s) => s.requestId !== sA1.requestId && JSON.stringify(s.messages).includes("Pause Task A"))
      );
      await sA2.emitComplete({ content: "A resumed and finished", toolCalls: [] });
      await pA;
      assertEqual(adapter.getTask(taskA.id).status, "COMPLETED");

      // Stop C while D completes
      const pC = adapter.start("Stop Task C");
      await streamBridge.waitForStream((l) => l.find((s) => JSON.stringify(s.messages).includes("Stop Task C")));
      const pD = adapter.start("Complete Task D");
      const sD = await streamBridge.waitForStream((l) =>
        l.find((s) => JSON.stringify(s.messages).includes("Complete Task D"))
      );

      const taskC = [...adapter.getTasksMap().values()].find((t) => t.goal === "Stop Task C");
      const taskD = [...adapter.getTasksMap().values()].find((t) => t.goal === "Complete Task D");
      assert(taskC && taskD);

      await adapter.stop(taskC.id);
      await pC;
      assertEqual(adapter.getTask(taskC.id).status, "CANCELLED");

      await sD.emitComplete({ content: "D done", toolCalls: [] });
      await pD;
      assertEqual(adapter.getTask(taskD.id).status, "COMPLETED");
    },
  },
  {
    id: "F7-T1-04",
    tier: 1,
    feature: "F7",
    title: "Independent per-task approval gating and resolution across concurrent tasks in useAgentStore",
    tags: ["r1", "multi-engine", "approval"],
    async fn(ctx) {
      installLocalStorageSpy(ctx, { throwOnAccess: false });
      const sb = await ctx.createSandbox({ prefix: "gf-f7-app-" });
      sb.writeFile("fileA.txt", "initA");
      sb.writeFile("fileB.txt", "initB");
      const dbSandbox = ctx.createSqlite({ prefix: "gf-f7-app-db-" });
      const tauri = createNodeTauriController(ctx);
      tauri.registerCommands({
        ...createSqliteIpcHandlers(dbSandbox),
        ...createWorkspaceToolHandlers(sb),
      });

      const streamBridge = createControllableStreamBridge(tauri);
      const mods = await loadTsModules(ctx, [
        "src/agent/agentStore.ts",
        "src/models/modelStore.ts",
        "src/project/workspaceStore.ts",
      ]);

      mods.workspaceStore.useWorkspaceStore.setState({ workspace: makeTestWorkspaceInfo(sb.root) });
      mods.modelStore.useModelStore.setState({ settings: makeProviderSettings("http://127.0.0.1:11434/v1") });
      mods.agentStore.useAgentStore.getState().setMode("AGENT");

      const adapter = createAgentStoreAdapter(mods.agentStore.useAgentStore);

      const pA = adapter.start("Write fileA");
      const sA1 = await streamBridge.waitForStream((l) =>
        l.find((s) => JSON.stringify(s.messages).includes("Write fileA"))
      );
      const pB = adapter.start("Write fileB");
      const sB1 = await streamBridge.waitForStream((l) =>
        l.find((s) => JSON.stringify(s.messages).includes("Write fileB"))
      );

      const taskA = [...adapter.getTasksMap().values()].find((t) => t.goal === "Write fileA");
      const taskB = [...adapter.getTasksMap().values()].find((t) => t.goal === "Write fileB");
      assert(taskA && taskB);

      await sA1.emitComplete({
        toolCalls: [
          {
            id: "tc_wa",
            type: "function",
            function: { name: "fs.write", arguments: { path: "fileA.txt", content: "newA", expectedContent: "initA" } },
          },
        ],
      });
      await sB1.emitComplete({
        toolCalls: [
          {
            id: "tc_wb",
            type: "function",
            function: { name: "fs.write", arguments: { path: "fileB.txt", content: "newB", expectedContent: "initB" } },
          },
        ],
      });

      await assertEventually(
        () => Boolean(adapter.getApproval(taskA.id)) && Boolean(adapter.getApproval(taskB.id)),
        { timeoutMs: 3000, message: "Expected both concurrent tasks to hold independent pending approvals" }
      );

      adapter.resolveApproval(taskA.id, "APPROVE_ONCE");
      adapter.resolveApproval(taskB.id, "REJECT");

      const sA2 = await streamBridge.waitForStream((l) =>
        l.find((s) => s.requestId !== sA1.requestId && JSON.stringify(s.messages).includes("Write fileA"))
      );
      await sA2.emitComplete({
        toolCalls: [{ id: "tc_va", type: "function", function: { name: "terminal.exec", arguments: { command: "npm", args: ["test"] } } }],
      });
      const sA3 = await streamBridge.waitForStream((l) =>
        l.find((s) => ![sA1.requestId, sA2.requestId].includes(s.requestId) && JSON.stringify(s.messages).includes("Write fileA"))
      );
      await sA3.emitComplete({ content: "A done", toolCalls: [] });

      const sB2 = await streamBridge.waitForStream((l) =>
        l.find((s) => s.requestId !== sB1.requestId && JSON.stringify(s.messages).includes("Write fileB"))
      );
      await sB2.emitComplete({ content: "B rejected", toolCalls: [] });

      await Promise.all([pA, pB]);
      assertEqual(await sb.readFile("fileA.txt"), "newA");
      assertEqual(await sb.readFile("fileB.txt"), "initB");
      assert(adapter.getTask(taskB.id).observations.some((o) => String(o.error || "").includes("User rejected")));
    },
  },
  {
    id: "F7-T1-05",
    tier: 1,
    feature: "F7",
    title: "Per-instance AgentEngineOptions (onStop, limits, approvals) stay isolated across concurrent engines",
    tags: ["r1", "multi-engine", "hooks"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ prefix: "gf-f7-hooks-" });
      const { AgentEngine, approval, toolRegistry } = await loadTsModules(ctx, [
        "src/agent/AgentEngine.ts",
        "src/agent/approval.ts",
        "src/agent/toolRegistry.ts",
      ]);

      let stopA = 0;
      let stopB = 0;
      let releaseA;
      const runnerA = {
        run: () => new Promise((resolve) => { releaseA = resolve; }),
        cancel: async () => { releaseA?.({ message: { role: "assistant", content: "", toolCalls: [] }, toolCalls: [] }); },
      };
      const runnerB = makeScriptedRunner([
        { message: { role: "assistant", content: "B ok", toolCalls: [] }, toolCalls: [] },
      ]);

      const engA = new AgentEngine.AgentEngine("Task A", "AUTONOMOUS", {
        runner: runnerA,
        registry: new toolRegistry.ToolRegistry(),
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        onStop: async () => { stopA += 1; },
      });
      const engB = new AgentEngine.AgentEngine("Task B", "AUTONOMOUS", {
        runner: runnerB,
        registry: new toolRegistry.ToolRegistry(),
        approvals: new approval.ApprovalManager(() => {}),
        workspace: makeTestWorkspaceInfo(sb.root),
        onStop: async () => { stopB += 1; },
      });

      const pA = engA.run();
      const pB = engB.run();
      await new Promise((r) => setTimeout(r, 15));
      await engA.stop();

      const [tA, tB] = await Promise.all([pA, pB]);
      assertEqual(stopA, 1);
      assertEqual(stopB, 0);
      assertEqual(tA.status, "CANCELLED");
      assertEqual(tB.status, "COMPLETED");
    },
  },
]);
