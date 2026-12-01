import {
  createTauriBrowserInitScript,
  launchBrowserSession,
  startViteServer,
} from "../../fixtures/workspace-sandbox.mjs";

export async function launchGravityForgeUi(ctx, options = {}) {
  const {
    commands = {},
    seedLocalStorage = { "gravityforge.first-run.v1": "complete" },
    platform = "linux",
    config = {},
    preInitScript = "",
    postInitScript = "",
    timeoutMs = 30_000,
  } = options;

  const vite = await startViteServer({
    repoRoot: ctx.repoRoot,
    mode: "auto",
    timeoutMs,
  });
  ctx.registerCleanup(() => vite.stop());

  const tauriScript = createTauriBrowserInitScript({
    commands,
    seedLocalStorage,
    platform,
  });

  const combinedInitScript = [
    `window.__GF_E2E_CONFIG__ = ${JSON.stringify(config)};`,
    preInitScript,
    tauriScript,
    postInitScript,
  ]
    .filter(Boolean)
    .join("\n");

  const browser = await launchBrowserSession({
    url: vite.url,
    initScript: combinedInitScript,
    timeoutMs,
  });
  ctx.registerCleanup(() => browser.close());

  return { vite, browser };
}

export function buildStorageSpyScript() {
  return `(() => {
    if (window.__GF_E2E_STORAGE_SPY__) return;
    const ops = [];
    const origGet = Storage.prototype.getItem;
    const origSet = Storage.prototype.setItem;
    const origRemove = Storage.prototype.removeItem;
    const origClear = Storage.prototype.clear;
    const origKey = Storage.prototype.key;

    Storage.prototype.getItem = function(key) {
      ops.push({ op: "getItem", key: String(key), at: Date.now() });
      return origGet.call(this, key);
    };
    Storage.prototype.setItem = function(key, value) {
      ops.push({ op: "setItem", key: String(key), at: Date.now() });
      return origSet.call(this, key, value);
    };
    Storage.prototype.removeItem = function(key) {
      ops.push({ op: "removeItem", key: String(key), at: Date.now() });
      return origRemove.call(this, key);
    };
    Storage.prototype.clear = function() {
      ops.push({ op: "clear", key: null, at: Date.now() });
      return origClear.call(this);
    };
    Storage.prototype.key = function(index) {
      ops.push({ op: "key", key: String(index), at: Date.now() });
      return origKey.call(this, index);
    };

    window.__GF_E2E_STORAGE_SPY__ = {
      getOps: () => ops.slice(),
      clearOps: () => { ops.length = 0; },
    };
  })();`;
}

export function createBaseUiCommands() {
  return {
    workspace_status: () => {
      const cfg = window.__GF_E2E_CONFIG__ || {};
      return [cfg.workspaceInfo || null, []];
    },
    list_directory: () => [],
    local_runtime_status: () => ({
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
    local_runtime_hardware_profile: () => ({
      os: "linux",
      architecture: "x86_64",
      cpuThreads: 8,
      ramBytes: 16 * 1024 ** 3,
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
    }),
    local_runtime_discovery: () => ({
      source: "Bundled",
      bundledBackends: ["cpu"],
      availableBackends: ["cpu"],
      recommendedBackend: "cpu",
      health: "READY",
      warnings: [],
    }),
    computer_status: () => ({
      enabled: false,
      backend: "wayland",
      authorized: false,
      displayCount: 1,
      windowControl: "portal",
      screenshotRequiresConsent: true,
    }),
    voice_status: () => ({
      phase: "OFF",
      microphoneActive: false,
      playbackActive: false,
      error: null,
    }),
    voice_devices: () => [],
    voice_hardware_recommendation: () => ({
      totalMemoryGib: 16,
      cpuThreads: 8,
      supportedGpu: false,
      recommendedProfile: "LOW_RESOURCE",
    }),
  };
}

export function createBrowserAgentUiCommands() {
  return {
    ...createBaseUiCommands(),
    db_create_session: (args) => ({
      id: `ui-session-${Date.now()}`,
      title: args?.title ?? "Agent task",
      workspaceRoot: args?.workspaceRoot ?? null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
    db_list_sessions: () => [],
    db_get_session: (args) => ({
      session: { id: args?.sessionId ?? "ui-session", title: "Agent task", workspaceRoot: null, createdAt: Date.now(), updatedAt: Date.now() },
      messages: [], tasks: [], steps: [],
    }),
    db_save_message: (args) => ({ id: `ui-message-${Date.now()}`, ...args?.message, sessionId: args?.sessionId, taskId: args?.taskId ?? null }),
    db_save_task: () => null,
    db_update_plan_steps: () => null,
    db_append_audit: () => null,
    db_search_memory: () => [],
    model_list_models: () => [{ id: "mock-agent", ownedBy: "ollama" }],
    model_health_check: () => null,
    local_runtime_status: () => ({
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
    db_list_provider_profiles: () => {
      const cfg = window.__GF_E2E_CONFIG__ || {};
      return cfg.providerProfiles || [];
    },
    db_get_setting: (args) => {
      const cfg = window.__GF_E2E_CONFIG__ || {};
      const key = String(args?.key || "");
      if (cfg.settings && Object.prototype.hasOwnProperty.call(cfg.settings, key)) {
        return cfg.settings[key];
      }
      if (key.includes("model") && cfg.modelSettings) {
        return cfg.modelSettings;
      }
      if (key.includes("first") && cfg.firstRunComplete) {
        return true;
      }
      return null;
    },
    filesystem_tool: (args) => {
      const req = args?.request || {};
      const action = req.action || {};
      window.__GF_E2E_FS_CALLS__ = window.__GF_E2E_FS_CALLS__ || [];
      window.__GF_E2E_FS_CALLS__.push(req);
      if (action.operation === "exists") return { operation: "exists", exists: true };
      if (action.operation === "read") {
        return {
          operation: "read",
          content: "ok",
          metadata: { kind: "file", size: 2, modifiedAt: 1, createdAt: 1, readOnly: false, isSymlink: false },
        };
      }
      return { operation: "mutation", path: action.path || "note.txt" };
    },
    model_stream_chat: (args) => {
      const cfg = window.__GF_E2E_CONFIG__ || {};
      const req = args?.request || {};
      const messages = Array.isArray(req.messages) ? req.messages : [];
      const turnList = Array.isArray(cfg.turns) ? cfg.turns : [];
      const turnIdx = window.__GF_E2E_TURN_IDX__ || 0;
      window.__GF_E2E_TURN_IDX__ = turnIdx + 1;
      const spec = turnList[Math.min(turnIdx, Math.max(0, turnList.length - 1))] || {
        content: "Done.",
        toolCalls: [],
      };
      const reqId = "ui-req-" + (turnIdx + 1) + "-" + Date.now();
      setTimeout(() => {
        window.__GF_E2E_TAURI__.emit("model-stream-complete", {
          requestId: reqId,
          content: spec.content ?? "",
          toolCalls: spec.toolCalls ?? [],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          messageCountSeen: messages.length,
        });
      }, 15);
      return reqId;
    },
  };
}

export function createSqliteHttpBrowserCommands() {
  // UI command handlers are serialized into the browser independently, so
  // they cannot retain Node-side closures. Embed the command literal in each
  // generated function to keep the handler self-contained after injection.
  const forward = (cmd) => new Function("args", `
    return (async () => {
      const cfg = window.__GF_E2E_CONFIG__ || {};
      const res = await fetch(cfg.sqliteBridgeUrl + "/ipc/" + encodeURIComponent(${JSON.stringify(cmd)}), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(args || {}),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || ("IPC error " + res.status));
      return json.data;
    })();
  `);

  return {
    db_create_session: forward("db_create_session"),
    db_list_sessions: forward("db_list_sessions"),
    db_get_session: forward("db_get_session"),
    db_save_message: forward("db_save_message"),
    db_save_task: forward("db_save_task"),
    db_update_plan_steps: forward("db_update_plan_steps"),
    db_append_audit: forward("db_append_audit"),
    db_query_audit: forward("db_query_audit"),
    db_get_setting: forward("db_get_setting"),
    db_set_setting: forward("db_set_setting"),
    db_save_provider_profile: forward("db_save_provider_profile"),
    db_list_provider_profiles: forward("db_list_provider_profiles"),
    db_set_provider_api_key: forward("db_set_provider_api_key"),
    db_has_provider_api_key: forward("db_has_provider_api_key"),
  };
}

export function createAgentStoreAdapter(useAgentStore) {
  function getTasksMap(state) {
    if (state.tasks instanceof Map) return state.tasks;
    if (state.tasks && typeof state.tasks === "object") {
      return new Map(Object.entries(state.tasks));
    }
    if (state.task) {
      return new Map([[state.task.id, state.task]]);
    }
    return new Map();
  }

  function getTask(taskId) {
    const state = useAgentStore.getState();
    const map = getTasksMap(state);
    if (taskId) return map.get(taskId) ?? (state.task?.id === taskId ? state.task : null);
    return state.task ?? null;
  }

  function getApproval(taskId) {
    const state = useAgentStore.getState();
    if (state.approvals instanceof Map) return state.approvals.get(taskId) ?? null;
    if (state.approvals && typeof state.approvals === "object" && taskId in state.approvals) {
      return state.approvals[taskId];
    }
    if (state.task?.id === taskId || !taskId) return state.approval ?? null;
    const task = getTask(taskId);
    if (task && state.approval && task.toolCalls?.some((c) => c.id === state.approval.id)) {
      return state.approval;
    }
    return null;
  }

  function getEvents(taskId) {
    const state = useAgentStore.getState();
    if (state.eventsByTask instanceof Map) return state.eventsByTask.get(taskId) ?? [];
    if (state.eventsByTask && typeof state.eventsByTask === "object") {
      return state.eventsByTask[taskId] ?? [];
    }
    if (state.task?.id === taskId || !taskId) return state.events ?? [];
    return [];
  }

  return {
    getState: () => useAgentStore.getState(),
    getTasksMap: () => getTasksMap(useAgentStore.getState()),
    getTask,
    getApproval,
    getEvents,
    start(goal, options) {
      const state = useAgentStore.getState();
      return options !== undefined ? state.start(goal, options) : state.start(goal);
    },
    pause(taskId) {
      const state = useAgentStore.getState();
      if (typeof state.pauseTask === "function") return state.pauseTask(taskId);
      return state.pause(taskId);
    },
    resume(taskId) {
      const state = useAgentStore.getState();
      if (typeof state.resumeTask === "function") return state.resumeTask(taskId);
      return state.resume(taskId);
    },
    stop(taskId) {
      const state = useAgentStore.getState();
      if (typeof state.stopTask === "function") return state.stopTask(taskId);
      return state.stop(taskId);
    },
    clear(taskId) {
      const state = useAgentStore.getState();
      if (typeof state.clearTask === "function") return state.clearTask(taskId);
      return state.clear(taskId);
    },
    submitUserInput(taskId, input) {
      const state = useAgentStore.getState();
      if (typeof state.submitUserInputForTask === "function") {
        return state.submitUserInputForTask(taskId, input);
      }
      if (state.submitUserInput.length >= 2) {
        return state.submitUserInput(taskId, input);
      }
      if (typeof state.selectTask === "function") state.selectTask(taskId);
      return state.submitUserInput(input, taskId);
    },
    resolveApproval(taskId, decision) {
      const state = useAgentStore.getState();
      if (typeof state.resolveApprovalForTask === "function") {
        return state.resolveApprovalForTask(taskId, decision);
      }
      if (state.resolveApproval.length >= 2) {
        return state.resolveApproval(taskId, decision);
      }
      if (typeof state.selectTask === "function") state.selectTask(taskId);
      return state.resolveApproval(decision, taskId);
    },
  };
}
