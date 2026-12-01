import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchStaticServer, runProcess } from "../../fixtures/workspace-sandbox.mjs";

let bridgeSeq = 0;
let bundleSeq = 0;

/**
 * Create an in-memory spyable Storage implementation compatible with Web Storage API.
 * Node v25's built-in globalThis.localStorage throws on setItem without --localstorage-file.
 */
export function createSpyStorage(initial = {}) {
  const store = new Map();
  const log = [];
  for (const [k, v] of Object.entries(initial)) {
    store.set(String(k), String(v));
  }

  const storage = {
    get length() {
      return store.size;
    },
    key(index) {
      if (!Number.isInteger(index) || index < 0 || index >= store.size) return null;
      return [...store.keys()][index] ?? null;
    },
    getItem(key) {
      const k = String(key);
      const value = store.has(k) ? store.get(k) : null;
      log.push({ op: "getItem", key: k, value });
      return value;
    },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      store.set(k, v);
      log.push({ op: "setItem", key: k, value: v });
    },
    removeItem(key) {
      const k = String(key);
      store.delete(k);
      log.push({ op: "removeItem", key: k });
    },
    clear() {
      store.clear();
      log.push({ op: "clear" });
    },
    getLog() {
      return log.slice();
    },
    clearLog() {
      log.length = 0;
    },
    dump() {
      return Object.fromEntries(store.entries());
    },
    seed(entries) {
      for (const [k, v] of Object.entries(entries)) {
        store.set(String(k), String(v));
      }
    },
  };
  return storage;
}

/**
 * Install localStorage, window, and window.__TAURI_INTERNALS__ polyfills on globalThis
 * and restore original property descriptors on test cleanup.
 */
export function installNodeDomPolyfills(ctx, options = {}) {
  const {
    initialStorage = {},
    setWindow = true,
    tauriInternals = {},
  } = options;

  const origLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origInternalsDesc = Object.getOwnPropertyDescriptor(globalThis, "__TAURI_INTERNALS__");

  const storage = createSpyStorage(initialStorage);

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    enumerable: true,
    value: storage,
  });

  if (setWindow) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      enumerable: true,
      value: globalThis,
    });
  }

  if (tauriInternals !== null && tauriInternals !== undefined) {
    Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
      configurable: true,
      writable: true,
      enumerable: true,
      value: tauriInternals,
    });
  } else {
    delete globalThis.__TAURI_INTERNALS__;
  }

  ctx.registerCleanup(() => {
    if (origInternalsDesc) {
      Object.defineProperty(globalThis, "__TAURI_INTERNALS__", origInternalsDesc);
    } else {
      delete globalThis.__TAURI_INTERNALS__;
    }
    if (origWindowDesc) {
      Object.defineProperty(globalThis, "window", origWindowDesc);
    } else {
      delete globalThis.window;
    }
    if (origLocalStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", origLocalStorageDesc);
    } else {
      delete globalThis.localStorage;
    }
  });

  return storage;
}

/**
 * Create an isolated Tauri IPC/event bridge stored on globalThis under a unique Symbol.
 */
export function createTauriBridge(ctx, initialCommands = {}) {
  bridgeSeq += 1;
  const bridgeDesc = `gf.e2e.tauri.bridge.${bridgeSeq}.${Math.random().toString(16).slice(2)}`;
  const bridgeSym = Symbol.for(bridgeDesc);

  const commands = new Map();
  const listeners = new Map();
  const invocations = [];
  let nextListenerId = 1;

  function setCommand(cmd, handlerOrValue) {
    commands.set(
      String(cmd),
      typeof handlerOrValue === "function" ? handlerOrValue : () => handlerOrValue
    );
  }

  function setCommands(map) {
    for (const [cmd, handlerOrValue] of Object.entries(map || {})) {
      setCommand(cmd, handlerOrValue);
    }
  }

  setCommands(initialCommands);

  const bridge = {
    async invoke(cmd, args = {}) {
      invocations.push({ cmd, args: args ?? {}, timestampMs: Date.now() });
      if (commands.has(cmd)) {
        return await commands.get(cmd)(args ?? {});
      }
      return null;
    },
    async listen(eventName, cb, once = false) {
      const id = nextListenerId++;
      if (!listeners.has(eventName)) {
        listeners.set(eventName, new Map());
      }
      const map = listeners.get(eventName);
      map.set(id, { cb, once });
      return () => {
        const current = listeners.get(eventName);
        if (current) {
          current.delete(id);
          if (current.size === 0) listeners.delete(eventName);
        }
      };
    },
    emit(eventName, payload) {
      const current = listeners.get(eventName);
      if (!current) return 0;
      let delivered = 0;
      for (const [id, entry] of [...current.entries()]) {
        delivered += 1;
        if (entry.once) {
          current.delete(id);
        }
        entry.cb({ event: eventName, id, payload });
      }
      if (current.size === 0) listeners.delete(eventName);
      return delivered;
    },
    getListenerCount(eventName) {
      return listeners.get(eventName)?.size ?? 0;
    },
    setCommand,
    setCommands,
    removeCommand(cmd) {
      commands.delete(String(cmd));
    },
    getInvocations(filterCmd) {
      const list = filterCmd
        ? invocations.filter((item) => item.cmd === filterCmd)
        : invocations;
      return list.slice();
    },
    clearInvocations() {
      invocations.length = 0;
    },
    bridgeDesc,
  };

  globalThis[bridgeSym] = bridge;
  ctx.registerCleanup(() => {
    delete globalThis[bridgeSym];
  });

  return bridge;
}

async function writeTauriShims(sb, bridgeDesc) {
  const shimDir = path.join(sb.root, "_shims");
  await fsp.mkdir(shimDir, { recursive: true });

  const corePath = path.join(shimDir, "tauri-core.mjs");
  const eventPath = path.join(shimDir, "tauri-event.mjs");
  const dialogPath = path.join(shimDir, "tauri-plugin-dialog.mjs");

  const getBridgeExpr = `globalThis[Symbol.for(${JSON.stringify(bridgeDesc)})]`;

  await fsp.writeFile(
    corePath,
    `export async function invoke(cmd, args = {}) {
  const bridge = ${getBridgeExpr};
  if (!bridge) throw new Error("Tauri E2E bridge is no longer active");
  return bridge.invoke(cmd, args);
}
export function convertFileSrc(filePath, protocol = "asset") {
  return protocol + "://localhost/" + encodeURIComponent(String(filePath));
}
export function transformCallback(callback) {
  return callback;
}
`
  );

  await fsp.writeFile(
    eventPath,
    `export async function listen(eventName, handler) {
  const bridge = ${getBridgeExpr};
  if (!bridge) throw new Error("Tauri E2E bridge is no longer active");
  return bridge.listen(eventName, handler, false);
}
export async function once(eventName, handler) {
  const bridge = ${getBridgeExpr};
  if (!bridge) throw new Error("Tauri E2E bridge is no longer active");
  return bridge.listen(eventName, handler, true);
}
export async function emit(eventName, payload) {
  const bridge = ${getBridgeExpr};
  if (!bridge) throw new Error("Tauri E2E bridge is no longer active");
  bridge.emit(eventName, payload);
}
`
  );

  await fsp.writeFile(
    dialogPath,
    `export async function open(options = {}) {
  const bridge = ${getBridgeExpr};
  if (!bridge) return null;
  return bridge.invoke("plugin:dialog|open", options);
}
export async function save(options = {}) {
  const bridge = ${getBridgeExpr};
  if (!bridge) return null;
  return bridge.invoke("plugin:dialog|save", options);
}
export async function message() { return "Ok"; }
export async function ask() { return false; }
export async function confirm() { return false; }
`
  );

  return { corePath, eventPath, dialogPath };
}

function resolveEsbuildBin(repoRoot) {
  const bin = path.join(repoRoot, "node_modules", ".bin", "esbuild");
  if (!fs.existsSync(bin)) {
    throw new Error(`esbuild binary not found at ${bin}`);
  }
  return bin;
}

/**
 * Bundle multiple TypeScript/TSX modules from src/ into a single shared ESM graph inside sb.root,
 * ensuring Zustand stores, AgentEngine, and Tauri shims share the exact same runtime instances.
 */
export async function bundleTsModules(ctx, sb, entriesMap, options = {}) {
  const {
    commands = {},
    initialStorage = {},
    setWindow = true,
    tauriInternals = {},
    installPolyfills = true,
    tauri: existingTauri,
    storage: existingStorage,
    timeoutMs = 30_000,
  } = options;

  const storage =
    existingStorage ??
    (installPolyfills
      ? installNodeDomPolyfills(ctx, { initialStorage, setWindow, tauriInternals })
      : null);

  const tauri = existingTauri ?? createTauriBridge(ctx, commands);
  const shims = await writeTauriShims(sb, tauri.bridgeDesc);

  bundleSeq += 1;
  const bundleDir = path.join(sb.root, `_bundle_${bundleSeq}`);
  await fsp.mkdir(bundleDir, { recursive: true });

  const entryLines = [];
  for (const [alias, relPath] of Object.entries(entriesMap)) {
    const absPath = path.resolve(ctx.repoRoot, relPath);
    entryLines.push(`export * as ${alias} from ${JSON.stringify(absPath)};`);
  }

  const entryFile = path.join(bundleDir, "entry.ts");
  const outFile = path.join(bundleDir, "bundle.mjs");
  await fsp.writeFile(entryFile, `${entryLines.join("\n")}\n`, "utf8");

  const esbuildBin = resolveEsbuildBin(ctx.repoRoot);
  const res = await runProcess(
    esbuildBin,
    [
      entryFile,
      "--bundle",
      "--format=esm",
      "--platform=node",
      "--jsx=automatic",
      "--loader:.tsx=tsx",
      "--loader:.ts=ts",
      "--resolve-extensions=.tsx,.ts,.jsx,.js,.mjs",
      `--alias:@tauri-apps/api/core=${shims.corePath}`,
      `--alias:@tauri-apps/api/event=${shims.eventPath}`,
      `--alias:@tauri-apps/plugin-dialog=${shims.dialogPath}`,
      `--outfile=${outFile}`,
    ],
    {
      cwd: ctx.repoRoot,
      env: { NODE_PATH: path.join(ctx.repoRoot, "node_modules") },
      timeoutMs,
    }
  );

  if (res.code !== 0) {
    throw new Error(
      `esbuild failed (code ${res.code}) bundling [${Object.values(entriesMap).join(", ")}]:\n${res.stderr || res.stdout}`
    );
  }

  const mod = await import(`${pathToFileURL(outFile).href}?seq=${bundleSeq}`);
  return { mod, tauri, storage, outFile };
}

/**
 * Convenience wrapper around bundleTsModules for bundling a single TypeScript file.
 */
export async function bundleTsModule(ctx, sb, entryRelPath, options = {}) {
  const { mod, tauri, storage, outFile } = await bundleTsModules(
    ctx,
    sb,
    { target: entryRelPath },
    options
  );
  return { mod: mod.target, tauri, storage, outFile };
}

/**
 * Bundle a browser React/TSX harness mounting any component from src/ into sb.root
 * and serve it via launchStaticServer for isolated Chrome CDP testing.
 */
export async function bundleAndServeReactComponent(ctx, sb, tsxSource, options = {}) {
  const { title = "GravityForge Component Harness", timeoutMs = 30_000 } = options;

  bundleSeq += 1;
  const uiDir = path.join(sb.root, `_ui_${bundleSeq}`);
  await fsp.mkdir(uiDir, { recursive: true });

  const entryFile = path.join(uiDir, "entry.tsx");
  const outFile = path.join(uiDir, "bundle.js");
  const htmlFile = path.join(uiDir, "index.html");

  await fsp.writeFile(entryFile, tsxSource, "utf8");
  await fsp.writeFile(
    htmlFile,
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="./bundle.js"></script>
</body>
</html>
`,
    "utf8"
  );

  const esbuildBin = resolveEsbuildBin(ctx.repoRoot);
  const res = await runProcess(
    esbuildBin,
    [
      entryFile,
      "--bundle",
      "--format=esm",
      "--platform=browser",
      "--jsx=automatic",
      "--loader:.tsx=tsx",
      "--loader:.ts=ts",
      "--resolve-extensions=.tsx,.ts,.jsx,.js,.mjs",
      `--outfile=${outFile}`,
    ],
    {
      cwd: ctx.repoRoot,
      env: { NODE_PATH: path.join(ctx.repoRoot, "node_modules") },
      timeoutMs,
    }
  );

  if (res.code !== 0) {
    throw new Error(`esbuild browser bundle failed (code ${res.code}):\n${res.stderr || res.stdout}`);
  }

  const server = await launchStaticServer(uiDir);
  ctx.registerCleanup(() => server.close());
  return { url: server.url, uiDir, server };
}
