use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension,
    TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use thiserror::Error;

const CURRENT_SCHEMA_VERSION: i64 = 1;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Lock poisoned: {0}")]
    Lock(&'static str),
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("Not found: {0}")]
    NotFound(String),
}

impl From<DbError> for String {
    fn from(err: DbError) -> Self {
        err.to_string()
    }
}

pub struct DbState {
    conn: Mutex<Connection>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub title: String,
    pub workspace_root: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub title: String,
    pub status: String,
    #[serde(default)]
    pub verification: Option<String>,
    #[serde(default)]
    pub step_order: Option<i64>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanStepRecord {
    pub id: String,
    pub task_id: String,
    pub step_order: i64,
    pub title: String,
    pub status: String,
    pub verification: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMessageInput {
    pub id: Option<String>,
    pub role: String,
    #[serde(default)]
    pub content: Value,
    pub name: Option<String>,
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<Value>,
    pub created_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageRecord {
    pub id: String,
    pub session_id: String,
    pub task_id: Option<String>,
    pub role: String,
    pub content: Value,
    pub name: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_calls: Vec<Value>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTaskInput {
    pub id: String,
    pub session_id: Option<String>,
    pub parent_task_id: Option<String>,
    pub goal: String,
    pub mode: String,
    pub status: String,
    pub model_provider: Option<String>,
    pub model_name: Option<String>,
    #[serde(default)]
    pub plan: Vec<String>,
    #[serde(default)]
    pub steps: Vec<PlanStep>,
    #[serde(default)]
    pub observations: Vec<Value>,
    #[serde(default)]
    pub tool_calls: Vec<Value>,
    #[serde(default)]
    pub modified_files: Vec<String>,
    #[serde(default)]
    pub commands: Vec<Value>,
    #[serde(default)]
    pub errors: Vec<String>,
    #[serde(default)]
    pub verification_status: Option<String>,
    pub final_result: Option<String>,
    #[serde(default)]
    pub iteration: u32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    #[serde(default)]
    pub summary: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedTask {
    pub id: String,
    pub session_id: Option<String>,
    pub parent_task_id: Option<String>,
    pub goal: String,
    pub mode: String,
    pub status: String,
    pub model_provider: Option<String>,
    pub model_name: Option<String>,
    pub plan: Vec<String>,
    pub steps: Vec<PlanStep>,
    pub observations: Vec<Value>,
    pub tool_calls: Vec<Value>,
    pub modified_files: Vec<String>,
    pub commands: Vec<Value>,
    pub errors: Vec<String>,
    pub verification_status: String,
    pub final_result: Option<String>,
    pub iteration: u32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub updated_at: i64,
    pub summary: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub session: SessionRecord,
    pub messages: Vec<MessageRecord>,
    pub tasks: Vec<PersistedTask>,
    pub steps: Vec<PlanStepRecord>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogInput {
    pub id: Option<String>,
    pub category: String,
    pub action: String,
    pub risk: String,
    pub approved: Option<bool>,
    pub actor: String,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub target: Option<String>,
    pub outcome: Option<String>,
    #[serde(default)]
    pub details: Option<Value>,
    pub created_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditLogEntry {
    pub id: String,
    pub category: String,
    pub action: String,
    pub risk: String,
    pub approved: Option<bool>,
    pub actor: String,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub target: Option<String>,
    pub outcome: Option<String>,
    pub details: Option<Value>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditQueryFilter {
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub actor: Option<String>,
    pub category: Option<String>,
    pub risk: Option<String>,
    pub since_ms: Option<i64>,
    pub until_ms: Option<i64>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

fn default_empty_object() -> Value {
    json!({})
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProviderProfileInput {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default = "default_empty_object")]
    pub config: Value,
    #[serde(default = "default_empty_object")]
    pub capabilities: Value,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProfile {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub config: Value,
    pub capabilities: Value,
    pub is_default: bool,
    pub has_api_key: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMemoryInput {
    pub id: Option<String>,
    pub scope: String,
    pub workspace_root: Option<String>,
    pub title: String,
    pub content: String,
    #[serde(default = "default_empty_object")]
    pub metadata: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub scope: String,
    pub workspace_root: Option<String>,
    pub title: String,
    pub content: String,
    pub metadata: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn normalize_non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn deserialize_or_default<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, DbError> {
    Ok(serde_json::from_str(raw)?)
}

fn deserialize_optional_value(raw: Option<String>) -> Result<Value, DbError> {
    match raw {
        Some(text) => Ok(serde_json::from_str(&text)?),
        None => Ok(Value::Null),
    }
}

fn deserialize_optional_json(raw: Option<String>) -> Result<Option<Value>, DbError> {
    match raw {
        Some(text) => Ok(Some(serde_json::from_str(&text)?)),
        None => Ok(None),
    }
}

fn set_restrictive_permissions(path: &Path) -> Result<(), DbError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            let perms = fs::Permissions::from_mode(0o600);
            fs::set_permissions(path, perms)?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn migrate(conn: &mut Connection) -> Result<(), DbError> {
    let user_version: i64 = conn.query_row("PRAGMA user_version;", [], |row| row.get(0))?;
    if user_version >= CURRENT_SCHEMA_VERSION {
        return Ok(());
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        r#"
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
        "#,
    )?;

    tx.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
        params![1_i64, "initial_schema", now_ms()],
    )?;
    tx.pragma_update(None, "user_version", CURRENT_SCHEMA_VERSION)?;
    tx.commit()?;
    Ok(())
}

impl DbState {
    pub fn open_at(path: impl AsRef<Path>) -> Result<Self, DbError> {
        let path_ref = path.as_ref();
        if let Some(parent) = path_ref.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let mut conn = Connection::open(path_ref)?;
        set_restrictive_permissions(path_ref)?;

        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = NORMAL;
            "#,
        )?;

        migrate(&mut conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn open_default(app: &AppHandle) -> Result<Self, DbError> {
        let app_data = app.path().app_data_dir().map_err(|err| {
            DbError::InvalidInput(format!("Unable to resolve app_data_dir: {err}"))
        })?;
        Self::open_at(app_data.join("gravityforge.db"))
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>, DbError> {
        self.conn
            .lock()
            .map_err(|_| DbError::Lock("database connection mutex poisoned"))
    }

    pub fn create_session(
        &self,
        title: Option<String>,
        workspace_root: Option<String>,
    ) -> Result<SessionRecord, DbError> {
        let id = new_id();
        let now = now_ms();
        let resolved_title =
            normalize_non_empty(title).unwrap_or_else(|| "New Session".to_string());
        let resolved_root = normalize_non_empty(workspace_root);

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO sessions (id, title, workspace_root, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![&id, &resolved_title, &resolved_root, now, now],
        )?;

        Ok(SessionRecord {
            id,
            title: resolved_title,
            workspace_root: resolved_root,
            created_at: now,
            updated_at: now,
        })
    }

    pub fn list_sessions(
        &self,
        limit: Option<u32>,
        offset: Option<u32>,
    ) -> Result<Vec<SessionRecord>, DbError> {
        let limit_val = i64::from(limit.unwrap_or(100));
        let offset_val = i64::from(offset.unwrap_or(0));

        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, title, workspace_root, created_at, updated_at
             FROM sessions
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?1 OFFSET ?2",
        )?;

        let rows = stmt.query_map(params![limit_val, offset_val], |row| {
            Ok(SessionRecord {
                id: row.get(0)?,
                title: row.get(1)?,
                workspace_root: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?;

        let mut sessions = Vec::new();
        for row in rows {
            sessions.push(row?);
        }
        Ok(sessions)
    }

    pub fn get_session(&self, session_id: &str) -> Result<SessionDetail, DbError> {
        let conn = self.lock_conn()?;

        let session = conn
            .query_row(
                "SELECT id, title, workspace_root, created_at, updated_at
                 FROM sessions WHERE id = ?1",
                params![session_id],
                |row| {
                    Ok(SessionRecord {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        workspace_root: row.get(2)?,
                        created_at: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| DbError::NotFound(format!("Session not found: {session_id}")))?;

        let mut msg_stmt = conn.prepare(
            "SELECT id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at
             FROM messages
             WHERE session_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let msg_rows = msg_stmt.query_map(params![session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, i64>(8)?,
            ))
        })?;

        let mut messages = Vec::new();
        for row in msg_rows {
            let (
                id,
                sess_id,
                task_id,
                role,
                content_json,
                tool_calls_json,
                tool_call_id,
                name,
                created_at,
            ) = row?;
            messages.push(MessageRecord {
                id,
                session_id: sess_id,
                task_id,
                role,
                content: deserialize_optional_value(content_json)?,
                name,
                tool_call_id,
                tool_calls: deserialize_or_default(&tool_calls_json)?,
                created_at,
            });
        }

        let mut steps_stmt = conn.prepare(
            "SELECT s.id, s.task_id, s.step_order, s.title, s.status, s.verification, s.updated_at
             FROM task_steps s
             INNER JOIN tasks t ON t.id = s.task_id
             WHERE t.session_id = ?1
             ORDER BY t.created_at ASC, t.rowid ASC, s.step_order ASC, s.rowid ASC",
        )?;
        let step_rows = steps_stmt.query_map(params![session_id], |row| {
            Ok(PlanStepRecord {
                id: row.get(0)?,
                task_id: row.get(1)?,
                step_order: row.get(2)?,
                title: row.get(3)?,
                status: row.get(4)?,
                verification: row.get(5)?,
                updated_at: row.get(6)?,
            })
        })?;

        let mut steps = Vec::new();
        let mut steps_by_task: HashMap<String, Vec<PlanStep>> = HashMap::new();
        for row in step_rows {
            let rec = row?;
            steps_by_task
                .entry(rec.task_id.clone())
                .or_default()
                .push(PlanStep {
                    id: rec.id.clone(),
                    title: rec.title.clone(),
                    status: rec.status.clone(),
                    verification: rec.verification.clone(),
                    step_order: Some(rec.step_order),
                    updated_at: Some(rec.updated_at),
                });
            steps.push(rec);
        }

        let mut tasks_stmt = conn.prepare(
            "SELECT id, session_id, parent_task_id, goal, mode, status, model_provider, model_name,
                    plan_json, observations_json, tool_calls_json, modified_files_json, commands_json,
                    errors_json, verification_status, final_result, iteration, created_at, started_at,
                    finished_at, updated_at, summary_json
             FROM tasks
             WHERE session_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let task_rows = tasks_stmt.query_map(params![session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, String>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, String>(10)?,
                row.get::<_, String>(11)?,
                row.get::<_, String>(12)?,
                row.get::<_, String>(13)?,
                row.get::<_, String>(14)?,
                row.get::<_, Option<String>>(15)?,
                row.get::<_, u32>(16)?,
                row.get::<_, i64>(17)?,
                row.get::<_, Option<i64>>(18)?,
                row.get::<_, Option<i64>>(19)?,
                row.get::<_, i64>(20)?,
                row.get::<_, Option<String>>(21)?,
            ))
        })?;

        let mut tasks = Vec::new();
        for row in task_rows {
            let (
                id,
                sess_id,
                parent_task_id,
                goal,
                mode,
                status,
                model_provider,
                model_name,
                plan_json,
                observations_json,
                tool_calls_json,
                modified_files_json,
                commands_json,
                errors_json,
                verification_status,
                final_result,
                iteration,
                created_at,
                started_at,
                finished_at,
                updated_at,
                summary_json,
            ) = row?;

            let task_steps = steps_by_task.remove(&id).unwrap_or_default();
            tasks.push(PersistedTask {
                id,
                session_id: sess_id,
                parent_task_id,
                goal,
                mode,
                status,
                model_provider,
                model_name,
                plan: deserialize_or_default(&plan_json)?,
                steps: task_steps,
                observations: deserialize_or_default(&observations_json)?,
                tool_calls: deserialize_or_default(&tool_calls_json)?,
                modified_files: deserialize_or_default(&modified_files_json)?,
                commands: deserialize_or_default(&commands_json)?,
                errors: deserialize_or_default(&errors_json)?,
                verification_status,
                final_result,
                iteration,
                created_at,
                started_at,
                finished_at,
                updated_at,
                summary: deserialize_optional_json(summary_json)?,
            });
        }

        Ok(SessionDetail {
            session,
            messages,
            tasks,
            steps,
        })
    }

    pub fn save_message(
        &self,
        session_id: &str,
        task_id: Option<String>,
        message: SaveMessageInput,
    ) -> Result<MessageRecord, DbError> {
        if !matches!(
            message.role.as_str(),
            "system" | "user" | "assistant" | "tool"
        ) {
            return Err(DbError::InvalidInput(format!(
                "Invalid message role: {}",
                message.role
            )));
        }

        let id = normalize_non_empty(message.id).unwrap_or_else(new_id);
        let created_at = message.created_at.unwrap_or_else(now_ms);
        let content_json = if message.content.is_null() {
            None
        } else {
            Some(serde_json::to_string(&message.content)?)
        };
        let tool_calls_json = serde_json::to_string(&message.tool_calls)?;

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        tx.execute(
            "INSERT INTO messages (id, session_id, task_id, role, content_json, tool_calls_json, tool_call_id, name, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                session_id = excluded.session_id,
                task_id = excluded.task_id,
                role = excluded.role,
                content_json = excluded.content_json,
                tool_calls_json = excluded.tool_calls_json,
                tool_call_id = excluded.tool_call_id,
                name = excluded.name",
            params![
                &id,
                session_id,
                &task_id,
                &message.role,
                &content_json,
                &tool_calls_json,
                &message.tool_call_id,
                &message.name,
                created_at
            ],
        )?;

        tx.execute(
            "UPDATE sessions
             SET updated_at = MAX(updated_at, ?1)
             WHERE id = ?2",
            params![created_at, session_id],
        )?;

        tx.commit()?;

        Ok(MessageRecord {
            id,
            session_id: session_id.to_string(),
            task_id,
            role: message.role,
            content: message.content,
            name: message.name,
            tool_call_id: message.tool_call_id,
            tool_calls: message.tool_calls,
            created_at,
        })
    }

    pub fn save_task(&self, task: SaveTaskInput) -> Result<(), DbError> {
        let task_id = task.id.trim().to_string();
        if task_id.is_empty() {
            return Err(DbError::InvalidInput("Task id cannot be empty".into()));
        }

        let now = now_ms();
        let verification_status = task
            .verification_status
            .unwrap_or_else(|| "PENDING".to_string());
        let plan_json = serde_json::to_string(&task.plan)?;
        let observations_json = serde_json::to_string(&task.observations)?;
        let tool_calls_json = serde_json::to_string(&task.tool_calls)?;
        let modified_files_json = serde_json::to_string(&task.modified_files)?;
        let commands_json = serde_json::to_string(&task.commands)?;
        let errors_json = serde_json::to_string(&task.errors)?;
        let summary_json = match &task.summary {
            Some(value) if !value.is_null() => Some(serde_json::to_string(value)?),
            _ => None,
        };

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        tx.execute(
            "INSERT INTO tasks (
                id, session_id, parent_task_id, goal, mode, status, model_provider, model_name,
                plan_json, observations_json, tool_calls_json, modified_files_json, commands_json,
                errors_json, verification_status, final_result, iteration, created_at, started_at,
                finished_at, updated_at, summary_json
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                ?9, ?10, ?11, ?12, ?13,
                ?14, ?15, ?16, ?17, ?18, ?19,
                ?20, ?21, ?22
             )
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
                summary_json = excluded.summary_json",
            params![
                &task_id,
                &task.session_id,
                &task.parent_task_id,
                &task.goal,
                &task.mode,
                &task.status,
                &task.model_provider,
                &task.model_name,
                &plan_json,
                &observations_json,
                &tool_calls_json,
                &modified_files_json,
                &commands_json,
                &errors_json,
                &verification_status,
                &task.final_result,
                task.iteration,
                task.created_at,
                task.started_at,
                task.finished_at,
                now,
                &summary_json
            ],
        )?;

        tx.execute(
            "DELETE FROM task_steps WHERE task_id = ?1",
            params![&task_id],
        )?;
        for (idx, step) in task.steps.iter().enumerate() {
            let step_order = step.step_order.unwrap_or(idx as i64);
            let step_updated = step.updated_at.unwrap_or(now);
            tx.execute(
                "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    &step.id,
                    &task_id,
                    step_order,
                    &step.title,
                    &step.status,
                    &step.verification,
                    step_updated
                ],
            )?;
        }

        if let Some(sess_id) = &task.session_id {
            tx.execute(
                "UPDATE sessions SET updated_at = MAX(updated_at, ?1) WHERE id = ?2",
                params![now, sess_id],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    pub fn update_plan_steps(&self, task_id: &str, steps: Vec<PlanStep>) -> Result<(), DbError> {
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM tasks WHERE id = ?1",
                params![task_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(DbError::NotFound(format!("Task not found: {task_id}")));
        }

        tx.execute(
            "DELETE FROM task_steps WHERE task_id = ?1",
            params![task_id],
        )?;
        for (idx, step) in steps.iter().enumerate() {
            let step_order = step.step_order.unwrap_or(idx as i64);
            let step_updated = step.updated_at.unwrap_or(now);
            tx.execute(
                "INSERT INTO task_steps (id, task_id, step_order, title, status, verification, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    &step.id,
                    task_id,
                    step_order,
                    &step.title,
                    &step.status,
                    &step.verification,
                    step_updated
                ],
            )?;
        }

        tx.execute(
            "UPDATE tasks SET updated_at = ?1 WHERE id = ?2",
            params![now, task_id],
        )?;

        tx.commit()?;
        Ok(())
    }

    pub fn append_audit(&self, entry: AuditLogInput) -> Result<AuditLogEntry, DbError> {
        let id = normalize_non_empty(entry.id).unwrap_or_else(new_id);
        let created_at = entry.created_at.unwrap_or_else(now_ms);
        let approved_int = entry.approved.map(i64::from);
        let details = entry.details.filter(|v| !v.is_null());
        let details_json = match &details {
            Some(value) => Some(serde_json::to_string(value)?),
            None => None,
        };

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO audit_log (
                id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                &id,
                &entry.category,
                &entry.action,
                &entry.risk,
                approved_int,
                &entry.actor,
                &entry.session_id,
                &entry.task_id,
                &entry.target,
                &entry.outcome,
                &details_json,
                created_at
            ],
        )?;

        Ok(AuditLogEntry {
            id,
            category: entry.category,
            action: entry.action,
            risk: entry.risk,
            approved: entry.approved,
            actor: entry.actor,
            session_id: entry.session_id,
            task_id: entry.task_id,
            target: entry.target,
            outcome: entry.outcome,
            details,
            created_at,
        })
    }

    pub fn query_audit(
        &self,
        filter: Option<AuditQueryFilter>,
    ) -> Result<Vec<AuditLogEntry>, DbError> {
        let filter = filter.unwrap_or_default();
        let mut conditions: Vec<&'static str> = Vec::new();
        let mut values: Vec<SqlValue> = Vec::new();

        if let Some(session_id) = filter.session_id {
            conditions.push("session_id = ?");
            values.push(SqlValue::Text(session_id));
        }
        if let Some(task_id) = filter.task_id {
            conditions.push("task_id = ?");
            values.push(SqlValue::Text(task_id));
        }
        if let Some(actor) = filter.actor {
            conditions.push("actor = ?");
            values.push(SqlValue::Text(actor));
        }
        if let Some(category) = filter.category {
            conditions.push("category = ?");
            values.push(SqlValue::Text(category));
        }
        if let Some(risk) = filter.risk {
            conditions.push("risk = ?");
            values.push(SqlValue::Text(risk));
        }
        if let Some(since_ms) = filter.since_ms {
            conditions.push("created_at >= ?");
            values.push(SqlValue::Integer(since_ms));
        }
        if let Some(until_ms) = filter.until_ms {
            conditions.push("created_at <= ?");
            values.push(SqlValue::Integer(until_ms));
        }

        let mut sql = String::from(
            "SELECT id, category, action, risk, approved, actor, session_id, task_id, target, outcome, details_json, created_at
             FROM audit_log",
        );
        if !conditions.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&conditions.join(" AND "));
        }
        sql.push_str(" ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?");

        values.push(SqlValue::Integer(i64::from(filter.limit.unwrap_or(200))));
        values.push(SqlValue::Integer(i64::from(filter.offset.unwrap_or(0))));

        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
                row.get::<_, Option<String>>(10)?,
                row.get::<_, i64>(11)?,
            ))
        })?;

        let mut entries = Vec::new();
        for row in rows {
            let (
                id,
                category,
                action,
                risk,
                approved_int,
                actor,
                session_id,
                task_id,
                target,
                outcome,
                details_json,
                created_at,
            ) = row?;

            entries.push(AuditLogEntry {
                id,
                category,
                action,
                risk,
                approved: approved_int.map(|v| v != 0),
                actor,
                session_id,
                task_id,
                target,
                outcome,
                details: deserialize_optional_json(details_json)?,
                created_at,
            });
        }
        Ok(entries)
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>, DbError> {
        let conn = self.lock_conn()?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        deserialize_optional_json(raw)
    }

    pub fn set_setting(&self, key: &str, value: Value) -> Result<(), DbError> {
        if key.trim().is_empty() {
            return Err(DbError::InvalidInput("Setting key cannot be empty".into()));
        }
        let value_json = serde_json::to_string(&value)?;
        let now = now_ms();

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO settings (key, value_json, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET
                value_json = excluded.value_json,
                updated_at = excluded.updated_at",
            params![key, &value_json, now],
        )?;
        Ok(())
    }

    pub fn save_provider_profile(&self, profile: SaveProviderProfileInput) -> Result<(), DbError> {
        if profile.id.trim().is_empty() {
            return Err(DbError::InvalidInput(
                "Provider profile id cannot be empty".into(),
            ));
        }

        let now = now_ms();
        let config_json = serde_json::to_string(&profile.config)?;
        let capabilities_json = serde_json::to_string(&profile.capabilities)?;
        let is_default_int = i64::from(profile.is_default);

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        if profile.is_default {
            tx.execute("UPDATE provider_profiles SET is_default = 0", [])?;
        }

        tx.execute(
            "INSERT INTO provider_profiles (
                id, name, provider, base_url, model, config_json, capabilities_json,
                encrypted_or_local_key, is_default, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, ?9)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                provider = excluded.provider,
                base_url = excluded.base_url,
                model = excluded.model,
                config_json = excluded.config_json,
                capabilities_json = excluded.capabilities_json,
                is_default = excluded.is_default,
                updated_at = excluded.updated_at",
            params![
                &profile.id,
                &profile.name,
                &profile.provider,
                &profile.base_url,
                &profile.model,
                &config_json,
                &capabilities_json,
                is_default_int,
                now
            ],
        )?;

        tx.commit()?;
        Ok(())
    }

    pub fn list_provider_profiles(&self) -> Result<Vec<ProviderProfile>, DbError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, provider, base_url, model, config_json, capabilities_json,
                    is_default,
                    (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '') AS has_api_key,
                    created_at, updated_at
             FROM provider_profiles
             ORDER BY is_default DESC, updated_at DESC, rowid ASC",
        )?;

        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, i64>(7)?,
                row.get::<_, i64>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, i64>(10)?,
            ))
        })?;

        let mut profiles = Vec::new();
        for row in rows {
            let (
                id,
                name,
                provider,
                base_url,
                model,
                config_json,
                capabilities_json,
                is_default_int,
                has_api_key_int,
                created_at,
                updated_at,
            ) = row?;

            profiles.push(ProviderProfile {
                id,
                name,
                provider,
                base_url,
                model,
                config: deserialize_or_default(&config_json)?,
                capabilities: deserialize_or_default(&capabilities_json)?,
                is_default: is_default_int != 0,
                has_api_key: has_api_key_int != 0,
                created_at,
                updated_at,
            });
        }
        Ok(profiles)
    }

    pub fn set_provider_api_key(
        &self,
        profile_id: &str,
        api_key: Option<String>,
    ) -> Result<(), DbError> {
        let cleaned = normalize_non_empty(api_key);
        let now = now_ms();

        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE provider_profiles
             SET encrypted_or_local_key = ?1, updated_at = ?2
             WHERE id = ?3",
            params![&cleaned, now, profile_id],
        )?;

        if affected == 0 {
            return Err(DbError::NotFound(format!(
                "Provider profile not found: {profile_id}"
            )));
        }
        Ok(())
    }

    pub fn has_provider_api_key(&self, profile_id: &str) -> Result<bool, DbError> {
        let conn = self.lock_conn()?;
        let has_key: Option<i64> = conn
            .query_row(
                "SELECT (encrypted_or_local_key IS NOT NULL AND encrypted_or_local_key != '')
                 FROM provider_profiles WHERE id = ?1",
                params![profile_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(has_key.unwrap_or(0) != 0)
    }

    #[allow(dead_code)]
    pub(crate) fn get_provider_api_key(&self, profile_id: &str) -> Result<Option<String>, DbError> {
        let conn = self.lock_conn()?;
        let key: Option<Option<String>> = conn
            .query_row(
                "SELECT encrypted_or_local_key FROM provider_profiles WHERE id = ?1",
                params![profile_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(key
            .flatten()
            .and_then(|value| normalize_non_empty(Some(value))))
    }

    pub fn save_memory(&self, input: SaveMemoryInput) -> Result<MemoryEntry, DbError> {
        let scope = input.scope.trim();
        if !matches!(scope, "session" | "task" | "project" | "long_term") {
            return Err(DbError::InvalidInput("Invalid memory scope".into()));
        }
        let title = input.title.trim();
        let content = input.content.trim();
        if content.is_empty() || content.len() > 100_000 || title.len() > 500 {
            return Err(DbError::InvalidInput(
                "Memory title/content is invalid".into(),
            ));
        }
        let id = normalize_non_empty(input.id).unwrap_or_else(new_id);
        let now = now_ms();
        let workspace_root = normalize_non_empty(input.workspace_root);
        let metadata = serde_json::to_string(&input.metadata)?;
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let created_at: i64 = tx
            .query_row(
                "SELECT created_at FROM memory_entries WHERE id=?1",
                params![&id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(now);
        tx.execute("INSERT INTO memory_entries (id,scope,workspace_root,title,content,metadata_json,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,workspace_root=excluded.workspace_root,title=excluded.title,content=excluded.content,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",
          params![&id,scope,&workspace_root,title,content,&metadata,created_at,now])?;
        tx.execute("DELETE FROM memory_chunks WHERE entry_id=?1", params![&id])?;
        tx.execute("INSERT INTO memory_chunks (chunk_id,entry_id,scope,workspace_root,title,content) VALUES (?1,?2,?3,?4,?5,?6)", params![format!("{id}:0"),&id,scope,&workspace_root,title,content])?;
        tx.commit()?;
        Ok(MemoryEntry {
            id,
            scope: scope.into(),
            workspace_root,
            title: title.into(),
            content: content.into(),
            metadata: input.metadata,
            created_at,
            updated_at: now,
        })
    }

    pub fn search_memory(
        &self,
        query: &str,
        workspace_root: Option<String>,
        limit: u32,
    ) -> Result<Vec<MemoryEntry>, DbError> {
        let terms: Vec<String> = query
            .split_whitespace()
            .filter(|v| !v.is_empty())
            .take(12)
            .map(|v| format!("\"{}\"", v.replace('"', "\"\"")))
            .collect();
        if terms.is_empty() {
            return Ok(vec![]);
        }
        let root = normalize_non_empty(workspace_root);
        let cap = limit.clamp(1, 50);
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT e.id,e.scope,e.workspace_root,e.title,e.content,e.metadata_json,e.created_at,e.updated_at FROM memory_chunks f JOIN memory_entries e ON e.id=f.entry_id WHERE memory_chunks MATCH ?1 AND (?2 IS NULL OR e.workspace_root=?2 OR e.scope='long_term') ORDER BY bm25(memory_chunks),e.updated_at DESC LIMIT ?3")?;
        let rows = stmt.query_map(params![terms.join(" AND "), root, cap], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
            ))
        })?;
        rows.map(|row| {
            let (id, scope, workspace_root, title, content, metadata, created_at, updated_at) =
                row?;
            Ok(MemoryEntry {
                id,
                scope,
                workspace_root,
                title,
                content,
                metadata: serde_json::from_str(&metadata)?,
                created_at,
                updated_at,
            })
        })
        .collect()
    }

    pub fn delete_memory(&self, id: &str) -> Result<bool, DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM memory_chunks WHERE entry_id=?1", params![id])?;
        let removed = tx.execute("DELETE FROM memory_entries WHERE id=?1", params![id])? > 0;
        tx.commit()?;
        Ok(removed)
    }

    pub fn list_memory(
        &self,
        workspace_root: Option<String>,
        limit: u32,
    ) -> Result<Vec<MemoryEntry>, DbError> {
        let root = normalize_non_empty(workspace_root);
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT id,scope,workspace_root,title,content,metadata_json,created_at,updated_at FROM memory_entries WHERE (?1 IS NULL OR workspace_root=?1 OR scope='long_term') ORDER BY updated_at DESC LIMIT ?2")?;
        let rows = stmt.query_map(params![root, limit.clamp(1, 200)], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, i64>(7)?,
            ))
        })?;
        rows.map(|row| {
            let (id, scope, workspace_root, title, content, metadata, created_at, updated_at) =
                row?;
            Ok(MemoryEntry {
                id,
                scope,
                workspace_root,
                title,
                content,
                metadata: serde_json::from_str(&metadata)?,
                created_at,
                updated_at,
            })
        })
        .collect()
    }
}

#[tauri::command]
pub fn db_create_session(
    title: Option<String>,
    workspace_root: Option<String>,
    state: State<'_, DbState>,
) -> Result<SessionRecord, String> {
    state
        .create_session(title, workspace_root)
        .map_err(String::from)
}

#[tauri::command]
pub fn db_list_sessions(
    limit: Option<u32>,
    offset: Option<u32>,
    state: State<'_, DbState>,
) -> Result<Vec<SessionRecord>, String> {
    state.list_sessions(limit, offset).map_err(String::from)
}

#[tauri::command]
pub fn db_get_session(
    session_id: String,
    state: State<'_, DbState>,
) -> Result<SessionDetail, String> {
    state.get_session(&session_id).map_err(String::from)
}

#[tauri::command]
pub fn db_save_message(
    session_id: String,
    task_id: Option<String>,
    message: SaveMessageInput,
    state: State<'_, DbState>,
) -> Result<MessageRecord, String> {
    state
        .save_message(&session_id, task_id, message)
        .map_err(String::from)
}

#[tauri::command]
pub fn db_save_task(task: SaveTaskInput, state: State<'_, DbState>) -> Result<(), String> {
    state.save_task(task).map_err(String::from)
}

#[tauri::command]
pub fn db_update_plan_steps(
    task_id: String,
    steps: Vec<PlanStep>,
    state: State<'_, DbState>,
) -> Result<(), String> {
    state
        .update_plan_steps(&task_id, steps)
        .map_err(String::from)
}

#[tauri::command]
pub fn db_append_audit(
    entry: AuditLogInput,
    state: State<'_, DbState>,
) -> Result<AuditLogEntry, String> {
    state.append_audit(entry).map_err(String::from)
}

#[tauri::command]
pub fn db_query_audit(
    filter: Option<AuditQueryFilter>,
    state: State<'_, DbState>,
) -> Result<Vec<AuditLogEntry>, String> {
    state.query_audit(filter).map_err(String::from)
}

#[tauri::command]
pub fn db_get_setting(key: String, state: State<'_, DbState>) -> Result<Option<Value>, String> {
    state.get_setting(&key).map_err(String::from)
}

#[tauri::command]
pub fn db_set_setting(key: String, value: Value, state: State<'_, DbState>) -> Result<(), String> {
    state.set_setting(&key, value).map_err(String::from)
}

#[tauri::command]
pub fn db_save_provider_profile(
    profile: SaveProviderProfileInput,
    state: State<'_, DbState>,
) -> Result<(), String> {
    state.save_provider_profile(profile).map_err(String::from)
}

#[tauri::command]
pub fn db_list_provider_profiles(
    state: State<'_, DbState>,
) -> Result<Vec<ProviderProfile>, String> {
    state.list_provider_profiles().map_err(String::from)
}

#[tauri::command]
pub fn db_set_provider_api_key(
    profile_id: String,
    api_key: Option<String>,
    state: State<'_, DbState>,
) -> Result<(), String> {
    state
        .set_provider_api_key(&profile_id, api_key)
        .map_err(String::from)
}

#[tauri::command]
pub fn db_has_provider_api_key(
    profile_id: String,
    state: State<'_, DbState>,
) -> Result<bool, String> {
    state
        .has_provider_api_key(&profile_id)
        .map_err(String::from)
}

#[tauri::command]
pub fn db_save_memory(
    input: SaveMemoryInput,
    state: State<'_, DbState>,
) -> Result<MemoryEntry, String> {
    state.save_memory(input).map_err(String::from)
}
#[tauri::command]
pub fn db_search_memory(
    query: String,
    workspace_root: Option<String>,
    limit: Option<u32>,
    state: State<'_, DbState>,
) -> Result<Vec<MemoryEntry>, String> {
    state
        .search_memory(&query, workspace_root, limit.unwrap_or(8))
        .map_err(String::from)
}
#[tauri::command]
pub fn db_delete_memory(id: String, state: State<'_, DbState>) -> Result<bool, String> {
    state.delete_memory(&id).map_err(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    use std::path::PathBuf;

    fn open_temp_db() -> (tempfile::TempDir, PathBuf, DbState) {
        let dir = tempdir().expect("create tempdir");
        let db_path = dir.path().join("nested/gravityforge.db");
        let state = DbState::open_at(&db_path).expect("open_at");
        (dir, db_path, state)
    }

    #[test]
    fn pragmas_and_all_nine_tables_exist() {
        let (_dir, db_path, db) = open_temp_db();
        assert!(db_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let conn = db.lock_conn().unwrap();
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode;", [], |r| r.get(0))
            .unwrap();
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys;", [], |r| r.get(0))
            .unwrap();
        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout;", [], |r| r.get(0))
            .unwrap();
        let synchronous: i64 = conn
            .query_row("PRAGMA synchronous;", [], |r| r.get(0))
            .unwrap();
        let user_version: i64 = conn
            .query_row("PRAGMA user_version;", [], |r| r.get(0))
            .unwrap();

        assert_eq!(journal_mode.to_lowercase(), "wal");
        assert_eq!(foreign_keys, 1);
        assert_eq!(busy_timeout, 5000);
        assert_eq!(synchronous, 1);
        assert_eq!(user_version, 1);

        let expected_tables = [
            "sessions",
            "tasks",
            "task_steps",
            "messages",
            "audit_log",
            "settings",
            "provider_profiles",
            "memory_entries",
            "memory_chunks",
        ];
        for table in expected_tables {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    params![table],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "expected table {table} to exist");
        }
    }

    #[test]
    fn fts5_memory_chunks_insert_and_match_works() {
        let (_dir, _path, db) = open_temp_db();
        let conn = db.lock_conn().unwrap();
        let now = now_ms();

        conn.execute(
            "INSERT INTO memory_entries (id, scope, workspace_root, title, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![
                "entry-1",
                "workspace",
                "/tmp/project",
                "Architecture Notes",
                "SQLite persistence with WAL mode and FTS5 indexing",
                now
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO memory_chunks (chunk_id, entry_id, scope, workspace_root, title, content)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                "chunk-1",
                "entry-1",
                "workspace",
                "/tmp/project",
                "Architecture Notes",
                "SQLite persistence with WAL mode and FTS5 indexing"
            ],
        )
        .unwrap();

        let matched: String = conn
            .query_row(
                "SELECT entry_id FROM memory_chunks WHERE memory_chunks MATCH 'persisting'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(matched, "entry-1");
    }

    #[test]
    fn memory_api_indexes_updates_searches_and_deletes() {
        let (_dir, _path, db) = open_temp_db();
        let saved = db
            .save_memory(SaveMemoryInput {
                id: None,
                scope: "project".into(),
                workspace_root: Some("/workspace".into()),
                title: "Architecture".into(),
                content: "SQLite retrieval uses porter indexing".into(),
                metadata: json!({"source":"test"}),
            })
            .unwrap();
        assert_eq!(
            db.search_memory("retrieval indexing", Some("/workspace".into()), 8)
                .unwrap()[0]
                .id,
            saved.id
        );
        db.save_memory(SaveMemoryInput {
            id: Some(saved.id.clone()),
            scope: "project".into(),
            workspace_root: Some("/workspace".into()),
            title: "Architecture".into(),
            content: "MCP tools are external".into(),
            metadata: json!({}),
        })
        .unwrap();
        assert!(db
            .search_memory("retrieval", Some("/workspace".into()), 8)
            .unwrap()
            .is_empty());
        assert!(db.delete_memory(&saved.id).unwrap());
        assert!(!db.delete_memory(&saved.id).unwrap());
    }

    #[test]
    fn foreign_keys_and_cascade_deletes_work() {
        let (_dir, _path, db) = open_temp_db();

        let missing_sess_msg = db.save_message(
            "missing-session",
            None,
            SaveMessageInput {
                id: None,
                role: "user".into(),
                content: Value::String("hello".into()),
                name: None,
                tool_call_id: None,
                tool_calls: vec![],
                created_at: None,
            },
        );
        assert!(missing_sess_msg.is_err());

        let missing_task_steps = db.update_plan_steps("missing-task", vec![]);
        assert!(matches!(missing_task_steps, Err(DbError::NotFound(_))));

        let session = db.create_session(Some("Cascade".into()), None).unwrap();
        db.save_task(SaveTaskInput {
            id: "task-cascade".into(),
            session_id: Some(session.id.clone()),
            parent_task_id: None,
            goal: "Test cascade".into(),
            mode: "AGENT".into(),
            status: "RUNNING".into(),
            model_provider: None,
            model_name: None,
            plan: vec!["Step 1".into()],
            steps: vec![PlanStep {
                id: "step-1".into(),
                title: "Step 1".into(),
                status: "RUNNING".into(),
                verification: None,
                step_order: Some(0),
                updated_at: None,
            }],
            observations: vec![],
            tool_calls: vec![],
            modified_files: vec![],
            commands: vec![],
            errors: vec![],
            verification_status: None,
            final_result: None,
            iteration: 1,
            created_at: 1_700_000_000_000,
            started_at: Some(1_700_000_000_001),
            finished_at: None,
            summary: None,
        })
        .unwrap();

        db.save_message(
            &session.id,
            Some("task-cascade".into()),
            SaveMessageInput {
                id: None,
                role: "user".into(),
                content: Value::String("go".into()),
                name: None,
                tool_call_id: None,
                tool_calls: vec![],
                created_at: Some(1_700_000_000_002),
            },
        )
        .unwrap();

        {
            let conn = db.lock_conn().unwrap();
            conn.execute("DELETE FROM sessions WHERE id = ?1", params![&session.id])
                .unwrap();

            let msg_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
                    params![&session.id],
                    |r| r.get(0),
                )
                .unwrap();
            let task_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM tasks WHERE id = 'task-cascade'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let step_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM task_steps WHERE task_id = 'task-cascade'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(msg_count, 0);
            assert_eq!(task_count, 0);
            assert_eq!(step_count, 0);
        }
    }

    #[test]
    fn persists_full_lifecycle_across_close_and_reopen() {
        let (_dir, db_path, db) = open_temp_db();

        let session = db
            .create_session(Some("Build M1".into()), Some("/workspace/repo".into()))
            .unwrap();

        let task_id = "task-1".to_string();
        db.save_task(SaveTaskInput {
            id: task_id.clone(),
            session_id: Some(session.id.clone()),
            parent_task_id: None,
            goal: "Implement SQLite layer".into(),
            mode: "AGENT".into(),
            status: "RUNNING".into(),
            model_provider: Some("ollama".into()),
            model_name: Some("qwen2.5-coder".into()),
            plan: vec!["Create schema".into(), "Write tests".into()],
            steps: vec![
                PlanStep {
                    id: "s1".into(),
                    title: "Create schema".into(),
                    status: "DONE".into(),
                    verification: Some("9 tables created".into()),
                    step_order: Some(0),
                    updated_at: Some(1_700_000_001_000),
                },
                PlanStep {
                    id: "s2".into(),
                    title: "Write tests".into(),
                    status: "RUNNING".into(),
                    verification: None,
                    step_order: Some(1),
                    updated_at: Some(1_700_000_001_001),
                },
            ],
            observations: vec![json!({"tool": "fs.read", "status": "success", "summary": "ok", "truncated": false, "durationMs": 5})],
            tool_calls: vec![json!({"id": "tc-1", "name": "fs.read", "arguments": {"path": "Cargo.toml"}, "risk": "SAFE", "startedAt": 100})],
            modified_files: vec!["src-tauri/src/db/mod.rs".into()],
            commands: vec![json!({"command": "cargo test", "exitCode": 0, "durationMs": 400, "success": true})],
            errors: vec![],
            verification_status: Some("ATTEMPTED".into()),
            final_result: None,
            iteration: 2,
            created_at: 1_700_000_000_000,
            started_at: Some(1_700_000_000_100),
            finished_at: None,
            summary: Some(json!({"compactions": 0})),
        })
        .unwrap();

        let multimodal_content = json!([
            { "type": "text", "text": "Inspect this screenshot" },
            { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA", "detail": "high" } }
        ]);
        db.save_message(
            &session.id,
            Some(task_id.clone()),
            SaveMessageInput {
                id: Some("msg-1".into()),
                role: "user".into(),
                content: multimodal_content.clone(),
                name: None,
                tool_call_id: None,
                tool_calls: vec![],
                created_at: Some(1_700_000_000_200),
            },
        )
        .unwrap();

        db.save_message(
            &session.id,
            Some(task_id.clone()),
            SaveMessageInput {
                id: Some("msg-2".into()),
                role: "assistant".into(),
                content: Value::String("Running cargo test now.".into()),
                name: None,
                tool_call_id: None,
                tool_calls: vec![json!({"id": "call-1", "type": "function", "function": {"name": "terminal.exec", "arguments": {"cmd": "cargo test"}}})],
                created_at: Some(1_700_000_000_200),
            },
        )
        .unwrap();

        db.update_plan_steps(
            &task_id,
            vec![
                PlanStep {
                    id: "s1".into(),
                    title: "Create schema".into(),
                    status: "DONE".into(),
                    verification: Some("verified".into()),
                    step_order: Some(0),
                    updated_at: Some(1_700_000_002_000),
                },
                PlanStep {
                    id: "s2".into(),
                    title: "Write tests".into(),
                    status: "DONE".into(),
                    verification: Some("all pass".into()),
                    step_order: Some(1),
                    updated_at: Some(1_700_000_002_100),
                },
            ],
        )
        .unwrap();

        db.append_audit(AuditLogInput {
            id: Some("aud-1".into()),
            category: "terminal".into(),
            action: "terminal.exec".into(),
            risk: "SAFE".into(),
            approved: Some(true),
            actor: "AGENT".into(),
            session_id: Some(session.id.clone()),
            task_id: Some(task_id.clone()),
            target: Some("cargo test".into()),
            outcome: Some("ok".into()),
            details: Some(json!({"exitCode": 0})),
            created_at: Some(1_700_000_003_000),
        })
        .unwrap();

        db.set_setting("editor.autosave", json!("delay")).unwrap();
        db.set_setting("terminal.fontSize", json!(14)).unwrap();

        drop(db);

        let reopened = DbState::open_at(&db_path).expect("reopen sqlite db");
        let sessions = reopened.list_sessions(None, None).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "Build M1");
        assert_eq!(
            sessions[0].workspace_root.as_deref(),
            Some("/workspace/repo")
        );

        let detail = reopened.get_session(&session.id).unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].id, "msg-1");
        assert_eq!(detail.messages[0].content, multimodal_content);
        assert_eq!(detail.messages[1].id, "msg-2");
        assert_eq!(
            detail.messages[1].content,
            Value::String("Running cargo test now.".into())
        );
        assert_eq!(detail.messages[1].tool_calls.len(), 1);

        assert_eq!(detail.tasks.len(), 1);
        assert_eq!(detail.tasks[0].steps.len(), 2);
        assert_eq!(detail.tasks[0].steps[1].status, "DONE");
        assert_eq!(
            detail.tasks[0].steps[1].verification.as_deref(),
            Some("all pass")
        );
        assert_eq!(detail.steps.len(), 2);
        assert_eq!(detail.tasks[0].summary, Some(json!({"compactions": 0})));

        let audits = reopened.query_audit(None).unwrap();
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].id, "aud-1");
        assert_eq!(audits[0].approved, Some(true));
        assert_eq!(audits[0].details, Some(json!({"exitCode": 0})));

        assert_eq!(
            reopened.get_setting("editor.autosave").unwrap(),
            Some(json!("delay"))
        );
        assert_eq!(
            reopened.get_setting("terminal.fontSize").unwrap(),
            Some(json!(14))
        );
        assert_eq!(reopened.get_setting("nonexistent.key").unwrap(), None);
    }

    #[test]
    fn audit_query_filters_and_pagination_work() {
        let (_dir, _path, db) = open_temp_db();
        let sess = db.create_session(Some("Audit".into()), None).unwrap();

        for (idx, (category, actor, risk, ts)) in [
            ("computer", "AGENT", "MODERATE", 1000_i64),
            ("terminal", "AGENT", "DANGEROUS", 2000_i64),
            ("terminal", "USER", "SAFE", 3000_i64),
            ("computer", "AGENT", "DANGEROUS", 4000_i64),
        ]
        .into_iter()
        .enumerate()
        {
            db.append_audit(AuditLogInput {
                id: Some(format!("a-{idx}")),
                category: category.into(),
                action: format!("op-{idx}"),
                risk: risk.into(),
                approved: Some(true),
                actor: actor.into(),
                session_id: Some(sess.id.clone()),
                task_id: None,
                target: None,
                outcome: Some("success".into()),
                details: None,
                created_at: Some(ts),
            })
            .unwrap();
        }

        let agent_computer = db
            .query_audit(Some(AuditQueryFilter {
                actor: Some("AGENT".into()),
                category: Some("computer".into()),
                ..Default::default()
            }))
            .unwrap();
        assert_eq!(agent_computer.len(), 2);
        assert_eq!(agent_computer[0].id, "a-3");
        assert_eq!(agent_computer[1].id, "a-0");

        let bounded = db
            .query_audit(Some(AuditQueryFilter {
                since_ms: Some(1500),
                until_ms: Some(3500),
                limit: Some(1),
                offset: Some(1),
                ..Default::default()
            }))
            .unwrap();
        assert_eq!(bounded.len(), 1);
        assert_eq!(bounded[0].id, "a-1");
    }

    #[test]
    fn provider_profile_api_key_never_leaks_and_survives_profile_update() {
        let (_dir, db_path, db) = open_temp_db();

        db.save_provider_profile(SaveProviderProfileInput {
            id: "prof-openai".into(),
            name: "OpenAI Cloud".into(),
            provider: "openai-compatible".into(),
            base_url: "https://api.openai.com/v1".into(),
            model: "gpt-4o".into(),
            config: json!({"temperature": 0.2}),
            capabilities: json!({"supportsTools": true, "supportsVision": true}),
            is_default: true,
        })
        .unwrap();

        assert!(!db.has_provider_api_key("prof-openai").unwrap());
        assert_eq!(db.get_provider_api_key("prof-openai").unwrap(), None);

        db.set_provider_api_key("prof-openai", Some("sk-secret-value-999".into()))
            .unwrap();
        assert!(db.has_provider_api_key("prof-openai").unwrap());
        assert_eq!(
            db.get_provider_api_key("prof-openai").unwrap().as_deref(),
            Some("sk-secret-value-999")
        );

        let profiles = db.list_provider_profiles().unwrap();
        assert_eq!(profiles.len(), 1);
        assert!(profiles[0].has_api_key);
        let serialized = serde_json::to_string(&profiles).unwrap();
        assert!(!serialized.contains("sk-secret-value-999"));
        assert!(serialized.contains("\"hasApiKey\":true"));

        // Updating profile metadata must preserve existing encrypted_or_local_key
        db.save_provider_profile(SaveProviderProfileInput {
            id: "prof-openai".into(),
            name: "OpenAI Renamed".into(),
            provider: "openai-compatible".into(),
            base_url: "https://api.openai.com/v1".into(),
            model: "gpt-4.1".into(),
            config: json!({"temperature": 0.4}),
            capabilities: json!({"supportsTools": true}),
            is_default: true,
        })
        .unwrap();
        assert!(db.has_provider_api_key("prof-openai").unwrap());

        drop(db);
        let reopened = DbState::open_at(&db_path).unwrap();
        assert!(reopened.has_provider_api_key("prof-openai").unwrap());

        reopened
            .set_provider_api_key("prof-openai", Some("   ".into()))
            .unwrap();
        assert!(!reopened.has_provider_api_key("prof-openai").unwrap());

        let missing = reopened.set_provider_api_key("unknown-profile", Some("abc".into()));
        assert!(matches!(missing, Err(DbError::NotFound(_))));
    }
}
