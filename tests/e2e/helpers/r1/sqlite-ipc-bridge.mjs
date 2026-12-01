import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const GRAVITYFORGE_DB_DDL = `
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
`;

function nonEmpty(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function initGravityForgeSqlite(sqliteSandbox) {
  sqliteSandbox.exec(GRAVITYFORGE_DB_DDL);
  sqliteSandbox
    .prepare("INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
    .run(1, "initial_schema", Date.now());
  sqliteSandbox.exec("PRAGMA user_version = 1;");
  return sqliteSandbox;
}

export function createSqliteIpcHandlers(sqliteSandbox) {
  initGravityForgeSqlite(sqliteSandbox);

  function withWriteTx(fn) {
    const db = sqliteSandbox.db;
    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn(db);
      db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  return {
    db_create_session(args = {}) {
      const now = Date.now();
      const id = crypto.randomUUID();
      const title = nonEmpty(args.title) ?? "New Session";
      const workspaceRoot = nonEmpty(args.workspaceRoot ?? args.workspace_root);
      sqliteSandbox.run(
        "INSERT INTO sessions (id, title, workspace_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        id, title, workspaceRoot, now, now
      );
      return { id, title, workspaceRoot, createdAt: now, updatedAt: now };
    },

    db_list_sessions(args = {}) {
      const limit = Number.isInteger(args.limit) ? Math.max(0, args.limit) : 100;
      const offset = Number.isInteger(args.offset) ? Math.max(0, args.offset) : 0;
      const rows = sqliteSandbox.all(
        "SELECT id, title, workspace_root, created_at, updated_at FROM sessions ORDER BY updated_at DESC, created_at DESC LIMIT ? OFFSET ?",
        limit, offset
      );
      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        workspaceRoot: row.workspace_root ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },

    db_list_tasks() {
      return sqliteSandbox.all("SELECT * FROM tasks ORDER BY created_at ASC").map((task) => ({
        id: task.id,
        sessionId: task.session_id ?? null,
        parentTaskId: task.parent_task_id ?? null,
        goal: task.goal,
        mode: task.mode,
        status: task.status,
        finishedAt: task.finished_at ?? null,
      }));
    },

    db_get_session(args = {}) {
      const sessionId = args.sessionId ?? args.session_id;
      const sessionRow = sqliteSandbox.get(
        "SELECT id, title, workspace_root, created_at, updated_at FROM sessions WHERE id = ?",
        sessionId
      );
      if (!sessionRow) {
        throw new Error(`Not found: Session not found: ${sessionId}`);
      }
      const session = {
        id: sessionRow.id,
        title: sessionRow.title,
        workspaceRoot: sessionRow.workspace_root ?? null,
        createdAt: sessionRow.created_at,
        updatedAt: sessionRow.updated_at,
      };
      const messageRows = sqliteSandbox.all(
        "SELECT id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC",
        sessionId
      );
      const messages = messageRows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        taskId: row.task_id ?? null,
        role: row.role,
        content: row.content_json != null ? JSON.parse(row.content_json) : null,
        name: row.name ?? null,
        toolCallId: row.tool_call_id ?? null,
        toolCalls: JSON.parse(row.tool_calls_json || "[]"),
        createdAt: row.created_at,
      }));

      const taskRows = sqliteSandbox.all("SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC", sessionId);
      const stepRowsAll = [];
      const tasks = taskRows.map((t) => {
        const sRows = sqliteSandbox.all(
          "SELECT id, task_id, step_order, title, status, verification, updated_at FROM task_steps WHERE task_id = ? ORDER BY step_order ASC",
          t.id
        );
        const mappedRecords = sRows.map((sr) => ({
          id: sr.id,
          taskId: sr.task_id,
          stepOrder: sr.step_order,
          title: sr.title,
          status: sr.status,
          verification: sr.verification ?? null,
          updatedAt: sr.updated_at,
        }));
        stepRowsAll.push(...mappedRecords);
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
          steps: mappedRecords.map((sr) => ({
            id: sr.id,
            title: sr.title,
            status: sr.status,
            verification: sr.verification,
            stepOrder: sr.stepOrder,
            updatedAt: sr.updatedAt,
          })),
          observations: JSON.parse(t.observations_json || "[]"),
          toolCalls: JSON.parse(t.tool_calls_json || "[]"),
          modifiedFiles: JSON.parse(t.modified_files_json || "[]"),
          commands: JSON.parse(t.commands_json || "[]"),
          errors: JSON.parse(t.errors_json || "[]"),
          verificationStatus: t.verification_status ?? "PENDING",
          finalResult: t.final_result ?? null,
          iteration: t.iteration,
          createdAt: t.created_at,
          startedAt: t.started_at ?? null,
          finishedAt: t.finished_at ?? null,
          updatedAt: t.updated_at,
          summary: t.summary_json != null ? JSON.parse(t.summary_json) : null,
        };
      });

      return { session, messages, tasks, steps: stepRowsAll };
    },

    db_save_message(args = {}) {
      const sessionId = args.sessionId ?? args.session_id;
      const taskId = args.taskId ?? args.task_id ?? null;
      const msg = args.message ?? {};
      const id = nonEmpty(msg.id) ?? crypto.randomUUID();
      const createdAt = msg.createdAt ?? Date.now();
      const contentJson = JSON.stringify(msg.content ?? null);
      const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
      const toolCallsJson = JSON.stringify(toolCalls);
      const name = msg.name ?? null;
      const toolCallId = msg.toolCallId ?? null;

      withWriteTx((db) => {
        db.prepare(
          `INSERT INTO messages (id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             task_id = excluded.task_id,
             role = excluded.role,
             content_json = excluded.content_json,
             tool_calls_json = excluded.tool_calls_json,
             tool_call_id = excluded.tool_call_id,
             name = excluded.name`
        ).run(id, sessionId, taskId, msg.role, contentJson, toolCallsJson, toolCallId, name, createdAt);
        db.prepare("UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?").run(
          createdAt,
          sessionId
        );
      });

      return {
        id,
        sessionId,
        taskId,
        role: msg.role,
        content: msg.content ?? null,
        name,
        toolCallId,
        toolCalls,
        createdAt,
      };
    },

    db_save_task(args = {}) {
      const task = args.task ?? {};
      const taskId = nonEmpty(task.id);
      if (!taskId) {
        throw new Error("Invalid input: Task id cannot be empty");
      }
      const now = Date.now();
      const steps = Array.isArray(task.steps) ? task.steps : [];

      withWriteTx((db) => {
        db.prepare(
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
            summary_json = excluded.summary_json`
        ).run(
          taskId,
          task.sessionId ?? null,
          task.parentTaskId ?? null,
          task.goal,
          task.mode,
          task.status,
          task.modelProvider ?? null,
          task.modelName ?? null,
          JSON.stringify(task.plan ?? []),
          JSON.stringify(task.observations ?? []),
          JSON.stringify(task.toolCalls ?? []),
          JSON.stringify(task.modifiedFiles ?? []),
          JSON.stringify(task.commands ?? []),
          JSON.stringify(task.errors ?? []),
          task.verificationStatus ?? "PENDING",
          task.finalResult ?? null,
          task.iteration ?? 0,
          task.createdAt ?? now,
          task.startedAt ?? null,
          task.finishedAt ?? null,
          now,
          task.summary !== undefined && task.summary !== null ? JSON.stringify(task.summary) : null
        );

        db.prepare("DELETE FROM task_steps WHERE task_id = ?").run(taskId);
        const insertStep = db.prepare(
          "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        );
        steps.forEach((step, idx) => {
          insertStep.run(
            step.id,
            taskId,
            step.stepOrder ?? idx,
            step.title,
            step.status,
            step.verification ?? null,
            step.updatedAt ?? now
          );
        });

        if (task.sessionId) {
          db.prepare("UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?").run(
            now,
            task.sessionId
          );
        }
      });
      return null;
    },

    db_update_plan_steps(args = {}) {
      const taskId = args.taskId ?? args.task_id;
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const now = Date.now();
      withWriteTx((db) => {
        const existing = db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId);
        if (!existing) {
          throw new Error(`Not found: Task not found: ${taskId}`);
        }
        db.prepare("DELETE FROM task_steps WHERE task_id = ?").run(taskId);
        const insertStep = db.prepare(
          "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        );
        steps.forEach((step, idx) => {
          insertStep.run(
            step.id,
            taskId,
            step.stepOrder ?? idx,
            step.title,
            step.status,
            step.verification ?? null,
            step.updatedAt ?? now
          );
        });
        db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(now, taskId);
      });
      return null;
    },

    db_append_audit(args = {}) {
      const entry = args.entry ?? {};
      const id = nonEmpty(entry.id) ?? crypto.randomUUID();
      const createdAt = entry.createdAt ?? Date.now();
      const approvedSql =
        entry.approved === true ? 1 : entry.approved === false ? 0 : null;
      const detailsJson =
        entry.details !== undefined && entry.details !== null
          ? JSON.stringify(entry.details)
          : null;

      sqliteSandbox.run(
        `INSERT INTO audit_log (id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...[
          id,
          entry.category,
          entry.action,
          entry.risk,
          approvedSql,
          entry.actor,
          entry.sessionId ?? null,
          entry.taskId ?? null,
          entry.target ?? null,
          entry.outcome ?? null,
          detailsJson,
          createdAt,
        ]
      );

      return {
        id,
        category: entry.category,
        action: entry.action,
        risk: entry.risk,
        approved: entry.approved ?? null,
        actor: entry.actor,
        sessionId: entry.sessionId ?? null,
        taskId: entry.taskId ?? null,
        target: entry.target ?? null,
        outcome: entry.outcome ?? null,
        details: entry.details ?? null,
        createdAt,
      };
    },

    db_query_audit(args = {}) {
      const filter = args.filter ?? {};
      const clauses = [];
      const params = [];
      if (filter?.sessionId !== undefined && filter?.sessionId !== null) {
        clauses.push("session_id = ?");
        params.push(filter.sessionId);
      }
      if (filter?.taskId !== undefined && filter?.taskId !== null) {
        clauses.push("task_id = ?");
        params.push(filter.taskId);
      }
      if (filter?.actor !== undefined && filter?.actor !== null) {
        clauses.push("actor = ?");
        params.push(filter.actor);
      }
      if (filter?.category !== undefined && filter?.category !== null) {
        clauses.push("category = ?");
        params.push(filter.category);
      }
      if (filter?.risk !== undefined && filter?.risk !== null) {
        clauses.push("risk = ?");
        params.push(filter.risk);
      }
      if (filter?.sinceMs !== undefined && filter?.sinceMs !== null) {
        clauses.push("created_at >= ?");
        params.push(filter.sinceMs);
      }
      if (filter?.untilMs !== undefined && filter?.untilMs !== null) {
        clauses.push("created_at <= ?");
        params.push(filter.untilMs);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Number.isInteger(filter?.limit) ? Math.max(0, filter.limit) : 200;
      const offset = Number.isInteger(filter?.offset) ? Math.max(0, filter.offset) : 0;
      params.push(limit, offset);

      const rows = sqliteSandbox.all(`SELECT id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at
         FROM audit_log ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params);
      return rows.map((row) => ({
        id: row.id,
        category: row.category,
        action: row.action,
        risk: row.risk,
        approved: row.approved === null || row.approved === undefined ? null : row.approved !== 0,
        actor: row.actor,
        sessionId: row.session_id ?? null,
        taskId: row.task_id ?? null,
        target: row.target ?? null,
        outcome: row.outcome ?? null,
        details: row.details_json != null ? JSON.parse(row.details_json) : null,
        createdAt: row.created_at,
      }));
    },

    db_get_setting(args = {}) {
      const row = sqliteSandbox.get("SELECT value_json FROM settings WHERE key = ?", args.key);
      if (!row) return null;
      return JSON.parse(row.value_json);
    },

    db_set_setting(args = {}) {
      const key = nonEmpty(args.key);
      if (!key) {
        throw new Error("Invalid input: Setting key cannot be empty");
      }
      const now = Date.now();
      sqliteSandbox.run(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        key, JSON.stringify(args.value ?? null), now
      );
      return null;
    },

    db_save_provider_profile(args = {}) {
      const profile = args.profile ?? {};
      const id = nonEmpty(profile.id);
      if (!id) {
        throw new Error("Invalid input: Provider profile id cannot be empty");
      }
      const now = Date.now();
      const isDefault = profile.isDefault ? 1 : 0;
      withWriteTx((db) => {
        if (isDefault) {
          db.prepare("UPDATE provider_profiles SET is_default = 0").run();
        }
        db.prepare(
          `INSERT INTO provider_profiles (id, name, provider, base_url, model, config_json, capabilities_json, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             provider = excluded.provider,
             base_url = excluded.base_url,
             model = excluded.model,
             config_json = excluded.config_json,
             capabilities_json = excluded.capabilities_json,
             is_default = excluded.is_default,
             updated_at = excluded.updated_at`
        ).run(
          id,
          profile.name,
          profile.provider,
          profile.baseUrl,
          profile.model ?? "",
          JSON.stringify(profile.config ?? {}),
          JSON.stringify(profile.capabilities ?? {}),
          isDefault,
          now,
          now
        );
      });
      return null;
    },

    db_list_provider_profiles() {
      const rows = sqliteSandbox.all(
        `SELECT id, name, provider, base_url, model, config_json, capabilities_json,
                (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_api_key,
                is_default, created_at, updated_at
         FROM provider_profiles
         ORDER BY is_default DESC, updated_at DESC`
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        provider: row.provider,
        baseUrl: row.base_url,
        model: row.model,
        config: JSON.parse(row.config_json || "{}"),
        capabilities: JSON.parse(row.capabilities_json || "{}"),
        isDefault: row.is_default !== 0,
        hasApiKey: row.has_api_key !== 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },

    db_set_provider_api_key(args = {}) {
      const profileId = args.profileId ?? args.profile_id;
      const cleaned = nonEmpty(args.apiKey ?? args.api_key);
      const now = Date.now();
      const res = sqliteSandbox.run(
        "UPDATE provider_profiles SET encrypted_or_local_key = ?, updated_at = ? WHERE id = ?",
        cleaned, now, profileId
      );
      if (res.changes === 0) {
        throw new Error(`Not found: Provider profile not found: ${profileId}`);
      }
      return null;
    },

    db_has_provider_api_key(args = {}) {
      const profileId = args.profileId ?? args.profile_id;
      const row = sqliteSandbox.get("SELECT (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_key FROM provider_profiles WHERE id = ?", profileId);
      return Boolean(row && row.has_key !== 0);
    },
  };
}

export async function startSqliteHttpBridge(ctx, sqliteSandbox) {
  const handlers = createSqliteIpcHandlers(sqliteSandbox);
  const invocations = [];

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname.startsWith("/ipc/")) {
      const cmd = decodeURIComponent(url.pathname.slice("/ipc/".length));
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const args = raw ? JSON.parse(raw) : {};
      invocations.push({ cmd, args, at: Date.now() });
      try {
        if (!Object.prototype.hasOwnProperty.call(handlers, cmd)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Unknown SQLite command: ${cmd}` }));
          return;
        }
        const data = await handlers[cmd](args);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, data }));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });

  if (ctx?.registerCleanup) {
    ctx.registerCleanup(close);
  }

  return {
    baseUrl,
    handlers,
    getInvocations: () => invocations.slice(),
    close,
  };
}

export function createWorkspaceToolHandlers(sandbox, options = {}) {
  const { execHandler, computerHandler } = options;

  function resolveInside(relPath) {
    return sandbox.resolve(relPath);
  }

  function fileMeta(fullPath) {
    const stat = fs.lstatSync(fullPath);
    const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "file";
    return {
      kind,
      size: stat.size,
      modifiedAt: Math.round(stat.mtimeMs),
      createdAt: Math.round(stat.birthtimeMs),
      readOnly: false,
      isSymlink: stat.isSymbolicLink(),
    };
  }

  return {
    filesystem_tool(args = {}) {
      const req = args.request ?? {};
      const action = req.action ?? {};
      const op = action.operation;

      if (op === "exists") {
        const target = resolveInside(action.path);
        return { operation: "exists", exists: fs.existsSync(target) };
      }
      if (op === "stat") {
        const target = resolveInside(action.path);
        return { operation: "stat", metadata: fileMeta(target) };
      }
      if (op === "read") {
        const target = resolveInside(action.path);
        if (!fs.existsSync(target)) {
          throw { code: "NOT_FOUND", message: `File not found: ${action.path}` };
        }
        return { operation: "read", content: fs.readFileSync(target, "utf8"), metadata: fileMeta(target) };
      }
      if (op === "read_range") {
        const target = resolveInside(action.path);
        const buf = fs.readFileSync(target);
        const start = action.startByte ?? 0;
        const end = Math.min(buf.length, start + (action.length ?? 4096));
        return {
          operation: "read_range",
          content: buf.subarray(start, end).toString("utf8"),
          startByte: start,
          endByte: end,
          totalBytes: buf.length,
          hasMore: end < buf.length,
        };
      }
      if (op === "list") {
        const target = resolveInside(action.path || ".");
        const entries = fs.readdirSync(target).slice(0, action.limit ?? 100).map((name) => {
          const full = path.join(target, name);
          return { path: path.relative(sandbox.root, full) || name, metadata: fileMeta(full) };
        });
        return { operation: "list", entries, truncated: false };
      }
      if (op === "create") {
        const target = resolveInside(action.path);
        if (fs.existsSync(target)) {
          throw { code: "ALREADY_EXISTS", message: `Already exists: ${action.path}` };
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, action.content ?? "", "utf8");
        return { operation: "mutation", path: action.path };
      }
      if (op === "write") {
        const target = resolveInside(action.path);
        const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
        if (action.expectedContent !== undefined && current !== action.expectedContent) {
          throw { code: "CONFLICT", message: `Expected content mismatch for ${action.path}` };
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, action.content ?? "", "utf8");
        return { operation: "mutation", path: action.path };
      }
      if (op === "patch") {
        const target = resolveInside(action.path);
        const lines = fs.readFileSync(target, "utf8").split("\n");
        for (const hunk of action.hunks ?? []) {
          const idx = hunk.startLine - 1;
          lines.splice(idx, hunk.oldLines.length, ...hunk.newLines);
        }
        fs.writeFileSync(target, lines.join("\n"), "utf8");
        return { operation: "mutation", path: action.path };
      }
      if (op === "delete") {
        const target = resolveInside(action.path);
        fs.rmSync(target, { recursive: Boolean(action.recursive), force: false });
        return { operation: "mutation", path: action.path };
      }
      if (op === "mkdir") {
        const target = resolveInside(action.path);
        fs.mkdirSync(target, { recursive: true });
        return { operation: "mutation", path: action.path };
      }
      if (op === "move") {
        const from = resolveInside(action.from);
        const to = resolveInside(action.to);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
        return { operation: "mutation", path: action.to };
      }
      if (op === "copy") {
        const from = resolveInside(action.from);
        const to = resolveInside(action.to);
        fs.cpSync(from, to, { recursive: Boolean(action.recursive) });
        return { operation: "mutation", path: action.to };
      }
      if (op === "search") {
        return { operation: "search", matches: [], truncated: false };
      }
      if (op === "glob") {
        return { operation: "glob", entries: [], truncated: false };
      }
      throw { code: "UNSUPPORTED", message: `Unsupported fs operation: ${String(op)}` };
    },

    async terminal_exec(args = {}) {
      const req = args.request ?? {};
      if (execHandler) {
        return await execHandler(req);
      }
      return {
        exitCode: 0,
        stdout: `${req.command} ${(req.args || []).join(" ")} ok\n`,
        stderr: "",
        durationMs: 12,
        timedOut: false,
        truncated: false,
        success: true,
      };
    },

    async computer_execute(args = {}) {
      if (computerHandler) {
        return await computerHandler(args);
      }
      const req = args.request ?? {};
      if (req.operation === "get_displays") {
        return { displays: [{ id: "disp-1", width: 1920, height: 1080, primary: true }] };
      }
      if (req.operation === "list_windows") {
        return { windows: [{ id: "win-1", title: "GravityForge", active: true }] };
      }
      return { ok: true, operation: req.operation };
    },
  };
}
