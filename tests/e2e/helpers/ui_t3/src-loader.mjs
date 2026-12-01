import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runCargoTest } from "../../fixtures/workspace-sandbox.mjs";

function makeId(prefix = "id") {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Install an isolated Node-side Tauri v2 + localStorage shim on globalThis
 * and restore exact original property descriptors via ctx.registerCleanup.
 */
export function installNodeTauriShim(ctx, options = {}) {
  const { commands = {}, localStorageSeed = {} } = options;

  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  const storageMap = new Map();
  for (const [k, v] of Object.entries(localStorageSeed)) {
    storageMap.set(String(k), String(v));
  }
  const storageWrites = [];

  const mockStorage = {
    get length() {
      return storageMap.size;
    },
    clear() {
      storageMap.clear();
    },
    getItem(key) {
      const k = String(key);
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    key(index) {
      return [...storageMap.keys()][index] ?? null;
    },
    removeItem(key) {
      storageMap.delete(String(key));
    },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      storageMap.set(k, v);
      storageWrites.push({ key: k, value: v, timestampMs: Date.now() });
    },
  };

  let nextCallbackId = 1;
  let nextListenerId = 1;
  const callbacks = new Map();
  const eventListeners = new Map();
  const invocations = [];
  const commandMap = new Map(Object.entries(commands));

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

  const eventPluginInternals = {
    unregisterListener(event, eventId) {
      const listeners = eventListeners.get(event);
      if (listeners) {
        listeners.delete(eventId);
        if (listeners.size === 0) {
          eventListeners.delete(event);
        }
      }
    },
  };

  const tauriInternals = {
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
      return `${protocol}://localhost/${encodeURIComponent(String(filePath))}`;
    },
    async invoke(cmd, args = {}, _options = {}) {
      invocations.push({ cmd, args: structuredClone(args), timestampMs: Date.now() });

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

      if (commandMap.has(cmd)) {
        const handler = commandMap.get(cmd);
        return typeof handler === "function" ? await handler(args) : handler;
      }

      return null;
    },
  };

  const gfBridge = {
    emit: emitEvent,
    setCommand(cmd, valueOrFn) {
      commandMap.set(cmd, typeof valueOrFn === "function" ? valueOrFn : () => valueOrFn);
    },
    getInvocations: () => invocations.slice(),
    clearInvocations: () => {
      invocations.length = 0;
    },
    getListenerCount: (eventName) => eventListeners.get(eventName)?.size ?? 0,
  };

  const prevInternals = globalThis.__TAURI_INTERNALS__;
  const prevEventInternals = globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
  const prevGfBridge = globalThis.__GF_E2E_TAURI__;

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    enumerable: true,
    value: mockStorage,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    enumerable: true,
    value: globalThis,
  });

  globalThis.__TAURI_INTERNALS__ = tauriInternals;
  globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = eventPluginInternals;
  globalThis.__GF_E2E_TAURI__ = gfBridge;

  if (ctx && typeof ctx.registerCleanup === "function") {
    ctx.registerCleanup(() => {
      if (prevInternals === undefined) delete globalThis.__TAURI_INTERNALS__;
      else globalThis.__TAURI_INTERNALS__ = prevInternals;

      if (prevEventInternals === undefined) delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
      else globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;

      if (prevGfBridge === undefined) delete globalThis.__GF_E2E_TAURI__;
      else globalThis.__GF_E2E_TAURI__ = prevGfBridge;

      if (prevWindowDesc) {
        Object.defineProperty(globalThis, "window", prevWindowDesc);
      } else {
        delete globalThis.window;
      }

      if (prevStorageDesc) {
        Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
      } else {
        delete globalThis.localStorage;
      }
    });
  }

  return {
    emit: emitEvent,
    setCommand: gfBridge.setCommand,
    getInvocations: gfBridge.getInvocations,
    clearInvocations: gfBridge.clearInvocations,
    getListenerCount: gfBridge.getListenerCount,
    getStorageWrites: () => storageWrites.slice(),
    clearStorageWrites: () => {
      storageWrites.length = 0;
    },
    storage: mockStorage,
  };
}

/**
 * Initialize the GravityForge SQLite schema matching src-tauri/src/db/mod.rs.
 */
export function initGravityForgeSchema(dbSandbox) {
  dbSandbox.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     INTEGER PRIMARY KEY,
      name        TEXT NOT NULL,
      applied_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id              TEXT PRIMARY KEY,
      title           TEXT NOT NULL,
      workspace_root  TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC);

    CREATE TABLE IF NOT EXISTS tasks (
      id                  TEXT PRIMARY KEY,
      session_id          TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      parent_task_id      TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      goal                TEXT NOT NULL,
      mode                TEXT NOT NULL,
      status              TEXT NOT NULL,
      model_provider      TEXT,
      model_name          TEXT,
      plan_json           TEXT NOT NULL DEFAULT '[]',
      observations_json   TEXT NOT NULL DEFAULT '[]',
      tool_calls_json     TEXT NOT NULL DEFAULT '[]',
      modified_files_json TEXT NOT NULL DEFAULT '[]',
      commands_json       TEXT NOT NULL DEFAULT '[]',
      errors_json         TEXT NOT NULL DEFAULT '[]',
      verification_status TEXT NOT NULL DEFAULT 'PENDING',
      final_result        TEXT,
      iteration           INTEGER NOT NULL DEFAULT 0,
      created_at          INTEGER NOT NULL,
      started_at          INTEGER,
      finished_at         INTEGER,
      updated_at          INTEGER NOT NULL,
      summary_json        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_session_created ON tasks(session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);

    CREATE TABLE IF NOT EXISTS task_steps (
      id              TEXT NOT NULL,
      task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      step_order      INTEGER NOT NULL,
      title           TEXT NOT NULL,
      status          TEXT NOT NULL,
      verification    TEXT,
      updated_at      INTEGER NOT NULL,
      PRIMARY KEY (task_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_steps_task_order ON task_steps(task_id, step_order ASC);

    CREATE TABLE IF NOT EXISTS messages (
      id              TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      role            TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
      content_json    TEXT,
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      tool_call_id    TEXT,
      name            TEXT,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_messages_task_id ON messages(task_id);

    CREATE TABLE IF NOT EXISTS audit_log (
      id              TEXT PRIMARY KEY,
      category        TEXT NOT NULL,
      action          TEXT NOT NULL,
      risk            TEXT NOT NULL,
      approved        INTEGER,
      actor           TEXT NOT NULL,
      session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      target          TEXT,
      outcome         TEXT,
      details_json    TEXT,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_task ON audit_log(task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_session ON audit_log(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_category ON audit_log(category, created_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key         TEXT PRIMARY KEY,
      value_json  TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS provider_profiles (
      id                      TEXT PRIMARY KEY,
      name                    TEXT NOT NULL,
      provider                TEXT NOT NULL,
      base_url                TEXT NOT NULL,
      model                   TEXT NOT NULL DEFAULT '',
      config_json             TEXT NOT NULL DEFAULT '{}',
      capabilities_json       TEXT NOT NULL DEFAULT '{}',
      encrypted_or_local_key  TEXT,
      is_default              INTEGER NOT NULL DEFAULT 0,
      created_at              INTEGER NOT NULL,
      updated_at              INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_entries (
      id              TEXT PRIMARY KEY,
      scope           TEXT NOT NULL,
      workspace_root  TEXT,
      session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      task_id         TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      title           TEXT NOT NULL DEFAULT '',
      content         TEXT NOT NULL,
      metadata_json   TEXT NOT NULL DEFAULT '{}',
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_entries_workspace ON memory_entries(workspace_root, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_entries_scope ON memory_entries(scope);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks USING fts5(
      chunk_id UNINDEXED,
      entry_id UNINDEXED,
      scope UNINDEXED,
      workspace_root UNINDEXED,
      title,
      content,
      tokenize = 'porter unicode61'
    );
  `);
}

function normStr(val) {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Bridge all 14 `db_*` Tauri IPC commands to a real `node:sqlite` sandbox.
 * Survives `dbSandbox.reopen()` seamlessly because every call queries `dbSandbox.db`.
 */
export function createSqliteTauriBridge(dbSandbox) {
  initGravityForgeSchema(dbSandbox);

  return {
    db_create_session: (args = {}) => {
      const id = makeId("sess");
      const now = Date.now();
      const title = normStr(args.title) ?? "New Session";
      const workspaceRoot = normStr(args.workspaceRoot ?? args.workspace_root);
      dbSandbox.run(
        "INSERT INTO sessions (id, title, workspace_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        id,
        title,
        workspaceRoot,
        now,
        now
      );
      return { id, title, workspaceRoot, createdAt: now, updatedAt: now };
    },

    db_list_sessions: (args = {}) => {
      const limit = Number.isFinite(args.limit) ? args.limit : 100;
      const offset = Number.isFinite(args.offset) ? args.offset : 0;
      const rows = dbSandbox.all(
        "SELECT id, title, workspace_root, created_at, updated_at FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?",
        limit,
        offset
      );
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        workspaceRoot: r.workspace_root ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    },

    db_get_session: (args = {}) => {
      const sessionId = args.sessionId ?? args.session_id;
      const sess = dbSandbox.get(
        "SELECT id, title, workspace_root, created_at, updated_at FROM sessions WHERE id = ?",
        sessionId
      );
      if (!sess) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      const msgRows = dbSandbox.all(
        "SELECT id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
        sessionId
      );
      const messages = msgRows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        taskId: r.task_id ?? null,
        role: r.role,
        content: r.content_json ? JSON.parse(r.content_json) : null,
        name: r.name ?? null,
        toolCallId: r.tool_call_id ?? null,
        toolCalls: JSON.parse(r.tool_calls_json || "[]"),
        createdAt: r.created_at,
      }));

      const taskRows = dbSandbox.all(
        "SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC",
        sessionId
      );
      const allSteps = [];
      const tasks = taskRows.map((t) => {
        const stepRows = dbSandbox.all(
          "SELECT id, task_id, step_order, title, status, verification, updated_at FROM task_steps WHERE task_id = ? ORDER BY step_order ASC",
          t.id
        );
        const steps = stepRows.map((s) => {
          const rec = {
            id: s.id,
            taskId: s.task_id,
            stepOrder: s.step_order,
            title: s.title,
            status: s.status,
            verification: s.verification ?? null,
            updatedAt: s.updated_at,
          };
          allSteps.push(rec);
          return {
            id: s.id,
            title: s.title,
            status: s.status,
            verification: s.verification ?? null,
            stepOrder: s.step_order,
            updatedAt: s.updated_at,
          };
        });
        return {
          id: t.id,
          sessionId: t.session_id ?? null,
          parentTaskId: t.parent_task_id ?? null,
          goal: t.goal,
          mode: t.mode,
          status: t.status,
          modelProvider: t.model_provider ?? null,
          modelName: t.model_name ?? null,
          plan: JSON.parse(t.plan_json || "[]"),
          steps,
          observations: JSON.parse(t.observations_json || "[]"),
          toolCalls: JSON.parse(t.tool_calls_json || "[]"),
          modifiedFiles: JSON.parse(t.modified_files_json || "[]"),
          commands: JSON.parse(t.commands_json || "[]"),
          errors: JSON.parse(t.errors_json || "[]"),
          verificationStatus: t.verification_status,
          finalResult: t.final_result ?? null,
          iteration: t.iteration,
          createdAt: t.created_at,
          startedAt: t.started_at ?? null,
          finishedAt: t.finished_at ?? null,
          updatedAt: t.updated_at,
          summary: t.summary_json ? JSON.parse(t.summary_json) : null,
        };
      });

      return {
        session: {
          id: sess.id,
          title: sess.title,
          workspaceRoot: sess.workspace_root ?? null,
          createdAt: sess.created_at,
          updatedAt: sess.updated_at,
        },
        messages,
        tasks,
        steps: allSteps,
      };
    },

    db_save_message: (args = {}) => {
      const sessionId = args.sessionId ?? args.session_id;
      const taskId = args.taskId ?? args.task_id ?? null;
      const msg = args.message || {};
      const id = normStr(msg.id) ?? makeId("msg");
      const createdAt = msg.createdAt ?? Date.now();
      const contentJson = JSON.stringify(msg.content ?? null);
      const toolCallsJson = JSON.stringify(msg.toolCalls ?? msg.tool_calls ?? []);
      const toolCallId = msg.toolCallId ?? msg.tool_call_id ?? null;
      const name = msg.name ?? null;

      dbSandbox.run(
        `INSERT INTO messages (id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           content_json = excluded.content_json,
           tool_calls_json = excluded.tool_calls_json,
           tool_call_id = excluded.tool_call_id,
           name = excluded.name`,
        id,
        sessionId,
        taskId,
        msg.role,
        contentJson,
        toolCallsJson,
        toolCallId,
        name,
        createdAt
      );
      dbSandbox.run("UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?", createdAt, sessionId);

      return {
        id,
        sessionId,
        taskId,
        role: msg.role,
        content: msg.content ?? null,
        name,
        toolCallId,
        toolCalls: msg.toolCalls ?? msg.tool_calls ?? [],
        createdAt,
      };
    },

    db_save_task: (args = {}) => {
      const task = args.task || {};
      const now = Date.now();
      dbSandbox.run(
        `INSERT INTO tasks (
          id, session_id, parent_task_id, goal, mode, status, model_provider, model_name,
          plan_json, observations_json, tool_calls_json, modified_files_json, commands_json,
          errors_json, verification_status, final_result, iteration, created_at, started_at,
          finished_at, updated_at, summary_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          parent_task_id = excluded.parent_task_id,
          goal = excluded.goal,
          mode = excluded.mode,
          status = excluded.status,
          model_provider = excluded.model_provider,
          model_name = excluded.model_name,
          plan_json = excluded.plan_json,
          observations_json = excluded.observations_json,
          tool_calls_json = excluded.tool_calls_json,
          modified_files_json = excluded.modified_files_json,
          commands_json = excluded.commands_json,
          errors_json = excluded.errors_json,
          verification_status = excluded.verification_status,
          final_result = excluded.final_result,
          iteration = excluded.iteration,
          started_at = excluded.started_at,
          finished_at = excluded.finished_at,
          updated_at = excluded.updated_at,
          summary_json = excluded.summary_json`,
        task.id,
        task.sessionId ?? task.session_id ?? null,
        task.parentTaskId ?? task.parent_task_id ?? null,
        task.goal ?? "",
        task.mode ?? "AGENT",
        task.status ?? "IDLE",
        task.modelProvider ?? task.model_provider ?? null,
        task.modelName ?? task.model_name ?? null,
        JSON.stringify(task.plan ?? []),
        JSON.stringify(task.observations ?? []),
        JSON.stringify(task.toolCalls ?? task.tool_calls ?? []),
        JSON.stringify(task.modifiedFiles ?? task.modified_files ?? []),
        JSON.stringify(task.commands ?? []),
        JSON.stringify(task.errors ?? []),
        task.verificationStatus ?? task.verification_status ?? "PENDING",
        task.finalResult ?? task.final_result ?? null,
        task.iteration ?? 0,
        task.createdAt ?? task.created_at ?? now,
        task.startedAt ?? task.started_at ?? null,
        task.finishedAt ?? task.finished_at ?? null,
        now,
        task.summary !== undefined ? JSON.stringify(task.summary) : null
      );

      const steps = Array.isArray(task.steps) ? task.steps : [];
      dbSandbox.run("DELETE FROM task_steps WHERE task_id = ?", task.id);
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        dbSandbox.run(
          "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          s.id,
          task.id,
          s.stepOrder ?? i,
          s.title,
          s.status,
          s.verification ?? null,
          s.updatedAt ?? now
        );
      }
      return null;
    },

    db_update_plan_steps: (args = {}) => {
      const taskId = args.taskId ?? args.task_id;
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const now = Date.now();
      dbSandbox.run("DELETE FROM task_steps WHERE task_id = ?", taskId);
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i];
        dbSandbox.run(
          "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          s.id,
          taskId,
          s.stepOrder ?? i,
          s.title,
          s.status,
          s.verification ?? null,
          s.updatedAt ?? now
        );
      }
      dbSandbox.run("UPDATE tasks SET updated_at = ? WHERE id = ?", now, taskId);
      return null;
    },

    db_append_audit: (args = {}) => {
      const entry = args.entry || {};
      const id = normStr(entry.id) ?? makeId("aud");
      const createdAt = entry.createdAt ?? entry.created_at ?? Date.now();
      const approved = entry.approved === undefined || entry.approved === null ? null : entry.approved ? 1 : 0;
      const detailsJson = entry.details !== undefined && entry.details !== null ? JSON.stringify(entry.details) : null;
      dbSandbox.run(
        `INSERT INTO audit_log (id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        entry.category ?? "agent",
        entry.action ?? "tool",
        entry.risk ?? "MODERATE",
        approved,
        entry.actor ?? "AGENT",
        entry.sessionId ?? entry.session_id ?? null,
        entry.taskId ?? entry.task_id ?? null,
        entry.target ?? null,
        entry.outcome ?? null,
        detailsJson,
        createdAt
      );
      return {
        id,
        category: entry.category ?? "agent",
        action: entry.action ?? "tool",
        risk: entry.risk ?? "MODERATE",
        approved: entry.approved ?? null,
        actor: entry.actor ?? "AGENT",
        sessionId: entry.sessionId ?? entry.session_id ?? null,
        taskId: entry.taskId ?? entry.task_id ?? null,
        target: entry.target ?? null,
        outcome: entry.outcome ?? null,
        details: entry.details ?? null,
        createdAt,
      };
    },

    db_query_audit: (args = {}) => {
      const filter = args.filter || {};
      const clauses = [];
      const params = [];
      if (filter.sessionId ?? filter.session_id) {
        clauses.push("session_id = ?");
        params.push(filter.sessionId ?? filter.session_id);
      }
      if (filter.taskId ?? filter.task_id) {
        clauses.push("task_id = ?");
        params.push(filter.taskId ?? filter.task_id);
      }
      if (filter.actor) {
        clauses.push("actor = ?");
        params.push(filter.actor);
      }
      if (filter.category) {
        clauses.push("category = ?");
        params.push(filter.category);
      }
      if (filter.risk) {
        clauses.push("risk = ?");
        params.push(filter.risk);
      }
      if (filter.sinceMs !== undefined) {
        clauses.push("created_at >= ?");
        params.push(filter.sinceMs);
      }
      if (filter.untilMs !== undefined) {
        clauses.push("created_at <= ?");
        params.push(filter.untilMs);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Number.isFinite(filter.limit) ? filter.limit : 200;
      const offset = Number.isFinite(filter.offset) ? filter.offset : 0;
      const rows = dbSandbox.all(
        `SELECT * FROM audit_log ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset
      );
      return rows.map((r) => ({
        id: r.id,
        category: r.category,
        action: r.action,
        risk: r.risk,
        approved: r.approved === null ? null : r.approved !== 0,
        actor: r.actor,
        sessionId: r.session_id ?? null,
        taskId: r.task_id ?? null,
        target: r.target ?? null,
        outcome: r.outcome ?? null,
        details: r.details_json ? JSON.parse(r.details_json) : null,
        createdAt: r.created_at,
      }));
    },

    db_get_setting: (args = {}) => {
      const row = dbSandbox.get("SELECT value_json FROM settings WHERE key = ?", args.key);
      return row ? JSON.parse(row.value_json) : null;
    },

    db_set_setting: (args = {}) => {
      const now = Date.now();
      dbSandbox.run(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        args.key,
        JSON.stringify(args.value ?? null),
        now
      );
      return null;
    },

    db_save_provider_profile: (args = {}) => {
      const p = args.profile || {};
      const now = Date.now();
      const isDefault = p.isDefault ?? p.is_default ? 1 : 0;
      if (isDefault) {
        dbSandbox.run("UPDATE provider_profiles SET is_default = 0");
      }
      dbSandbox.run(
        `INSERT INTO provider_profiles (id, name, provider, base_url, model, config_json, capabilities_json, encrypted_or_local_key, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           provider = excluded.provider,
           base_url = excluded.base_url,
           model = excluded.model,
           config_json = excluded.config_json,
           capabilities_json = excluded.capabilities_json,
           is_default = excluded.is_default,
           updated_at = excluded.updated_at`,
        p.id,
        p.name,
        p.provider,
        p.baseUrl ?? p.base_url,
        p.model ?? "",
        JSON.stringify(p.config ?? {}),
        JSON.stringify(p.capabilities ?? {}),
        isDefault,
        now,
        now
      );
      return null;
    },

    db_list_provider_profiles: () => {
      const rows = dbSandbox.all(
        `SELECT id, name, provider, base_url, model, config_json, capabilities_json,
                is_default, (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_api_key,
                created_at, updated_at
         FROM provider_profiles
         ORDER BY is_default DESC, updated_at DESC, rowid ASC`
      );
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        provider: r.provider,
        baseUrl: r.base_url,
        model: r.model,
        config: JSON.parse(r.config_json || "{}"),
        capabilities: JSON.parse(r.capabilities_json || "{}"),
        isDefault: r.is_default !== 0,
        hasApiKey: r.has_api_key !== 0,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    },

    db_set_provider_api_key: (args = {}) => {
      const profileId = args.profileId ?? args.profile_id;
      const cleaned = normStr(args.apiKey ?? args.api_key);
      const res = dbSandbox.run(
        "UPDATE provider_profiles SET encrypted_or_local_key = ?, updated_at = ? WHERE id = ?",
        cleaned,
        Date.now(),
        profileId
      );
      if (!res.changes) {
        throw new Error(`Provider profile not found: ${profileId}`);
      }
      return null;
    },

    db_has_provider_api_key: (args = {}) => {
      const profileId = args.profileId ?? args.profile_id;
      const row = dbSandbox.get(
        "SELECT (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_key FROM provider_profiles WHERE id = ?",
        profileId
      );
      return Boolean(row && row.has_key !== 0);
    },
  };
}

/**
 * Dynamically bundle and load TypeScript modules from `src/` using esbuild splitting
 * into a per-test temp directory. Zero top-level static `src/` imports!
 */
export async function loadSrcModules(ctx, relPaths, options = {}) {
  const { ignoreCss = true } = options;
  if (!Array.isArray(relPaths) || relPaths.length === 0) {
    throw new TypeError("loadSrcModules requires a non-empty array of src/ relative paths");
  }

  const repoRoot = ctx.repoRoot;
  const srcRoot = path.join(repoRoot, "src");
  const entryPoints = [];

  for (const rel of relPaths) {
    const cleanRel = String(rel).replace(/^\/+/, "");
    if (!cleanRel.startsWith("src/")) {
      throw new Error(`loadSrcModules path must be under src/: ${rel}`);
    }
    const full = path.join(repoRoot, cleanRel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing implementation module: ${cleanRel}`);
    }
    entryPoints.push({ cleanRel, full });
  }

  const esbuildEntry = path.join(repoRoot, "node_modules", "esbuild", "lib", "main.js");
  if (!fs.existsSync(esbuildEntry)) {
    throw new Error(`esbuild not found at ${esbuildEntry}. Run npm install at repo root.`);
  }
  const esbuild = await import(pathToFileURL(esbuildEntry).href);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gf-t3-src-"));
  if (ctx && typeof ctx.registerCleanup === "function") {
    ctx.registerCleanup(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  }

  const plugins = [];
  if (ignoreCss) {
    plugins.push({
      name: "gf-e2e-ignore-styles",
      setup(build) {
        build.onLoad({ filter: /\.(css|scss|less|png|jpg|svg|woff2?)$/i }, () => ({
          contents: "export default {};",
          loader: "js",
        }));
      },
    });
  }

  await esbuild.build({
    entryPoints: entryPoints.map((e) => e.full),
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node24",
    outdir: tmpDir,
    outbase: srcRoot,
    outExtension: { ".js": ".mjs" },
    plugins,
    logLevel: "silent",
  });

  const loaded = {};
  for (const entry of entryPoints) {
    const relFromSrc = path.relative(srcRoot, entry.full);
    const outFile = path.join(tmpDir, relFromSrc).replace(/\.[cm]?[jt]sx?$/i, ".mjs");
    if (!fs.existsSync(outFile)) {
      throw new Error(`Bundled module output not found for ${entry.cleanRel}: ${outFile}`);
    }
    loaded[entry.cleanRel] = await import(pathToFileURL(outFile).href);
  }

  return loaded;
}

/**
 * Run `cargo test --lib <filter>` and assert BOTH exit code 0 AND passedCount >= minPassed
 * (protecting against the Cargo 0-matched-test exit-0 trap).
 * Never invokes Windows cross-compilation targets.
 */
export async function runCargoLibTests(ctx, filter = "", minPassed = 1, options = {}) {
  const args = ["--lib"];
  if (filter) {
    args.push(filter);
  }
  const res = await runCargoTest({
    repoRoot: ctx.repoRoot,
    args,
    timeoutMs: options.timeoutMs ?? 180_000,
  });

  const combined = `${res.stdout}\n${res.stderr}`;
  if (res.code !== 0) {
    throw new Error(
      `cargo test ${args.join(" ")} failed with exit code ${res.code}:\n${combined.slice(-2500)}`
    );
  }

  const matches = [...combined.matchAll(/test result:\s*\w+\.\s*(\d+)\s+passed;\s*(\d+)\s+failed/g)];
  const passed = matches.reduce((sum, m) => sum + Number(m[1]), 0);
  const failed = matches.reduce((sum, m) => sum + Number(m[2]), 0);

  if (failed > 0) {
    throw new Error(`cargo test ${args.join(" ")} reported ${failed} failed test(s):\n${combined.slice(-2000)}`);
  }
  if (passed < minPassed) {
    throw new Error(
      `cargo test ${args.join(" ")} passed ${passed} test(s), expected >= ${minPassed} (0-match trap guard)`
    );
  }

  return { passed, failed, durationMs: res.durationMs, output: combined };
}

/**
 * Create a Node-side Tauri command map bridging `model_*` commands to a `mock-llm-server` HTTP URL.
 */
export function createMockLlmTauriBridge(mockBaseUrl, options = {}) {
  let activeApiKey = options.apiKey ?? null;

  function buildHeaders() {
    const headers = { "content-type": "application/json" };
    if (activeApiKey) {
      headers.authorization = `Bearer ${activeApiKey}`;
    }
    return headers;
  }

  return {
    model_set_api_key: (args = {}) => {
      activeApiKey = args.apiKey ?? null;
      return null;
    },
    model_list_models: async (args = {}) => {
      const base = (args.config?.baseUrl ?? mockBaseUrl).replace(/\/+$/, "");
      const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      const res = await fetch(url, { headers: buildHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      return (json.data || []).map((m) => ({ id: m.id, ownedBy: m.owned_by }));
    },
    model_health_check: async (args = {}) => {
      const base = (args.config?.baseUrl ?? mockBaseUrl).replace(/\/+$/, "");
      const rootBase = base.replace(/\/v1$/, "");
      const res = await fetch(`${rootBase}/health`, { headers: buildHeaders() });
      if (!res.ok) throw new Error(`Health HTTP ${res.status}`);
      return null;
    },
    model_chat: async (args = {}) => {
      const req = args.request || {};
      const cfg = req.config || {};
      const base = (cfg.baseUrl ?? mockBaseUrl).replace(/\/+$/, "");
      const isOllama = cfg.provider === "ollama";
      const endpoint = isOllama
        ? `${base.replace(/\/v1$/, "")}/api/chat`
        : base.endsWith("/v1")
          ? `${base}/chat/completions`
          : `${base}/v1/chat/completions`;
      const body = {
        model: cfg.model || "gravityforge-mock-agentic",
        messages: req.messages || [],
        stream: false,
      };
      if (Array.isArray(req.tools) && req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
      }
      if (req.toolChoice !== undefined) {
        body.tool_choice = req.toolChoice;
      }
      const res = await fetch(endpoint, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) {
        throw { code: "HTTP_ERROR", message: json?.error?.message ?? `HTTP ${res.status}`, status: res.status };
      }
      const choice = json.choices?.[0]?.message ?? json.message ?? { role: "assistant", content: "" };
      return {
        message: {
          role: choice.role ?? "assistant",
          content: choice.content ?? null,
          toolCalls: choice.tool_calls ?? [],
        },
        usage: json.usage,
      };
    },
  };
}
