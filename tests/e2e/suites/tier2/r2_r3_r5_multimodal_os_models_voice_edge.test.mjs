import path from "node:path";
import nodeAssert from "node:assert/strict";
import {
  defineSuite,
  assert,
  assertEqual,
  assertDeepEqual,
  assertIncludes,
  assertMatches,
  assertRejects,
  assertEventually,
} from "../../fixtures/test-contracts.mjs";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import {
  getFreePort,
  startViteServer,
  launchBrowserSession,
  createTauriBrowserInitScript,
  runCargoCheck,
  runCargoTest,
  generateSpeechWav,
} from "../../fixtures/workspace-sandbox.mjs";
import {
  bundleTsModule,
  bundleTsModules,
} from "../../helpers/r2_r3_r5/ts-sandbox.mjs";
import {
  TINY_PNG_DATA_URL,
  createSqliteDbCommands,
  createMockLlmTauriBridge,
} from "../../helpers/r2_r3_r5/llm-bridge.mjs";
import {
  collectRustFiles,
  readRepoText,
  pathExists,
} from "../../helpers/r2_r3_r5/cargo-contract.mjs";
import {
  STREAMING_MODEL_SEED,
  createMockAudioDevices,
  createVoiceBrowserCommands,
  createVoiceNodeMocks,
  collectVoiceRustSources,
  extractPcm16MonoSamples,
} from "../../helpers/r2_r3_r5/voice-harness.mjs";

function makeWorkspace(sb) {
  return {
    name: "e2e-edge-ws",
    root: sb.root,
    projectInfo: { languages: ["typescript"], frameworks: ["react"], packageManager: "npm", files: 2 },
    projectMap: ["README.md"],
  };
}

function makeAgentSettings(baseUrl, overrides = {}) {
  return {
    provider: "ollama",
    baseUrl,
    model: "qwen3-8b-mock",
    temperature: 0.2,
    topP: 0.9,
    topK: 20,
    repetitionPenalty: 1.05,
    contextLength: 32768,
    maxOutputTokens: 2048,
    timeoutMs: 30000,
    retryOnce: true,
    capabilities: {
      supportsTools: true,
      supportsVision: true,
      supportsStreaming: true,
      supportsReasoning: false,
      contextWindow: 32768,
      maxOutputTokens: 2048,
    },
    ...overrides,
  };
}

function extractTtsTelemetry(state) {
  return (
    state.ttsLevel ??
    state.audioLevel?.tts ??
    (state.audioLevel?.source === "tts" ? state.audioLevel : undefined) ??
    state.telemetry?.tts ??
    (state.telemetry?.source === "tts" ? state.telemetry : undefined) ??
    state.audioTelemetry?.tts ??
    state.audioLevel ??
    state.telemetry
  );
}

function extractMicTelemetry(state) {
  return (
    state.micLevel ??
    state.audioLevel?.mic ??
    (state.audioLevel?.source === "mic" ? state.audioLevel : undefined) ??
    state.telemetry?.mic ??
    (state.telemetry?.source === "mic" ? state.telemetry : undefined) ??
    state.inputLevel
  );
}

export const tests = defineSuite([
  // ==========================================================================
  // F8 — Multimodal ChatMessage & Screenshot Edge Cases (5 Tier 2)
  // ==========================================================================
  {
    id: "F8-T2-01",
    tier: 2,
    feature: "F8",
    title: "chatMessageSchema rejects invalid ChatContentPart types, missing image_url.url, and invalid detail",
    tags: ["f8", "multimodal", "validation", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/models/types.ts");
      const { chatMessageSchema } = mod;

      // Ensure valid multimodal parses first so rejections are specifically for invalid part shapes
      chatMessageSchema.parse({
        role: "user",
        content: [{ type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } }],
      });

      const invalidCases = [
        { role: "user", content: [{ type: "audio", data: "abc" }] },
        { role: "user", content: [{ type: "image_url", image_url: {} }] },
        { role: "user", content: [{ type: "image_url", image_url: { url: "" } }] },
        { role: "user", content: [{ type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "ultra" } }] },
        { role: "user", content: [{ type: "text", text: 42 }] },
      ];
      for (const bad of invalidCases) {
        nodeAssert.throws(() => chatMessageSchema.parse(bad), `Expected rejection for ${JSON.stringify(bad)}`);
      }
    },
  },
  {
    id: "F8-T2-02",
    tier: 2,
    feature: "F8",
    title: "chatMessageSchema & modelApi handle null+toolCalls, multi-image arrays (3 images + 2 text), and reject primitives",
    tags: ["f8", "multimodal", "bva", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelApi: "src/models/modelApi.ts",
      });
      tauri.setCommand("model_chat", () => ({
        message: { role: "assistant", content: "Multi-image ok", toolCalls: [] },
      }));

      const { chatMessageSchema, DEFAULT_SETTINGS } = mod.types;
      const nullToolMsg = chatMessageSchema.parse({
        role: "assistant",
        content: null,
        toolCalls: [{ id: "tc_1", type: "function", function: { name: "fs.list", arguments: { path: "." } } }],
      });
      assertEqual(nullToolMsg.content, null);

      const multiParts = [
        { type: "text", text: "Frame A" },
        { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } },
        { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "high" } },
        { type: "text", text: "Frame B" },
        { type: "image_url", image_url: { url: TINY_PNG_DATA_URL } },
      ];
      const res = await mod.modelApi.modelApi.chat(DEFAULT_SETTINGS, {
        messages: [{ role: "user", content: multiParts, toolCalls: [] }],
        tools: [],
      });
      assertEqual(res.message.content, "Multi-image ok");
      const sent = tauri.getInvocations("model_chat")[0].args.request.messages[0].content;
      assertDeepEqual(sent, multiParts);

      for (const badContent of [123, true, {}]) {
        nodeAssert.throws(
          () => chatMessageSchema.parse({ role: "user", content: badContent }),
          `Expected schema rejection for content=${JSON.stringify(badContent)}`
        );
      }
    },
  },
  {
    id: "F8-T2-03",
    tier: 2,
    feature: "F8",
    title: "computer.screenshot rejects invalid operation & AgentEngine omits image_url when modelVisible: false",
    tags: ["f8", "multimodal", "negative", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue(
        {
          toolCalls: [
            {
              id: "call_shot_hidden",
              type: "function",
              function: { name: "computer.screenshot", arguments: { operation: "screenshot" } },
            },
          ],
        },
        { content: "Completed without visible image." }
      );

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      const reg = new mod.registry.ToolRegistry();
      nodeAssert.throws(() => reg.validate("computer.screenshot", { operation: "bad" }));
      assertEqual(reg.validate("computer.screenshot", {}).risk, "SAFE");

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("computer_execute", () => ({
        path: sb.resolve("hidden.png"),
        uri: `file://${sb.resolve("hidden.png")}`,
        format: "png",
        width: 800,
        height: 600,
        modelVisible: false,
        verification: "portal-screenshot",
      }));

      const approvals = new mod.approval.ApprovalManager((req) => approvals.resolve(req.id, "APPROVE_ONCE"));
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const engine = new mod.engine.AgentEngine("Take hidden screenshot", "AGENT", {
        runner,
        registry: reg,
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const reqs = srv.getRequests();
      assert(reqs.length >= 2);
      assertEqual(reqs[1].hasImages, false, "Must NOT attach image_url when modelVisible is false");
    },
  },
  {
    id: "F8-T2-04",
    tier: 2,
    feature: "F8",
    title: "Multi-compaction over long multimodal history preserves assistant(toolCalls)/tool(toolCallId) pairs & avoids duplicate system",
    tags: ["f8", "compaction", "multimodal", "r1", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/agent/contextBuilder.ts");
      const builder = new mod.ContextBuilder();

      const messages = [
        { role: "system", content: "System instructions", toolCalls: [] },
        { role: "system", content: "Workspace info", toolCalls: [] },
        { role: "user", content: "Goal: inspect 6 screenshots", toolCalls: [] },
      ];

      for (let i = 1; i <= 6; i += 1) {
        const callId = `shot_${i}`;
        messages.push({
          role: "assistant",
          content: null,
          toolCalls: [{ id: callId, type: "function", function: { name: "computer.screenshot", arguments: {} } }],
        });
        messages.push({
          role: "tool",
          toolCallId: callId,
          name: "computer.screenshot",
          content: JSON.stringify({ step: i }),
          toolCalls: [],
        });
        messages.push({
          role: "user",
          content: [
            { type: "text", text: `Screenshot frame ${i}` },
            { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } },
          ],
          toolCalls: [],
        });
      }

      const first = builder.compact(messages);
      const second = builder.compact(first);

      // Verify zero duplicate system messages after two compactions
      const sysMsgs = second
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      assertEqual(new Set(sysMsgs).size, sysMsgs.length, "Repeated compaction must not duplicate system notices");

      // Verify every tool(toolCallId) has a preceding assistant(toolCalls) with matching id
      const seenCallIds = new Set();
      for (const msg of second) {
        if (msg.role === "assistant" && Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) seenCallIds.add(tc.id);
        }
        if (msg.role === "tool") {
          assert(
            seenCallIds.has(msg.toolCallId),
            `Orphaned tool message without preceding assistant(toolCalls): ${msg.toolCallId}`
          );
        }
      }
    },
  },
  {
    id: "F8-T2-05",
    tier: 2,
    feature: "F8",
    title: "AgentEngine + mock-llm-server contextOverflow during multimodal screenshot flow triggers compaction & recovers",
    tags: ["f8", "overflow", "recovery", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue(
        {
          toolCalls: [
            {
              id: "call_shot_ovf",
              type: "function",
              function: { name: "computer.screenshot", arguments: {} },
            },
          ],
        },
        { contextOverflow: true },
        { content: "Recovered cleanly after multimodal context overflow." }
      );

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("computer_execute", () => ({
        path: sb.resolve("ovf.png"),
        uri: `file://${sb.resolve("ovf.png")}`,
        format: "png",
        width: 1024,
        height: 768,
        mimeType: "image/png",
        base64DataUrl: TINY_PNG_DATA_URL,
        modelVisible: true,
        verification: "portal-screenshot",
      }));

      const approvals = new mod.approval.ApprovalManager((req) => approvals.resolve(req.id, "APPROVE_ONCE"));
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const engine = new mod.engine.AgentEngine("Take screenshot and handle overflow", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertIncludes(task.finalResult || "", "Recovered cleanly");
      assert(srv.getRequests().length >= 3);
    },
  },

  // ==========================================================================
  // F9 — Cross-Platform Computer Control Edge Cases (5 Tier 2)
  // ==========================================================================
  {
    id: "F9-T2-01",
    tier: 2,
    feature: "F9",
    title: "Non-Wayland Linux (X11) & Windows backends are not rejected with Wayland-only / unsupported stubs",
    tags: ["f9", "cross-platform", "negative", "r2"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const testRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "computer"] });
      assertEqual(testRes.code, 0, `cargo test computer failed:\n${testRes.stderr}`);

      const compFiles = pathExists(ctx.repoRoot, "src-tauri/src/computer")
        ? await collectRustFiles(path.join(ctx.repoRoot, "src-tauri/src/computer"))
        : [path.join(ctx.repoRoot, "src-tauri/src/computer.rs")];
      const combined = (
        await Promise.all(compFiles.map((f) => readRepoText(ctx.repoRoot, path.relative(ctx.repoRoot, f))))
      ).join("\n");

      assert(
        !combined.includes("Only the consent-based Wayland portal backend is implemented"),
        "Wayland-only rejection error must be removed for X11/Windows support"
      );
      assert(
        !combined.includes('"unsupported"'),
        'Stub backend: "unsupported" must be replaced with real OS backends'
      );
    },
  },
  {
    id: "F9-T2-02",
    tier: 2,
    feature: "F9",
    title: "Coordinate BVA (-32768..32767), float rejection, mismatched x/y, and scroll bounds (-100..100)",
    tags: ["f9", "bva", "validation", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/agent/toolRegistry.ts");
      const reg = new mod.ToolRegistry();

      assertEqual(reg.validate("computer.move_mouse", { x: -32768, y: 32767 }).risk, "MODERATE");
      nodeAssert.throws(() => reg.validate("computer.move_mouse", { x: -32769, y: 0 }));
      nodeAssert.throws(() => reg.validate("computer.move_mouse", { x: 0, y: 32768 }));
      nodeAssert.throws(() => reg.validate("computer.move_mouse", { x: 10.5, y: 20 }));

      assertEqual(reg.validate("computer.click", { button: "left" }).risk, "MODERATE");
      nodeAssert.throws(() => reg.validate("computer.click", { button: "left", x: 10 }));
      nodeAssert.throws(() => reg.validate("computer.double_click", { button: "right", y: 20 }));

      assertEqual(reg.validate("computer.scroll", { delta_x: -100, delta_y: 100 }).risk, "MODERATE");
      nodeAssert.throws(() => reg.validate("computer.scroll", { delta_x: -101, delta_y: 0 }));
      nodeAssert.throws(() => reg.validate("computer.scroll", { delta_x: 0, delta_y: 101 }));
    },
  },
  {
    id: "F9-T2-03",
    tier: 2,
    feature: "F9",
    title: "type_text 4096-char BVA, hotkey 2..5 arity, destructive hotkeys & sensitive text escalation + redaction",
    tags: ["f9", "bva", "security", "redaction", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      const reg = new mod.registry.ToolRegistry();
      assertEqual(reg.validate("computer.type_text", { text: "a".repeat(4096) }).risk, "MODERATE");
      nodeAssert.throws(() => reg.validate("computer.type_text", { text: "a".repeat(4097) }));

      assertEqual(reg.validate("computer.hotkey", { keys: ["Ctrl", "Shift", "Alt", "Meta", "k"] }).risk, "MODERATE");
      nodeAssert.throws(() => reg.validate("computer.hotkey", { keys: ["Ctrl"] }));
      nodeAssert.throws(() => reg.validate("computer.hotkey", { keys: ["a", "b", "c", "d", "e", "f"] }));

      assertEqual(reg.validate("computer.hotkey", { keys: ["Alt", "F4"] }).risk, "DANGEROUS");
      assertEqual(reg.validate("computer.hotkey", { keys: ["Ctrl", "w"] }).risk, "DANGEROUS");
      assertEqual(reg.validate("computer.type_text", { text: "password=supersecret" }).risk, "DANGEROUS");

      // Verify approval request redacts typed text
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());
      srv.enqueue(
        {
          toolCalls: [
            { id: "c_type", type: "function", function: { name: "computer.type_text", arguments: { text: "sudo secret" } } },
            { id: "c_shot", type: "function", function: { name: "computer.screenshot", arguments: {} } },
          ],
        },
        { content: "Done." }
      );
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("computer_execute", (args) =>
        args?.request?.operation === "screenshot"
          ? {
              path: sb.resolve("s.png"),
              uri: `file://${sb.resolve("s.png")}`,
              format: "png",
              width: 100,
              height: 100,
              mimeType: "image/png",
              base64DataUrl: TINY_PNG_DATA_URL,
              modelVisible: true,
              verification: "portal-screenshot",
            }
          : { ok: true }
      );

      const approvalPayloads = [];
      const approvals = new mod.approval.ApprovalManager((req) => {
        approvalPayloads.push(req);
        approvals.resolve(req.id, "APPROVE_ONCE");
      });
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const engine = new mod.engine.AgentEngine("Type sensitive text", "AGENT", {
        runner,
        registry: reg,
        approvals,
        workspace: makeWorkspace(sb),
      });

      await engine.run();
      assert(approvalPayloads.length >= 1);
      assertEqual(approvalPayloads[0].arguments.text, "[REDACTED]");
    },
  },
  {
    id: "F9-T2-04",
    tier: 2,
    feature: "F9",
    title: "computer.open_app rejects shell metacharacters, path traversal, length bounds, and >32 / >1024-char args",
    tags: ["f9", "bva", "validation", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/agent/toolRegistry.ts");
      const reg = new mod.ToolRegistry();

      // Valid benign app names on Linux and Windows
      reg.validate("computer.open_app", { application: "kate", arguments: [] });
      reg.validate("computer.open_app", { application: "notepad.exe", arguments: ["notes.txt"] });

      const invalidApps = ["", "a".repeat(129), "kate;rm", "kate&&ls", "../sh", "/bin/sh", "app name"];
      for (const app of invalidApps) {
        nodeAssert.throws(
          () => reg.validate("computer.open_app", { application: app, arguments: [] }),
          `Expected open_app rejection for application=${JSON.stringify(app)}`
        );
      }

      nodeAssert.throws(() =>
        reg.validate("computer.open_app", {
          application: "kate",
          arguments: Array.from({ length: 33 }, (_, i) => `arg${i}`),
        })
      );
      nodeAssert.throws(() =>
        reg.validate("computer.open_app", {
          application: "kate",
          arguments: ["x".repeat(1025)],
        })
      );
    },
  },
  {
    id: "F9-T2-05",
    tier: 2,
    feature: "F9",
    title: "useComputerStore IPC error recovery, maxComputerSteps limit, and AgentEngine.stop() kill-switch",
    tags: ["f9", "kill-switch", "limits", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        computerStore: "src/computer/computerStore.ts",
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      tauri.setCommand("computer_enable", () => {
        throw new Error("Desktop session denied");
      });
      await mod.computerStore.useComputerStore.getState().enable();
      assertEqual(mod.computerStore.useComputerStore.getState().busy, false);
      assertIncludes(mod.computerStore.useComputerStore.getState().error || "", "Desktop session denied");

      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());
      srv.enqueue({
        toolCalls: [
          { id: "c1", type: "function", function: { name: "computer.get_displays", arguments: {} } },
          { id: "c2", type: "function", function: { name: "computer.list_windows", arguments: {} } },
          { id: "c3", type: "function", function: { name: "computer.screenshot", arguments: {} } },
        ],
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("computer_execute", () => ({ ok: true }));

      const approvals = new mod.approval.ApprovalManager((req) => approvals.resolve(req.id, "APPROVE_ONCE"));
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const limitedEngine = new mod.engine.AgentEngine("Hit computer step limit", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
        limits: { maxComputerSteps: 2 },
      });

      const failedTask = await limitedEngine.run();
      assertEqual(failedTask.status, "FAILED");
      assertIncludes(failedTask.errors.join(" "), "MAX_COMPUTER_STEPS");

      // Test AgentEngine.stop() kill-switch invoking computer_stop via onStop
      tauri.clearInvocations();
      tauri.setCommand("computer_stop", () => null);
      let stopInvoked = false;
      const stopEngine = new mod.engine.AgentEngine("Cancel test", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
        onStop: async () => {
          stopInvoked = true;
        },
      });
      await stopEngine.stop();
      assertEqual(stopInvoked, true);
    },
  },

  // ==========================================================================
  // F10 — Multi-Model Local & Cloud Edge Cases (6 Tier 2)
  // ==========================================================================
  {
    id: "F10-T2-01",
    tier: 2,
    feature: "F10",
    title: "Invalid/missing API key on strict cloud returns non-retryable 401 and never leaks raw secret",
    tags: ["f10", "auth", "security", "negative", "r3"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      const dbCommands = createSqliteDbCommands(db);
      const srv = await startMockLlmServer({
        mode: "agentic",
        strictCloud: true,
        requireApiKey: "sk-expected-valid-key",
      });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri, storage } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelApi: "src/models/modelApi.ts",
        sqliteClient: "src/storage/sqliteClient.ts",
      });
      tauri.setCommands(dbCommands.commands);
      createMockLlmTauriBridge({
        baseUrl: `${srv.url}/v1`,
        tauri,
        apiKey: "sk-wrong-secret-leakcheck",
      });

      await mod.sqliteClient.sqliteClient.saveProviderProfile({
        id: "prof-cloud-1",
        name: "Cloud 1",
        provider: "openai-compatible",
        baseUrl: `${srv.url}/v1`,
        model: "gpt-4o-mock",
      });
      await mod.sqliteClient.sqliteClient.setProviderApiKey("prof-cloud-1", "sk-wrong-secret-leakcheck");

      let caught = null;
      try {
        await mod.modelApi.modelApi.chat(
          makeAgentSettings(`${srv.url}/v1`, {
            provider: "openai-compatible",
            topK: null,
            repetitionPenalty: null,
          }),
          { messages: [{ role: "user", content: "hi", toolCalls: [] }], tools: [] }
        );
      } catch (err) {
        caught = err;
      }
      assert(caught instanceof mod.types.ModelProviderError);
      assertEqual(caught.status, 401);
      assertEqual(caught.retryable, false);
      assert(!caught.message.includes("sk-wrong-secret-leakcheck"));

      const profiles = await mod.sqliteClient.sqliteClient.listProviderProfiles();
      assert(!JSON.stringify(profiles).includes("sk-wrong-secret-leakcheck"));
      assert(!JSON.stringify(storage.dump()).includes("sk-wrong-secret-leakcheck"));
    },
  },
  {
    id: "F10-T2-02",
    tier: 2,
    feature: "F10",
    title: "providerSettingsSchema BVA rejects out-of-range numeric bounds, invalid URLs, and unknown provider IDs",
    tags: ["f10", "bva", "validation", "r3"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/models/types.ts");
      const { providerSettingsSchema, DEFAULT_SETTINGS } = mod;

      // Exact valid min & max boundaries
      providerSettingsSchema.parse({
        ...DEFAULT_SETTINGS,
        temperature: 0,
        topP: 0,
        topK: 0,
        repetitionPenalty: 0.1,
        contextLength: 1024,
        maxOutputTokens: 1,
        timeoutMs: 1,
        capabilities: { ...DEFAULT_SETTINGS.capabilities, contextWindow: 1024, maxOutputTokens: 1 },
      });
      providerSettingsSchema.parse({
        ...DEFAULT_SETTINGS,
        temperature: 2,
        topP: 1,
        topK: 1000,
        repetitionPenalty: 2,
        contextLength: 1_048_576,
        maxOutputTokens: 131_072,
        timeoutMs: 600_000,
      });

      const invalidPatches = [
        { temperature: -0.01 },
        { temperature: 2.01 },
        { topP: -0.1 },
        { topP: 1.01 },
        { topK: -1 },
        { topK: 1001 },
        { repetitionPenalty: 0.09 },
        { repetitionPenalty: 2.01 },
        { contextLength: 1023 },
        { contextLength: 1_048_577 },
        { maxOutputTokens: 0 },
        { maxOutputTokens: 131_073 },
        { timeoutMs: 0 },
        { timeoutMs: 600_001 },
        { baseUrl: "not-a-url" },
        { provider: "anthropic" },
      ];
      for (const patch of invalidPatches) {
        nodeAssert.throws(
          () => providerSettingsSchema.parse({ ...DEFAULT_SETTINGS, ...patch }),
          `Expected schema rejection for ${JSON.stringify(patch)}`
        );
      }
    },
  },
  {
    id: "F10-T2-03",
    tier: 2,
    feature: "F10",
    title: "Truncated SSE stream (truncateStreamAfter) and malformed tool JSON raise typed errors",
    tags: ["f10", "streaming", "error", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        provider: "src/models/provider.ts",
        turn: "src/agent/modelTurn.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`, { retryOnce: false })
      );

      srv.enqueue({ streamChunks: ["part 1 ", "part 2"], truncateStreamAfter: 1 });
      await assertRejects(
        () => runner.run([{ role: "user", content: "truncate", toolCalls: [] }], []),
        (err) => err instanceof mod.types.ModelProviderError && err.code === "STREAM_INTERRUPTED"
      );

      srv.enqueue({ malformedToolCall: true });
      await assertRejects(
        () => runner.run([{ role: "user", content: "malformed", toolCalls: [] }], []),
        (err) => err instanceof mod.types.ModelProviderError && err.code === "MALFORMED_TOOL_CALL"
      );

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "model::tests::rejects_malformed_tool_arguments"],
      });
      assertEqual(cargoRes.code, 0, `Cargo rejects_malformed_tool_arguments failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T2-04",
    tier: 2,
    feature: "F10",
    title: "Context overflow (400 context length exceeded) is classified non-retryable CONTEXT_OVERFLOW and triggers AgentEngine compaction once",
    tags: ["f10", "overflow", "compaction", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue({ contextOverflow: true }, { content: "Recovered after single compaction." });

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      const approvals = new mod.approval.ApprovalManager((req) => approvals.resolve(req.id, "APPROVE_ONCE"));
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`, { retryOnce: false })
      );
      const engine = new mod.engine.AgentEngine("Trigger context overflow", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertEqual(srv.getRequests().length, 2);

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "model::tests::classifies_provider_errors"],
      });
      assertEqual(cargoRes.code, 0, `Cargo classifies_provider_errors failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T2-05",
    tier: 2,
    feature: "F10",
    title: "strictCloud rejects local-only fields (top_k, repetition_penalty) with HTTP 400 while openai-compatible omits them",
    tags: ["f10", "strict-cloud", "payload", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const srv = await startMockLlmServer({ mode: "agentic", strictCloud: true });
      ctx.registerCleanup(() => srv.close());

      // Confirm strictCloud rejects raw local-only fields
      const badRes = await fetch(`${srv.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o-mock",
          messages: [{ role: "user", content: "hi" }],
          top_k: 20,
          repetition_penalty: 1.05,
        }),
      });
      assertEqual(badRes.status, 400);
      const badJson = await badRes.json();
      assertEqual(badJson.error.code, "unsupported_parameter");

      // Check TS schema allows null topK/repetitionPenalty
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/models/types.ts");
      const cloudCfg = mod.providerSettingsSchema.parse({
        ...mod.DEFAULT_SETTINGS,
        provider: "openai-compatible",
        baseUrl: `${srv.url}/v1`,
        model: "gpt-4o-mock",
        topK: null,
        repetitionPenalty: null,
      });
      assertEqual(cloudCfg.topK, null);
      assertEqual(cloudCfg.repetitionPenalty, null);

      // Verify Rust model/mod.rs does NOT unconditionally serialize top_k / repetition_penalty for openai-compatible
      const modelRs = await readRepoText(ctx.repoRoot, "src-tauri/src/model/mod.rs");
      assertMatches(
        modelRs,
        /openai-compatible/,
        "Rust model/mod.rs must handle openai-compatible provider-safe payload serialization"
      );

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T2-06",
    tier: 2,
    feature: "F10",
    title: "Blank/whitespace API key clears stored credential and unknown profile_id rejects with Not found",
    tags: ["f10", "sqlite", "negative", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      const dbCommands = createSqliteDbCommands(db);

      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/storage/sqliteClient.ts");
      tauri.setCommands(dbCommands.commands);

      await mod.sqliteClient.saveProviderProfile({
        id: "p1",
        name: "Profile 1",
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
      });
      await mod.sqliteClient.setProviderApiKey("p1", "sk-initial-key");
      assertEqual(await mod.sqliteClient.hasProviderApiKey("p1"), true);

      await mod.sqliteClient.setProviderApiKey("p1", "   ");
      assertEqual(await mod.sqliteClient.hasProviderApiKey("p1"), false);

      await assertRejects(
        () => mod.sqliteClient.setProviderApiKey("missing-profile", "sk-x"),
        /not found/i
      );

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "db::tests::provider_profile"],
      });
      assertEqual(cargoRes.code, 0, `db::tests::provider_profile failed:\n${cargoRes.stderr}`);
    },
  },

  // ==========================================================================
  // F11 — Agentic vs Non-Agentic Detection Edge Cases (5 Tier 2)
  // ==========================================================================
  {
    id: "F11-T2-01",
    tier: 2,
    feature: "F11",
    title: "Text-only fake tool syntax (<tool_call> or raw JSON in content) is never parsed as native tool call",
    tags: ["f11", "capabilities", "security", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "non-agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue({
        content: '<tool_call>{"name":"fs.read","arguments":{"path":"README.md"}}</tool_call>',
        toolCalls: [],
      });

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        provider: "src/models/provider.ts",
        turn: "src/agent/modelTurn.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const turnRes = await runner.run([{ role: "user", content: "test", toolCalls: [] }], []);
      assertEqual(turnRes.toolCalls.length, 0, "Text-only <tool_call> tags must NEVER become native toolCalls");
      assertIncludes(turnRes.message.content || "", "<tool_call>");

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "local_runtime::tests::capability_parser_accepts_only_native_tool_calls"],
      });
      assertEqual(cargoRes.code, 0, `Cargo capability parser test failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F11-T2-02",
    tier: 2,
    feature: "F11",
    title: "Switching from an agentic profile to a non-agentic profile clears stale supportsTools and sends zero tools",
    tags: ["f11", "capabilities", "switch", "r3"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      let probeMode = "agentic";
      tauri.setCommand("model_probe_capabilities", () =>
        probeMode === "agentic"
          ? {
              supportsChat: true,
              supportsStreaming: true,
              supportsTools: true,
              toolChoiceMode: "required",
              supportsVision: false,
              supportsReasoning: false,
              agenticMode: "agentic",
              detectedVia: "openai-probe",
              details: "Agentic",
            }
          : {
              supportsChat: true,
              supportsStreaming: true,
              supportsTools: false,
              toolChoiceMode: "none",
              supportsVision: false,
              supportsReasoning: false,
              agenticMode: "non-agentic",
              detectedVia: "openai-probe",
              details: "Non-agentic",
            }
      );

      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings(
        makeAgentSettings(`${srv.url}/v1`, { model: "agentic-m" })
      );
      await mod.modelStore.useModelStore.getState().testCapabilities();
      assertEqual(mod.modelStore.useModelStore.getState().settings.capabilities.supportsTools, true);

      // Switch to non-agentic model/profile
      probeMode = "non-agentic";
      srv.setMode("non-agentic");
      await mod.modelStore.useModelStore.getState().saveSettings(
        makeAgentSettings(`${srv.url}/v1`, {
          model: "non-agentic-m",
          capabilities: { ...mod.types.DEFAULT_SETTINGS.capabilities },
        })
      );
      await mod.modelStore.useModelStore.getState().testCapabilities();

      const caps = mod.modelStore.useModelStore.getState().settings.capabilities;
      assertEqual(caps.supportsTools, false);
      assertEqual(caps.agenticMode, "non-agentic");

      await mod.modelStore.useModelStore.getState().send("Hello after switch");
      await assertEventually(() => srv.getRequests().length > 0, { timeoutMs: 3000 });
      const lastReq = srv.getRequests().at(-1);
      assertEqual(lastReq.hasTools, false, "Must send zero tools after switching to non-agentic profile");
    },
  },
  {
    id: "F11-T2-03",
    tier: 2,
    feature: "F11",
    title: "Non-agentic strict-cloud (strictCloud: true, requireApiKey) probes & chats cleanly with Bearer auth and zero 400",
    tags: ["f11", "strict-cloud", "non-agentic", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      const dbCommands = createSqliteDbCommands(db);
      const srv = await startMockLlmServer({
        mode: "non-agentic",
        strictCloud: true,
        requireApiKey: "sk-nonagentic-cloud-99",
      });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
        sqliteClient: "src/storage/sqliteClient.ts",
      });
      tauri.setCommands(dbCommands.commands);
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri, dbCommands });
      tauri.setCommand("model_probe_capabilities", () => ({
        supportsChat: true,
        supportsStreaming: true,
        supportsTools: false,
        toolChoiceMode: "none",
        supportsVision: false,
        supportsReasoning: false,
        agenticMode: "non-agentic",
        detectedVia: "openai-probe",
        details: "Cloud non-agentic",
      }));

      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings(
        {
          ...mod.types.DEFAULT_SETTINGS,
          provider: "openai-compatible",
          baseUrl: `${srv.url}/v1`,
          model: "cloud-text-only",
          topK: null,
          repetitionPenalty: null,
        },
        "sk-nonagentic-cloud-99"
      );
      await mod.modelStore.useModelStore.getState().testCapabilities();
      await mod.modelStore.useModelStore.getState().send("Explain gravity");

      await assertEventually(() => srv.getRequests().some((r) => r.path.endsWith("/chat/completions")), { timeoutMs: 3000 });
      const chatReqs = srv.getRequests().filter((r) => r.path.endsWith("/chat/completions"));
      assert(chatReqs.length >= 1);
      assertEqual(chatReqs[0].authPresent, true);
      assertEqual(chatReqs[0].hasTools, false);
      assertDeepEqual(chatReqs[0].forbiddenFieldsDetected, []);

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F11-T2-04",
    tier: 2,
    feature: "F11",
    title: "Capability probe on unreachable TCP port, 401 bad key, or 404 missing model surfaces structured error and never marks agentic",
    tags: ["f11", "capabilities", "negative", "r3"],
    async fn(ctx) {
      const closedPort = await getFreePort();
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
      });

      for (const errPayload of [
        { code: "CONNECTION_FAILED", message: `Connection refused on ${closedPort}`, status: null, retryable: true },
        { code: "HTTP_ERROR", message: "Unauthorized", status: 401, retryable: false },
        { code: "MODEL_UNAVAILABLE", message: "Model not found", status: 404, retryable: false },
      ]) {
        tauri.setCommand("model_probe_capabilities", () => {
          throw errPayload;
        });

        await mod.modelStore.useModelStore.getState().initialize();
        await mod.modelStore.useModelStore.getState().saveSettings(
          makeAgentSettings(`http://127.0.0.1:${closedPort}/v1`, {
            provider: "openai-compatible",
            topK: null,
            repetitionPenalty: null,
          })
        );
        await mod.modelStore.useModelStore.getState().testCapabilities();

        const state = mod.modelStore.useModelStore.getState();
        assert(tauri.getInvocations("model_probe_capabilities").length >= 1, "Must invoke model_probe_capabilities");
        assertEqual(state.settings.capabilities.supportsTools, false);
        assert(state.settings.capabilities.agenticMode !== "agentic");
        assertIncludes(state.error || "", errPayload.message);
      }
    },
  },
  {
    id: "F11-T2-05",
    tier: 2,
    feature: "F11",
    title: "UI exposes capability probing for non-local providers (ollama, openai-compatible) and renders non-agentic status without page errors",
    tags: ["f11", "ui", "cdp", "non-agentic", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());

      const initScript = createTauriBrowserInitScript({
        seedLocalStorage: {},
        commands: {
          db_list_provider_profiles: () => [],
          model_probe_capabilities: () => ({
            supportsChat: true,
            supportsStreaming: true,
            supportsTools: false,
            toolChoiceMode: "none",
            supportsVision: false,
            supportsReasoning: false,
            agenticMode: "non-agentic",
            detectedVia: "openai-probe",
            details: "Tools unavailable",
          }),
          local_runtime_status: () => ({
            state: "STOPPED",
            logs: [],
            capabilities: { chat: false, streaming: false, toolCalling: false, toolChoiceRequired: false, agentMode: false },
          }),
          local_runtime_hardware_profile: () => ({
            os: "linux",
            architecture: "x86_64",
            cpuThreads: 8,
            availableBackends: ["cpu"],
            recommendedBackend: "cpu",
          }),
          local_runtime_discovery: () => ({
            source: "Bundled",
            bundledBackends: ["cpu"],
            availableBackends: ["cpu"],
            recommendedBackend: "cpu",
            health: "ok",
            warnings: [],
          }),
        },
      });

      const browser = await launchBrowserSession({ url: vite.url, initScript });
      ctx.registerCleanup(() => browser.close());

      await browser.waitForSelector('section[aria-label="AI Runtime settings"], button[aria-label*="settings" i]');
      const isOpen = await browser.evaluate(
        () => Boolean(document.querySelector('section[aria-label="AI Runtime settings"]'))
      );
      if (!isOpen) {
        await browser.click('button[aria-label*="settings" i]');
        await browser.waitForSelector('section[aria-label="AI Runtime settings"]');
      }

      // Select ollama (non-local provider)
      await browser.evaluate(() => {
        const selects = [...document.querySelectorAll('section[aria-label="AI Runtime settings"] select')];
        const providerSelect = selects.find((s) => [...s.options].some((o) => o.value === "ollama"));
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
        setter.call(providerSelect, "ollama");
        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });

      await assertEventually(async () => {
        return await browser.evaluate(() => {
          const dlg = document.querySelector('section[aria-label="AI Runtime settings"]');
          if (!dlg) return false;
          const btn = [...dlg.querySelectorAll("button")].find((b) =>
            /test capabilities|probe capabilities/i.test(b.textContent || "")
          );
          return Boolean(btn && !btn.disabled);
        });
      }, { message: "Test Capabilities button must be visible and enabled for non-local providers like ollama" });

      await browser.evaluate(() => {
        const dlg = document.querySelector('section[aria-label="AI Runtime settings"]');
        const btn = [...dlg.querySelectorAll("button")].find((b) =>
          /test capabilities|probe capabilities/i.test(b.textContent || "")
        );
        btn?.click();
      });

      await assertEventually(async () => {
        const invs = await browser.evaluate(() => window.__GF_E2E_TAURI__.getInvocations());
        return invs.some((i) => i.cmd === "model_probe_capabilities");
      }, { message: "Clicking capability test for ollama must invoke model_probe_capabilities" });

      const text = await browser.evaluate(
        () => document.querySelector('section[aria-label="AI Runtime settings"]')?.textContent || ""
      );
      assertMatches(text, /non-agentic|unavailable|fail/i);
      assertEqual(browser.getPageErrors().length, 0);
    },
  },

  // ==========================================================================
  // F12 — Fast Cross-Platform Voice Pipeline Edge Cases (6 Tier 2)
  // ==========================================================================
  {
    id: "F12-T2-01",
    tier: 2,
    feature: "F12",
    title: "Audio DSP & speech-rate synthesis boundaries (cargo test voice + espeak-ng 0.5x/2.0x bounds)",
    tags: ["f12", "voice", "dsp", "bva", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "voice"] });
      assertEqual(cargoRes.code, 0, `cargo test voice failed:\n${cargoRes.stderr}`);

      const phrase = "Testing monotonic speech rate scaling across bounds.";
      const slowWav = await generateSpeechWav({ text: phrase, speed: 100 });
      const fastWav = await generateSpeechWav({ text: phrase, speed: 320 });

      const slowPcm = extractPcm16MonoSamples(slowWav.buffer);
      const fastPcm = extractPcm16MonoSamples(fastWav.buffer);
      assert(
        slowPcm.durationMs > fastPcm.durationMs,
        `Expected slow duration (${slowPcm.durationMs}ms) > fast duration (${fastPcm.durationMs}ms)`
      );
    },
  },
  {
    id: "F12-T2-02",
    tier: 2,
    feature: "F12",
    title: "Cross-platform Windows 10/11 & Linux audio portability guard",
    tags: ["f12", "voice", "cross-platform", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const cargoToml = await readRepoText(ctx.repoRoot, "src-tauri/Cargo.toml");
      const depSection = cargoToml.split(/\[target\./)[0];
      assertMatches(depSection, /^cpal\s*=/m, "cpal must be in unconditional [dependencies]");

      const checkRes = await runCargoCheck({ repoRoot: ctx.repoRoot });
      assertEqual(checkRes.code, 0, `cargo check failed:\n${checkRes.stderr}`);

      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assertMatches(combined, /cpal::|use\s+cpal/, "Voice pipeline must use cpal rather than Linux-only CLI audio");
      assertMatches(
        combined,
        /cfg\s*\(\s*target_os\s*=\s*"windows"\s*\)|cfg\s*\(\s*target_os\s*=\s*"linux"\s*\)|cpal::default_host/,
        "Platform-specific audio/system calls must be portable via cpal or target_os cfg gating"
      );
    },
  },
  {
    id: "F12-T2-03",
    tier: 2,
    feature: "F12",
    title: "Invalid STT/TTS configuration & error propagation boundaries",
    tags: ["f12", "voice", "error", "negative", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "voice"] });
      assertEqual(cargoRes.code, 0, `cargo test voice failed:\n${cargoRes.stderr}`);

      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });

      const errorCodes = ["INVALID_CONFIG", "STT_MODEL_MISSING", "TTS_MODEL_MISSING", "DEVICE_DISCONNECTED"];
      for (const code of errorCodes) {
        tauri.setCommand("voice_enable", () => {
          throw { code, message: `Simulated ${code}` };
        });
        await mod.useVoiceStore.getState().initialize();
        await mod.useVoiceStore.getState().enable();
        const st = mod.useVoiceStore.getState();
        assertEqual(st.status.phase, "FAILED");
        assertEqual(st.status.error?.code, code);
        assertEqual(st.busy, false);
      }
    },
  },
  {
    id: "F12-T2-04",
    tier: 2,
    feature: "F12",
    title: "Privacy-first startup restore & malformed localStorage resilience",
    tags: ["f12", "voice", "privacy", "resilience", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, storage } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        initialStorage: { "gravityforge.voice.v1": JSON.stringify({ enabled: true, inputDevice: "mic-1" }) },
        commands: createVoiceNodeMocks(),
      });

      const restored = mod.loadVoiceSettings(storage);
      assertEqual(restored.enabled, false, "Voice enabled must always restore to false for privacy");
      assertEqual(restored.inputDevice, "mic-1");

      storage.setItem("gravityforge.voice.v1", "{bad-json");
      const fallback = mod.loadVoiceSettings(storage);
      assertEqual(fallback.enabled, false);

      // Vite + CDP check
      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({
          seedLocalStorage: {
            "gravityforge.first-run.v1": "complete",
            "gravityforge.voice.v1": "{",
          },
          commands: createVoiceBrowserCommands(),
        }),
      });
      ctx.registerCleanup(() => browser.close());

      await browser.waitForSelector('section[aria-label="Voice Mode"], [aria-label*="voice" i]');
      const invs = await browser.evaluate(() => window.__GF_E2E_TAURI__.getInvocations());
      assert(
        !invs.some((i) => i.cmd === "voice_enable"),
        "App must never auto-invoke voice_enable on startup"
      );
      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F12-T2-05",
    tier: 2,
    feature: "F12",
    title: "Streaming TTS interruption mid-utterance cancels remaining chunks cleanly",
    tags: ["f12", "voice", "tts", "interrupt", "r5"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(
        ctx,
        sb,
        {
          voiceStore: "src/voice/voiceStore.ts",
          modelStore: "src/models/modelStore.ts",
          agentStore: "src/agent/agentStore.ts",
        },
        {
          initialStorage: { "gravityforge.models.v1": JSON.stringify(STREAMING_MODEL_SEED) },
          commands: {
            ...createVoiceNodeMocks(),
            model_stream_chat: () => "req-tts-cancel-1",
          },
        }
      );

      mod.agentStore.useAgentStore.getState().setMode("ASK");
      await mod.modelStore.useModelStore.getState().initialize();
      mod.modelStore.useModelStore.setState({ settings: STREAMING_MODEL_SEED });
      await mod.voiceStore.useVoiceStore.getState().initialize();
      await mod.voiceStore.useVoiceStore.getState().enable();

      await mod.voiceStore.useVoiceStore.getState().beginPushToTalk();
      const endPromise = mod.voiceStore.useVoiceStore.getState().endPushToTalk();

      await assertEventually(() => tauri.getInvocations("model_stream_chat").length >= 1, {
        message: "Expected model_stream_chat invocation",
      });

      tauri.emit("model-stream-delta", {
        requestId: "req-tts-cancel-1",
        content: "First streamed sentence. ",
      });
      await assertEventually(() => tauri.getInvocations("voice_speak_stream_chunk").length >= 1, {
        message: "Expected first streaming TTS chunk before interrupt",
      });

      await mod.voiceStore.useVoiceStore.getState().interruptSpeech();
      const countAtInterrupt = tauri.getInvocations("voice_speak_stream_chunk").length;

      tauri.emit("model-stream-delta", {
        requestId: "req-tts-cancel-1",
        content: "Second sentence after interrupt. ",
      });
      tauri.emit("model-stream-complete", {
        requestId: "req-tts-cancel-1",
        content: "First streamed sentence. Second sentence after interrupt. ",
        toolCalls: [],
      });
      await endPromise;

      const countAfterComplete = tauri.getInvocations("voice_speak_stream_chunk").length;
      assertEqual(
        countAfterComplete,
        countAtInterrupt,
        "No additional voice_speak_stream_chunk calls should occur after interruptSpeech()"
      );
      assertEqual(mod.voiceStore.useVoiceStore.getState().status.playbackActive, false);
      assertEqual(mod.voiceStore.useVoiceStore.getState().status.error, null);
    },
  },
  {
    id: "F12-T2-06",
    tier: 2,
    feature: "F12",
    title: "Monitor/unavailable device filtering & voice_benchmark empty/whitespace prompt boundary",
    tags: ["f12", "voice", "devices", "benchmark", "r5"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const baseDevices = createMockAudioDevices();
      const customDevices = [
        {
          ...baseDevices[0],
          id: "monitor-default",
          name: "Monitor Loopback",
          category: "Monitor",
          isDefault: true,
          available: true,
        },
        {
          ...baseDevices[0],
          id: "unavail-mic",
          name: "Unplugged Mic",
          category: "Microphone",
          isDefault: false,
          available: false,
        },
        {
          ...baseDevices[0],
          id: "real-mic-1",
          name: "Real USB Mic",
          category: "Microphone",
          isDefault: false,
          available: true,
        },
        baseDevices[1],
      ];

      const { mod } = await bundleTsModules(
        ctx,
        sb,
        {
          voiceStore: "src/voice/voiceStore.ts",
          voiceApi: "src/voice/voiceApi.ts",
        },
        {
          commands: createVoiceNodeMocks({
            voice_devices: () => customDevices,
          }),
        }
      );

      await mod.voiceStore.useVoiceStore.getState().initialize();
      assertEqual(mod.voiceStore.useVoiceStore.getState().settings.inputDevice, "real-mic-1");

      assertEqual(typeof mod.voiceApi.voiceApi.benchmark, "function");
      const emptyBench = await mod.voiceApi.voiceApi.benchmark("   ");
      assertEqual(emptyBench.implemented, true);
      assert(emptyBench.promptText.trim().length > 0, "Whitespace prompt must fall back to default benchmark prompt");
    },
  },

  // ==========================================================================
  // F13 — Live Voice Audio Telemetry Edge Cases (5 Tier 2)
  // ==========================================================================
  {
    id: "F13-T2-01",
    tier: 2,
    feature: "F13",
    title: "High-rate 50 Hz telemetry cadence handling & backend decoupling from 5 Hz self-test loop",
    tags: ["f13", "telemetry", "cadence", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assertIncludes(combined, "voice-audio-level", "Rust voice must define voice-audio-level telemetry");

      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      assert(tauri.getListenerCount("voice-audio-level") >= 1);

      let lastTs = 0;
      for (let i = 0; i < 25; i += 1) {
        const ts = 5000 + i * 20;
        tauri.emit("voice-audio-level", {
          source: "tts",
          rms: 0.1 + (i % 5) * 0.1,
          peak: 0.3 + (i % 5) * 0.1,
          bands: [0.2, 0.4, 0.6, 0.3],
          phase: "SPEAKING",
          timestampMs: ts,
        });
        lastTs = ts;
      }

      const telemetry = extractTtsTelemetry(mod.useVoiceStore.getState());
      assert(telemetry, "Store must retain live telemetry state");
      if (typeof telemetry.timestampMs === "number") {
        assertEqual(telemetry.timestampMs, lastTs, "50 Hz frames must not be dropped/throttled");
      }
    },
  },
  {
    id: "F13-T2-02",
    tier: 2,
    feature: "F13",
    title: "Telemetry silence decay / return to idle after SPEAKING / LISTENING ends",
    tags: ["f13", "telemetry", "decay", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      assert(tauri.getListenerCount("voice-audio-level") >= 1);

      tauri.emit("voice-audio-level", {
        source: "tts",
        rms: 0.6,
        peak: 0.9,
        bands: [0.9, 0.8, 0.7, 0.6],
        phase: "SPEAKING",
        timestampMs: 2000,
      });
      const active = extractTtsTelemetry(mod.useVoiceStore.getState());
      assert(active && active.peak >= 0.8);

      tauri.emit("voice-audio-level", {
        source: "tts",
        rms: 0,
        peak: 0,
        bands: [0, 0, 0, 0],
        phase: "IDLE",
        timestampMs: 2050,
      });
      const decayed = extractTtsTelemetry(mod.useVoiceStore.getState());
      assertEqual(decayed.rms, 0);
      assertEqual(decayed.peak, 0);
    },
  },
  {
    id: "F13-T2-03",
    tier: 2,
    feature: "F13",
    title: "Sustained 60 Hz burst (60 events in 1s) stability in Vite + CDP",
    tags: ["f13", "telemetry", "stress", "cdp", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({ commands: createVoiceBrowserCommands() }),
      });
      ctx.registerCleanup(() => browser.close());

      await assertEventually(async () => {
        return (await browser.evaluate(() => window.__GF_E2E_TAURI__.getListenerCount("voice-audio-level"))) >= 1;
      }, { message: "App must register voice-audio-level listener before 60 Hz burst" });

      await browser.evaluate(async () => {
        for (let i = 0; i < 60; i += 1) {
          window.__GF_E2E_TAURI__.emit("voice-audio-level", {
            source: "tts",
            rms: 0.35,
            peak: 0.75,
            bands: [0.2, 0.5, 0.7, 0.4, 0.3, 0.2, 0.1, 0.1],
            phase: "SPEAKING",
            timestampMs: Date.now() + i * 16,
          });
          await new Promise((r) => setTimeout(r, 16));
        }
      });

      const responsive = await browser.evaluate(() => document.readyState);
      assertEqual(responsive, "complete");
      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F13-T2-04",
    tier: 2,
    feature: "F13",
    title: "Malformed / out-of-range telemetry payload resilience (NaN, negative RMS, peak > 1, empty bands)",
    tags: ["f13", "telemetry", "resilience", "negative", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      assert(tauri.getListenerCount("voice-audio-level") >= 1);

      tauri.emit("voice-audio-level", {
        source: "tts",
        rms: -1,
        peak: 5.0,
        bands: [],
        phase: "SPEAKING",
        timestampMs: 0,
      });
      const clampedTts = extractTtsTelemetry(mod.useVoiceStore.getState());
      assert(clampedTts && Number.isFinite(clampedTts.rms) && clampedTts.rms >= 0 && clampedTts.rms <= 1);
      assert(Number.isFinite(clampedTts.peak) && clampedTts.peak >= 0 && clampedTts.peak <= 1);

      tauri.emit("voice-audio-level", {
        source: "mic",
        rms: Number.NaN,
        peak: Number.NaN,
        bands: [Number.NaN],
        phase: "LISTENING",
        timestampMs: -1,
      });
      const clampedMic = extractMicTelemetry(mod.useVoiceStore.getState());
      assert(clampedMic && Number.isFinite(clampedMic.rms) && Number.isFinite(clampedMic.peak));

      tauri.emit("voice-audio-level", {});
      assertEqual(mod.useVoiceStore.getState().status.error, null);
    },
  },
  {
    id: "F13-T2-05",
    tier: 2,
    feature: "F13",
    title: "Source isolation between mic and tts telemetry events",
    tags: ["f13", "telemetry", "isolation", "r4", "r5"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      assert(tauri.getListenerCount("voice-audio-level") >= 1);

      // Emit TTS telemetry while mic is OFF
      tauri.emit("voice-audio-level", {
        source: "tts",
        phase: "SPEAKING",
        rms: 0.5,
        peak: 0.8,
        bands: [0.5, 0.8],
        timestampMs: 100,
      });
      assertEqual(mod.useVoiceStore.getState().status.microphoneActive, false);
      assertEqual(mod.useVoiceStore.getState().inputLevel.rms, 0);

      // Emit mic telemetry while TTS is idle
      tauri.emit("voice-audio-level", {
        source: "mic",
        phase: "LISTENING",
        rms: 0.4,
        peak: 0.7,
        bands: [0.4, 0.7],
        timestampMs: 120,
      });
      assertEqual(mod.useVoiceStore.getState().status.playbackActive, false);
      const micData = extractMicTelemetry(mod.useVoiceStore.getState());
      assert(micData && micData.rms >= 0.35);
    },
  },
]);
