import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  TIERS,
  FEATURES,
  TIER_THRESHOLDS,
  defineTest,
  defineSuite,
  validateTestRegistry,
  assert,
  assertEqual,
  assertDeepEqual,
  assertIncludes,
  assertMatches,
  assertRejects,
  assertEventually,
  findRepoRoot,
  probeHttp,
  probeCargo,
  probeSqlite,
  probeBrowser,
} from "./test-contracts.mjs";
import { startMockLlmServer } from "./mock-llm-server.mjs";
import { startMockMcpServer } from "./mock-mcp-server.mjs";
import {
  createWorkspaceSandbox,
  createSqliteSandbox,
  createTauriBrowserInitScript,
  launchBrowserSession,
  launchStaticServer,
  detectAudioTools,
  generateSpeechWav,
  getActiveSandboxCount,
  resolvePlaywright,
} from "./workspace-sandbox.mjs";

async function checkContracts() {
  assertDeepEqual(TIERS, [1, 2, 3, 4], "TIERS must be [1,2,3,4]");
  assertEqual(FEATURES.length, 22, "FEATURES must cover F1..F22");
  assertEqual(TIER_THRESHOLDS.totalMinimum, 253, "Total threshold must be 253");

  const t1 = defineTest({
    id: "SC-01",
    tier: 1,
    feature: "F1",
    title: "Sample test",
    tags: ["smoke"],
    fn: () => {},
  });
  assertEqual(t1.id, "SC-01");
  assertDeepEqual(t1.features, ["F1"]);

  let threw = false;
  try {
    defineSuite([
      { id: "DUP-1", tier: 1, feature: "F1", title: "A", fn: () => {} },
      { id: "DUP-1", tier: 1, feature: "F2", title: "B", fn: () => {} },
    ]);
  } catch {
    threw = true;
  }
  assert(threw, "defineSuite must reject duplicate IDs");

  const reg = validateTestRegistry([t1], { strictThresholds: false });
  assertEqual(reg.structuralValid, true);
  assertEqual(reg.thresholdsMet, false);
  assertEqual(reg.valid, true);

  const strictReg = validateTestRegistry([t1], { strictThresholds: true });
  assertEqual(strictReg.valid, false);

  assertIncludes("gravityforge", "forge");
  assertIncludes(["a", "b"], "b");
  assertMatches("F22-T1-01", /^F\d+-T[1-4]-\d+$/);
  await assertRejects(async () => {
    throw new Error("boom");
  }, /boom/);

  let ticks = 0;
  await assertEventually(() => {
    ticks += 1;
    return ticks >= 2;
  }, { timeoutMs: 1000, intervalMs: 10 });

  const root = findRepoRoot();
  assert(fs.existsSync(path.join(root, "TEST_INFRA.md")), "findRepoRoot should locate repo root");

  const [sqliteProbe, cargoProbe, browserProbe, pwProbe] = await Promise.all([
    probeSqlite(),
    probeCargo(root),
    probeBrowser(),
    resolvePlaywright(root),
  ]);
  assert(sqliteProbe.nodeSqlite && sqliteProbe.fts5, "SQLite FTS5 probe must pass");
  assert(cargoProbe.available && cargoProbe.targets.length > 0, "Cargo metadata probe must pass");
  assert(browserProbe.cdpSupported, "Chrome CDP support must be detected");
  assert(pwProbe.available, "Browser executable resolution must succeed");
}

async function checkMockLlm() {
  const llm = await startMockLlmServer({ mode: "agentic" });
  try {
    // Health + props + models
    const health = await probeHttp(`${llm.url}/health`);
    assertEqual(health.status, 200);
    assertEqual(health.json?.status, "ok");

    llm.setHealth(503, { status: "loading model" });
    const loading = await probeHttp(`${llm.url}/health`);
    assertEqual(loading.status, 503);
    llm.setHealth(200, { status: "ok" });

    const models = await probeHttp(`${llm.baseUrlV1}/models`);
    assertEqual(models.status, 200);
    assert(Array.isArray(models.json?.data) && models.json.data.length > 0);

    // Non-streaming tool call (must serialize arguments as JSON string)
    const chatTool = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      body: {
        model: "gravityforge-mock-agentic",
        messages: [{ role: "user", content: "Square 12" }],
        tools: [{
          type: "function",
          function: {
            name: "square_number",
            parameters: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
          },
        }],
        tool_choice: "required",
        stream: false,
      },
    });
    assertEqual(chatTool.status, 200);
    const tc = chatTool.json?.choices?.[0]?.message?.tool_calls?.[0];
    assertEqual(tc?.type, "function");
    assertEqual(tc?.function?.name, "square_number");
    assertEqual(typeof tc?.function?.arguments, "string");
    assertDeepEqual(JSON.parse(tc.function.arguments), { value: 12 });

    // SSE streaming + usage + fragmented tool call
    const sseRes = await fetch(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gravityforge-mock-agentic",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe image" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    assertEqual(sseRes.status, 200);
    const sseText = await sseRes.text();
    assertIncludes(sseText, "data: ");
    assertIncludes(sseText, "data: [DONE]");

    const reqs = await llm.waitForRequests(2, 2000);
    const imageReq = reqs[reqs.length - 1];
    assertEqual(imageReq.hasImages, true);
    assertEqual(imageReq.imagePartCount, 1);

    // Non-agentic mode rejects tool_choice: "required"
    llm.setMode("non-agentic");
    const nonAgenticFail = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      body: {
        model: "qwen3-8b-mock",
        messages: [{ role: "user", content: "Call a tool" }],
        tools: [{ type: "function", function: { name: "echo", parameters: { type: "object" } } }],
        tool_choice: "required",
      },
    });
    assertEqual(nonAgenticFail.status, 400);

    // Strict cloud rejects top_k / missing key
    llm.setMode("agentic");
    llm.setStrictCloud(true);
    llm.setRequireApiKey("secret-e2e-key");
    const unauth = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      body: { model: "gpt-mock", messages: [{ role: "user", content: "hi" }] },
    });
    assertEqual(unauth.status, 401);

    const forbidden = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer secret-e2e-key" },
      body: {
        model: "gpt-mock",
        messages: [{ role: "user", content: "hi" }],
        top_k: 20,
        repetition_penalty: 1.05,
      },
    });
    assertEqual(forbidden.status, 400);
    assertDeepEqual(forbidden.json?.error?.forbiddenFields, ["top_k", "repetition_penalty"]);

    // retryAfterOnce recovery
    llm.setStrictCloud(false);
    llm.setRequireApiKey(null);
    llm.enqueue({ retryAfterOnce: true, status: 503, content: "Recovered cleanly" });
    const firstTry = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      body: { model: "m", messages: [{ role: "user", content: "retry test" }] },
    });
    assertEqual(firstTry.status, 503);
    const secondTry = await probeHttp(`${llm.baseUrlV1}/chat/completions`, {
      method: "POST",
      body: { model: "m", messages: [{ role: "user", content: "retry test" }] },
    });
    assertEqual(secondTry.status, 200);
    assertEqual(secondTry.json?.choices?.[0]?.message?.content, "Recovered cleanly");

    // Ollama native endpoints
    const tags = await probeHttp(`${llm.url}/api/tags`);
    assertEqual(tags.status, 200);
    assert(Array.isArray(tags.json?.models) && tags.json.models.length > 0);
    const show = await probeHttp(`${llm.url}/api/show`, {
      method: "POST",
      body: { model: "qwen3-8b-mock" },
    });
    assertEqual(show.status, 200);
    assertIncludes(show.json?.capabilities, "tools");

    const ollamaStream = await fetch(`${llm.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen3-8b-mock",
        messages: [{ role: "user", content: "hello ollama" }],
        stream: true,
      }),
    });
    assertEqual(ollamaStream.status, 200);
    const ndjsonLines = (await ollamaStream.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert(ndjsonLines.length >= 2);
    assertEqual(ndjsonLines[ndjsonLines.length - 1].done, true);
  } finally {
    await llm.close();
  }
}

async function checkMockMcp() {
  // 1. HTTP transport
  const mcp = await startMockMcpServer({ slowMs: 25 });
  try {
    const health = await probeHttp(mcp.healthUrl);
    assertEqual(health.status, 200);
    assertEqual(health.json?.status, "ok");

    const init = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    });
    assertEqual(init.status, 200);
    assertEqual(init.json?.result?.serverInfo?.name, "gravityforge-mock-mcp");

    const notif = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    assertEqual(notif.status, 202);

    const list = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    const toolNames = list.json?.result?.tools?.map((t) => t.name) ?? [];
    assertIncludes(toolNames, "echo_tool");
    assertIncludes(toolNames, "add_numbers");
    assertIncludes(toolNames, "fail_tool");
    assertIncludes(toolNames, "slow_tool");

    const echo = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo_tool", arguments: { message: "ping-pong" } } },
    });
    assertEqual(echo.json?.result?.content?.[0]?.text, "ping-pong");

    const add = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "add_numbers", arguments: { a: 17, b: 25 } } },
    });
    assertEqual(add.json?.result?.structuredContent?.sum, 42);

    const failTool = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fail_tool", arguments: { reason: "boom" } } },
    });
    assertEqual(failTool.json?.result?.isError, true);

    const failRpc = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "fail_tool", arguments: { mode: "rpc", reason: "rpc-boom" } } },
    });
    assertEqual(failRpc.json?.error?.code, -32603);

    const missing = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 7, method: "nonexistent/method" },
    });
    assertEqual(missing.json?.error?.code, -32601);

    const resRead = await probeHttp(mcp.mcpUrl, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "mock://readme" } },
    });
    assertIncludes(resRead.json?.result?.contents?.[0]?.text, "GravityForge");

    assert(mcp.getCalls().length >= 8, "MCP HTTP should record call logs");
  } finally {
    await mcp.close();
  }

  // 2. Real stdio child-process transport
  const mcpScript = path.join(import.meta.dirname, "mock-mcp-server.mjs");
  const child = spawn(process.execPath, ["--no-warnings", mcpScript, "--stdio", "--slow-ms", "15"], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutLines = [];
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) stdoutLines.push(JSON.parse(line));
    }
  });

  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "slow_tool", arguments: { delayMs: 10 } } },
    { jsonrpc: "2.0", id: 4, method: "resources/list" },
    { jsonrpc: "2.0", id: 5, method: "unknown/op" },
  ];
  for (const r of requests) {
    child.stdin.write(`${JSON.stringify(r)}\n`);
  }
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  assertEqual(exitCode, 0, "Stdio MCP child must exit with code 0");
  assertEqual(stdoutLines.length, 5, "Stdio MCP must respond to 5 requests and suppress notification");
  assertEqual(stdoutLines[0].id, 1);
  assertEqual(stdoutLines[1].id, 2);
  assertIncludes(stdoutLines[2].result?.content?.[0]?.text, "completed");
  assertEqual(stdoutLines[3].result?.resources?.[0]?.uri, "mock://readme");
  assertEqual(stdoutLines[4].error?.code, -32601);
}

async function checkWorkspaceSandboxAndBrowser() {
  let leakedRoot = null;
  const sb = await createWorkspaceSandbox({
    files: { "README.md": "# Sandbox\n", "src/main.txt": "hello\n" },
    initGit: true,
  });
  leakedRoot = sb.root;

  try {
    assert(sb.exists("README.md"));
    await sb.writeFile("src/extra.txt", "world\n");
    const statusBefore = await sb.git(["status", "--short"]);
    assertIncludes(statusBefore.stdout, "?? src/extra.txt");
    await sb.git(["add", "src/extra.txt"]);
    await sb.git(["commit", "-m", "Add extra"]);
    const logOut = await sb.git(["log", "--oneline"]);
    assertIncludes(logOut.stdout, "Add extra");

    let escaped = false;
    try {
      sb.resolve("../outside.txt");
    } catch {
      escaped = true;
    }
    assert(escaped, "Workspace sandbox must block path traversal");

    // SQLite WAL + FTS5 + reopen + CLI query
    const db = sb.createSqlite("test.db");
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(body);");
    db.run("INSERT INTO items (name) VALUES (?)", "alpha");
    db.run("INSERT INTO docs (body) VALUES (?)", "gravityforge neural audio pipeline");
    db.reopen();
    const row = db.get("SELECT name FROM items WHERE id = 1");
    assertEqual(row?.name, "alpha");
    const ftsRow = db.get("SELECT body FROM docs WHERE docs MATCH ?", "neural");
    assertIncludes(ftsRow?.body, "neural");
    const cliRows = await db.queryCli("SELECT name FROM items;");
    assertEqual(cliRows[0]?.name, "alpha");

    // Voice / espeak-ng WAV
    const audioTools = await detectAudioTools();
    assert(audioTools.espeakNg.available, "espeak-ng must be available");
    const wav = await generateSpeechWav({
      text: "GravityForge neural test",
      outputPath: sb.resolve("voice-test.wav"),
    });
    assert(wav.bytes > 1000, "Generated WAV must be non-trivial");
    assertEqual(wav.header.sampleRate, 22050);
    assertEqual(wav.header.bitsPerSample, 16);
    assertEqual(wav.header.channels, 1);

    // Static server + Tauri init script + Chrome CDP browser session
    await sb.writeFile(
      "web/index.html",
      `<!doctype html>
<html>
<head><meta charset="utf-8"><title>GF E2E</title></head>
<body>
  <canvas id="nn" width="320" height="180"></canvas>
  <button id="btn">Trigger</button>
  <input id="inp" type="text" />
  <div id="out"></div>
  <script type="module">
    const canvas = document.getElementById("nn");
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(10, 10, 40, 40);
    window.__canvasOk = Boolean(ctx);
    window.__audioEvents = [];
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const cbId = window.__TAURI_INTERNALS__.transformCallback((ev) => {
      window.__audioEvents.push(ev.payload);
    });
    await invoke("plugin:event|listen", { event: "voice-audio-level", handler: cbId });
    window.__voiceStatus = await invoke("voice_status");
    document.getElementById("btn").addEventListener("click", () => {
      document.getElementById("out").textContent = document.getElementById("inp").value;
    });
  </script>
</body>
</html>`
    );

    const staticSrv = await launchStaticServer(sb.resolve("web"));
    sb.registerCleanup(() => staticSrv.close());

    const initScript = createTauriBrowserInitScript({
      commands: {
        voice_status: () => ({ phase: "READY", ready: true, error: null }),
      },
    });

    const browser = await launchBrowserSession({
      url: staticSrv.url,
      initScript,
    });
    sb.registerCleanup(() => browser.close());

    await browser.waitForSelector("#nn");
    await browser.type("#inp", "hello-cdp");
    await browser.click("#btn");

    const result = await browser.evaluate(() => {
      window.__GF_E2E_TAURI__.emit("voice-audio-level", { source: "tts", rms: 0.42 });
      return {
        firstRun: window.localStorage.getItem("gravityforge.first-run.v1"),
        canvasOk: window.__canvasOk,
        voicePhase: window.__voiceStatus?.phase,
        audioEvents: window.__audioEvents,
        outText: document.getElementById("out")?.textContent,
      };
    });

    assertEqual(result.firstRun, "complete");
    assertEqual(result.canvasOk, true);
    assertEqual(result.voicePhase, "READY");
    assertEqual(result.audioEvents.length, 1);
    assertEqual(result.audioEvents[0].rms, 0.42);
    assertEqual(result.outText, "hello-cdp");

    const shot = await browser.screenshot();
    assert(shot.buffer.length > 500, "Screenshot PNG must be non-empty");
    assertEqual(browser.getPageErrors().length, 0, "Browser pageErrors must be empty");

    // Verify zero-config createSqliteSandbox also cleans up cleanly
    const standaloneDb = createSqliteSandbox();
    const standalonePath = standaloneDb.dbPath;
    standaloneDb.exec("CREATE TABLE t (x INT); INSERT INTO t VALUES (1);");
    assertEqual(standaloneDb.get("SELECT x FROM t")?.x, 1);
    await standaloneDb.cleanup();
    assertEqual(fs.existsSync(path.dirname(standalonePath)), false, "Standalone SQLite temp dir must be removed");
  } finally {
    await sb.cleanup();
  }

  assertEqual(fs.existsSync(leakedRoot), false, "Workspace sandbox dir must be removed after cleanup()");
  assertEqual(getActiveSandboxCount(), 0, "Zero active sandboxes should remain");
}

export async function runFixturesSelfCheck(options = {}) {
  const { silent = false } = options;
  const checks = [
    { name: "test-contracts", fn: checkContracts },
    { name: "mock-llm-server", fn: checkMockLlm },
    { name: "mock-mcp-server", fn: checkMockMcp },
    { name: "workspace-sandbox-and-cdp", fn: checkWorkspaceSandboxAndBrowser },
  ];

  const results = [];
  let passed = 0;
  let failed = 0;

  for (const check of checks) {
    const started = Date.now();
    try {
      await check.fn();
      const durationMs = Date.now() - started;
      passed += 1;
      results.push({ name: check.name, status: "passed", durationMs });
      if (!silent) {
        process.stdout.write(`PASS ${check.name} (${durationMs}ms)\n`);
      }
    } catch (err) {
      const durationMs = Date.now() - started;
      failed += 1;
      const error = err instanceof Error ? err.stack || err.message : String(err);
      results.push({ name: check.name, status: "failed", durationMs, error });
      if (!silent) {
        process.stderr.write(`FAIL ${check.name} (${durationMs}ms): ${error}\n`);
      }
    }
  }

  return {
    ok: failed === 0,
    passed,
    failed,
    total: checks.length,
    results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runFixturesSelfCheck({ silent: false });
  process.exit(report.ok ? 0 : 1);
}
