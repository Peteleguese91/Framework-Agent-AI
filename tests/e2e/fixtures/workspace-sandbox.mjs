import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { findRepoRoot } from "./test-contracts.mjs";

const execFileAsync = promisify(execFile);
const activeSandboxes = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getActiveSandboxCount() {
  return activeSandboxes.size;
}

export async function cleanupAllSandboxes() {
  const list = [...activeSandboxes];
  for (const sb of list) {
    try {
      await sb.cleanup();
    } catch {
      // Best-effort emergency cleanup
    }
  }
}

export function getFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

export async function killProcessTree(child, graceMs = 2000) {
  if (!child || child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;

  const targetPid = child.pid;
  const sendSig = (sig) => {
    try {
      process.kill(-targetPid, sig);
    } catch {
      try {
        process.kill(targetPid, sig);
      } catch {
        // Process already exited
      }
    }
  };

  sendSig("SIGTERM");

  const exited = await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, graceMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });

  if (!exited) {
    sendSig("SIGKILL");
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const fallback = setTimeout(resolve, 1000);
      child.once("exit", () => {
        clearTimeout(fallback);
        resolve();
      });
    });
  }
}

export function runProcess(cmd, args = [], options = {}) {
  const {
    cwd,
    env,
    stdin,
    timeoutMs = 30_000,
    maxOutputBytes = 2 * 1024 * 1024,
  } = options;

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child, 1000).catch(() => {});
        }, timeoutMs)
      : null;

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < maxOutputBytes) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes < maxOutputBytes) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.once("error", (err) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        code: code ?? (timedOut ? 124 : 1),
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });

    if (stdin !== undefined && stdin !== null) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

// ============================================================================
// Temp Workspace & Git Sandbox
// ============================================================================

export async function createWorkspaceSandbox(options = {}) {
  const {
    prefix = "gf-e2e-",
    files = {},
    initGit = false,
    gitUser = { name: "GravityForge E2E", email: "e2e@gravityforge.local" },
    initialCommit = true,
  } = options;

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const cleanups = [];
  let cleaned = false;

  function resolveInside(...parts) {
    const target = path.resolve(root, ...parts);
    const rel = path.relative(root, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes workspace sandbox: ${parts.join("/")}`);
    }
    return target;
  }

  async function writeFile(relPath, content) {
    const full = resolveInside(relPath);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content);
    return full;
  }

  async function readFile(relPath, encoding = "utf8") {
    const full = resolveInside(relPath);
    return fsp.readFile(full, encoding);
  }

  function exists(relPath) {
    return fs.existsSync(resolveInside(relPath));
  }

  async function mkdir(relPath) {
    const full = resolveInside(relPath);
    await fsp.mkdir(full, { recursive: true });
    return full;
  }

  async function remove(relPath) {
    const full = resolveInside(relPath);
    await fsp.rm(full, { recursive: true, force: true });
  }

  async function listFiles(relDir = ".") {
    const base = resolveInside(relDir);
    const out = [];
    async function walk(dir) {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          out.push(path.relative(base, full));
        }
      }
    }
    if (fs.existsSync(base)) {
      await walk(base);
    }
    return out;
  }

  async function git(args, gitOpts = {}) {
    const res = await runProcess("git", args, {
      cwd: root,
      timeoutMs: gitOpts.timeoutMs ?? 15_000,
      env: {
        LC_ALL: "C",
        LANG: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        ...(gitOpts.env ?? {}),
      },
    });
    if (gitOpts.allowFailure !== true && res.code !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed (code ${res.code}): ${res.stderr || res.stdout}`
      );
    }
    return res;
  }

  async function initGitRepo(repoOpts = {}) {
    const user = repoOpts.gitUser ?? gitUser;
    const doCommit = repoOpts.initialCommit ?? initialCommit;
    await git(["init", "-b", "main"], { allowFailure: true });
    if (!fs.existsSync(path.join(root, ".git"))) {
      await git(["init"]);
    }
    await git(["config", "user.name", user.name]);
    await git(["config", "user.email", user.email]);
    if (doCommit) {
      const currentFiles = await listFiles(".");
      if (currentFiles.length > 0) {
        await git(["add", "-A"]);
        await git(["commit", "-m", "Initial sandbox commit"]);
      } else {
        await git(["commit", "--allow-empty", "-m", "Initial empty sandbox commit"]);
      }
    }
  }

  function registerCleanup(fn) {
    if (typeof fn === "function") {
      cleanups.push(fn);
    }
  }

  function createSqlite(filename = "state.db") {
    const dbPath = resolveInside(filename);
    const dbSandbox = createSqliteSandbox({ dbPath, ownTempDir: false });
    registerCleanup(() => dbSandbox.close());
    return dbSandbox;
  }

  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    activeSandboxes.delete(sandbox);
    const errors = [];
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch (err) {
        errors.push(err);
      }
    }
    await fsp.rm(root, { recursive: true, force: true });
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  const sandbox = {
    root,
    resolve: resolveInside,
    writeFile,
    readFile,
    exists,
    mkdir,
    remove,
    listFiles,
    git,
    initGitRepo,
    createSqlite,
    registerCleanup,
    cleanup,
  };

  activeSandboxes.add(sandbox);

  try {
    for (const [relPath, content] of Object.entries(files)) {
      await writeFile(relPath, content);
    }
    if (initGit) {
      await initGitRepo();
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  return sandbox;
}

// ============================================================================
// SQLite Sandbox (node:sqlite + WAL + FTS5 + CLI query)
// ============================================================================

export function createSqliteSandbox(dbPathOrOptions = {}) {
  let dbPath;
  let tempDir = null;
  let ownTempDir = false;

  if (typeof dbPathOrOptions === "string") {
    dbPath = dbPathOrOptions;
  } else {
    const opts = dbPathOrOptions || {};
    if (opts.dbPath) {
      dbPath = opts.dbPath;
      ownTempDir = Boolean(opts.ownTempDir);
    } else if (opts.dir) {
      dbPath = path.join(opts.dir, opts.filename ?? "e2e.db");
      ownTempDir = false;
    } else {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gf-e2e-sqlite-"));
      dbPath = path.join(tempDir, opts.filename ?? "e2e.db");
      ownTempDir = true;
    }
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  function openDb() {
    const instance = new DatabaseSync(dbPath);
    instance.exec("PRAGMA journal_mode = WAL;");
    instance.exec("PRAGMA foreign_keys = ON;");
    instance.exec("PRAGMA busy_timeout = 5000;");
    return instance;
  }

  let db = openDb();
  let closed = false;

  function ensureOpen() {
    if (closed || !db) {
      throw new Error(`SQLite sandbox is closed (${dbPath})`);
    }
    return db;
  }

  const handle = {
    dbPath,
    get db() {
      return ensureOpen();
    },
    exec(sql) {
      return ensureOpen().exec(sql);
    },
    prepare(sql) {
      return ensureOpen().prepare(sql);
    },
    run(sql, ...params) {
      return ensureOpen().prepare(sql).run(...params);
    },
    get(sql, ...params) {
      return ensureOpen().prepare(sql).get(...params);
    },
    all(sql, ...params) {
      return ensureOpen().prepare(sql).all(...params);
    },
    reopen() {
      if (db && !closed) {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      closed = false;
      db = openDb();
      return handle;
    },
    async queryCli(sql) {
      const res = await runProcess("sqlite3", ["-json", dbPath, sql], { timeoutMs: 10_000 });
      if (res.code !== 0) {
        throw new Error(`sqlite3 CLI failed (code ${res.code}): ${res.stderr || res.stdout}`);
      }
      const trimmed = res.stdout.trim();
      return trimmed ? JSON.parse(trimmed) : [];
    },
    close() {
      if (closed) return;
      closed = true;
      if (db) {
        try {
          db.close();
        } catch {
          // ignore already closed
        }
        db = null;
      }
    },
    async cleanup() {
      handle.close();
      if (ownTempDir && tempDir) {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    },
  };

  return handle;
}

// ============================================================================
// Vite Dev / Preview & Static Server Launchers
// ============================================================================

export async function startViteServer(options = {}) {
  const {
    repoRoot = findRepoRoot(),
    mode = "auto",
    host = "127.0.0.1",
    port: requestedPort,
    timeoutMs = 20_000,
  } = options;

  const viteBin = path.join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  if (!fs.existsSync(viteBin)) {
    throw new Error(
      `Root node_modules/vite not found at ${viteBin}. Run 'npm install' in ${repoRoot} first.`
    );
  }

  const distIndex = path.join(repoRoot, "dist", "index.html");
  let resolvedMode = mode;
  if (mode === "auto") {
    resolvedMode = fs.existsSync(distIndex) ? "preview" : "dev";
  } else if (mode === "preview" && !fs.existsSync(distIndex)) {
    throw new Error(
      `Vite preview requested but ${distIndex} does not exist. Run 'npm run build' in ${repoRoot} first.`
    );
  } else if (mode !== "dev" && mode !== "preview") {
    throw new TypeError(`Invalid Vite mode '${mode}' (expected "auto", "dev", or "preview")`);
  }

  const port = requestedPort ?? (await getFreePort(host));
  const args =
    resolvedMode === "preview"
      ? [viteBin, "preview", "--host", host, "--port", String(port), "--strictPort"]
      : [viteBin, "--host", host, "--port", String(port), "--strictPort"];

  const logs = [];
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, FORCE_COLOR: "0" },
  });

  child.stdout.on("data", (d) => logs.push(d.toString("utf8")));
  child.stderr.on("data", (d) => logs.push(d.toString("utf8")));

  const url = `http://${host}:${port}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (child.exitCode !== null) {
      throw new Error(
        `Vite ${resolvedMode} exited prematurely with code ${child.exitCode}:\n${logs.join("")}`
      );
    }
    try {
      const res = await fetch(`${url}/`);
      if (res.ok) {
        break;
      }
    } catch {
      // Wait for server bind
    }
    if (Date.now() >= deadline) {
      await killProcessTree(child);
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for Vite ${resolvedMode} at ${url}:\n${logs.join("")}`
      );
    }
    await sleep(100);
  }

  return {
    url,
    host,
    port,
    mode: resolvedMode,
    pid: child.pid,
    getLogs: () => logs.join(""),
    stop: async () => {
      await killProcessTree(child);
    },
  };
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

export async function launchStaticServer(rootDir, options = {}) {
  let host = options.host ?? "127.0.0.1";
  let port = options.port ?? 0;
  const resolvedRoot = path.resolve(rootDir);

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", `http://${host}:${port || 80}`);
      let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
      if (!relPath) relPath = "index.html";
      let target = path.resolve(resolvedRoot, relPath);
      const relCheck = path.relative(resolvedRoot, target);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        target = path.join(target, "index.html");
      }
      if (!fs.existsSync(target)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const data = await fsp.readFile(target);
      res.writeHead(200, {
        "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
        "content-length": data.length,
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr && typeof addr === "object") {
        host = addr.address === "::" ? "127.0.0.1" : addr.address;
        port = addr.port;
      }
      resolve();
    });
  });

  return {
    host,
    port,
    url: `http://${host}:${port}`,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// ============================================================================
// Tauri v2 Browser Init Script & Headless Chrome CDP / Playwright
// ============================================================================

export function createTauriBrowserInitScript(options = {}) {
  const {
    commands = {},
    seedLocalStorage = { "gravityforge.first-run.v1": "complete" },
    platform = "linux",
  } = options;

  const serializedHandlers = [];
  for (const [cmd, handler] of Object.entries(commands)) {
    if (typeof handler === "function") {
      serializedHandlers.push(`${JSON.stringify(cmd)}: (${handler.toString()})`);
    } else {
      serializedHandlers.push(`${JSON.stringify(cmd)}: () => (${JSON.stringify(handler)})`);
    }
  }

  return `(() => {
  if (window.__GF_E2E_TAURI__) return;

  const seed = ${JSON.stringify(seedLocalStorage)};
  try {
    if (seed && typeof window.localStorage !== "undefined") {
      for (const [k, v] of Object.entries(seed)) {
        window.localStorage.setItem(k, String(v));
      }
    }
  } catch {
    // Ignore opaque-origin storage errors
  }

  let nextCallbackId = 1;
  let nextListenerId = 1;
  const callbacks = new Map();
  const eventListeners = new Map();
  const invocations = [];

  const defaultCommands = {
    workspace_status: () => ({ open: false, root: null, name: null }),
    local_runtime_status: () => ({
      state: "stopped",
      running: false,
      baseUrl: null,
      model: null,
      error: null,
    }),
    local_runtime_hardware_profile: () => ({
      platform: ${JSON.stringify(platform)},
      cpuCores: 8,
      memoryMb: 16384,
      gpuName: "Mock GPU",
      vramMb: 8192,
      recommendedBackend: "cpu",
    }),
    local_runtime_discovery: () => ({
      binaryFound: false,
      models: [],
      runtimeDir: null,
    }),
    computer_status: () => ({
      platform: ${JSON.stringify(platform)},
      displayServer: "wayland",
      available: true,
      screenCapture: true,
      inputControl: true,
    }),
    voice_status: () => ({
      phase: "IDLE",
      ready: true,
      sttModelLoaded: true,
      ttsAvailable: true,
      error: null,
    }),
    voice_devices: () => ({
      inputs: [{ id: "mock-mic", name: "Mock Microphone", isDefault: true }],
      outputs: [{ id: "mock-spk", name: "Mock Speaker", isDefault: true }],
    }),
    voice_hardware_recommendation: () => ({
      backend: "cpal",
      recommendedSttModel: "base.en",
      recommendedTtsVoice: "en",
      estimatedLatencyMs: 180,
    }),
    db_list_sessions: () => [],
    db_list_provider_profiles: () => [],
    db_get_setting: () => null,
    db_set_setting: () => null,
    db_query_audit: () => [],
    git_status: () => ({ isRepo: false, branch: null, changed: [], staged: [], untracked: [] }),
    memory_stats: () => ({ totalChunks: 0, totalDocuments: 0 }),
    mcp_list_servers: () => [],
  };

  const customCommands = {
    ${serializedHandlers.join(",\n    ")}
  };

  function emitEvent(eventName, payload) {
    const listeners = eventListeners.get(eventName);
    if (!listeners) return 0;
    let delivered = 0;
    for (const [listenerId, cbId] of listeners.entries()) {
      const entry = callbacks.get(cbId);
      if (entry && typeof entry.fn === "function") {
        entry.fn({ event: eventName, id: listenerId, payload });
        delivered += 1;
        if (entry.once) {
          callbacks.delete(cbId);
        }
      }
    }
    return delivered;
  }

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, eventId) {
      const listeners = eventListeners.get(event);
      if (listeners) {
        listeners.delete(eventId);
        if (listeners.size === 0) eventListeners.delete(event);
      }
    },
  };

  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
    transformCallback(callback, once = false) {
      const id = nextCallbackId++;
      callbacks.set(id, { fn: callback, once: Boolean(once) });
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    convertFileSrc(filePath, protocol = "asset") {
      return protocol + "://localhost/" + encodeURIComponent(String(filePath));
    },
    async invoke(cmd, args = {}, _options = {}) {
      invocations.push({ cmd, args, timestampMs: Date.now() });

      if (cmd === "plugin:event|listen") {
        const eventName = args.event;
        const handlerId = args.handler;
        const listenerId = nextListenerId++;
        if (!eventListeners.has(eventName)) {
          eventListeners.set(eventName, new Map());
        }
        eventListeners.get(eventName).set(listenerId, handlerId);
        return listenerId;
      }

      if (cmd === "plugin:event|unlisten") {
        const listeners = eventListeners.get(args.event);
        if (listeners) {
          listeners.delete(args.eventId);
        }
        return null;
      }

      if (cmd === "plugin:event|emit") {
        emitEvent(args.event, args.payload);
        return null;
      }

      if (cmd === "plugin:dialog|open") {
        if (typeof customCommands["plugin:dialog|open"] === "function") {
          return customCommands["plugin:dialog|open"](args);
        }
        return null;
      }

      if (Object.prototype.hasOwnProperty.call(customCommands, cmd)) {
        const handler = customCommands[cmd];
        return typeof handler === "function" ? await handler(args) : handler;
      }

      if (Object.prototype.hasOwnProperty.call(defaultCommands, cmd)) {
        return defaultCommands[cmd](args);
      }

      return null;
    },
  };

  window.__GF_E2E_TAURI__ = {
    emit(eventName, payload) {
      return emitEvent(eventName, payload);
    },
    setCommand(cmd, valueOrFn) {
      customCommands[cmd] = typeof valueOrFn === "function" ? valueOrFn : () => valueOrFn;
    },
    getInvocations() {
      return invocations.slice();
    },
    clearInvocations() {
      invocations.length = 0;
    },
    getListenerCount(eventName) {
      return eventListeners.get(eventName)?.size ?? 0;
    },
  };
})();`;
}

export function detectChromeBinary(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function resolvePlaywright(repoRoot = findRepoRoot()) {
  const nodeCandidates = [
    process.env.PLAYWRIGHT_NODE_PATH,
    path.join(repoRoot, "node_modules", "playwright", "index.mjs"),
    path.join(repoRoot, "node_modules", "playwright-core", "index.mjs"),
    path.join(repoRoot, "tests", "e2e", "node_modules", "playwright-core", "index.mjs"),
    "/home/francesco/.local/lib/python3.14/site-packages/playwright/driver/package/index.mjs",
  ].filter(Boolean);

  let nodeDriverPath = null;
  for (const candidate of nodeCandidates) {
    if (fs.existsSync(candidate)) {
      nodeDriverPath = candidate;
      break;
    }
  }

  let pythonPlaywright = false;
  try {
    const { stdout } = await execFileAsync(
      "python3",
      ["-c", "import playwright; print('ok')"],
      { timeout: 5000 }
    );
    pythonPlaywright = stdout.trim() === "ok";
  } catch {
    pythonPlaywright = false;
  }

  const executablePath = detectChromeBinary();
  return {
    available: Boolean(executablePath),
    executablePath,
    nodeDriverPath,
    pythonPlaywright,
  };
}

export async function launchBrowserSession(options = {}) {
  const {
    chromePath: explicitChromePath,
    url,
    html,
    initScript,
    headless = true,
    viewport = { width: 1440, height: 900 },
    timeoutMs = 15_000,
  } = options;

  const chromePath = detectChromeBinary(explicitChromePath);
  if (!chromePath) {
    throw new Error(
      "No Chrome/Chromium binary found (checked CHROME_BIN, /usr/bin/google-chrome, /usr/bin/chromium)"
    );
  }

  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Node globalThis.WebSocket is required for zero-dep CDP browser sessions");
  }

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gf-e2e-chrome-"));
  let internalHtml = "<!doctype html><html><body></body></html>";
  let internalServer = null;

  async function ensureInternalHtmlServer() {
    if (internalServer) return internalServer.url;
    let host = "127.0.0.1";
    let port = 0;
    const srv = http.createServer((req, res) => {
      if ((req.url || "/") === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(internalHtml),
      });
      res.end(internalHtml);
    });
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, host, () => {
        srv.removeListener("error", reject);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          host = addr.address === "::" ? "127.0.0.1" : addr.address;
          port = addr.port;
        }
        resolve();
      });
    });
    internalServer = {
      url: `http://${host}:${port}/`,
      close: () =>
        new Promise((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    };
    return internalServer.url;
  }

  const args = [
    ...(headless ? ["--headless=new"] : []),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--window-size=${viewport.width},${viewport.height}`,
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ];

  const chromeLogs = [];
  const child = spawn(chromePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let ws = null;
  let nextRpcId = 1;
  const pendingRpc = new Map();
  const consoleMessages = [];
  const pageErrors = [];
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    for (const [, pending] of pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser session closed"));
    }
    pendingRpc.clear();
    if (ws && ws.readyState === globalThis.WebSocket.OPEN) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    await killProcessTree(child, 2000);
    if (internalServer) {
      await internalServer.close();
      internalServer = null;
    }
    await fsp.rm(profileDir, { recursive: true, force: true });
  }

  try {
    const debugPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools port:\n${chromeLogs.join("")}`));
      }, timeoutMs);

      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        chromeLogs.push(text);
        const match = text.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          child.stderr.off("data", onData);
          resolve(Number(match[1]));
        }
      };

      child.stderr.on("data", onData);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (${code}):\n${chromeLogs.join("")}`));
      });
    });

    let pageTarget = null;
    const targetDeadline = Date.now() + timeoutMs;
    while (Date.now() < targetDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (res.ok) {
          const list = await res.json();
          pageTarget = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (pageTarget) break;
        }
      } catch {
        // retry
      }
      await sleep(50);
    }

    if (!pageTarget) {
      throw new Error(`No CDP page target found on port ${debugPort}`);
    }

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Chrome CDP WebSocket")), timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev?.message ?? "connection failed"}`));
      });
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const pending = pendingRpc.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          pendingRpc.delete(msg.id);
          if (msg.error) {
            pending.reject(new Error(`CDP ${pending.method} error: ${msg.error.message}`));
          } else {
            pending.resolve(msg.result ?? {});
          }
        }
        return;
      }

      if (msg.method === "Runtime.consoleAPICalled") {
        const text = (msg.params?.args ?? [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ");
        consoleMessages.push({
          type: msg.params?.type ?? "log",
          text,
          timestamp: msg.params?.timestamp ?? Date.now(),
        });
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails;
        const message =
          details?.exception?.description ??
          details?.text ??
          "Uncaught page exception";
        pageErrors.push({
          message,
          lineNumber: details?.lineNumber,
          columnNumber: details?.columnNumber,
        });
      }
    });

    function send(method, params = {}, rpcTimeoutMs = timeoutMs) {
      if (!ws || ws.readyState !== globalThis.WebSocket.OPEN) {
        return Promise.reject(new Error("CDP WebSocket is not open"));
      }
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpc.delete(id);
          reject(new Error(`CDP command '${method}' timed out after ${rpcTimeoutMs}ms`));
        }, rpcTimeoutMs);
        pendingRpc.set(id, { method, resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    await send("Page.enable");
    await send("Runtime.enable");
    await send("DOM.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    async function addInitScript(script) {
      const source = typeof script === "function" ? `(${script.toString()})();` : String(script);
      await send("Page.addScriptToEvaluateOnNewDocument", { source });
    }

    async function evaluate(fnOrExpr, ...evalArgs) {
      const expression =
        typeof fnOrExpr === "function"
          ? `(${fnOrExpr.toString()})(${evalArgs.map((a) => JSON.stringify(a)).join(", ")})`
          : String(fnOrExpr);
      const res = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const msg =
          res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "Evaluation threw an exception";
        throw new Error(`Browser evaluate failed: ${msg}`);
      }
      return res.result?.value;
    }

    async function waitForReady(waitTimeoutMs = timeoutMs) {
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() < deadline) {
        try {
          const state = await evaluate(() => document.readyState);
          if (state === "complete" || state === "interactive") {
            return;
          }
        } catch {
          // frame still navigating
        }
        await sleep(40);
      }
      throw new Error(`Timed out waiting for document.readyState after ${waitTimeoutMs}ms`);
    }

    async function goto(targetUrl) {
      const nav = await send("Page.navigate", { url: targetUrl });
      if (nav.errorText) {
        throw new Error(`Navigation to ${targetUrl} failed: ${nav.errorText}`);
      }
      await waitForReady();
    }

    async function setContent(htmlContent) {
      internalHtml = String(htmlContent);
      const localUrl = await ensureInternalHtmlServer();
      await goto(localUrl);
    }

    async function waitForSelector(selector, waitTimeoutMs = 10_000) {
      const deadline = Date.now() + waitTimeoutMs;
      while (Date.now() < deadline) {
        const found = await evaluate((sel) => Boolean(document.querySelector(sel)), selector);
        if (found) return true;
        await sleep(50);
      }
      const body = await evaluate(() => (document.body?.innerText ?? "").slice(0, 800)).catch(() => "");
      throw new Error(`Timed out waiting for selector '${selector}' (${waitTimeoutMs}ms). Body: ${JSON.stringify(body)}. Page errors: ${JSON.stringify(pageErrors.slice(-5))}`);
    }

    async function click(selector) {
      await waitForSelector(selector);
      const rect = await evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const box = el.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2, width: box.width, height: box.height };
      }, selector);

      if (rect && rect.width > 0 && rect.height > 0) {
        await send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: rect.x,
          y: rect.y,
          button: "left",
          clickCount: 1,
        });
        await send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: rect.x,
          y: rect.y,
          button: "left",
          clickCount: 1,
        });
      } else {
        await evaluate((sel) => document.querySelector(sel)?.click(), selector);
      }
    }

    async function type(selector, text) {
      await waitForSelector(selector);
      await evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`Element not found: ${sel}`);
        el.focus();
      }, selector);
      await send("Input.insertText", { text: String(text) });
    }

    async function screenshot() {
      const res = await send("Page.captureScreenshot", { format: "png" });
      return {
        base64: res.data,
        buffer: Buffer.from(res.data, "base64"),
      };
    }

    if (initScript) {
      await addInitScript(initScript);
    }
    if (url) {
      await goto(url);
    } else if (html) {
      await setContent(html);
    }

    return {
      send,
      addInitScript,
      goto,
      setContent,
      evaluate,
      waitForSelector,
      click,
      type,
      screenshot,
      getConsoleMessages: () => consoleMessages.slice(),
      getPageErrors: () => pageErrors.slice(),
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

// ============================================================================
// Cargo Helpers (NEVER pass --offline; lockfile requires online/cache resolution)
// ============================================================================

export async function runCargoCheck(options = {}) {
  const {
    repoRoot = findRepoRoot(),
    args = [],
    targetDir,
    timeoutMs = 180_000,
  } = options;
  const cwd = path.join(repoRoot, "src-tauri");
  const env = targetDir ? { CARGO_TARGET_DIR: targetDir } : undefined;
  return runProcess("cargo", ["check", ...args], { cwd, env, timeoutMs });
}

export async function runCargoTest(options = {}) {
  const {
    repoRoot = findRepoRoot(),
    args = [],
    targetDir,
    timeoutMs = 180_000,
  } = options;
  const cwd = path.join(repoRoot, "src-tauri");
  const env = targetDir ? { CARGO_TARGET_DIR: targetDir } : undefined;
  return runProcess("cargo", ["test", ...args], { cwd, env, timeoutMs });
}

// ============================================================================
// Voice / Audio Helpers (espeak-ng + PipeWire detection)
// ============================================================================

async function probeCliVersion(cmd, args = ["--version"]) {
  try {
    const res = await execFileAsync(cmd, args, { timeout: 5000 });
    return { available: true, version: (res.stdout || res.stderr).trim().split("\n")[0] };
  } catch {
    return { available: false, version: null };
  }
}

export async function detectAudioTools() {
  const [espeakNg, pwRecord, pwPlay, pactl, wpctl] = await Promise.all([
    probeCliVersion("espeak-ng"),
    probeCliVersion("pw-record"),
    probeCliVersion("pw-play"),
    probeCliVersion("pactl"),
    probeCliVersion("wpctl"),
  ]);
  return { espeakNg, pwRecord, pwPlay, pactl, wpctl };
}

export function parseWavHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
    throw new Error(`Invalid WAV buffer (length ${buffer?.length ?? 0})`);
  }
  const riff = buffer.toString("ascii", 0, 4);
  const wave = buffer.toString("ascii", 8, 12);
  const audioFormat = buffer.readUInt16LE(20);
  const channels = buffer.readUInt16LE(22);
  const sampleRate = buffer.readUInt32LE(24);
  const bitsPerSample = buffer.readUInt16LE(34);
  return {
    riff,
    wave,
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    isValidPcmWav: riff === "RIFF" && wave === "WAVE" && audioFormat === 1,
  };
}

export async function generateSpeechWav(options = {}) {
  const {
    text = "GravityForge test audio",
    outputPath,
    voice = "en",
    speed = 175,
    timeoutMs = 10_000,
  } = options;

  let targetPath = outputPath;
  let tempDir = null;
  if (!targetPath) {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gf-e2e-wav-"));
    targetPath = path.join(tempDir, "speech.wav");
  } else {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  }

  try {
    const res = await runProcess(
      "espeak-ng",
      ["-v", String(voice), "-s", String(speed), "-w", targetPath, String(text)],
      { timeoutMs }
    );
    if (res.code !== 0) {
      throw new Error(`espeak-ng failed (code ${res.code}): ${res.stderr || res.stdout}`);
    }
    const buffer = await fsp.readFile(targetPath);
    const header = parseWavHeader(buffer);
    if (!header.isValidPcmWav) {
      throw new Error(`espeak-ng output is not valid PCM WAV: ${JSON.stringify(header)}`);
    }
    return {
      path: outputPath ? targetPath : null,
      buffer,
      bytes: buffer.length,
      header,
    };
  } finally {
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  }
}
