import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

let importSeq = 0;

function restoreGlobalProperty(name, hadOwn, descriptor) {
  if (hadOwn && descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete globalThis[name];
  }
}

export function createNodeTauriController(ctx, options = {}) {
  const { tauriInternals = true } = options;
  const handlers = new Map();
  const listeners = new Map();
  const invocations = [];
  let dialogOpenHandler = async () => null;
  let nextListenerId = 1;

  const prevWindowOwn = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevInternalsOwn = Object.prototype.hasOwnProperty.call(globalThis, "__TAURI_INTERNALS__");
  const prevInternalsDesc = Object.getOwnPropertyDescriptor(globalThis, "__TAURI_INTERNALS__");
  const prevBridgeOwn = Object.prototype.hasOwnProperty.call(globalThis, "__GF_E2E_NODE_TAURI__");
  const prevBridgeDesc = Object.getOwnPropertyDescriptor(globalThis, "__GF_E2E_NODE_TAURI__");

  const controller = {
    registerCommand(cmd, valueOrFn) {
      handlers.set(cmd, typeof valueOrFn === "function" ? valueOrFn : () => valueOrFn);
      return controller;
    },
    registerCommands(map) {
      for (const [cmd, valueOrFn] of Object.entries(map || {})) {
        controller.registerCommand(cmd, valueOrFn);
      }
      return controller;
    },
    setDialogOpen(fn) {
      dialogOpenHandler = fn;
      return controller;
    },
    async invoke(cmd, args = {}) {
      invocations.push({ cmd, args: structuredClone(args), at: Date.now() });
      if (handlers.has(cmd)) {
        return await handlers.get(cmd)(args);
      }
      return null;
    },
    async listen(eventName, callback) {
      const id = nextListenerId++;
      if (!listeners.has(eventName)) {
        listeners.set(eventName, new Map());
      }
      listeners.get(eventName).set(id, callback);
      return () => {
        const map = listeners.get(eventName);
        if (!map) return;
        map.delete(id);
        if (map.size === 0) {
          listeners.delete(eventName);
        }
      };
    },
    async once(eventName, callback) {
      let unlisten = () => {};
      unlisten = await controller.listen(eventName, (event) => {
        unlisten();
        callback(event);
      });
      return unlisten;
    },
    async emit(eventName, payload) {
      const map = listeners.get(eventName);
      if (!map) return 0;
      let delivered = 0;
      for (const [id, cb] of [...map.entries()]) {
        await cb({ event: eventName, id, payload });
        delivered += 1;
      }
      return delivered;
    },
    async openDialog(args) {
      return await dialogOpenHandler(args);
    },
    getInvocations(cmd) {
      const items = cmd ? invocations.filter((item) => item.cmd === cmd) : invocations;
      return items.map((item) => structuredClone(item));
    },
    clearInvocations() {
      invocations.length = 0;
    },
    setTauriRuntime(enabled) {
      if (enabled) {
        Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
          configurable: true,
          writable: true,
          value: { invoke: (cmd, args) => controller.invoke(cmd, args) },
        });
      } else {
        Object.defineProperty(globalThis, "__TAURI_INTERNALS__", {
          configurable: true,
          writable: true,
          value: undefined,
        });
      }
    },
  };

  if (!prevWindowOwn || globalThis.window === undefined) {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: globalThis,
    });
  }
  controller.setTauriRuntime(tauriInternals);
  Object.defineProperty(globalThis, "__GF_E2E_NODE_TAURI__", {
    configurable: true,
    writable: true,
    value: controller,
  });

  if (ctx?.registerCleanup) {
    ctx.registerCleanup(() => {
      listeners.clear();
      handlers.clear();
      restoreGlobalProperty("__GF_E2E_NODE_TAURI__", prevBridgeOwn, prevBridgeDesc);
      restoreGlobalProperty("__TAURI_INTERNALS__", prevInternalsOwn, prevInternalsDesc);
      restoreGlobalProperty("window", prevWindowOwn, prevWindowDesc);
    });
  }

  return controller;
}

export function installLocalStorageSpy(ctx, options = {}) {
  const { throwOnAccess = true } = options;
  const prevOwn = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  const store = new Map();
  const spyState = {
    calls: 0,
    reads: 0,
    writes: 0,
    operations: [],
    reset() {
      spyState.calls = 0;
      spyState.reads = 0;
      spyState.writes = 0;
      spyState.operations.length = 0;
    },
  };

  function record(op, key) {
    spyState.calls += 1;
    if (op === "getItem" || op === "key") spyState.reads += 1;
    else spyState.writes += 1;
    spyState.operations.push({ op, key: key ?? null, at: Date.now() });
    if (throwOnAccess) {
      throw new Error(`localStorage.${op} is forbidden in GravityForge (key=${String(key)})`);
    }
  }

  const spyStorage = {
    get length() {
      record("length", null);
      return store.size;
    },
    getItem(key) {
      record("getItem", String(key));
      return store.has(String(key)) ? store.get(String(key)) : null;
    },
    setItem(key, value) {
      record("setItem", String(key));
      store.set(String(key), String(value));
    },
    removeItem(key) {
      record("removeItem", String(key));
      store.delete(String(key));
    },
    clear() {
      record("clear", null);
      store.clear();
    },
    key(index) {
      record("key", String(index));
      return [...store.keys()][index] ?? null;
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: spyStorage,
  });

  if (ctx?.registerCleanup) {
    ctx.registerCleanup(() => {
      restoreGlobalProperty("localStorage", prevOwn, prevDesc);
    });
  }

  return spyState;
}

export async function loadTsModules(ctx, entrypoints, options = {}) {
  const esbuildMod = await import(
    pathToFileURL(path.join(ctx.repoRoot, "node_modules", "esbuild", "lib", "main.js")).href
  );
  const esbuild = esbuildMod.default ?? esbuildMod;

  const sandbox = options.sandbox ?? (await ctx.createSandbox({ prefix: "gf-ts-bundle-" }));
  const seq = ++importSeq;
  const outDir = path.join(sandbox.root, `bundle-${seq}`);
  fs.mkdirSync(outDir, { recursive: true });

  const shimCorePath = path.join(outDir, "__tauri_core_shim.mjs");
  const shimEventPath = path.join(outDir, "__tauri_event_shim.mjs");
  const shimDialogPath = path.join(outDir, "__tauri_dialog_shim.mjs");

  fs.writeFileSync(
    shimCorePath,
    `export async function invoke(cmd, args) {
  const bridge = globalThis.__GF_E2E_NODE_TAURI__;
  if (!bridge) return null;
  return await bridge.invoke(cmd, args);
}
export function convertFileSrc(p, protocol = "asset") {
  return protocol + "://localhost/" + encodeURIComponent(String(p));
}
`,
    "utf8"
  );

  fs.writeFileSync(
    shimEventPath,
    `export async function listen(eventName, handler) {
  const bridge = globalThis.__GF_E2E_NODE_TAURI__;
  if (!bridge) return () => {};
  return await bridge.listen(eventName, handler);
}
export async function once(eventName, handler) {
  const bridge = globalThis.__GF_E2E_NODE_TAURI__;
  if (!bridge) return () => {};
  return await bridge.once(eventName, handler);
}
export async function emit(eventName, payload) {
  const bridge = globalThis.__GF_E2E_NODE_TAURI__;
  if (!bridge) return;
  await bridge.emit(eventName, payload);
}
`,
    "utf8"
  );

  fs.writeFileSync(
    shimDialogPath,
    `export async function open(args) {
  const bridge = globalThis.__GF_E2E_NODE_TAURI__;
  if (!bridge) return null;
  return await bridge.openDialog(args);
}
`,
    "utf8"
  );

  const entryMap = {};
  if (Array.isArray(entrypoints)) {
    for (const rel of entrypoints) {
      const key = path.basename(rel, path.extname(rel));
      entryMap[key] = path.resolve(ctx.repoRoot, rel);
    }
  } else {
    for (const [key, rel] of Object.entries(entrypoints)) {
      entryMap[key] = path.resolve(ctx.repoRoot, rel);
    }
  }

  await esbuild.build({
    entryPoints: entryMap,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    outdir: outDir,
    outExtension: { ".js": ".mjs" },
    splitting: true,
    logLevel: "silent",
    banner: {
      js: 'import { createRequire as __gfCreateRequire } from "node:module"; const require = __gfCreateRequire(import.meta.url);',
    },
    alias: {
      "@tauri-apps/api/core": shimCorePath,
      "@tauri-apps/api/event": shimEventPath,
      "@tauri-apps/plugin-dialog": shimDialogPath,
    },
  });

  const loaded = {};
  for (const key of Object.keys(entryMap)) {
    const outFile = path.join(outDir, `${key}.mjs`);
    loaded[key] = await import(`${pathToFileURL(outFile).href}?v=${seq}`);
  }
  return loaded;
}

export function makeTestWorkspaceInfo(root, name = "gf-e2e-workspace") {
  return {
    name,
    root,
    projectInfo: {
      name,
      projectTypes: ["node", "typescript"],
      languages: ["typescript"],
      detectedFrameworks: [],
      packageManager: "npm",
      hasGit: true,
      mainConfigFiles: ["package.json"],
    },
    projectMap: {
      mainDirectories: ["src"],
      configFiles: ["package.json"],
      filesByExtension: { ts: 3 },
      entryPoints: ["src/index.ts"],
      hasTests: true,
      totalFiles: 3,
      truncated: false,
    },
  };
}
