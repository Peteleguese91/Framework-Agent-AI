import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

let hooksInstalled = false;
let cachedRepoRoot = null;
let cachedEsbuild = null;
let cachedTs = null;
let cachedRepoPkgUrl = null;

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".jsx"];
const ASSET_EXT_RE = /\.(css|scss|sass|less|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|wasm)(\?.*)?$/i;

function getCompilers(repoRoot) {
  if (cachedRepoRoot !== repoRoot) {
    cachedRepoRoot = repoRoot;
    cachedRepoPkgUrl = pathToFileURL(path.join(repoRoot, "package.json")).href;
    const req = createRequire(path.join(repoRoot, "package.json"));
    try {
      cachedEsbuild = req("esbuild");
    } catch {
      cachedEsbuild = null;
    }
    try {
      cachedTs = req("typescript");
    } catch {
      cachedTs = null;
    }
  }
  return { esbuild: cachedEsbuild, ts: cachedTs, repoPkgUrl: cachedRepoPkgUrl };
}

function resolveFileCandidate(basePath) {
  if (fs.existsSync(basePath) && fs.statSync(basePath).isFile()) {
    return basePath;
  }
  // Remap TypeScript .js/.jsx specifiers if pointing to .ts/.tsx source
  if (/\.(js|jsx|mjs)$/i.test(basePath)) {
    const stem = basePath.replace(/\.(js|jsx|mjs)$/i, "");
    for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]) {
      const candidate = stem + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  for (const ext of TS_EXTENSIONS) {
    const candidate = basePath + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  if (fs.existsSync(basePath) && fs.statSync(basePath).isDirectory()) {
    for (const ext of TS_EXTENSIONS) {
      const idx = path.join(basePath, `index${ext}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return idx;
      }
    }
  }
  return null;
}

export function ensureTsLoaderInstalled(repoRoot) {
  const { esbuild, ts, repoPkgUrl } = getCompilers(repoRoot);
  if (!esbuild && !ts) {
    throw new Error(
      `Neither 'esbuild' nor 'typescript' could be resolved from ${path.join(repoRoot, "package.json")}`
    );
  }
  if (hooksInstalled) return;
  hooksInstalled = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const [cleanSpec, rawQuery] = specifier.split("?", 2);
      const query = rawQuery ? `?${rawQuery}` : "";

      if (query.includes("worker")) {
        return { url: "gf-stub:worker", shortCircuit: true };
      }

      if (ASSET_EXT_RE.test(specifier)) {
        return { url: "gf-stub:asset", shortCircuit: true };
      }

      if (cleanSpec.startsWith(".") || cleanSpec.startsWith("/") || cleanSpec.startsWith("file://")) {
        let targetPath;
        if (cleanSpec.startsWith("file://")) {
          targetPath = fileURLToPath(cleanSpec);
        } else if (cleanSpec.startsWith("/")) {
          targetPath = cleanSpec;
        } else {
          const parentFile = context.parentURL?.startsWith("file://")
            ? fileURLToPath(context.parentURL)
            : path.join(cachedRepoRoot, "src", "index.ts");
          targetPath = path.resolve(path.dirname(parentFile), cleanSpec);
        }

        const resolved = resolveFileCandidate(targetPath);
        if (resolved) {
          const fileUrl = pathToFileURL(resolved).href;
          if (rawQuery === "raw") {
            return { url: `${fileUrl}?raw`, shortCircuit: true };
          }
          return { url: fileUrl, shortCircuit: true };
        }
      }

      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (err && err.code === "ERR_MODULE_NOT_FOUND" && !specifier.startsWith("node:")) {
          return nextResolve(specifier, { ...context, parentURL: repoPkgUrl });
        }
        throw err;
      }
    },

    load(url, context, nextLoad) {
      if (url === "gf-stub:asset") {
        return { format: "module", source: "export default {};", shortCircuit: true };
      }
      if (url === "gf-stub:worker") {
        return {
          format: "module",
          source: "export default function WorkerStub() { return { postMessage() {}, terminate() {} }; };",
          shortCircuit: true,
        };
      }
      if (url.startsWith("file://") && url.endsWith("?raw")) {
        const fsPath = fileURLToPath(url.slice(0, -4));
        const rawText = fs.readFileSync(fsPath, "utf8");
        return {
          format: "module",
          source: `export default ${JSON.stringify(rawText)};`,
          shortCircuit: true,
        };
      }
      if (url.startsWith("file://")) {
        const fsPath = fileURLToPath(url);
        const ext = path.extname(fsPath).toLowerCase();
        if ([".ts", ".tsx", ".mts", ".cts", ".jsx"].includes(ext)) {
          const sourceText = fs.readFileSync(fsPath, "utf8");
          const loaderMap = {
            ".ts": "ts",
            ".mts": "ts",
            ".cts": "ts",
            ".tsx": "tsx",
            ".jsx": "jsx",
          };
          const compiler = getCompilers(cachedRepoRoot);
          if (compiler.esbuild) {
            const out = compiler.esbuild.transformSync(sourceText, {
              loader: loaderMap[ext] ?? "ts",
              format: "esm",
              target: "es2022",
              jsx: "automatic",
              sourcefile: fsPath,
              sourcemap: "inline",
            });
            return { format: "module", source: out.code, shortCircuit: true };
          }
          if (compiler.ts) {
            const out = compiler.ts.transpileModule(sourceText, {
              fileName: fsPath,
              compilerOptions: {
                target: compiler.ts.ScriptTarget.ES2022,
                module: compiler.ts.ModuleKind.ESNext,
                jsx: compiler.ts.JsxEmit.ReactJSX,
                esModuleInterop: true,
                allowSyntheticDefaultImports: true,
              },
            });
            return { format: "module", source: out.outputText, shortCircuit: true };
          }
        }
      }
      return nextLoad(url, context);
    },
  });
}

export function withNodeTauriGlobals(options = {}) {
  const {
    invoke: customInvoke,
    commands = {},
    platform = "linux",
    initialLocalStorage = {},
  } = options;

  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const prevWindow = globalThis.window;
  const hadInternals = Object.prototype.hasOwnProperty.call(globalThis, "__TAURI_INTERNALS__");
  const prevInternals = globalThis.__TAURI_INTERNALS__;
  const hadEventInternals = Object.prototype.hasOwnProperty.call(globalThis, "__TAURI_EVENT_PLUGIN_INTERNALS__");
  const prevEventInternals = globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
  const hadStorage = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const prevStorage = globalThis.localStorage;

  const invokeCalls = [];
  const callbacks = new Map();
  const eventListeners = new Map();
  let nextCallbackId = 1;
  let nextListenerId = 1;
  const runtimeCommands = { ...commands };

  const storageMap = new Map(Object.entries(initialLocalStorage).map(([k, v]) => [k, String(v)]));
  const memoryStorage = {
    get length() {
      return storageMap.size;
    },
    clear() {
      storageMap.clear();
    },
    getItem(key) {
      return storageMap.has(String(key)) ? storageMap.get(String(key)) : null;
    },
    key(index) {
      return [...storageMap.keys()][index] ?? null;
    },
    removeItem(key) {
      storageMap.delete(String(key));
    },
    setItem(key, value) {
      storageMap.set(String(key), String(value));
    },
  };

  function emit(eventName, payload) {
    const listeners = eventListeners.get(eventName);
    if (!listeners) return 0;
    let delivered = 0;
    for (const [listenerId, cbId] of listeners.entries()) {
      const entry = callbacks.get(cbId);
      if (entry && typeof entry.fn === "function") {
        entry.fn({ event: eventName, id: listenerId, payload });
        delivered += 1;
        if (entry.once) callbacks.delete(cbId);
      }
    }
    return delivered;
  }

  const eventPluginInternals = {
    unregisterListener(eventName, eventId) {
      const listeners = eventListeners.get(eventName);
      if (listeners) {
        listeners.delete(eventId);
        if (listeners.size === 0) eventListeners.delete(eventName);
      }
    },
  };

  const tauriInternals = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
      platform,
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
      return `${protocol}://localhost/${encodeURIComponent(String(filePath))}`;
    },
    async invoke(cmd, args = {}) {
      invokeCalls.push({ cmd, args, timestampMs: Date.now() });

      if (cmd === "plugin:event|listen") {
        const listenerId = nextListenerId++;
        if (!eventListeners.has(args.event)) {
          eventListeners.set(args.event, new Map());
        }
        eventListeners.get(args.event).set(listenerId, args.handler);
        return listenerId;
      }
      if (cmd === "plugin:event|unlisten") {
        const listeners = eventListeners.get(args.event);
        if (listeners) listeners.delete(args.eventId);
        return null;
      }
      if (cmd === "plugin:event|emit") {
        emit(args.event, args.payload);
        return null;
      }

      if (Object.prototype.hasOwnProperty.call(runtimeCommands, cmd)) {
        const handler = runtimeCommands[cmd];
        return typeof handler === "function" ? await handler(args) : handler;
      }
      if (typeof customInvoke === "function") {
        return await customInvoke(cmd, args);
      }
      return null;
    },
  };

  globalThis.window ??= globalThis;
  globalThis.__TAURI_INTERNALS__ = tauriInternals;
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = eventPluginInternals;
  globalThis.window.__TAURI_INTERNALS__ = tauriInternals;
  globalThis.window.__TAURI_EVENT_PLUGIN_INTERNALS__ = eventPluginInternals;
  if (!globalThis.localStorage) {
    globalThis.localStorage = memoryStorage;
  }

  return {
    invokeCalls,
    emit,
    setCommand(cmd, handlerOrValue) {
      runtimeCommands[cmd] = handlerOrValue;
    },
    restore() {
      if (hadInternals) globalThis.__TAURI_INTERNALS__ = prevInternals;
      else delete globalThis.__TAURI_INTERNALS__;
      if (hadEventInternals) globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;
      else delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
      if (hadStorage) globalThis.localStorage = prevStorage;
      else delete globalThis.localStorage;
      if (hadWindow) globalThis.window = prevWindow;
      else delete globalThis.window;
    },
  };
}

export async function importTs(relOrAbsPath, repoRoot) {
  ensureTsLoaderInstalled(repoRoot);
  const absPath = path.isAbsolute(relOrAbsPath)
    ? relOrAbsPath
    : path.join(repoRoot, relOrAbsPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Required TypeScript/module file does not exist: ${relOrAbsPath} (${absPath})`);
  }
  return await import(pathToFileURL(absPath).href);
}

export async function importFirstExisting(candidateRelPaths, repoRoot, description = "module") {
  ensureTsLoaderInstalled(repoRoot);
  const attempted = [];
  for (const rel of candidateRelPaths) {
    const abs = path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
    attempted.push(rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const mod = await import(pathToFileURL(abs).href);
      return { path: rel, absPath: abs, mod };
    }
  }
  throw new Error(
    `Missing required ${description}. None of the expected paths exist: ${attempted.join(", ")}`
  );
}

export function requireFilesExist(repoRoot, requirements, description = "M4 implementation files") {
  const missing = [];
  for (const req of requirements) {
    const group = Array.isArray(req) ? req : [req];
    const matched = group.some((rel) => fs.existsSync(path.join(repoRoot, rel)));
    if (!matched) {
      missing.push(group.length > 1 ? `(${group.join(" | ")})` : group[0]);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing ${description}: ${missing.join(", ")}`);
  }
}

export async function resolveRoadmapModule(repoRoot, moduleName, extraCandidates = []) {
  ensureTsLoaderInstalled(repoRoot);
  const modDir = path.join(repoRoot, "src", "modules", moduleName);
  if (!fs.existsSync(modDir) || !fs.statSync(modDir).isDirectory()) {
    throw new Error(`Roadmap module directory does not exist: src/modules/${moduleName}/`);
  }

  const preferred = [
    "index.ts",
    "index.tsx",
    `${moduleName}Api.ts`,
    `${moduleName}Service.ts`,
    `${moduleName}Store.ts`,
    "api.ts",
    "service.ts",
    "store.ts",
    "tools.ts",
    ...extraCandidates,
  ];

  const entries = (await fsp.readdir(modDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && /\.(ts|tsx|mts|js|mjs)$/i.test(e.name) && !/\.test\./i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, "en"));

  const ordered = [];
  for (const name of [...preferred, ...entries]) {
    if (entries.includes(name) && !ordered.includes(name)) {
      ordered.push(name);
    }
  }

  if (ordered.length === 0) {
    throw new Error(`Roadmap module src/modules/${moduleName}/ contains no TypeScript/JS source files`);
  }

  const loaded = {};
  const mergedExports = {};
  for (const name of ordered) {
    const abs = path.join(modDir, name);
    const mod = await import(pathToFileURL(abs).href);
    loaded[name] = mod;
    for (const [k, v] of Object.entries(mod)) {
      if (!(k in mergedExports)) {
        mergedExports[k] = v;
      }
    }
  }

  return {
    moduleName,
    dir: modDir,
    files: ordered,
    modules: loaded,
    exports: mergedExports,
  };
}

export function resolveCapabilityFn(exportsObj, candidateNames = [], containerNames = []) {
  for (const name of candidateNames) {
    if (typeof exportsObj?.[name] === "function") {
      return exportsObj[name].bind(exportsObj);
    }
  }
  for (const containerName of containerNames) {
    const container = exportsObj?.[containerName];
    if (container && typeof container === "object") {
      for (const name of candidateNames) {
        if (typeof container[name] === "function") {
          return container[name].bind(container);
        }
      }
    }
  }
  for (const value of Object.values(exportsObj ?? {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const name of candidateNames) {
        if (typeof value[name] === "function") {
          return value[name].bind(value);
        }
      }
    }
  }
  return null;
}
