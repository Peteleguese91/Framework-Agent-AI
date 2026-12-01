import path from "node:path";
import {
  defineSuite,
  assert,
  assertEqual,
  assertDeepEqual,
  assertIncludes,
  assertMatches,
  assertEventually,
} from "../../fixtures/test-contracts.mjs";
import { startMockLlmServer } from "../../fixtures/mock-llm-server.mjs";
import {
  startViteServer,
  launchBrowserSession,
  createTauriBrowserInitScript,
  runCargoCheck,
  runCargoTest,
  detectAudioTools,
  generateSpeechWav,
} from "../../fixtures/workspace-sandbox.mjs";
import {
  bundleTsModule,
  bundleTsModules,
  bundleAndServeReactComponent,
} from "../../helpers/r2_r3_r5/ts-sandbox.mjs";
import {
  TINY_PNG_DATA_URL,
  createSqliteDbCommands,
  createMockLlmTauriBridge,
} from "../../helpers/r2_r3_r5/llm-bridge.mjs";
import {
  getCargoPlatformMetadata,
  collectRustFiles,
  readRepoText,
  pathExists,
} from "../../helpers/r2_r3_r5/cargo-contract.mjs";
import {
  STREAMING_MODEL_SEED,
  createVoiceBrowserCommands,
  createVoiceNodeMocks,
  collectVoiceRustSources,
  extractPcm16MonoSamples,
  computePcmFrameTelemetry,
} from "../../helpers/r2_r3_r5/voice-harness.mjs";

function makeWorkspace(sb) {
  return {
    name: "e2e-workspace",
    root: sb.root,
    projectInfo: { languages: ["typescript"], frameworks: ["react"], packageManager: "npm", files: 3 },
    projectMap: ["README.md", "src/index.ts"],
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
  // F8 — Multimodal ChatMessage & Screenshot (5 Tier 1)
  // ==========================================================================
  {
    id: "F8-T1-01",
    tier: 1,
    feature: "F8",
    title: "chatMessageSchema accepts string, null, and ChatContentPart[] (text + image_url with detail)",
    tags: ["f8", "multimodal", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/models/types.ts");
      const { chatMessageSchema } = mod;

      const textMsg = chatMessageSchema.parse({ role: "user", content: "Hello world" });
      assertEqual(textMsg.content, "Hello world");

      const nullMsg = chatMessageSchema.parse({
        role: "assistant",
        content: null,
        toolCalls: [{ id: "tc1", type: "function", function: { name: "fs.list", arguments: { path: "." } } }],
      });
      assertEqual(nullMsg.content, null);

      const multiParts = [
        { type: "text", text: "Analyze this screenshot" },
        { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "high" } },
      ];
      const mmMsg = chatMessageSchema.parse({ role: "user", content: multiParts });
      assert(Array.isArray(mmMsg.content), "Multimodal content must parse as an array");
      assertEqual(mmMsg.content.length, 2);
      assertDeepEqual(mmMsg.content, multiParts);
    },
  },
  {
    id: "F8-T1-02",
    tier: 1,
    feature: "F8",
    title: "modelApi.chat & modelApi.streamChat preserve multimodal ChatContentPart[] in IPC payloads",
    tags: ["f8", "multimodal", "ipc", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelApi: "src/models/modelApi.ts",
      });

      tauri.setCommands({
        model_chat: () => ({ message: { role: "assistant", content: "Seen image", toolCalls: [] } }),
        model_stream_chat: () => "req-mm-1",
      });

      const settings = mod.types.DEFAULT_SETTINGS;
      const parts = [
        { type: "text", text: "What is on screen?" },
        { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "auto" } },
      ];
      const options = {
        messages: [{ role: "user", content: parts, toolCalls: [] }],
        tools: [],
      };

      const chatRes = await mod.modelApi.modelApi.chat(settings, options);
      assertEqual(chatRes.message.content, "Seen image");
      const streamId = await mod.modelApi.modelApi.streamChat(settings, options);
      assertEqual(streamId, "req-mm-1");

      const chatInv = tauri.getInvocations("model_chat").at(-1);
      const streamInv = tauri.getInvocations("model_stream_chat").at(-1);
      assertDeepEqual(chatInv.args.request.messages[0].content, parts);
      assertDeepEqual(streamInv.args.request.messages[0].content, parts);
    },
  },
  {
    id: "F8-T1-03",
    tier: 1,
    feature: "F8",
    title: "AgentEngine attaches computer.screenshot (modelVisible: true, base64DataUrl) as image_url to LLM",
    tags: ["f8", "multimodal", "agent", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue(
        {
          toolCalls: [
            {
              id: "call_shot_1",
              type: "function",
              function: { name: "computer.screenshot", arguments: { operation: "screenshot" } },
            },
          ],
        },
        { content: "Screenshot verified successfully." }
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
        path: sb.resolve("shot.png"),
        uri: `file://${sb.resolve("shot.png")}`,
        format: "png",
        width: 1280,
        height: 720,
        mimeType: "image/png",
        base64DataUrl: TINY_PNG_DATA_URL,
        modelVisible: true,
        verification: "portal-screenshot",
      }));

      const settings = makeAgentSettings(`${srv.url}/v1`);
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        settings
      );
      const approvals = new mod.approval.ApprovalManager((req) => {
        approvals.resolve(req.id, "APPROVE_ONCE");
      });
      const engine = new mod.engine.AgentEngine("Take a screenshot and describe it", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      const reqs = srv.getRequests();
      assert(reqs.length >= 2, `Expected >=2 LLM turns, got ${reqs.length}`);
      const secondReq = reqs[1];
      assertEqual(secondReq.hasImages, true, "Second LLM turn must include image_url from screenshot");
      assertIncludes(secondReq.imageUrls, TINY_PNG_DATA_URL);
    },
  },
  {
    id: "F8-T1-04",
    tier: 1,
    feature: "F8",
    title: "ContextBuilder.compact handles multimodal ChatMessage parts & oversized base64DataUrl cleanly",
    tags: ["f8", "multimodal", "compaction", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/agent/contextBuilder.ts");
      const builder = new mod.ContextBuilder();

      const hugeDataUrl = `data:image/png;base64,${"A".repeat(130_000)}`;
      const messages = [
        { role: "system", content: "Primary system prompt", toolCalls: [] },
        { role: "system", content: "Workspace context summary", toolCalls: [] },
        { role: "user", content: "Inspect the screen repeatedly", toolCalls: [] },
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "c1", type: "function", function: { name: "computer.screenshot", arguments: {} } }],
        },
        { role: "tool", toolCallId: "c1", name: "computer.screenshot", content: "{\"ok\":true}", toolCalls: [] },
        {
          role: "user",
          content: [
            { type: "text", text: "Older oversized screenshot" },
            { type: "image_url", image_url: { url: hugeDataUrl, detail: "high" } },
          ],
          toolCalls: [],
        },
        {
          role: "assistant",
          content: "Noted the older screen.",
          toolCalls: [],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Latest small screenshot" },
            { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } },
          ],
          toolCalls: [],
        },
      ];

      const rawBytes = JSON.stringify(messages).length;
      assert(rawBytes > 130_000);

      const compacted = builder.compact(messages);
      assert(Array.isArray(compacted) && compacted.length >= 3);

      const compactedBytes = JSON.stringify(compacted).length;
      assert(
        compactedBytes < 60_000,
        `Expected multimodal compaction to shrink >130KB history under 60KB, got ${compactedBytes} bytes`
      );

      const systemContents = compacted
        .filter((m) => m.role === "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      assertEqual(
        new Set(systemContents).size,
        systemContents.length,
        "Compaction must not produce duplicate system messages"
      );

      for (const msg of compacted) {
        const valid =
          msg.content === null ||
          typeof msg.content === "string" ||
          (Array.isArray(msg.content) &&
            msg.content.every(
              (p) =>
                (p.type === "text" && typeof p.text === "string") ||
                (p.type === "image_url" && typeof p.image_url?.url === "string")
            ));
        assert(valid, `Invalid compacted message content shape: ${JSON.stringify(msg)}`);
      }
    },
  },
  {
    id: "F8-T1-05",
    tier: 1,
    feature: "F8",
    title: "Rust model/computer Cargo suite, image (png/jpeg/webp) graph & multimodal IPC contract",
    tags: ["f8", "rust", "cargo", "r2"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const checkRes = await runCargoCheck({ repoRoot: ctx.repoRoot });
      assertEqual(checkRes.code, 0, `cargo check failed:\n${checkRes.stderr}`);

      const modelTestRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "model"],
      });
      assertEqual(modelTestRes.code, 0, `cargo test model failed:\n${modelTestRes.stderr}\n${modelTestRes.stdout}`);

      const compTestRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "computer"],
      });
      assertEqual(compTestRes.code, 0, `cargo test computer failed:\n${compTestRes.stderr}\n${compTestRes.stdout}`);

      const meta = await getCargoPlatformMetadata(ctx.repoRoot, "x86_64-unknown-linux-gnu");
      const imagePkg = meta.packageMap.get("image");
      assert(imagePkg, "Crate 'image' must be present in Cargo metadata");
      const imageNode = meta.metadata.resolve.nodes.find((n) => n.id === imagePkg.id);
      const enabledFeatures = new Set(imageNode?.features ?? []);
      for (const fmt of ["png", "jpeg", "webp"]) {
        assert(enabledFeatures.has(fmt), `image crate must enable '${fmt}' feature`);
      }

      const modelSrc = await readRepoText(ctx.repoRoot, "src-tauri/src/model/mod.rs");
      assertMatches(
        modelSrc,
        /enum\s+MessageContent|ContentPart|image_url/,
        "Rust model/mod.rs must define multimodal MessageContent/ContentPart contract"
      );
      assert(
        !/pub\s+content:\s*Option<String>/.test(modelSrc),
        "ChatMessage.content in Rust must not remain Option<String>-only"
      );

      const compFiles = pathExists(ctx.repoRoot, "src-tauri/src/computer")
        ? await collectRustFiles(path.join(ctx.repoRoot, "src-tauri/src/computer"))
        : [path.join(ctx.repoRoot, "src-tauri/src/computer.rs")];
      const compCombined = (
        await Promise.all(compFiles.map((f) => readRepoText(ctx.repoRoot, path.relative(ctx.repoRoot, f))))
      ).join("\n");
      assertIncludes(compCombined, "base64DataUrl");
      assertMatches(compCombined, /"modelVisible"\s*:\s*true|modelVisible.*true/);
    },
  },

  // ==========================================================================
  // F9 — Cross-Platform Computer Control (5 Tier 1)
  // ==========================================================================
  {
    id: "F9-T1-01",
    tier: 1,
    feature: "F9",
    title: "Cargo Linux build, computer::tests, target-gated ashpd & Windows direct dependency graph",
    tags: ["f9", "cargo", "cross-platform", "r2"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const checkRes = await runCargoCheck({ repoRoot: ctx.repoRoot });
      assertEqual(checkRes.code, 0, `cargo check failed:\n${checkRes.stderr}`);

      const testRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "computer"],
      });
      assertEqual(testRes.code, 0, `cargo test computer failed:\n${testRes.stderr}`);

      const linuxMeta = await getCargoPlatformMetadata(ctx.repoRoot, "x86_64-unknown-linux-gnu");
      assert(linuxMeta.packageMap.has("ashpd"), "ashpd must be resolved on Linux");

      const winMeta = await getCargoPlatformMetadata(ctx.repoRoot, "x86_64-pc-windows-msvc");
      assert(!winMeta.packageMap.has("ashpd"), "ashpd must NOT appear in Windows dependency graph");
      const winDirectNames = winMeta.gravityforgeDirectDeps.map((d) => d.name);
      assert(
        winDirectNames.some((n) => n === "windows" || n === "windows-sys" || n === "winapi"),
        `gravityforge direct Windows dependencies must include a Win32 crate (found: ${winDirectNames.join(", ")})`
      );
    },
  },
  {
    id: "F9-T1-02",
    tier: 1,
    feature: "F9",
    title: "Cross-platform src-tauri/src/computer/{mod.rs,linux.rs,windows.rs} split with OS #[cfg] gating",
    tags: ["f9", "cross-platform", "r2"],
    async fn(ctx) {
      assert(pathExists(ctx.repoRoot, "src-tauri/src/computer/mod.rs"), "computer/mod.rs must exist");
      assert(pathExists(ctx.repoRoot, "src-tauri/src/computer/linux.rs"), "computer/linux.rs must exist");
      assert(pathExists(ctx.repoRoot, "src-tauri/src/computer/windows.rs"), "computer/windows.rs must exist");

      const modRs = await readRepoText(ctx.repoRoot, "src-tauri/src/computer/mod.rs");
      assertMatches(modRs, /cfg\s*\(\s*target_os\s*=\s*"linux"\s*\)/);
      assertMatches(modRs, /cfg\s*\(\s*target_os\s*=\s*"windows"\s*\)/);

      const linuxRs = await readRepoText(ctx.repoRoot, "src-tauri/src/computer/linux.rs");
      assertMatches(linuxRs, /x11|X11|xdotool|kwin|wayland/i);

      const winRs = await readRepoText(ctx.repoRoot, "src-tauri/src/computer/windows.rs");
      assertMatches(winRs, /SendInput|EnumWindows|GetForegroundWindow|win32/i);
    },
  },
  {
    id: "F9-T1-03",
    tier: 1,
    feature: "F9",
    title: "Complete 14-tool computer.* ToolRegistry & 6-command computerApi IPC contract",
    tags: ["f9", "tools", "ipc", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        registry: "src/agent/toolRegistry.ts",
        computerApi: "src/computer/computerApi.ts",
      });

      const reg = new mod.registry.ToolRegistry();
      const expectedTools = [
        ["computer.get_displays", {}, "SAFE"],
        ["computer.get_active_window", {}, "SAFE"],
        ["computer.list_windows", {}, "SAFE"],
        ["computer.screenshot", {}, "SAFE"],
        ["computer.open_app", { application: "kate", arguments: [] }, "MODERATE"],
        ["computer.focus_window", { window_id: "win-1" }, "MODERATE"],
        ["computer.move_mouse", { x: 100, y: 200 }, "MODERATE"],
        ["computer.click", { button: "left", x: 10, y: 20 }, "MODERATE"],
        ["computer.double_click", { button: "left", x: 10, y: 20 }, "MODERATE"],
        ["computer.scroll", { delta_x: 0, delta_y: 5 }, "MODERATE"],
        ["computer.type_text", { text: "hello" }, "MODERATE"],
        ["computer.key_press", { key: "Return" }, "MODERATE"],
        ["computer.hotkey", { keys: ["Ctrl", "c"] }, "MODERATE"],
        ["computer.close_window", { window_id: "win-1" }, "DANGEROUS"],
      ];

      for (const [name, args, risk] of expectedTools) {
        const checked = reg.validate(name, args);
        assertEqual(checked.risk, risk, `Unexpected risk for ${name}`);
      }

      tauri.setCommands({
        computer_status: () => ({
          enabled: false,
          backend: "x11",
          authorized: false,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: false,
        }),
        computer_enable: () => ({
          enabled: true,
          backend: "x11",
          authorized: true,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: false,
        }),
        computer_disable: () => null,
        computer_stop: () => null,
        computer_execute: () => ({ ok: true }),
        computer_audit_log: () => [],
      });

      const api = mod.computerApi.computerApi;
      await api.status();
      await api.enable();
      await api.execute({ operation: "get_displays" }, true);
      await api.auditLog();
      await api.stop();
      await api.disable();

      const cmds = tauri.getInvocations().map((i) => i.cmd);
      for (const expectedCmd of [
        "computer_status",
        "computer_enable",
        "computer_execute",
        "computer_audit_log",
        "computer_stop",
        "computer_disable",
      ]) {
        assertIncludes(cmds, expectedCmd);
      }
    },
  },
  {
    id: "F9-T1-04",
    tier: 1,
    feature: "F9",
    title: "ComputerControl & useComputerStore render and operate across Wayland, X11, and Windows 10/11 in Chrome CDP",
    tags: ["f9", "ui", "cdp", "cross-platform", "r2"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const compPath = path.join(ctx.repoRoot, "src/computer/ComputerControl.tsx");
      const storePath = path.join(ctx.repoRoot, "src/computer/computerStore.ts");

      const { url } = await bundleAndServeReactComponent(
        ctx,
        sb,
        `import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { ComputerControl } from ${JSON.stringify(compPath)};
import { useComputerStore } from ${JSON.stringify(storePath)};

function Harness() {
  useEffect(() => {
    void useComputerStore.getState().initialize();
  }, []);
  return <ComputerControl />;
}
createRoot(document.getElementById("root")!).render(<Harness />);
`
      );

      const initScript = createTauriBrowserInitScript({
        commands: {
          computer_status: () => {
            const s = (window.__gfComputerState = window.__gfComputerState || {
              enabled: false,
              backend: sessionStorage.getItem("gf.targetBackend") || window.__gfTargetBackend || "xdg-desktop-portal",
              authorized: false,
              displayCount: 2,
              windowControl: "supported",
              screenshotRequiresConsent: true,
            });
            return { ...s };
          },
          computer_enable: () => {
            const s = (window.__gfComputerState = window.__gfComputerState || {
              backend: sessionStorage.getItem("gf.targetBackend") || window.__gfTargetBackend || "xdg-desktop-portal",
              displayCount: 2,
              windowControl: "supported",
              screenshotRequiresConsent: false,
            });
            s.enabled = true;
            s.authorized = true;
            s.backend = sessionStorage.getItem("gf.targetBackend") || window.__gfTargetBackend || s.backend;
            return { ...s };
          },
          computer_disable: () => {
            const s = (window.__gfComputerState = window.__gfComputerState || {});
            s.enabled = false;
            s.authorized = false;
            return null;
          },
          computer_stop: () => {
            const s = (window.__gfComputerState = window.__gfComputerState || {});
            s.enabled = false;
            s.authorized = false;
            return null;
          },
        },
      });

      const browser = await launchBrowserSession({ url, initScript });
      ctx.registerCleanup(() => browser.close());

      for (const backend of ["xdg-desktop-portal", "x11", "win32"]) {
        await browser.evaluate((nextBackend) => {
          sessionStorage.setItem("gf.targetBackend", nextBackend);
          window.__gfTargetBackend = nextBackend;
          window.__gfComputerState = {
            enabled: false,
            backend: nextBackend,
            authorized: false,
            displayCount: 2,
            windowControl: "supported",
            screenshotRequiresConsent: nextBackend === "xdg-desktop-portal",
          };
        }, backend);

        await browser.goto(url);
        await browser.waitForSelector('section[aria-label="Computer Control"] button');
        await browser.click('section[aria-label="Computer Control"] button');

        await assertEventually(async () => {
          const text = await browser.evaluate(
            () => document.querySelector('section[aria-label="Computer Control"]')?.textContent || ""
          );
          return text.includes("2 display(s)") && text.includes(backend);
        }, { message: `ComputerControl did not enable for backend '${backend}'` });

        const rendered = await browser.evaluate(
          () => document.querySelector('section[aria-label="Computer Control"]')?.textContent || ""
        );
        if (backend === "x11" || backend === "win32") {
          assert(
            !/PORTAL AUTHORIZED/i.test(rendered),
            `Non-portal backend '${backend}' must not display 'PORTAL AUTHORIZED' (got: ${rendered})`
          );
        }

        await browser.click("button.danger-button");
        await assertEventually(async () => {
          const text = await browser.evaluate(
            () => document.querySelector('section[aria-label="Computer Control"]')?.textContent || ""
          );
          return text.includes("OFF");
        }, { message: `Stop button did not reset ComputerControl to OFF for '${backend}'` });
      }

      assertEqual(browser.getPageErrors().length, 0, "Unexpected browser page errors");
    },
  },
  {
    id: "F9-T1-05",
    tier: 1,
    feature: "F9",
    title: "Multi-step desktop automation loop (AgentEngine + mock-llm-server) with KWin & Windows HWND IDs",
    tags: ["f9", "agent", "desktop", "r2"],
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue(
        { toolCalls: [{ id: "t1", type: "function", function: { name: "computer.get_displays", arguments: {} } }] },
        { toolCalls: [{ id: "t2", type: "function", function: { name: "computer.list_windows", arguments: {} } }] },
        { toolCalls: [{ id: "t3", type: "function", function: { name: "computer.focus_window", arguments: { window_id: "kwin-0x1a0004" } } }] },
        { toolCalls: [{ id: "t4", type: "function", function: { name: "computer.move_mouse", arguments: { x: 420, y: 310 } } }] },
        { toolCalls: [{ id: "t5", type: "function", function: { name: "computer.click", arguments: { button: "left", x: 420, y: 310 } } }] },
        { toolCalls: [{ id: "t6", type: "function", function: { name: "computer.type_text", arguments: { text: "Hello desktop" } } }] },
        { toolCalls: [{ id: "t7", type: "function", function: { name: "computer.screenshot", arguments: {} } }] },
        { content: "Desktop automation verified across KWin and HWND handles." }
      );

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      const executedOps = [];
      tauri.setCommand("computer_execute", (args) => {
        const op = args?.request?.operation;
        executedOps.push(op);
        if (op === "get_displays") {
          return { backend: "x11", displays: [{ id: "DP-1", width: 1920, height: 1080 }] };
        }
        if (op === "list_windows") {
          return [
            { id: "kwin-0x1a0004", title: "Editor" },
            { id: "hwnd:0x00050A2C", title: "Terminal" },
          ];
        }
        if (op === "screenshot") {
          return {
            path: sb.resolve("loop.png"),
            uri: `file://${sb.resolve("loop.png")}`,
            format: "png",
            width: 1920,
            height: 1080,
            mimeType: "image/png",
            base64DataUrl: TINY_PNG_DATA_URL,
            modelVisible: true,
            verification: "x11-screenshot",
          };
        }
        return { ok: true, operation: op };
      });

      const approvals = new mod.approval.ApprovalManager((req) => {
        approvals.resolve(req.id, "APPROVE_ONCE");
      });
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const engine = new mod.engine.AgentEngine("Automate desktop window", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertDeepEqual(executedOps, [
        "get_displays",
        "list_windows",
        "focus_window",
        "move_mouse",
        "click",
        "type_text",
        "screenshot",
      ]);
    },
  },

  // ==========================================================================
  // F10 — Multi-Model Local & Cloud Support (6 Tier 1)
  // ==========================================================================
  {
    id: "F10-T1-01",
    tier: 1,
    feature: "F10",
    title: "ProviderRegistry & providerSettingsSchema expose all 4 providers and Rust DB/model Cargo suites pass",
    tags: ["f10", "models", "cargo", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        provider: "src/models/provider.ts",
      });

      const ids = mod.provider.providerRegistry.list().map((p) => p.id);
      for (const expected of ["gravityforge-local", "ollama", "lm-studio", "openai-compatible"]) {
        assertIncludes(ids, expected);
        const parsed = mod.types.providerSettingsSchema.parse({
          ...mod.types.DEFAULT_SETTINGS,
          provider: expected,
          baseUrl: expected === "openai-compatible" ? "https://api.openai.com/v1" : "http://127.0.0.1:11434/v1",
          topK: expected === "openai-compatible" ? null : 20,
          repetitionPenalty: expected === "openai-compatible" ? null : 1.05,
        });
        assertEqual(parsed.provider, expected);
      }

      const dbRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "db::tests::provider_profile"],
      });
      assertEqual(dbRes.code, 0, `db::tests::provider_profile failed:\n${dbRes.stderr}`);

      const modelRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "model::tests"],
      });
      assertEqual(modelRes.code, 0, `model::tests failed:\n${modelRes.stderr}`);
    },
  },
  {
    id: "F10-T1-02",
    tier: 1,
    feature: "F10",
    title: "Cloud openai-compatible authenticates via Bearer key & per-profile secret lookup, strips local params on strict cloud, and passes Rust model::tests",
    tags: ["f10", "cloud", "auth", "sqlite", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      const dbCommands = createSqliteDbCommands(db);
      const srv = await startMockLlmServer({
        mode: "agentic",
        strictCloud: true,
        requireApiKey: "sk-cloud-profile-secret",
      });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
        sqliteClient: "src/storage/sqliteClient.ts",
      });

      tauri.setCommands(dbCommands.commands);
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri, dbCommands });

      await mod.modelStore.useModelStore.getState().initialize();
      const cloudSettings = {
        ...mod.types.DEFAULT_SETTINGS,
        provider: "openai-compatible",
        baseUrl: `${srv.url}/v1`,
        model: "gpt-4o-mock",
        topK: null,
        repetitionPenalty: null,
      };
      await mod.modelStore.useModelStore.getState().saveSettings(cloudSettings, "sk-cloud-profile-secret");

      const profiles = await mod.sqliteClient.sqliteClient.listProviderProfiles();
      assert(
        profiles.some((p) => p.provider === "openai-compatible" && p.hasApiKey === true),
        "useModelStore.saveSettings must persist openai-compatible profile and API key in SQLite"
      );

      await mod.modelStore.useModelStore.getState().refreshModels();
      assertEqual(mod.modelStore.useModelStore.getState().connection, "connected");
      await mod.modelStore.useModelStore.getState().send("Hello strict cloud");

      const chatReqs = srv.getRequests().filter((r) => r.path.endsWith("/chat/completions"));
      assert(chatReqs.length >= 1, "Expected chat completion request to strict cloud server");
      assertEqual(chatReqs[0].authPresent, true);
      assertDeepEqual(chatReqs[0].forbiddenFieldsDetected, []);

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "model::tests"],
      });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T1-03",
    tier: 1,
    feature: "F10",
    title: "Local providers (gravityforge-local, ollama, lm-studio) support model discovery, health check, OpenAI SSE & Ollama NDJSON streaming",
    tags: ["f10", "ollama", "lm-studio", "streaming", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      // Verify Ollama native /api/tags and /api/chat NDJSON endpoints on mock server
      const tagsRes = await fetch(`${srv.url}/api/tags`);
      assertEqual(tagsRes.status, 200);
      const tagsJson = await tagsRes.json();
      assert(Array.isArray(tagsJson.models) && tagsJson.models.length > 0);

      const ndjsonRes = await fetch(`${srv.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "qwen3-8b-mock", stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assertEqual(ndjsonRes.status, 200);
      const ndjsonText = await ndjsonRes.text();
      assertIncludes(ndjsonText, '"done":true');

      // Verify Rust model/mod.rs supports Ollama native /api/chat NDJSON + passes model::tests
      const modelRs = await readRepoText(ctx.repoRoot, "src-tauri/src/model/mod.rs");
      assertIncludes(modelRs, "/api/chat", "Rust model/mod.rs must support Ollama native /api/chat");

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        provider: "src/models/provider.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      for (const providerId of ["ollama", "lm-studio"]) {
        const provider = mod.provider.providerRegistry.get(providerId);
        const settings = makeAgentSettings(`${srv.url}/v1`, { provider: providerId });
        await provider.healthCheck(settings);
        const models = await provider.listModels(settings);
        assert(models.length > 0);
      }

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T1-04",
    tier: 1,
    feature: "F10",
    title: "SQLite provider profile & per-profile API key persistence survives reopen without raw key leakage or localStorage reliance",
    tags: ["f10", "sqlite", "security", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const db = ctx.createSqlite();
      const dbCommands = createSqliteDbCommands(db);

      const { mod, tauri, storage } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
        sqliteClient: "src/storage/sqliteClient.ts",
      });
      tauri.setCommands({
        ...dbCommands.commands,
        model_set_api_key: () => null,
        local_runtime_status: () => ({ state: "STOPPED", logs: [], capabilities: { chat: false, streaming: false, toolCalling: false, toolChoiceRequired: false, agentMode: false } }),
        local_runtime_hardware_profile: () => ({ os: "linux", architecture: "x86_64", cpuThreads: 8, availableBackends: ["cpu"], recommendedBackend: "cpu" }),
        local_runtime_discovery: () => ({ source: "Bundled", bundledBackends: ["cpu"], availableBackends: ["cpu"], recommendedBackend: "cpu", health: "ok", warnings: [] }),
      });

      const secret = "sk-never-leak-raw-key-777";
      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings(
        {
          ...mod.types.DEFAULT_SETTINGS,
          provider: "openai-compatible",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4o",
          topK: null,
          repetitionPenalty: null,
        },
        secret
      );

      db.reopen();
      const profiles = await mod.sqliteClient.sqliteClient.listProviderProfiles();
      assert(profiles.length >= 1, "Expected persisted provider profile in SQLite after reopen");
      assert(profiles.some((p) => p.hasApiKey === true), "Expected hasApiKey === true in SQLite profile");
      assert(!JSON.stringify(profiles).includes(secret), "Raw API key must never appear in ProviderProfile list");
      assert(!JSON.stringify(storage.dump()).includes(secret), "Raw API key must never be stored in localStorage");

      const modelWrites = storage.getLog().filter((e) => e.op === "setItem" && e.key === "gravityforge.models.v1");
      assertEqual(modelWrites.length, 0, "useModelStore must persist profiles via SQLite, not gravityforge.models.v1 localStorage");

      const cargoRes = await runCargoTest({
        repoRoot: ctx.repoRoot,
        args: ["--lib", "db::tests::provider_profile"],
      });
      assertEqual(cargoRes.code, 0, `db::tests::provider_profile failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F10-T1-05",
    tier: 1,
    feature: "F10",
    title: "ModelSettings UI in Chrome CDP exposes all 4 providers, API key input, remote endpoint warning, and saves profile via Tauri IPC",
    tags: ["f10", "ui", "cdp", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());

      const initScript = createTauriBrowserInitScript({
        seedLocalStorage: {},
        commands: {
          db_list_provider_profiles: () => [],
          db_save_provider_profile: () => null,
          db_set_provider_api_key: () => null,
          model_set_api_key: () => null,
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
      const dialogOpen = await browser.evaluate(
        () => Boolean(document.querySelector('section[aria-label="AI Runtime settings"]'))
      );
      if (!dialogOpen) {
        await browser.click('button[aria-label*="settings" i]');
        await browser.waitForSelector('section[aria-label="AI Runtime settings"]');
      }

      const optionValues = await browser.evaluate(() =>
        [...document.querySelectorAll('section[aria-label="AI Runtime settings"] select option')].map(
          (o) => o.value
        )
      );
      for (const expectedProvider of ["gravityforge-local", "ollama", "lm-studio", "openai-compatible"]) {
        assertIncludes(optionValues, expectedProvider, `Provider selector missing '${expectedProvider}'`);
      }

      await browser.evaluate(() => {
        const selects = [...document.querySelectorAll('section[aria-label="AI Runtime settings"] select')];
        const providerSelect = selects.find((s) =>
          [...s.options].some((o) => o.value === "openai-compatible")
        );
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
        setter.call(providerSelect, "openai-compatible");
        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });

      await assertEventually(async () => {
        const hasPasswordOrKey = await browser.evaluate(() => {
          const dlg = document.querySelector('section[aria-label="AI Runtime settings"]');
          if (!dlg) return false;
          return Boolean(
            dlg.querySelector('input[type="password"]') ||
              [...dlg.querySelectorAll("label")].some((l) => /api\s*key/i.test(l.textContent || ""))
          );
        });
        return hasPasswordOrKey;
      }, { message: "ModelSettings must expose an API key input for openai-compatible" });

      await browser.evaluate(() => {
        const dlg = document.querySelector('section[aria-label="AI Runtime settings"]');
        const urlInput = [...dlg.querySelectorAll("input")].find(
          (i) => i.type === "text" || i.type === "url" || !i.type
        );
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        if (urlInput) {
          setter.call(urlInput, "https://api.example.com/v1");
          urlInput.dispatchEvent(new Event("input", { bubbles: true }));
          urlInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const keyInput = dlg.querySelector('input[type="password"]') ||
          [...dlg.querySelectorAll("label")].find((l) => /api\s*key/i.test(l.textContent || ""))?.querySelector("input");
        if (keyInput) {
          setter.call(keyInput, "sk-cdp-secret-123");
          keyInput.dispatchEvent(new Event("input", { bubbles: true }));
          keyInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });

      const warningText = await browser.evaluate(
        () => document.querySelector('section[aria-label="AI Runtime settings"]')?.textContent || ""
      );
      assertMatches(warningText, /remote endpoint/i);

      await browser.evaluate(() => {
        const btns = [...document.querySelectorAll('section[aria-label="AI Runtime settings"] button')];
        const saveBtn = btns.find((b) => /^\s*save\s*$/i.test(b.textContent || ""));
        saveBtn?.click();
      });

      await assertEventually(async () => {
        const invs = await browser.evaluate(() => window.__GF_E2E_TAURI__.getInvocations());
        return invs.some((i) => i.cmd === "model_set_api_key" || i.cmd === "db_set_provider_api_key");
      }, { message: "Saving openai-compatible settings must invoke API key IPC" });

      const lsDump = await browser.evaluate(() => JSON.stringify(localStorage));
      assert(!lsDump.includes("sk-cdp-secret-123"), "Raw API key must never leak to localStorage");
      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F10-T1-06",
    tier: 1,
    feature: "F10",
    title: "Transient HTTP 503 recovery (retryAfterOnce) succeeds cleanly with retryOnce: true and fails cleanly with retryOnce: false",
    tags: ["f10", "retry", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelApi: "src/models/modelApi.ts",
      });
      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });

      srv.enqueue({ retryAfterOnce: true, status: 503, content: "Recovered cleanly" });
      const resOk = await mod.modelApi.modelApi.chat(
        makeAgentSettings(`${srv.url}/v1`, { retryOnce: true }),
        { messages: [{ role: "user", content: "ping", toolCalls: [] }], tools: [] }
      );
      assertEqual(resOk.message.content, "Recovered cleanly");

      srv.enqueue({ status: 503, errorMessage: "Service overloaded" });
      let errCaught = null;
      try {
        await mod.modelApi.modelApi.chat(
          makeAgentSettings(`${srv.url}/v1`, { retryOnce: false }),
          { messages: [{ role: "user", content: "ping2", toolCalls: [] }], tools: [] }
        );
      } catch (err) {
        errCaught = err;
      }
      assert(errCaught instanceof mod.types.ModelProviderError, "Expected ModelProviderError");
      assertEqual(errCaught.status, 503);
      assertEqual(errCaught.retryable, true);

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },

  // ==========================================================================
  // F11 — Agentic vs Non-Agentic Detection (5 Tier 1)
  // ==========================================================================
  {
    id: "F11-T1-01",
    tier: 1,
    feature: "F11",
    title: "model_probe_capabilities registered in Rust & useModelStore.testCapabilities() classifies agentic provider",
    tags: ["f11", "capabilities", "agentic", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const libRs = await readRepoText(ctx.repoRoot, "src-tauri/src/lib.rs");
      assertIncludes(libRs, "model_probe_capabilities", "lib.rs must register model_probe_capabilities command");

      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
      });

      tauri.setCommands({
        model_probe_capabilities: () => ({
          supportsChat: true,
          supportsStreaming: true,
          supportsTools: true,
          toolChoiceMode: "required",
          supportsVision: false,
          supportsReasoning: false,
          agenticMode: "agentic",
          detectedVia: "openai-probe",
          details: "Native tool calling verified",
          contextWindow: 32768,
          maxOutputTokens: 4096,
        }),
      });

      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings({
        ...mod.types.DEFAULT_SETTINGS,
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen3-8b-mock",
      });
      await mod.modelStore.useModelStore.getState().testCapabilities();

      const probeCalls = tauri.getInvocations("model_probe_capabilities");
      assert(probeCalls.length >= 1, "useModelStore.testCapabilities() must invoke model_probe_capabilities");
      const caps = mod.modelStore.useModelStore.getState().settings.capabilities;
      assertEqual(caps.supportsTools, true);
      assertEqual(caps.agenticMode, "agentic");

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F11-T1-02",
    tier: 1,
    feature: "F11",
    title: "model_probe_capabilities classifies non-agentic provider (agenticMode: non-agentic, supportsTools: false) without crashing on 400",
    tags: ["f11", "capabilities", "non-agentic", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const libRs = await readRepoText(ctx.repoRoot, "src-tauri/src/lib.rs");
      assertIncludes(libRs, "model_probe_capabilities");

      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
      });

      tauri.setCommands({
        model_probe_capabilities: () => ({
          supportsChat: true,
          supportsStreaming: true,
          supportsTools: false,
          toolChoiceMode: "none",
          supportsVision: false,
          supportsReasoning: false,
          agenticMode: "non-agentic",
          detectedVia: "openai-probe",
          details: "Model does not support native tools",
          contextWindow: 32768,
          maxOutputTokens: 4096,
        }),
      });

      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings({
        ...mod.types.DEFAULT_SETTINGS,
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "llama-text-only",
        topK: null,
        repetitionPenalty: null,
      });
      await mod.modelStore.useModelStore.getState().testCapabilities();

      const state = mod.modelStore.useModelStore.getState();
      assertEqual(state.settings.capabilities.supportsTools, false);
      assertEqual(state.settings.capabilities.agenticMode, "non-agentic");
      assertEqual(state.settings.capabilities.toolChoiceMode, "none");
      assertEqual(state.error, null, "Non-agentic capability result must not surface a blocking error");

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F11-T1-03",
    tier: 1,
    feature: "F11",
    title: "Capability probe fallback from tool_choice: required (400) to tool_choice: auto yields toolChoiceMode: auto & agenticMode: agentic",
    tags: ["f11", "capabilities", "tool-choice", "r3"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const libRs = await readRepoText(ctx.repoRoot, "src-tauri/src/lib.rs");
      assertIncludes(libRs, "model_probe_capabilities");
      const modelRs = await readRepoText(ctx.repoRoot, "src-tauri/src/model/mod.rs");
      assertMatches(modelRs, /toolChoiceMode|tool_choice_mode/);

      const sb = await ctx.createSandbox();
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue({
        match: (_entry, body) => body?.tool_choice === "required",
        status: 400,
        errorMessage: "tool_choice='required' unsupported; use 'auto'",
      });
      srv.enqueue({ content: "Turn executed cleanly with auto toolChoice." });

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        provider: "src/models/provider.ts",
        turn: "src/agent/modelTurn.ts",
        modelStore: "src/models/modelStore.ts",
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("model_probe_capabilities", () => ({
        supportsChat: true,
        supportsStreaming: true,
        supportsTools: true,
        toolChoiceMode: "auto",
        supportsVision: false,
        supportsReasoning: false,
        agenticMode: "agentic",
        detectedVia: "openai-auto-fallback",
        details: "Supports tools with tool_choice=auto",
      }));

      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings(makeAgentSettings(`${srv.url}/v1`));
      await mod.modelStore.useModelStore.getState().testCapabilities();
      assertEqual(mod.modelStore.useModelStore.getState().settings.capabilities.toolChoiceMode, "auto");

      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        mod.modelStore.useModelStore.getState().settings
      );
      const res = await runner.run([{ role: "user", content: "Hello", toolCalls: [] }], []);
      assertEqual(res.message.content, "Turn executed cleanly with auto toolChoice.");

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "model::tests"] });
      assertEqual(cargoRes.code, 0, `model::tests failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F11-T1-04",
    tier: 1,
    feature: "F11",
    title: "Dual-mode agentic execution: AgentEngine + ProviderTurnRunner executes fs.read tool loop against agentic mock-llm-server to COMPLETED",
    tags: ["f11", "agent", "tools", "r3"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ files: { "README.md": "GravityForge E2E Readme" } });
      const srv = await startMockLlmServer({ mode: "agentic" });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue(
        {
          toolCalls: [
            {
              id: "call_fs_read_1",
              type: "function",
              function: { name: "fs.read", arguments: { operation: "read", path: "README.md" } },
            },
          ],
        },
        { content: "README contains: GravityForge E2E Readme." }
      );

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        engine: "src/agent/AgentEngine.ts",
        registry: "src/agent/toolRegistry.ts",
        approval: "src/agent/approval.ts",
        turn: "src/agent/modelTurn.ts",
        provider: "src/models/provider.ts",
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("filesystem_tool", () => ({
        operation: "read",
        content: "GravityForge E2E Readme",
        metadata: {
          kind: "file",
          size: 23,
          modifiedAt: null,
          createdAt: null,
          readOnly: false,
          isSymlink: false,
        },
      }));

      const approvals = new mod.approval.ApprovalManager((req) => approvals.resolve(req.id, "APPROVE_ONCE"));
      const runner = new mod.turn.ProviderTurnRunner(
        mod.provider.providerRegistry.get("ollama"),
        makeAgentSettings(`${srv.url}/v1`)
      );
      const engine = new mod.engine.AgentEngine("Read README.md", "AGENT", {
        runner,
        registry: new mod.registry.ToolRegistry(),
        approvals,
        workspace: makeWorkspace(sb),
      });

      const task = await engine.run();
      assertEqual(task.status, "COMPLETED");
      assertIncludes(task.finalResult || "", "GravityForge E2E Readme");
      assert(srv.getRequests().some((r) => r.hasTools === true));
    },
  },
  {
    id: "F11-T1-05",
    tier: 1,
    feature: "F11",
    title: "Dual-mode non-agentic execution: useAgentStore.start() completes coherently with zero errors and zero tools / tool_choice: required sent",
    tags: ["f11", "non-agentic", "agentStore", "r3"],
    async fn(ctx) {
      const sb = await ctx.createSandbox({ files: { "README.md": "GravityForge E2E" } });
      const srv = await startMockLlmServer({ mode: "non-agentic", nonAgenticTextOnly: false });
      ctx.registerCleanup(() => srv.close());

      srv.enqueue({ content: "Non-agentic coherent reply: checked workspace goal." });

      const { mod, tauri } = await bundleTsModules(ctx, sb, {
        types: "src/models/types.ts",
        modelStore: "src/models/modelStore.ts",
        agentStore: "src/agent/agentStore.ts",
        workspaceStore: "src/project/workspaceStore.ts",
      });

      createMockLlmTauriBridge({ baseUrl: `${srv.url}/v1`, tauri });
      tauri.setCommand("workspace_status", () => [makeWorkspace(sb), []]);

      await mod.workspaceStore.useWorkspaceStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().initialize();
      await mod.modelStore.useModelStore.getState().saveSettings({
        ...mod.types.DEFAULT_SETTINGS,
        provider: "ollama",
        baseUrl: `${srv.url}/v1`,
        model: "qwen3-non-agentic",
        capabilities: {
          supportsTools: false,
          supportsVision: false,
          supportsStreaming: true,
          supportsReasoning: false,
          contextWindow: 32768,
          maxOutputTokens: 2048,
          agenticMode: "non-agentic",
          toolChoiceMode: "none",
        },
      });

      mod.agentStore.useAgentStore.getState().setMode("AGENT");
      await mod.agentStore.useAgentStore.getState().start("Summarize the workspace README");

      const agentState = mod.agentStore.useAgentStore.getState();
      const modelState = mod.modelStore.useModelStore.getState();
      assertEqual(
        agentState.error,
        null,
        `Non-agentic start must not produce an error (got: ${agentState.error})`
      );

      const finalText =
        agentState.task?.finalResult ||
        modelState.messages.filter((m) => m.role === "assistant").at(-1)?.content ||
        "";
      assert(finalText.trim().length > 0, "Expected coherent assistant reply in non-agentic mode");

      const reqs = srv.getRequests().filter((r) => r.path.endsWith("/chat/completions"));
      assert(reqs.length >= 1, "Expected at least one chat request in non-agentic mode");
      for (const req of reqs) {
        assertEqual(req.hasTools, false, "Non-agentic request must not attach tools");
        assert(req.toolChoice !== "required", "Non-agentic request must not send tool_choice=required");
      }
    },
  },

  // ==========================================================================
  // F12 — Fast Cross-Platform Voice Pipeline (6 Tier 1)
  // ==========================================================================
  {
    id: "F12-T1-01",
    tier: 1,
    feature: "F12",
    title: "Cargo build, voice unit tests & cross-platform cpal integration",
    tags: ["f12", "voice", "cpal", "cargo", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const checkRes = await runCargoCheck({ repoRoot: ctx.repoRoot });
      assertEqual(checkRes.code, 0, `cargo check failed:\n${checkRes.stderr}`);

      const testRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "voice"] });
      assertEqual(testRes.code, 0, `cargo test voice failed:\n${testRes.stderr}`);

      const cargoToml = await readRepoText(ctx.repoRoot, "src-tauri/Cargo.toml");
      assertMatches(cargoToml, /^cpal\s*=/m, "cpal must be declared in src-tauri/Cargo.toml");

      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assertMatches(combined, /cpal::|use\s+cpal/, "src-tauri/src/voice/**/*.rs must integrate cpal");
    },
  },
  {
    id: "F12-T1-02",
    tier: 1,
    feature: "F12",
    title: "IPC contract for all 16 voice_* commands & runtime voiceApi streaming/benchmark wiring",
    tags: ["f12", "voice", "ipc", "r5"],
    async fn(ctx) {
      const libRs = await readRepoText(ctx.repoRoot, "src-tauri/src/lib.rs");
      const expectedCommands = [
        "voice_status",
        "voice_devices",
        "voice_microphone_self_test",
        "voice_runtime_status",
        "voice_hardware_recommendation",
        "voice_runtime_load",
        "voice_runtime_unload",
        "voice_enable",
        "voice_disable",
        "voice_start_listening",
        "voice_stop_and_transcribe",
        "voice_capture_integrity_test",
        "voice_speak",
        "voice_interrupt",
        "voice_speak_stream_chunk",
        "voice_benchmark",
      ];
      for (const cmd of expectedCommands) {
        assertIncludes(libRs, cmd, `lib.rs missing voice command '${cmd}'`);
      }

      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceApi.ts", {
        commands: createVoiceNodeMocks(),
      });
      const api = mod.voiceApi;
      assertEqual(typeof api.speakStreamChunk, "function", "voiceApi.speakStreamChunk must be exported");
      assertEqual(typeof api.benchmark, "function", "voiceApi.benchmark must be exported");

      await api.speakStreamChunk("utt-1", "Hello chunk.", true, {
        ttsEngine: "espeak",
        ttsExecutable: "espeak-ng",
        ttsModelPath: "",
        ttsConfigPath: "",
        ttsVoice: "en",
        language: "en",
        outputDevice: "",
        speechRate: 1,
        volume: 1,
      });
      const bench = await api.benchmark("Latency test");
      assertEqual(bench.implemented, true);

      const cmds = tauri.getInvocations().map((i) => i.cmd);
      assertIncludes(cmds, "voice_speak_stream_chunk");
      assertIncludes(cmds, "voice_benchmark");

      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assert(
        !combined.includes("Voice benchmark stub") &&
          !combined.includes("Streaming TTS chunk playback is not yet implemented"),
        "Rust voice module must replace M1 stub placeholders with real implementations"
      );
    },
  },
  {
    id: "F12-T1-03",
    tier: 1,
    feature: "F12",
    title: "Push-to-Talk usable immediately after Voice Enable without mandatory 5s startup mic test",
    tags: ["f12", "voice", "ptt", "cdp", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      // Layer 1: Store contract
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      const store = mod.useVoiceStore;
      await store.getState().initialize();
      await store.getState().enable();
      assertEqual(store.getState().selfTest, null);
      await store.getState().beginPushToTalk();
      assert(
        tauri.getInvocations("voice_start_listening").length >= 1,
        "beginPushToTalk must invoke voice_start_listening without selfTest"
      );

      // Layer 2: Browser Vite + CDP contract
      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({ commands: createVoiceBrowserCommands() }),
      });
      ctx.registerCleanup(() => browser.close());

      await browser.waitForSelector('section[aria-label="Voice Mode"], [aria-label*="voice" i]');
      await browser.evaluate(() => {
        const btn =
          document.querySelector("button.voice-enable") ||
          [...document.querySelectorAll("button")].find((b) =>
            /voice.*enable|enable voice/i.test(b.textContent || "")
          );
        btn?.click();
      });

      await assertEventually(async () => {
        return await browser.evaluate(() => {
          const ptt =
            document.querySelector("button.push-to-talk") ||
            [...document.querySelectorAll("button")].find((b) =>
              /hold to talk|push.to.talk|talk/i.test(b.textContent || b.getAttribute("aria-label") || "")
            );
          return Boolean(ptt && !ptt.disabled);
        });
      }, { message: "Push-to-Talk button must become enabled immediately after voice enable without 5s mic self-test" });

      await browser.evaluate(() => {
        const ptt =
          document.querySelector("button.push-to-talk") ||
          [...document.querySelectorAll("button")].find((b) =>
            /hold to talk|push.to.talk|talk/i.test(b.textContent || b.getAttribute("aria-label") || "")
          );
        ptt?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      });

      await assertEventually(async () => {
        const invs = await browser.evaluate(() => window.__GF_E2E_TAURI__.getInvocations());
        return invs.some((i) => i.cmd === "voice_start_listening");
      }, { message: "PTT pointerdown must invoke voice_start_listening" });
      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F12-T1-04",
    tier: 1,
    feature: "F12",
    title: "Sentence-streaming TTS invokes voice_speak_stream_chunk incrementally during LLM stream",
    tags: ["f12", "voice", "tts", "streaming", "r5"],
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
            model_stream_chat: () => "req-tts-stream-1",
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
        message: "Expected endPushToTalk to trigger model_stream_chat",
      });

      tauri.emit("model-stream-delta", {
        requestId: "req-tts-stream-1",
        content: "First sentence ends here. ",
      });
      await new Promise((r) => setTimeout(r, 40));

      const chunksBeforeComplete = tauri.getInvocations("voice_speak_stream_chunk").length;
      assert(
        chunksBeforeComplete >= 1,
        "Expected voice_speak_stream_chunk to be invoked incrementally BEFORE model-stream-complete"
      );

      tauri.emit("model-stream-delta", {
        requestId: "req-tts-stream-1",
        content: "Second sentence follows.",
      });
      tauri.emit("model-stream-complete", {
        requestId: "req-tts-stream-1",
        content: "First sentence ends here. Second sentence follows.",
        toolCalls: [],
      });
      await endPromise;
    },
  },
  {
    id: "F12-T1-05",
    tier: 1,
    feature: "F12",
    title: "Real espeak-ng PCM WAV synthesis latency & voice_benchmark contract",
    tags: ["f12", "voice", "benchmark", "espeak", "r5"],
    async fn(ctx) {
      const tools = await detectAudioTools();
      assertEqual(tools.espeakNg.available, true, "espeak-ng must be installed on test host");

      const t0 = performance.now();
      const wav = await generateSpeechWav({ text: "GravityForge voice latency benchmark." });
      const elapsedMs = performance.now() - t0;

      assertEqual(wav.header.isValidPcmWav, true);
      assert(wav.bytes > 1000, `Expected >1000 WAV bytes, got ${wav.bytes}`);
      assert(elapsedMs < 2000, `Expected espeak-ng synthesis < 2000ms, took ${elapsedMs}ms`);

      const sb = await ctx.createSandbox();
      const { mod } = await bundleTsModule(ctx, sb, "src/voice/voiceApi.ts", {
        commands: createVoiceNodeMocks(),
      });
      assertEqual(typeof mod.voiceApi.benchmark, "function");

      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assertMatches(combined, /implemented\s*:\s*true/);
      assertIncludes(combined, "tts_first_audio_ms");
    },
  },
  {
    id: "F12-T1-06",
    tier: 1,
    feature: "F12",
    title: "Emergency stop words & voice_interrupt barge-in clear playback",
    tags: ["f12", "voice", "interrupt", "cdp", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModules(
        ctx,
        sb,
        {
          router: "src/voice/inputRouter.ts",
          voiceStore: "src/voice/voiceStore.ts",
        },
        { commands: createVoiceNodeMocks() }
      );

      for (const word of ["stop", "fermati", "annulla", "cancel", "mute", "muto", "STOP!"]) {
        assertEqual(mod.router.isEmergencyCommand(word), true, `Expected emergency match for '${word}'`);
      }
      assertEqual(mod.router.isEmergencyCommand("open README"), false);

      await mod.voiceStore.useVoiceStore.getState().initialize();
      await mod.voiceStore.useVoiceStore.getState().interruptSpeech();
      assert(tauri.getInvocations("voice_interrupt").length >= 1);
      assertEqual(mod.voiceStore.useVoiceStore.getState().status.playbackActive, false);

      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const commands = createVoiceBrowserCommands();
      commands.voice_status = () => ({
        phase: "SPEAKING",
        microphoneActive: false,
        playbackActive: true,
        error: null,
      });
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({ commands }),
      });
      ctx.registerCleanup(() => browser.close());

      await browser.waitForSelector('section[aria-label="Voice Mode"], [aria-label*="voice" i]');
      await browser.evaluate(() => {
        const enableBtn =
          document.querySelector("button.voice-enable") ||
          [...document.querySelectorAll("button")].find((b) => /enable/i.test(b.textContent || ""));
        enableBtn?.click();
      });
      await browser.evaluate(() => {
        window.__GF_E2E_TAURI__.emit("voice-audio-level", {
          source: "tts",
          rms: 0.3,
          peak: 0.7,
          bands: [0.3, 0.5, 0.4, 0.2],
          phase: "SPEAKING",
          timestampMs: Date.now(),
        });
      });
      await browser.evaluate(() => {
        const stopBtn = [...document.querySelectorAll("button")].find((b) =>
          /stop speech|interrupt/i.test(b.textContent || b.getAttribute("aria-label") || "")
        );
        stopBtn?.click();
      });
      assertEqual(browser.getPageErrors().length, 0);
    },
  },

  // ==========================================================================
  // F13 — Live Voice Audio Telemetry (5 Tier 1)
  // ==========================================================================
  {
    id: "F13-T1-01",
    tier: 1,
    feature: "F13",
    title: "Backend emits voice-audio-level contract (source, rms, peak, bands, phase, timestampMs)",
    tags: ["f13", "telemetry", "rust", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const voiceFiles = await collectVoiceRustSources(ctx.repoRoot);
      const combined = voiceFiles.map((f) => f.text).join("\n");
      assertIncludes(combined, "voice-audio-level", "Rust voice module must emit 'voice-audio-level'");
      assertMatches(combined, /"mic"|'mic'|VoiceAudioSource::Mic|Mic/i);
      assertMatches(combined, /"tts"|'tts'|VoiceAudioSource::Tts|Tts/i);
      for (const field of ["rms", "peak", "bands", "phase", "timestamp"]) {
        assertMatches(combined, new RegExp(field, "i"), `Telemetry payload missing '${field}'`);
      }

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "voice"] });
      assertEqual(cargoRes.code, 0, `cargo test voice failed:\n${cargoRes.stderr}`);
    },
  },
  {
    id: "F13-T1-02",
    tier: 1,
    feature: "F13",
    title: "App registers voice-audio-level listener on startup (Vite + CDP)",
    tags: ["f13", "telemetry", "cdp", "r4", "r5"],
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
        const count = await browser.evaluate(() =>
          window.__GF_E2E_TAURI__.getListenerCount("voice-audio-level")
        );
        return count >= 1;
      }, { message: "App must register a 'voice-audio-level' listener on startup" });

      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F13-T1-03",
    tier: 1,
    feature: "F13",
    title: "Live TTS telemetry (source: tts) drives reactive state at 40 Hz",
    tags: ["f13", "telemetry", "tts", "cdp", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      assert(
        tauri.getListenerCount("voice-audio-level") >= 1,
        "useVoiceStore.initialize() must listen to 'voice-audio-level'"
      );

      for (let i = 0; i < 20; i += 1) {
        tauri.emit("voice-audio-level", {
          source: "tts",
          rms: 0.42,
          peak: 0.85,
          bands: [0.2, 0.5, 0.8, 0.6, 0.4, 0.3, 0.2, 0.1],
          phase: "SPEAKING",
          timestampMs: 1000 + i * 25,
        });
      }

      const ttsData = extractTtsTelemetry(mod.useVoiceStore.getState());
      assert(ttsData && ttsData.rms > 0.3 && ttsData.peak > 0.7, "TTS telemetry must update store levels");

      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({ commands: createVoiceBrowserCommands() }),
      });
      ctx.registerCleanup(() => browser.close());

      await assertEventually(async () => {
        const count = await browser.evaluate(() =>
          window.__GF_E2E_TAURI__.getListenerCount("voice-audio-level")
        );
        return count >= 1;
      }, { message: "Browser must listen to voice-audio-level" });

      await browser.evaluate(async () => {
        for (let i = 0; i < 15; i += 1) {
          window.__GF_E2E_TAURI__.emit("voice-audio-level", {
            source: "tts",
            rms: 0.42,
            peak: 0.85,
            bands: [0.2, 0.5, 0.8, 0.6, 0.4, 0.3, 0.2, 0.1],
            phase: "SPEAKING",
            timestampMs: Date.now() + i * 25,
          });
          await new Promise((r) => setTimeout(r, 25));
        }
      });

      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F13-T1-04",
    tier: 1,
    feature: "F13",
    title: "Live Mic telemetry (source: mic) drives input level telemetry during LISTENING",
    tags: ["f13", "telemetry", "mic", "cdp", "r4", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const sb = await ctx.createSandbox();
      const { mod, tauri } = await bundleTsModule(ctx, sb, "src/voice/voiceStore.ts", {
        commands: createVoiceNodeMocks(),
      });
      await mod.useVoiceStore.getState().initialize();
      await mod.useVoiceStore.getState().enable();
      assert(tauri.getListenerCount("voice-audio-level") >= 1, "Must listen to voice-audio-level");

      tauri.emit("voice-audio-level", {
        source: "mic",
        rms: 0.25,
        peak: 0.6,
        bands: [0.2, 0.5, 0.3, 0.1],
        phase: "LISTENING",
        timestampMs: Date.now(),
      });

      const micData = extractMicTelemetry(mod.useVoiceStore.getState());
      assert(micData && micData.rms >= 0.2 && micData.peak >= 0.55, "Mic telemetry must update store levels");

      const vite = await startViteServer({ repoRoot: ctx.repoRoot, mode: "dev" });
      ctx.registerCleanup(() => vite.stop());
      const browser = await launchBrowserSession({
        url: vite.url,
        initScript: createTauriBrowserInitScript({ commands: createVoiceBrowserCommands() }),
      });
      ctx.registerCleanup(() => browser.close());

      await assertEventually(async () => {
        return (await browser.evaluate(() => window.__GF_E2E_TAURI__.getListenerCount("voice-audio-level"))) >= 1;
      }, { message: "Browser must listen to voice-audio-level" });

      await browser.evaluate(() => {
        window.__GF_E2E_TAURI__.emit("voice-audio-level", {
          source: "mic",
          rms: 0.25,
          peak: 0.6,
          bands: [0.2, 0.5, 0.3, 0.1],
          phase: "LISTENING",
          timestampMs: Date.now(),
        });
      });

      assertEqual(browser.getPageErrors().length, 0);
    },
  },
  {
    id: "F13-T1-05",
    tier: 1,
    feature: "F13",
    title: "Real espeak-ng 50 Hz (20ms) PCM frame telemetry math verification",
    tags: ["f13", "telemetry", "pcm", "espeak", "r5"],
    timeoutMs: 120_000,
    async fn(ctx) {
      const wav = await generateSpeechWav({ text: "One two three four five." });
      const pcm = extractPcm16MonoSamples(wav.buffer);
      assertEqual(pcm.channels, 1);
      assertEqual(pcm.bitsPerSample, 16);

      const frames = computePcmFrameTelemetry(pcm.samples, pcm.sampleRate, 20);
      assert(frames.length >= 10, `Expected >=10 20ms frames, got ${frames.length}`);
      for (const frame of frames) {
        assert(frame.rms >= 0 && frame.rms <= frame.peak + 1e-9 && frame.peak <= 1.0);
      }
      assert(frames.some((f) => f.peak > 0.05), "Active speech must produce frames with peak > 0.05");

      const silentFrames = computePcmFrameTelemetry(new Float64Array(pcm.sampleRate / 10), pcm.sampleRate, 20);
      for (const f of silentFrames) {
        assertEqual(f.rms, 0);
        assertEqual(f.peak, 0);
      }

      const cargoRes = await runCargoTest({ repoRoot: ctx.repoRoot, args: ["--lib", "voice"] });
      assertEqual(cargoRes.code, 0, `cargo test voice failed:\n${cargoRes.stderr}`);
    },
  },
]);
