import fs from "node:fs";
import path from "node:path";
import {
  importTs,
  importFirstExisting,
  requireFilesExist,
  resolveRoadmapModule,
  resolveCapabilityFn,
  withNodeTauriGlobals,
} from "./ts-loader.mjs";

export function assertRustModuleWired(repoRoot, { modName, commandPrefix, requireWindowDestroyHook = false }) {
  const modDir = path.join(repoRoot, "src-tauri", "src", modName);
  const modFile = path.join(repoRoot, "src-tauri", "src", `${modName}.rs`);
  if (!fs.existsSync(modDir) && !fs.existsSync(modFile)) {
    throw new Error(`Missing Rust module src-tauri/src/${modName}/ (or ${modName}.rs)`);
  }

  const libRsPath = path.join(repoRoot, "src-tauri", "src", "lib.rs");
  const libRs = fs.readFileSync(libRsPath, "utf8");
  const modDeclRe = new RegExp(`\\bmod\\s+${modName}\\s*;`);
  if (!modDeclRe.test(libRs)) {
    throw new Error(`src-tauri/src/lib.rs does not declare 'mod ${modName};'`);
  }

  if (commandPrefix) {
    const cmdRe = new RegExp(`${modName}::${commandPrefix}_[a-z0-9_]+`);
    if (!cmdRe.test(libRs)) {
      throw new Error(`src-tauri/src/lib.rs does not register '${modName}::${commandPrefix}_*' commands in invoke_handler`);
    }
  }

  if (requireWindowDestroyHook) {
    const destroyIdx = libRs.indexOf("WindowEvent::Destroyed");
    if (destroyIdx === -1) {
      throw new Error("src-tauri/src/lib.rs missing WindowEvent::Destroyed shutdown handler");
    }
    const destroySection = libRs.slice(destroyIdx, destroyIdx + 900);
    if (!new RegExp(modName, "i").test(destroySection)) {
      throw new Error(`src-tauri/src/lib.rs WindowEvent::Destroyed does not shut down '${modName}' resources`);
    }
  }

  return { libRs };
}

export async function loadRegistryWithRoadmapModules(repoRoot, moduleNames = []) {
  const trMod = await importTs("src/agent/toolRegistry.ts", repoRoot);
  const registry = new trMod.ToolRegistry();

  const loadedModules = {};
  for (const name of moduleNames) {
    const resolved = await resolveRoadmapModule(repoRoot, name);
    loadedModules[name] = resolved;
    const registerFn = resolveCapabilityFn(
      resolved.exports,
      [
        `register${name[0].toUpperCase()}${name.slice(1)}Tools`,
        `create${name[0].toUpperCase()}${name.slice(1)}Tools`,
        "registerTools",
        "createTools",
        "getTools",
      ]
    );
    if (registerFn) {
      const maybeTools = await registerFn(registry);
      if (Array.isArray(maybeTools)) {
        if (typeof registry.registerMany === "function") {
          registry.registerMany(maybeTools);
        } else {
          for (const t of maybeTools) {
            if (!registry.get(t.name)) registry.register(t);
          }
        }
      }
    } else if (Array.isArray(resolved.exports.tools)) {
      for (const t of resolved.exports.tools) {
        if (!registry.get(t.name)) registry.register(t);
      }
    }
  }

  return { trMod, registry, loadedModules };
}

export function getToolsByPrefix(registry, prefix) {
  return registry.list().filter((t) => t.name.startsWith(prefix));
}

export async function invokeRegistryTool(registry, toolName, args, context = { mode: "AUTONOMOUS", approved: true }) {
  const checked = registry.validate(toolName, args);
  return await checked.tool.handler(checked.argumentsValue, context);
}

export async function loadAgentCoreModules(repoRoot) {
  const [engineMod, registryMod, approvalMod, riskMod, ctxMod, modelTypesMod] = await Promise.all([
    importTs("src/agent/AgentEngine.ts", repoRoot),
    importTs("src/agent/toolRegistry.ts", repoRoot),
    importTs("src/agent/approval.ts", repoRoot),
    importTs("src/agent/commandRisk.ts", repoRoot),
    importTs("src/agent/contextBuilder.ts", repoRoot),
    importTs("src/models/types.ts", repoRoot),
  ]);
  return {
    AgentEngine: engineMod.AgentEngine,
    ToolRegistry: registryMod.ToolRegistry,
    ApprovalManager: approvalMod.ApprovalManager,
    analyzeCommandRisk: riskMod.analyzeCommandRisk,
    ContextBuilder: ctxMod.ContextBuilder,
    toolDefinitionSchema: modelTypesMod.toolDefinitionSchema,
  };
}

export async function loadSubagentModuleOrFail(repoRoot) {
  const found = await importFirstExisting(
    [
      "src/agent/subagentManager.ts",
      "src/modules/subagents/index.ts",
      "src/modules/subagents/subagentManager.ts",
      "src/modules/subagents/subagentsApi.ts",
      "src/modules/subagents/api.ts",
    ],
    repoRoot,
    "Sub-agent module (F19)"
  );
  return found;
}

export function installTauriBridgeForTest(ctx, handlers) {
  const tauri = withNodeTauriGlobals({
    invoke: async (cmd, args) => {
      if (Object.prototype.hasOwnProperty.call(handlers, cmd)) {
        const h = handlers[cmd];
        return typeof h === "function" ? await h(args) : h;
      }
      throw new Error(`Unhandled Tauri invoke in test: ${cmd}`);
    },
  });
  ctx.registerCleanup(() => tauri.restore());
  return tauri;
}

export function assertM4ModulePresent(repoRoot, moduleName) {
  requireFilesExist(repoRoot, [`src/modules/${moduleName}`], `src/modules/${moduleName}/`);
}
