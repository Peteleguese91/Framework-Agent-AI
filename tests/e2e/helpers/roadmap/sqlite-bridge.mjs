import crypto from "node:crypto";
import http from "node:http";

export const SCHEMA_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
  ON sessions(updated_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_tasks_session_created
  ON tasks(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_parent
  ON tasks(parent_task_id);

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
CREATE INDEX IF NOT EXISTS idx_task_steps_task_order
  ON task_steps(task_id, step_order ASC);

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
CREATE INDEX IF NOT EXISTS idx_messages_session_created
  ON messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_task_id
  ON messages(task_id);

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
CREATE INDEX IF NOT EXISTS idx_audit_log_created
  ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_task
  ON audit_log(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_session
  ON audit_log(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_category
  ON audit_log(category, created_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_memory_entries_workspace
  ON memory_entries(workspace_root, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_entries_scope
  ON memory_entries(scope);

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

export function initGravityForgeSchema(dbSandbox) {
  dbSandbox.exec(SCHEMA_SQL);
  const now = Date.now();
  dbSandbox.run(
    "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', ?)",
    now
  );
  dbSandbox.exec("PRAGMA user_version = 1;");
  return dbSandbox;
}

export function sanitizeFts5Query(raw) {
  if (typeof raw !== "string") return "";
  const tokens = raw
    .split(/[^a-zA-Z0-9_]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t));
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" ");
}

export function createSqliteIpcHandlers(dbSandbox, extraHandlers = {}) {
  const newId = () => crypto.randomUUID();
  const activeLeases = new Map();

  function upsertMemoryEntry(input = {}) {
    const now = Date.now();
    const id = input.id ?? newId();
    const scope = input.scope ?? "workspace";
    const workspaceRoot = input.workspaceRoot ?? input.workspace_root ?? null;
    const sessionId = input.sessionId ?? input.session_id ?? null;
    const taskId = input.taskId ?? input.task_id ?? null;
    const title = String(input.title ?? "");
    const content = String(input.content ?? "");
    const metadataJson = JSON.stringify(input.metadata ?? input.metadataJson ?? {});

    dbSandbox.run(
      `INSERT INTO memory_entries (id, scope, workspace_root, session_id, task_id, title, content, metadata_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         scope = excluded.scope,
         workspace_root = excluded.workspace_root,
         title = excluded.title,
         content = excluded.content,
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at`,
      id,
      scope,
      workspaceRoot,
      sessionId,
      taskId,
      title,
      content,
      metadataJson,
      now,
      now
    );

    dbSandbox.run("DELETE FROM memory_chunks WHERE entry_id = ?", id);
    dbSandbox.run(
      `INSERT INTO memory_chunks (chunk_id, entry_id, scope, workspace_root, title, content)
       VALUES (?, ?, ?, ?, ?, ?)`,
      `${id}#0`,
      id,
      scope,
      workspaceRoot ?? "",
      title,
      content
    );

    return { id, scope, workspaceRoot, title, content, createdAt: now, updatedAt: now };
  }

  function searchMemory(args = {}) {
    const rawQuery = String(args.query ?? "");
    const sanitized = sanitizeFts5Query(rawQuery);
    if (!sanitized) return [];
    const limit = Number(args.limit ?? 10);
    const workspaceRoot = args.workspaceRoot ?? args.workspace_root ?? null;
    const scope = args.scope ?? null;

    let sql = `
      SELECT m.id, m.scope, m.workspace_root AS workspaceRoot, m.title, m.content,
             m.metadata_json AS metadataJson, m.created_at AS createdAt, m.updated_at AS updatedAt,
             bm25(memory_chunks) AS score
      FROM memory_chunks
      JOIN memory_entries m ON m.id = memory_chunks.entry_id
      WHERE memory_chunks MATCH ?
    `;
    const params = [sanitized];
    if (workspaceRoot) {
      sql += " AND (m.workspace_root = ? OR m.scope = 'long_term')";
      params.push(workspaceRoot);
    }
    if (scope) {
      sql += " AND m.scope = ?";
      params.push(scope);
    }
    sql += " ORDER BY score ASC LIMIT ?";
    params.push(limit);

    return dbSandbox.all(sql, ...params);
  }

  function listMemory(args = {}) {
    const workspaceRoot = args.workspaceRoot ?? args.workspace_root ?? null;
    const scope = args.scope ?? null;
    const clauses = [];
    const params = [];
    if (workspaceRoot) {
      clauses.push("workspace_root = ?");
      params.push(workspaceRoot);
    }
    if (scope) {
      clauses.push("scope = ?");
      params.push(scope);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return dbSandbox.all(
      `SELECT id, scope, workspace_root AS workspaceRoot, title, content, metadata_json AS metadataJson,
              created_at AS createdAt, updated_at AS updatedAt
       FROM memory_entries ${where} ORDER BY updated_at DESC`,
      ...params
    );
  }

  function deleteMemory(args = {}) {
    const id = args.id ?? args.entryId ?? "";
    dbSandbox.run("DELETE FROM memory_chunks WHERE entry_id = ?", id);
    const info = dbSandbox.run("DELETE FROM memory_entries WHERE id = ?", id);
    return { deleted: info.changes > 0, id };
  }

  return {
    db_create_session: (args = {}) => {
      const now = Date.now();
      const id = newId();
      const title = args.title ?? "New Session";
      const workspaceRoot = args.workspaceRoot ?? args.workspace_root ?? null;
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
      const limit = Number(args.limit ?? 50);
      const offset = Number(args.offset ?? 0);
      return dbSandbox.all(
        `SELECT id, title, workspace_root AS workspaceRoot, created_at AS createdAt, updated_at AS updatedAt
         FROM sessions ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
        limit,
        offset
      );
    },
    db_get_session: (args = {}) => {
      const id = args.sessionId ?? args.session_id;
      const session = dbSandbox.get(
        `SELECT id, title, workspace_root AS workspaceRoot, created_at AS createdAt, updated_at AS updatedAt
         FROM sessions WHERE id = ?`,
        id
      );
      if (!session) return null;
      const messages = dbSandbox.all(
        `SELECT id, session_id AS sessionId, task_id AS taskId, role, content_json AS contentJson,
                tool_calls_json AS toolCallsJson, tool_call_id AS toolCallId, name, created_at AS createdAt
         FROM messages WHERE session_id = ? ORDER BY created_at ASC`,
        id
      );
      const tasks = dbSandbox.all(
        `SELECT id, session_id AS sessionId, parent_task_id AS parentTaskId, goal, mode, status,
                plan_json AS planJson, observations_json AS observationsJson, tool_calls_json AS toolCallsJson,
                modified_files_json AS modifiedFilesJson, commands_json AS commandsJson, errors_json AS errorsJson,
                verification_status AS verificationStatus, final_result AS finalResult, iteration,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt, updated_at AS updatedAt
         FROM tasks WHERE session_id = ? ORDER BY created_at ASC`,
        id
      );
      return { session, messages, tasks };
    },
    db_save_message: (args = {}) => {
      const now = Date.now();
      const id = args.id ?? newId();
      const sessionId = args.sessionId ?? args.session_id;
      const taskId = args.taskId ?? args.task_id ?? null;
      const msg = args.message ?? args;
      dbSandbox.run(
        `INSERT OR REPLACE INTO messages (id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        sessionId,
        taskId,
        msg.role,
        JSON.stringify(msg.content ?? null),
        JSON.stringify(msg.toolCalls ?? msg.tool_calls ?? []),
        msg.toolCallId ?? msg.tool_call_id ?? null,
        msg.name ?? null,
        now
      );
      return { id, sessionId, taskId, createdAt: now };
    },
    db_save_task: (args = {}) => {
      const t = args.task ?? args;
      const now = Date.now();
      dbSandbox.run(
        `INSERT INTO tasks (
           id, session_id, parent_task_id, goal, mode, status, model_provider, model_name,
           plan_json, observations_json, tool_calls_json, modified_files_json, commands_json,
           errors_json, verification_status, final_result, iteration, created_at, started_at, finished_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           parent_task_id = excluded.parent_task_id,
           status = excluded.status,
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
           updated_at = excluded.updated_at`,
        t.id,
        t.sessionId ?? t.session_id ?? null,
        t.parentTaskId ?? t.parent_task_id ?? null,
        t.goal,
        t.mode ?? "AGENT",
        t.status ?? "IDLE",
        t.modelProvider ?? null,
        t.modelName ?? null,
        JSON.stringify(t.plan ?? []),
        JSON.stringify(t.observations ?? []),
        JSON.stringify(t.toolCalls ?? []),
        JSON.stringify(t.modifiedFiles ?? []),
        JSON.stringify(t.commands ?? []),
        JSON.stringify(t.errors ?? []),
        t.verificationStatus ?? "PENDING",
        t.finalResult ?? null,
        t.iteration ?? 0,
        t.createdAt ?? now,
        t.startedAt ?? null,
        t.finishedAt ?? null,
        now
      );
      return null;
    },
    db_update_plan_steps: (args = {}) => {
      const taskId = args.taskId ?? args.task_id;
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const now = Date.now();
      dbSandbox.run("DELETE FROM task_steps WHERE task_id = ?", taskId);
      steps.forEach((step, idx) => {
        dbSandbox.run(
          `INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          step.id ?? `${taskId}-step-${idx}`,
          taskId,
          idx,
          step.title ?? "",
          step.status ?? "PENDING",
          step.verification ?? null,
          now
        );
      });
      return null;
    },
    db_append_audit: (args = {}) => {
      const e = args.entry ?? args;
      const now = Date.now();
      const id = newId();
      dbSandbox.run(
        `INSERT INTO audit_log (id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        e.category ?? "agent",
        e.action ?? "unknown",
        e.risk ?? "SAFE",
        e.approved === undefined || e.approved === null ? null : e.approved ? 1 : 0,
        e.actor ?? "AGENT",
        e.sessionId ?? null,
        e.taskId ?? null,
        e.target ?? null,
        e.outcome ?? null,
        JSON.stringify(e.details ?? null),
        now
      );
      return { id, ...e, createdAt: now };
    },
    db_query_audit: () =>
      dbSandbox.all(
        `SELECT id, category, action, risk, approved, actor, session_id AS sessionId, task_id AS taskId,
                target, outcome, details_json AS detailsJson, created_at AS createdAt
         FROM audit_log ORDER BY created_at DESC LIMIT 100`
      ),
    db_get_setting: (args = {}) => {
      const row = dbSandbox.get("SELECT value_json FROM settings WHERE key = ?", args.key);
      return row ? JSON.parse(row.value_json) : null;
    },
    db_set_setting: (args = {}) => {
      dbSandbox.run(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        args.key,
        JSON.stringify(args.value ?? null),
        Date.now()
      );
      return null;
    },
    db_save_provider_profile: (args = {}) => {
      const p = args.profile ?? args;
      const now = Date.now();
      dbSandbox.run(
        `INSERT INTO provider_profiles (id, name, provider, base_url, model, config_json, capabilities_json, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, provider = excluded.provider, base_url = excluded.base_url, model = excluded.model, config_json = excluded.config_json, capabilities_json = excluded.capabilities_json, is_default = excluded.is_default, updated_at = excluded.updated_at`,
        p.id,
        p.name ?? p.id,
        p.provider,
        p.baseUrl ?? p.base_url ?? "",
        p.model ?? "",
        JSON.stringify(p.config ?? {}),
        JSON.stringify(p.capabilities ?? {}),
        p.isDefault ? 1 : 0,
        now,
        now
      );
      return null;
    },
    db_list_provider_profiles: () =>
      dbSandbox.all("SELECT id, name, provider, base_url AS baseUrl, model, is_default AS isDefault FROM provider_profiles"),
    db_set_provider_api_key: (args = {}) => {
      dbSandbox.run(
        "UPDATE provider_profiles SET encrypted_or_local_key = ?, updated_at = ? WHERE id = ?",
        args.apiKey ?? args.api_key ?? "",
        Date.now(),
        args.profileId ?? args.profile_id
      );
      return null;
    },
    db_has_provider_api_key: (args = {}) => {
      const row = dbSandbox.get(
        "SELECT encrypted_or_local_key FROM provider_profiles WHERE id = ?",
        args.profileId ?? args.profile_id
      );
      return Boolean(row?.encrypted_or_local_key);
    },

    memory_store: upsertMemoryEntry,
    memory_save: upsertMemoryEntry,
    memory_upsert: upsertMemoryEntry,
    memory_search: searchMemory,
    memory_query: searchMemory,
    memory_list: listMemory,
    memory_delete: deleteMemory,
    memory_stats: () => {
      const entries = dbSandbox.get("SELECT COUNT(*) AS cnt FROM memory_entries")?.cnt ?? 0;
      const chunks = dbSandbox.get("SELECT COUNT(*) AS cnt FROM memory_chunks")?.cnt ?? 0;
      return { totalDocuments: entries, totalEntries: entries, totalChunks: chunks };
    },

    db_list_tasks: () =>
      dbSandbox.all(
        `SELECT id, session_id AS sessionId, parent_task_id AS parentTaskId, goal, mode, status,
                modified_files_json AS modifiedFilesJson, final_result AS finalResult,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM tasks ORDER BY created_at DESC`
      ),
    subagent_list: () => {
      const rows = dbSandbox.all(
        `SELECT id, session_id AS sessionId, parent_task_id AS parentTaskId, goal, mode, status,
                modified_files_json AS modifiedFilesJson, final_result AS finalResult,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt
         FROM tasks ORDER BY created_at DESC`
      );
      return rows.map((r) => ({
        ...r,
        modifiedFiles: JSON.parse(r.modifiedFilesJson || "[]"),
        leases: activeLeases.get(r.id) ?? [],
      }));
    },
    subagent_leases: () => [...activeLeases.entries()].map(([taskId, paths]) => ({ taskId, paths })),
    setLeases(taskId, paths) {
      if (!paths || paths.length === 0) activeLeases.delete(taskId);
      else activeLeases.set(taskId, paths);
    },

    ...extraHandlers,
  };
}

export async function startTauriBridgeServer(handlers) {
  const callLog = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "POST" && req.url === "/invoke") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
        return;
      }
      const { cmd, args } = body;
      callLog.push({ cmd, args, timestampMs: Date.now() });
      const handler = handlers[cmd];
      if (typeof handler !== "function") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `Unknown command: ${cmd}` }));
        return;
      }
      try {
        const result = await handler(args ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    url,
    getCallLog: () => callLog.slice(),
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
