import http from "node:http";
import { assertEqual } from "../../fixtures/test-contracts.mjs";
import {
  createTauriBrowserInitScript,
  launchBrowserSession,
  startViteServer,
} from "../../fixtures/workspace-sandbox.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate that NO function in `commands` uses ES6 object method shorthand,
 * because `createTauriBrowserInitScript` serializes handlers inside `(${fn.toString()})`
 * which throws a browser `SyntaxError` on ES6 method shorthand.
 */
export function assertNoMethodShorthand(commands = {}) {
  if (!commands || typeof commands !== "object" || Array.isArray(commands)) {
    throw new TypeError("commands must be a plain object");
  }
  for (const [cmd, handler] of Object.entries(commands)) {
    if (typeof handler !== "function") continue;
    const src = handler.toString().trimStart();
    const isFunctionExpr = /^(?:async\s+)?function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/u.test(src);
    const isArrowFn =
      /^(?:async\s*)?\(/u.test(src) ||
      /^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/u.test(src);

    if (!isFunctionExpr && !isArrowFn) {
      throw new SyntaxError(
        `Command '${cmd}' uses disallowed ES6 method shorthand (${src.slice(0, 48)}...). Use an arrow function or function expression.`
      );
    }

    try {
      // Exact mirror of createTauriBrowserInitScript serialization: `(${handler.toString()})`
      new Function(`return (${src});`);
    } catch (err) {
      throw new SyntaxError(
        `Command '${cmd}' handler cannot be parenthesized cleanly in browser init script: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/**
 * Contract-accurate Tauri v2 command mocks matching GravityForge TypeScript types
 * (`src/models/localRuntime.ts`, `src/voice/types.ts`, `src/computer/computerApi.ts`,
 * `src/project/workspaceApi.ts`, `src/storage/sqliteClient.ts`, and M4 defaults).
 * All handlers are strictly arrow functions (never ES6 method shorthand).
 */
export function createContractCommands(options = {}) {
  const {
    platform = "linux",
    agentReady = true,
    voiceReady = true,
    ...overrides
  } = options;

  const baseCommands = {
    platform_info: platform === "linux"
      ? () => ({ os: "linux", arch: "x86_64", displayServer: "wayland" })
      : () => ({ os: "windows", arch: "x86_64", displayServer: "win32" }),
    workspace_status: () => [null, []],
    open_workspace: (args) => ({
      root: args?.path ?? "/tmp/workspace",
      name: "MockWorkspace",
      projectInfo: { language: "typescript", frameworks: ["react"] },
      projectMap: [],
    }),
    refresh_workspace: () => null,
    list_directory: () => [],
    read_workspace_file: () => ({ content: "", truncated: false, size: 0 }),
    write_workspace_file: () => null,
    file_stat: () => ({ size: 0, isFile: true, isDirectory: false }),
    rename_workspace_path: () => null,
    delete_workspace_path: () => null,
    search_workspace_files: () => [],

    local_runtime_status: agentReady
      ? () => ({
          state: "READY",
          modelPath: "/models/mock.gguf",
          modelSize: 4_000_000_000,
          backend: "cpu",
          runtimeSource: "bundled",
          runtimeVersion: "mock-llama-1.0",
          logs: [],
          capabilities: {
            chat: true,
            streaming: true,
            toolCalling: true,
            toolChoiceRequired: true,
            agentMode: true,
          },
        })
      : () => ({
          state: "STOPPED",
          backend: "cpu",
          runtimeSource: "bundled",
          runtimeVersion: "mock-llama-1.0",
          logs: [],
          capabilities: {
            chat: false,
            streaming: false,
            toolCalling: false,
            toolChoiceRequired: false,
            agentMode: false,
          },
        }),
    local_runtime_hardware_profile: platform === "linux"
      ? () => ({
          os: "linux",
          architecture: "x86_64",
          cpu: "Mock E2E CPU",
          cpuThreads: 8,
          ramBytes: 16 * 1024 ** 3,
          gpu: "Mock E2E GPU",
          vramBytes: 8 * 1024 ** 3,
          availableBackends: ["cpu", "vulkan"],
          recommendedBackend: "vulkan",
        })
      : () => ({
          os: "windows",
          architecture: "x86_64",
          cpu: "Mock E2E CPU",
          cpuThreads: 8,
          ramBytes: 16 * 1024 ** 3,
          gpu: "Mock E2E GPU",
          vramBytes: 8 * 1024 ** 3,
          availableBackends: ["cpu", "vulkan"],
          recommendedBackend: "vulkan",
        }),
    local_runtime_discovery: () => ({
      source: "bundled",
      runtimeVersion: "mock-1.0",
      llamaCppVersion: "b4200",
      bundledBackends: ["cpu", "vulkan"],
      availableBackends: ["cpu", "vulkan"],
      recommendedBackend: "vulkan",
      health: "OK",
      warnings: [],
    }),
    local_runtime_inspect_model: (args) => ({
      path: args?.modelPath ?? "/models/mock.gguf",
      sizeBytes: 4_000_000_000,
      validGguf: true,
      ggufVersion: 3,
      tensorCount: 256,
      metadataCount: 32,
      estimatedRamBytes: 5_000_000_000,
      recommendation: "Fits in system memory",
      warnings: [],
    }),
    local_runtime_start: () => ({
      state: "READY",
      logs: [],
      capabilities: {
        chat: true,
        streaming: true,
        toolCalling: true,
        toolChoiceRequired: true,
        agentMode: true,
      },
    }),
    local_runtime_stop: () => ({
      state: "STOPPED",
      logs: [],
      capabilities: {
        chat: false,
        streaming: false,
        toolCalling: false,
        toolChoiceRequired: false,
        agentMode: false,
      },
    }),
    local_runtime_restart: () => ({
      state: "READY",
      logs: [],
      capabilities: {
        chat: true,
        streaming: true,
        toolCalling: true,
        toolChoiceRequired: true,
        agentMode: true,
      },
    }),
    local_runtime_test_capabilities: () => ({
      chat: true,
      streaming: true,
      toolCalling: true,
      toolChoiceRequired: true,
      agentMode: true,
      testedAt: Date.now(),
    }),

    model_set_api_key: () => null,
    model_list_models: () => [{ id: "mock-agentic-model", ownedBy: "gravityforge-mock" }],
    model_health_check: () => null,
    model_chat: () => ({
      message: { role: "assistant", content: "Mock assistant response", toolCalls: [] },
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
    }),
    model_stream_chat: () => "req-mock-1",
    model_cancel: () => null,
    model_probe_capabilities: () => ({
      supportsChat: true,
      supportsStreaming: true,
      supportsTools: true,
      toolChoiceMode: "auto",
      supportsVision: true,
      supportsReasoning: false,
      agenticMode: "agentic",
      detectedVia: "mock-probe",
      details: "Mock agentic model",
    }),

    computer_status: platform === "linux"
      ? () => ({
          enabled: false,
          backend: "wayland-portal",
          authorized: false,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: true,
        })
      : () => ({
          enabled: false,
          backend: "win32",
          authorized: false,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: true,
        }),
    computer_enable: platform === "linux"
      ? () => ({
          enabled: true,
          backend: "wayland-portal",
          authorized: true,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: true,
        })
      : () => ({
          enabled: true,
          backend: "win32",
          authorized: true,
          displayCount: 1,
          windowControl: "supported",
          screenshotRequiresConsent: true,
        }),
    computer_disable: () => null,
    computer_stop: () => null,
    computer_audit_log: () => [],

    voice_status: voiceReady
      ? () => ({
          phase: "IDLE",
          microphoneActive: false,
          playbackActive: false,
          error: null,
        })
      : () => ({
          phase: "OFF",
          microphoneActive: false,
          playbackActive: false,
          error: null,
        }),
    voice_devices: () => [
      {
        id: "mock-mic-1",
        name: "Mock Studio Microphone",
        isDefault: true,
        kind: "input",
        category: "Microphone",
        nodeId: 42,
        mediaClass: "Audio/Source",
        sampleSpecification: "s16le 1ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-input-mic",
        muted: false,
        volumePercent: 85,
        available: true,
        hardwareId: "hw-mic-1",
      },
      {
        id: "mock-spk-1",
        name: "Mock Desktop Speakers",
        isDefault: true,
        kind: "output",
        category: "Output",
        nodeId: 43,
        mediaClass: "Audio/Sink",
        sampleSpecification: "s16le 2ch 48000Hz",
        profile: "analog-stereo",
        activePort: "analog-output-speaker",
        muted: false,
        volumePercent: 80,
        available: true,
        hardwareId: "hw-spk-1",
      },
    ],
    voice_hardware_recommendation: () => ({
      totalMemoryGib: 16,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "BALANCED",
    }),
    voice_runtime_status: () => ({
      sttLoaded: true,
      ttsLoaded: true,
      backend: "cpal",
    }),
    voice_runtime_load: () => null,
    voice_runtime_unload: () => null,
    voice_enable: () => ({
      phase: "IDLE",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    }),
    voice_disable: () => ({
      phase: "OFF",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    }),
    voice_start_listening: () => ({
      phase: "LISTENING",
      microphoneActive: true,
      playbackActive: false,
      error: null,
    }),
    voice_interrupt: () => ({
      phase: "INTERRUPTED",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    }),
    voice_speak: () => ({
      phase: "IDLE",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    }),
    voice_speak_stream_chunk: () => null,
    voice_benchmark: () => ({
      implemented: true,
      totalMs: 120,
      firstAudioMs: 45,
    }),

    db_create_session: (args) => ({
      id: `sess-${Date.now()}`,
      title: args?.title ?? "New Session",
      workspaceRoot: args?.workspaceRoot ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    db_list_sessions: () => [],
    db_get_session: (args) => ({
      session: {
        id: args?.sessionId ?? "sess-1",
        title: "New Session",
        workspaceRoot: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      messages: [],
      tasks: [],
      steps: [],
    }),
    db_save_message: (args) => ({
      id: args?.message?.id ?? `msg-${Date.now()}`,
      sessionId: args?.sessionId ?? "sess-1",
      taskId: args?.taskId ?? null,
      role: args?.message?.role ?? "user",
      content: args?.message?.content ?? "",
      name: args?.message?.name ?? null,
      toolCallId: args?.message?.toolCallId ?? null,
      toolCalls: args?.message?.toolCalls ?? [],
      createdAt: Date.now(),
    }),
    db_save_task: () => null,
    db_update_plan_steps: () => null,
    db_append_audit: (args) => ({
      id: `aud-${Date.now()}`,
      ...(args?.entry ?? {}),
      createdAt: Date.now(),
    }),
    db_query_audit: () => [],
    db_get_setting: (args) => (args?.key === "gravityforge.first-run.v1" ? "complete" : null),
    db_set_setting: () => null,
    db_save_provider_profile: () => null,
    db_list_provider_profiles: () => [],
    db_set_provider_api_key: () => null,
    db_has_provider_api_key: () => false,

    terminal_create: () => ({ sessionId: "term-1" }),
    terminal_write: () => null,
    terminal_resize: () => null,
    terminal_interrupt: () => null,
    terminal_kill: () => null,
    terminal_close: () => null,
    terminal_status: () => [],

    git_status: () => ({ isRepo: false, branch: null, changed: [], staged: [], untracked: [] }),
    git_log: () => [],
    git_branches: () => [],
    git_diff: () => "",
    diff_list_changes: () => [],
    diff_get_patch: () => "",
    browser_status: () => ({ running: false, url: null }),
    vision_status: () => ({ available: true, ocrBackend: "builtin" }),
    memory_stats: () => ({ totalChunks: 0, totalDocuments: 0 }),
    memory_search: () => [],
    memory_list: () => [],
    subagent_list: () => [],
    mcp_list_servers: () => [],
    mcp_list_tools: () => [],
  };

  const merged = { ...baseCommands, ...overrides };
  assertNoMethodShorthand(merged);
  return merged;
}

export const DEFAULT_UI_TAURI_COMMANDS = createContractCommands();

async function startNodeCommandBridge(ctx, nodeCommands) {
  const entries = Object.entries(nodeCommands || {});
  if (entries.length === 0) return {};

  const server = http.createServer(async (req, res) => {
    const corsHeaders = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, corsHeaders);
      res.end();
      return;
    }
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const handler = nodeCommands[body.cmd];
      if (typeof handler !== "function") {
        const errBody = JSON.stringify({ error: "Unknown bridged command: " + body.cmd });
        res.writeHead(404, { ...corsHeaders, "content-type": "application/json" });
        res.end(errBody);
        return;
      }
      const result = await handler(body.args || {});
      const okBody = JSON.stringify({ result: result === undefined ? null : result });
      res.writeHead(200, { ...corsHeaders, "content-type": "application/json" });
      res.end(okBody);
    } catch (err) {
      const errBody = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
      res.writeHead(500, { ...corsHeaders, "content-type": "application/json" });
      res.end(errBody);
    }
  });

  let bridgePort = 0;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      bridgePort = addr && typeof addr === "object" ? addr.port : 0;
      resolve();
    });
  });

  if (ctx && typeof ctx.registerCleanup === "function") {
    ctx.registerCleanup(() => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }));
  }

  const bridgeUrl = "http://127.0.0.1:" + bridgePort + "/invoke";
  const bridged = {};
  for (const [cmd] of entries) {
    bridged[cmd] = new Function(
      "args",
      "return fetch(" + JSON.stringify(bridgeUrl) + ", { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify({ cmd: " + JSON.stringify(cmd) + ", args: args || {} }) }).then(async function(r) { var d = await r.json(); if (!r.ok) throw new Error(d.error || \"Bridged IPC failed\"); return d.result; });"
    );
  }
  return bridged;
}


/**
 * Create a contract-safe browser init script wrapping `createTauriBrowserInitScript`.
 */
export function createGravityForgeInitScript(options = {}) {
  const {
    commands = {},
    seedLocalStorage = { "gravityforge.first-run.v1": "complete" },
    platform = "linux",
    agentReady = true,
    voiceReady = true,
  } = options;

  const coldStartOverrides =
    seedLocalStorage && seedLocalStorage["gravityforge.first-run.v1"] === "complete"
      ? {}
      : { db_get_setting: () => null };

  const fullCommands = createContractCommands({
    platform,
    agentReady,
    voiceReady,
    ...coldStartOverrides,
    ...commands,
  });

  return createTauriBrowserInitScript({
    commands: fullCommands,
    seedLocalStorage,
    platform,
  });
}

/**
 * Mount the GravityForge UI in a headless Chrome CDP session over Vite,
 * registering LIFO cleanup (browser.close before vite.stop) on `ctx`.
 */
export async function mountUiSession(ctx, options = {}) {
  const {
    commands = {},
    nodeCommands = null,
    seedLocalStorage = { "gravityforge.first-run.v1": "complete" },
    platform = "linux",
    agentReady = true,
    voiceReady = true,
    viteMode = options.mode ?? process.env.GF_E2E_VITE_MODE ?? "dev",
    viewport = { width: 1440, height: 900 },
    readySelector = "#root > *",
    reducedMotion,
    timeoutMs = 20_000,
    viteTimeoutMs = 25_000,
  } = options;

  const vite = await startViteServer({
    repoRoot: ctx.repoRoot,
    mode: viteMode,
    timeoutMs: viteTimeoutMs,
  });
  ctx.registerCleanup(() => vite.stop());

  const bridgedCommands = nodeCommands ? await startNodeCommandBridge(ctx, nodeCommands) : {};
  const initScript = createGravityForgeInitScript({
    commands: { ...commands, ...bridgedCommands },
    seedLocalStorage,
    platform,
    agentReady,
    voiceReady,
  });

  const browser = await launchBrowserSession({
    url: reducedMotion === undefined ? vite.url : undefined,
    initScript,
    viewport,
    timeoutMs,
  });
  ctx.registerCleanup(() => browser.close());

  if (reducedMotion !== undefined) {
    await browser.send("Emulation.setEmulatedMedia", {
      features: [
        {
          name: "prefers-reduced-motion",
          value: reducedMotion ? "reduce" : "no-preference",
        },
      ],
    });
    await browser.goto(vite.url);
  }

  await browser.waitForSelector(readySelector, Math.min(timeoutMs, 15_000));
  await browser.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      })
  );

  async function setViewport(width, height, deviceScaleFactor = 1) {
    await browser.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile: false,
    });
    await browser.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
        })
    );
  }

  async function setReducedMotion(enabled) {
    await browser.send("Emulation.setEmulatedMedia", {
      features: [
        {
          name: "prefers-reduced-motion",
          value: enabled ? "reduce" : "no-preference",
        },
      ],
    });
    await browser.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => resolve(true));
        })
    );
  }

  async function pressTab(steps = 1) {
    for (let i = 0; i < steps; i += 1) {
      await browser.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
      await browser.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
    }
  }

  async function emitAudioLevel(payload) {
    return browser.evaluate((evPayload) => {
      if (!window.__GF_E2E_TAURI__) return 0;
      return window.__GF_E2E_TAURI__.emit("voice-audio-level", evPayload);
    }, payload);
  }

  async function emitAudioBurst({ durationMs = 450, hz = 30, makePayload } = {}) {
    const intervalMs = Math.max(8, Math.round(1000 / hz));
    const started = Date.now();
    let tick = 0;
    while (Date.now() - started < durationMs) {
      const payload =
        typeof makePayload === "function"
          ? makePayload(tick, Date.now() - started)
          : {
              source: "tts",
              rms: 0.72 + 0.16 * Math.sin(tick * 0.9),
              peak: 0.95,
              bands: [0.85, 0.78, 0.65, 0.55, 0.45, 0.35, 0.25, 0.15],
              phase: "SPEAKING",
              timestampMs: Date.now(),
            };
      await emitAudioLevel(payload);
      tick += 1;
      await sleep(intervalMs);
    }
  }

  async function getAudioListenerCount() {
    return browser.evaluate(() => window.__GF_E2E_TAURI__?.getListenerCount("voice-audio-level") ?? 0);
  }

  async function getInvocations() {
    return browser.evaluate(() => window.__GF_E2E_TAURI__?.getInvocations() ?? []);
  }

  async function clearInvocations() {
    return browser.evaluate(() => window.__GF_E2E_TAURI__?.clearInvocations());
  }

  function getPageErrors() {
    return browser.getPageErrors();
  }

  function getConsoleErrors() {
    return browser.getConsoleMessages().filter((m) => m.type === "error");
  }

  function assertNoPageErrors(contextLabel = "UI session") {
    const errors = getPageErrors();
    assertEqual(
      errors.length,
      0,
      `${contextLabel} had unexpected pageErrors: ${errors.map((e) => e.message).join(" | ")}`
    );
  }

  async function findNeuralCanvas() {
    return browser.evaluate(() => {
      const canvases = [...document.querySelectorAll("canvas")].filter(
        (c) => !c.closest(".monaco-editor") && !c.closest(".xterm")
      );
      const candidates = canvases.map((c) => {
        const rect = c.getBoundingClientRect();
        const style = getComputedStyle(c);
        const visible =
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number(style.opacity) > 0 &&
          rect.width > 0 &&
          rect.height > 0;
        return {
          width: c.width,
          height: c.height,
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
          visible,
          ariaLabel: c.getAttribute("aria-label") || "",
        };
      });
      const primary =
        candidates.find((c) => c.visible && c.rect.width >= 60 && c.rect.height >= 40) ??
        candidates.find((c) => c.visible) ??
        candidates[0] ??
        null;
      return {
        found: Boolean(primary && primary.visible),
        count: candidates.length,
        primary,
        candidates,
      };
    });
  }

  async function sampleNeuralFrames(frameCount = 6, intervalMs = 45) {
    return browser.evaluate(
      async (count, gapMs) => {
        const canvases = [...document.querySelectorAll("canvas")].filter(
          (c) => !c.closest(".monaco-editor") && !c.closest(".xterm")
        );
        const target =
          canvases.find((c) => {
            const r = c.getBoundingClientRect();
            const s = getComputedStyle(c);
            return s.display !== "none" && r.width >= 40 && r.height >= 30;
          }) ?? canvases[0];

        if (!target) {
          return { found: false, frames: [] };
        }

        const sampleW = Math.max(1, Math.min(160, Math.round(target.width || 160)));
        const sampleH = Math.max(1, Math.min(90, Math.round(target.height || 90)));
        const off = document.createElement("canvas");
        off.width = sampleW;
        off.height = sampleH;
        const offCtx = off.getContext("2d", { willReadFrequently: true });
        if (!offCtx) {
          return { found: true, error: "2D offscreen context unavailable", frames: [] };
        }

        const rawFrames = [];
        for (let f = 0; f < count; f += 1) {
          if (f > 0) {
            await new Promise((r) => setTimeout(r, gapMs));
            await new Promise((r) => requestAnimationFrame(r));
          }
          offCtx.clearRect(0, 0, sampleW, sampleH);
          let imgData = null;
          const native2d = target.getContext("2d");
          if (native2d && target.width <= sampleW && target.height <= sampleH && target.width > 0 && target.height > 0) {
            imgData = native2d.getImageData(0, 0, target.width, target.height);
          } else {
            offCtx.drawImage(target, 0, 0, sampleW, sampleH);
            imgData = offCtx.getImageData(0, 0, sampleW, sampleH);
          }

          const { data, width, height } = imgData;
          // Estimate background from corner pixel (0,0)
          const bgR = data[0];
          const bgG = data[1];
          const bgB = data[2];
          const bgA = data[3];

          let activePixels = 0;
          let lumSum = 0;
          const quadrants = [0, 0, 0, 0];
          const colorBuckets = new Set();
          const lumaArr = new Uint8Array(width * height);

          for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
              const i = (y * width + x) * 4;
              const r = data[i];
              const g = data[i + 1];
              const b = data[i + 2];
              const a = data[i + 3];
              const lum = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
              lumaArr[y * width + x] = lum;

              const diffBg =
                Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) + Math.abs(a - bgA);
              if (diffBg > 24 && a > 10) {
                activePixels += 1;
                lumSum += lum;
                const q = (y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0);
                quadrants[q] += 1;
                colorBuckets.add(`${r >> 4},${g >> 4},${b >> 4}`);
              }
            }
          }

          const total = width * height;
          rawFrames.push({
            width,
            height,
            nonBgRatio: total > 0 ? activePixels / total : 0,
            quadrantCoverage: quadrants.filter((q) => q > 0).length,
            distinctColorCount: colorBuckets.size,
            meanActiveLuminance: activePixels > 0 ? lumSum / activePixels : 0,
            lumaArr,
          });
        }

        function diffArrays(a, b) {
          if (!a || !b || a.length !== b.length || a.length === 0) return 0;
          let sum = 0;
          for (let i = 0; i < a.length; i += 1) {
            sum += Math.abs(a[i] - b[i]) / 255;
          }
          return sum / a.length;
        }

        let frameDeltaSum = 0;
        for (let i = 1; i < rawFrames.length; i += 1) {
          frameDeltaSum += diffArrays(rawFrames[i - 1].lumaArr, rawFrames[i].lumaArr);
        }
        const meanFrameDelta = rawFrames.length > 1 ? frameDeltaSum / (rawFrames.length - 1) : 0;
        const firstLastDelta =
          rawFrames.length > 1
            ? diffArrays(rawFrames[0].lumaArr, rawFrames[rawFrames.length - 1].lumaArr)
            : 0;

        const last = rawFrames[rawFrames.length - 1];
        const meanActiveLuminance =
          rawFrames.reduce((s, f) => s + f.meanActiveLuminance, 0) / Math.max(1, rawFrames.length);
        const nonBgRatio =
          rawFrames.reduce((s, f) => s + f.nonBgRatio, 0) / Math.max(1, rawFrames.length);

        return {
          found: true,
          width: target.width,
          height: target.height,
          nonBgRatio,
          quadrantCoverage: Math.max(...rawFrames.map((f) => f.quadrantCoverage)),
          distinctColorCount: Math.max(...rawFrames.map((f) => f.distinctColorCount)),
          meanActiveLuminance,
          meanFrameDelta,
          firstLastDelta,
          lastSampleDigest: Array.from(last.lumaArr.filter((_, idx) => idx % 4 === 0)),
          frames: rawFrames.map((f) => ({
            nonBgRatio: f.nonBgRatio,
            quadrantCoverage: f.quadrantCoverage,
            distinctColorCount: f.distinctColorCount,
            meanActiveLuminance: f.meanActiveLuminance,
          })),
        };
      },
      frameCount,
      intervalMs
    );
  }

  async function measureLayout() {
    return browser.evaluate(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const docEl = document.documentElement;

      function isVisible(el) {
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      }

      function intersectArea(a, b) {
        const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        return x * y;
      }

      const controls = [...document.querySelectorAll("button, [role='tab'], [role='menuitem'], a[href]")]
        .filter((el) => isVisible(el))
        .map((el) => ({
          label: (el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "").trim().slice(0, 40),
          rect: el.getBoundingClientRect(),
        }));

      const overlapPairs = [];
      for (let i = 0; i < controls.length; i += 1) {
        for (let j = i + 1; j < controls.length; j += 1) {
          const area = intersectArea(controls[i].rect, controls[j].rect);
          if (area > 4) {
            overlapPairs.push({
              a: controls[i].label,
              b: controls[j].label,
              area: Math.round(area),
            });
          }
        }
      }

      const clippedControls = controls.filter(
        (c) => c.rect.right > vw + 2 || c.rect.left < -2
      ).map((c) => c.label);

      return {
        scrollWidth: docEl.scrollWidth,
        innerWidth: vw,
        scrollHeight: docEl.scrollHeight,
        innerHeight: vh,
        overlapPairs,
        clippedControls,
      };
    });
  }

  async function checkLayoutOverlap() {
    const m = await measureLayout();
    return {
      ok: m.scrollWidth <= m.innerWidth && m.overlapPairs.length === 0,
      ...m,
    };
  }

  async function findClickableByPattern(regexSource, flags = "i") {
    return browser.evaluate(
      (src, fl) => {
        const rx = new RegExp(src, fl);
        const nodes = [...document.querySelectorAll("button, [role='tab'], [role='menuitem'], a")];
        for (let idx = 0; idx < nodes.length; idx += 1) {
          const el = nodes[idx];
          const s = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (s.display === "none" || s.visibility === "hidden" || r.width <= 0 || r.height <= 0) {
            continue;
          }
          if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") {
            continue;
          }
          const candidates = [
            el.textContent || "",
            el.getAttribute("aria-label") || "",
            el.getAttribute("title") || "",
            el.getAttribute("data-testid") || "",
          ].map((s) => s.trim()).filter(Boolean);
          if (candidates.some((c) => rx.test(c))) {
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (hit && !el.contains(hit) && !hit.contains(el)) {
              continue;
            }
            return {
              found: true,
              index: idx,
              text: (el.textContent || "").trim(),
              ariaLabel: el.getAttribute("aria-label") || "",
              rect: { x: cx, y: cy, width: r.width, height: r.height },
            };
          }
        }
        return { found: false };
      },
      regexSource,
      flags
    );
  }

  async function clickByPattern(regexSource, flags = "i") {
    let match = await findClickableByPattern(regexSource, flags);
    if (!match.found) {
      const menuLabels = await browser.evaluate(() =>
        [...document.querySelectorAll(".desktop-menu .menu-title")].map((item) => item.textContent?.trim()).filter(Boolean)
      );
      for (const label of menuLabels) {
        await browser.evaluate((text) => {
          [...document.querySelectorAll(".desktop-menu .menu-title")]
            .find((item) => item.textContent?.trim() === text)?.click();
        }, label);
        await new Promise((resolve) => setTimeout(resolve, 40));
        match = await findClickableByPattern(regexSource, flags);
        if (match.found) break;
      }
    }
    if (!match.found) return match;
    await browser.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: match.rect.x,
      y: match.rect.y,
      button: "left",
      clickCount: 1,
    });
    await browser.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: match.rect.x,
      y: match.rect.y,
      button: "left",
      clickCount: 1,
    });
    await browser.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
        })
    );
    return match;
  }

  const app = {
    vite,
    browser,
    setViewport,
    setReducedMotion,
    pressTab,
    emitAudioLevel,
    emitAudioBurst,
    getAudioListenerCount,
    getInvocations,
    clearInvocations,
    getPageErrors,
    getConsoleErrors,
    assertNoPageErrors,
    findNeuralCanvas,
    sampleNeuralFrames,
    measureLayout,
    checkLayoutOverlap,
    findClickableByPattern,
    clickByPattern,
  };

  return {
    browser,
    vite,
    url: vite.url,
    app,
    emitEvent: emitAudioLevel,
    getInvocations,
    clearInvocations,
    assertNoPageErrors,
    checkLayoutOverlap,
    sampleCanvasActivity: () => sampleNeuralFrames(6, 45),
  };
}

/**
 * Convenience callback wrapper around `mountUiSession` for Tier 1 / Tier 2 tests.
 */
export async function withAppBrowser(ctx, options, fn) {
  const opts = typeof options === "function" ? {} : options;
  const callback = typeof options === "function" ? options : fn;
  const session = await mountUiSession(ctx, opts);
  return callback({ browser: session.browser, vite: session.vite, app: session.app });
}

export function computeFrameDiff(sampleA, sampleB) {
  if (!Array.isArray(sampleA) || !Array.isArray(sampleB) || sampleA.length === 0 || sampleA.length !== sampleB.length) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < sampleA.length; i += 1) {
    sum += Math.abs(sampleA[i] - sampleB[i]) / 255;
  }
  return sum / sampleA.length;
}
