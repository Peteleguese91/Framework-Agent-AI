mod platform;

use crate::{
    security::{canonical_workspace, resolve_existing_path},
    workspace::WorkspaceState,
};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TerminalActor {
    User,
    Agent,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub pid: Option<u32>,
    pub created_at: u64,
    pub status: TerminalStatus,
    pub exit_code: Option<u32>,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalStatus {
    Running,
    Exited,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputEvent {
    id: String,
    data: Vec<u8>,
}

struct Session {
    info: Mutex<TerminalInfo>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    next_id: AtomicU64,
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        if let Ok(sessions) = self.sessions.get_mut() {
            for session in sessions.values() {
                let _ = kill_session(session);
            }
        }
    }
}
fn log_event(action: &str, id: &str, detail: &str) {
    eprintln!(
        "{}",
        serde_json::json!({"category":"TERMINAL","action":action,"id":id,"detail":detail})
    );
}

fn workspace_root(state: &State<'_, WorkspaceState>) -> Result<PathBuf, String> {
    state
        .0
        .lock()
        .map_err(|_| "Workspace lock failed".to_string())?
        .root()
        .map(Path::to_path_buf)
}

fn checked_cwd(root: &Path, cwd: Option<&str>) -> Result<PathBuf, String> {
    let path = match cwd {
        None | Some("") => root.to_path_buf(),
        Some(value) => {
            let requested = Path::new(value);
            if requested.is_absolute() {
                let canonical = canonical_workspace(requested).map_err(|e| e.to_string())?;
                if !canonical.starts_with(root) {
                    return Err("Terminal cwd must be inside the workspace".into());
                }
                canonical
            } else {
                resolve_existing_path(root, requested).map_err(|e| e.to_string())?
            }
        }
    };
    if !path.is_dir() {
        return Err("Terminal cwd is not a directory".into());
    }
    Ok(path)
}

fn get_session(manager: &TerminalManager, id: &str) -> Result<Arc<Session>, String> {
    manager
        .sessions
        .lock()
        .map_err(|_| "Terminal lock failed")?
        .get(id)
        .cloned()
        .ok_or_else(|| format!("Invalid terminal id: {id}"))
}

#[tauri::command]
pub fn terminal_create(
    workspace_root: String,
    actor: TerminalActor,
    shell: Option<String>,
    cwd: Option<String>,
    app: AppHandle,
    workspace: State<'_, WorkspaceState>,
    manager: State<'_, TerminalManager>,
) -> Result<TerminalInfo, String> {
    if !matches!(actor, TerminalActor::User) {
        return Err("Agent terminal sessions require an approval policy".into());
    }
    let root = workspace_root_from_state(&workspace)?;
    let supplied = canonical_workspace(Path::new(&workspace_root)).map_err(|e| e.to_string())?;
    if supplied != root {
        return Err("Workspace has changed; reopen the terminal".into());
    }
    let cwd = checked_cwd(&root, cwd.as_deref())?;
    let shell = shell
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(platform::default_shell);
    let id = manager.next_id.fetch_add(1, Ordering::Relaxed).to_string();
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("PTY creation failed: {e}"))?;
    let mut command = CommandBuilder::new(&shell);
    command.cwd(&cwd);
    let mut child = pair.slave.spawn_command(command).map_err(|e| {
        log_event("spawn_error", &id, &e.to_string());
        format!("Shell spawn failed: {e}")
    })?;
    let pid = child.process_id();
    let mut reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("PTY reader failed: {error}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("PTY writer failed: {error}"));
        }
    };
    let info = TerminalInfo {
        id: id.clone(),
        shell,
        cwd: cwd.to_string_lossy().into_owned(),
        pid,
        created_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        status: TerminalStatus::Running,
        exit_code: None,
    };
    let session = Arc::new(Session {
        info: Mutex::new(info.clone()),
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        child: Mutex::new(child),
    });
    manager
        .sessions
        .lock()
        .map_err(|_| "Terminal lock failed")?
        .insert(id.clone(), session.clone());
    log_event("spawn", &id, "running");

    let output_app = app.clone();
    let output_id = id.clone();
    thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    let _ = output_app.emit(
                        "terminal-output",
                        OutputEvent {
                            id: output_id.clone(),
                            data: buffer[..n].to_vec(),
                        },
                    );
                }
                Err(error) => {
                    log_event("read_error", &output_id, &error.to_string());
                    break;
                }
            }
        }
    });

    thread::spawn(move || loop {
        let result = session
            .child
            .lock()
            .map_err(|_| "Terminal child lock failed".to_string())
            .and_then(|mut child| child.try_wait().map_err(|e| e.to_string()));
        match result {
            Ok(Some(exit)) => {
                if let Ok(mut info) = session.info.lock() {
                    info.status = TerminalStatus::Exited;
                    info.exit_code = Some(exit.exit_code());
                    let _ = app.emit("terminal-status", info.clone());
                }
                log_event("exit", &id, "exited");
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(150)),
            Err(error) => {
                if let Ok(mut info) = session.info.lock() {
                    info.status = TerminalStatus::Failed;
                    let _ = app.emit("terminal-status", info.clone());
                }
                log_event("wait_error", &id, &error);
                break;
            }
        }
    });
    Ok(info)
}

fn workspace_root_from_state(state: &State<'_, WorkspaceState>) -> Result<PathBuf, String> {
    workspace_root(state)
}

#[tauri::command]
pub fn terminal_write(
    id: String,
    data: Vec<u8>,
    manager: State<'_, TerminalManager>,
) -> Result<(), String> {
    let session = get_session(&manager, &id)?;
    let result = session
        .writer
        .lock()
        .map_err(|_| "Terminal writer lock failed")?
        .write_all(&data)
        .map_err(|e| format!("Terminal write failed: {e}"));
    result
}

#[tauri::command]
pub fn terminal_resize(
    id: String,
    cols: u16,
    rows: u16,
    manager: State<'_, TerminalManager>,
) -> Result<(), String> {
    if cols == 0 || rows == 0 {
        return Err("Terminal size must be positive".into());
    }
    let session = get_session(&manager, &id)?;
    let result = session
        .master
        .lock()
        .map_err(|_| "Terminal PTY lock failed")?
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Terminal resize failed: {e}"));
    result
}

#[tauri::command]
pub fn terminal_interrupt(id: String, manager: State<'_, TerminalManager>) -> Result<(), String> {
    terminal_write(id, vec![3], manager)
}

fn kill_session(session: &Session) -> Result<(), String> {
    let pid = session
        .info
        .lock()
        .map_err(|_| "Terminal info lock failed")?
        .pid;
    if let Ok(master) = session.master.lock() {
        platform::kill_foreground(master.as_ref());
    }
    platform::kill_tree(pid);
    let mut child = session
        .child
        .lock()
        .map_err(|_| "Terminal child lock failed")?;
    if child.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Ok(());
    }
    child
        .kill()
        .map_err(|e| format!("Terminal kill failed: {e}"))
}

#[tauri::command]
pub fn terminal_kill(id: String, manager: State<'_, TerminalManager>) -> Result<(), String> {
    let session = get_session(&manager, &id)?;
    kill_session(&session)?;
    log_event("kill", &id, "requested");
    Ok(())
}

#[tauri::command]
pub fn terminal_close(id: String, manager: State<'_, TerminalManager>) -> Result<(), String> {
    let session = get_session(&manager, &id)?;
    kill_session(&session)?;
    manager
        .sessions
        .lock()
        .map_err(|_| "Terminal lock failed")?
        .remove(&id);
    log_event("close", &id, "removed");
    Ok(())
}

#[tauri::command]
pub fn terminal_status(
    id: String,
    manager: State<'_, TerminalManager>,
) -> Result<TerminalInfo, String> {
    let session = get_session(&manager, &id)?;
    let info = session
        .info
        .lock()
        .map_err(|_| "Terminal info lock failed")?;
    Ok(info.clone())
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    pub env: HashMap<String, String>,
    pub actor: Option<TerminalActor>,
    pub approval_mode: Option<String>,
    #[serde(default)]
    pub approved: bool,
}

impl<'de> serde::Deserialize<'de> for TerminalActor {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        match value.as_str() {
            "USER" => Ok(Self::User),
            "AGENT" => Ok(Self::Agent),
            _ => Err(serde::de::Error::custom("Invalid terminal actor")),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub success: bool,
    pub duration_ms: u64,
    pub timed_out: bool,
}

fn drain<R: Read>(mut reader: R) -> Vec<u8> {
    let mut output = Vec::new();
    let mut buffer = [0u8; 8192];
    while let Ok(n) = reader.read(&mut buffer) {
        if n == 0 {
            break;
        }
        if output.len() < 8 * 1024 * 1024 {
            let remaining = 8 * 1024 * 1024 - output.len();
            output.extend_from_slice(&buffer[..n.min(remaining)]);
        }
    }
    output
}

fn execute(root: &Path, request: ExecRequest) -> Result<ExecResult, String> {
    if request.command.trim().is_empty() {
        return Err("Command is empty".into());
    }
    if !(1..=3_600_000).contains(&request.timeout_ms) {
        return Err("timeoutMs must be between 1 and 3600000".into());
    }
    let cwd = checked_cwd(root, request.cwd.as_deref())?;
    let start = Instant::now();
    let mut command = Command::new(&request.command);
    command
        .args(&request.args)
        .current_dir(cwd)
        .envs(&request.env)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    platform::prepare_exec(&mut command).map_err(|error| error.to_string())?;
    let mut child = command
        .spawn()
        .map_err(|e| format!("Exec spawn failed: {e}"))?;
    let pid = child.id();
    let stdout = child.stdout.take().ok_or("Missing stdout pipe")?;
    let stderr = child.stderr.take().ok_or("Missing stderr pipe")?;
    let out_thread = thread::spawn(move || drain(stdout));
    let err_thread = thread::spawn(move || drain(stderr));
    let deadline = start + Duration::from_millis(request.timeout_ms);
    let (status, timed_out) = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break (status, false);
        }
        if Instant::now() >= deadline {
            platform::kill_tree(Some(pid));
            let _ = child.kill();
            break (child.wait().map_err(|e| e.to_string())?, true);
        }
        thread::sleep(Duration::from_millis(20));
    };
    let stdout = out_thread.join().map_err(|_| "stdout reader failed")?;
    let stderr = err_thread.join().map_err(|_| "stderr reader failed")?;
    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        exit_code: status.code(),
        success: status.success() && !timed_out,
        duration_ms: start.elapsed().as_millis() as u64,
        timed_out,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CommandRisk {
    Safe,
    Moderate,
    Dangerous,
}

fn contains_shell_operators(text: &str) -> bool {
    text.contains("&&")
        || text.contains("||")
        || text.contains("$(")
        || text
            .chars()
            .any(|ch| matches!(ch, ';' | '|' | '`' | '<' | '>' | '\n' | '\r' | '&'))
}

fn strip_matching_quotes(value: &str) -> &str {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn is_env_assignment(token: &str) -> bool {
    let Some((key, _)) = token.split_once('=') else {
        return false;
    };
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn split_command_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;

    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => {
                quote = None;
            }
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
            }
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn has_executable_extension(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    [".exe", ".cmd", ".bat", ".com", ".ps1"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn executable_stem(command: &str) -> String {
    let normalized = strip_matching_quotes(command).replace('\\', "/");
    let basename = normalized
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or("");
    let lower = basename.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stripped) = lower.strip_suffix(ext) {
            return stripped.to_owned();
        }
    }
    lower
}

fn is_outside_path_token(raw: &str) -> bool {
    let unquoted = strip_matching_quotes(raw);
    if unquoted.is_empty() {
        return false;
    }
    let normalized = unquoted.replace('\\', "/");
    if normalized.starts_with('/') {
        return true;
    }
    if normalized == "~" || normalized.starts_with("~/") {
        return true;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return true;
    }
    normalized.split('/').any(|segment| segment == "..")
}

fn is_outside_workspace_arg(arg: &str) -> bool {
    if is_outside_path_token(arg) {
        return true;
    }
    if let Some((_, value)) = arg.split_once('=') {
        return is_outside_path_token(value);
    }
    false
}

fn is_dangerous_executable(stem: &str) -> bool {
    const DANGEROUS_EXES: &[&str] = &[
        "rm",
        "rmdir",
        "del",
        "erase",
        "sudo",
        "shutdown",
        "reboot",
        "mkfs",
        "diskpart",
        "format",
        "chmod",
        "chown",
        "dd",
        "mv",
        "curl",
        "wget",
        "sh",
        "bash",
        "zsh",
        "dash",
        "fish",
        "ksh",
        "cmd",
        "powershell",
        "pwsh",
        "python",
        "python2",
        "python3",
        "node",
        "deno",
        "bun",
        "perl",
        "ruby",
        "awk",
        "gawk",
        "mawk",
        "nawk",
        "env",
        "xargs",
    ];
    DANGEROUS_EXES.contains(&stem)
        || stem.starts_with("mkfs.")
        || stem.starts_with("python3.")
        || stem.starts_with("python2.")
}

fn git_config_assignment_is_dangerous(assignment: &str) -> bool {
    let lower = assignment.to_ascii_lowercase();
    let (key, value) = lower.split_once('=').unwrap_or((lower.as_str(), ""));
    key.starts_with("alias.")
        || matches!(
            key,
            "core.sshcommand" | "core.fsmonitor" | "uploadpack" | "remote.origin.uploadpack"
        )
        || value.trim_start().starts_with('!')
}

fn classify_git_risk(args: &[String]) -> CommandRisk {
    let mut index = 0usize;
    let mut has_unsafe_global_flag = false;
    let mut subcommand: Option<&str> = None;
    let mut subcommand_index = 0usize;

    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            index += 1;
            if index < args.len() {
                subcommand = Some(args[index].as_str());
                subcommand_index = index;
            }
            break;
        }
        if !arg.starts_with('-') {
            subcommand = Some(arg);
            subcommand_index = index;
            break;
        }
        if matches!(arg, "--exec-path" | "--upload-pack")
            || arg.starts_with("--exec-path=")
            || arg.starts_with("--upload-pack=")
        {
            return CommandRisk::Dangerous;
        }
        if arg == "-c" {
            has_unsafe_global_flag = true;
            if let Some(assignment) = args.get(index + 1) {
                if git_config_assignment_is_dangerous(assignment) {
                    return CommandRisk::Dangerous;
                }
            }
            index += 2;
            continue;
        }
        if let Some(rest) = arg.strip_prefix("-c") {
            has_unsafe_global_flag = true;
            let assignment = rest.strip_prefix('=').unwrap_or(rest);
            if git_config_assignment_is_dangerous(assignment) {
                return CommandRisk::Dangerous;
            }
            index += 1;
            continue;
        }
        if matches!(
            arg,
            "-C" | "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" | "--config-env"
        ) {
            index += 2;
            continue;
        }
        if arg.starts_with("-C")
            || arg.starts_with("--git-dir=")
            || arg.starts_with("--work-tree=")
            || arg.starts_with("--namespace=")
            || arg.starts_with("--super-prefix=")
            || arg.starts_with("--config-env=")
        {
            index += 1;
            continue;
        }
        if matches!(
            arg,
            "-p" | "--paginate"
                | "--no-pager"
                | "--bare"
                | "--no-replace-objects"
                | "--literal-pathspecs"
                | "--glob-pathspecs"
                | "--noglob-pathspecs"
                | "--icase-pathspecs"
                | "--no-optional-locks"
                | "--no-lazy-fetch"
                | "-P"
        ) {
            index += 1;
            continue;
        }
        has_unsafe_global_flag = true;
        index += 1;
    }

    let Some(sub) = subcommand else {
        return CommandRisk::Moderate;
    };
    let sub_lower = sub.to_ascii_lowercase();
    let rest = &args[subcommand_index + 1..];

    match sub_lower.as_str() {
        "reset" | "clean" => CommandRisk::Dangerous,
        "push" => {
            let forced = rest.iter().any(|arg| {
                let lower = arg.to_ascii_lowercase();
                lower == "--force"
                    || lower == "-f"
                    || lower == "--force-with-lease"
                    || lower.starts_with("--force-with-lease=")
                    || lower == "--force-if-includes"
                    || (lower.starts_with('-')
                        && !lower.starts_with("--")
                        && lower[1..].contains('f'))
                    || (!arg.starts_with('-') && arg.starts_with('+'))
            });
            if forced {
                CommandRisk::Dangerous
            } else {
                CommandRisk::Moderate
            }
        }
        "status" | "diff" | "log" | "show" => {
            if has_unsafe_global_flag {
                CommandRisk::Moderate
            } else {
                CommandRisk::Safe
            }
        }
        _ => CommandRisk::Moderate,
    }
}

fn classify_command_risk_inner(command: &str, args: &[String], depth: u8) -> CommandRisk {
    if depth > 4 {
        return CommandRisk::Dangerous;
    }
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return CommandRisk::Moderate;
    }
    if contains_shell_operators(trimmed) {
        return CommandRisk::Dangerous;
    }

    let unquoted = strip_matching_quotes(trimmed);
    let first_ws_token = unquoted.split_whitespace().next().unwrap_or("");
    let normalized = unquoted.replace('\\', "/");
    let has_path_sep = normalized.contains('/');
    let last_segment = normalized.rsplit('/').next().unwrap_or("");
    let looks_like_spaced_exe_path =
        has_path_sep && has_executable_extension(last_segment) && !unquoted.contains(" -");

    if is_env_assignment(first_ws_token)
        || (last_segment.chars().any(char::is_whitespace) && !looks_like_spaced_exe_path)
    {
        let tokens = split_command_tokens(trimmed);
        let mut remaining: Vec<String> = tokens
            .into_iter()
            .skip_while(|tok| is_env_assignment(tok))
            .collect();
        remaining.extend(args.iter().cloned());
        if let Some((inner_cmd, inner_args)) = remaining.split_first() {
            return classify_command_risk_inner(inner_cmd, inner_args, depth + 1);
        }
        return CommandRisk::Dangerous;
    }

    if normalized.split('/').any(|segment| segment == "..") {
        return CommandRisk::Dangerous;
    }

    if args.iter().any(|arg| is_outside_workspace_arg(arg)) {
        return CommandRisk::Dangerous;
    }

    let stem = executable_stem(unquoted);
    if is_dangerous_executable(&stem) {
        return CommandRisk::Dangerous;
    }

    if stem == "find" {
        let has_dangerous_find_flag = args.iter().any(|arg| {
            let lower = arg.to_ascii_lowercase();
            let flag = lower.split('=').next().unwrap_or("");
            matches!(flag, "-exec" | "-execdir" | "-delete" | "-ok" | "-okdir")
        });
        return if has_dangerous_find_flag {
            CommandRisk::Dangerous
        } else {
            CommandRisk::Moderate
        };
    }

    if stem == "git" {
        return classify_git_risk(args);
    }

    if matches!(
        stem.as_str(),
        "pwd" | "ls" | "dir" | "cat" | "type" | "rg" | "grep" | "findstr" | "where" | "which"
    ) {
        return CommandRisk::Safe;
    }

    if stem == "npm" {
        let first = args.first().map(String::as_str);
        if first == Some("test") {
            return CommandRisk::Safe;
        }
        if first == Some("run")
            && matches!(
                args.get(1).map(String::as_str),
                Some("build" | "test" | "lint" | "typecheck" | "check")
            )
        {
            return CommandRisk::Safe;
        }
        return CommandRisk::Moderate;
    }

    if stem == "cargo" {
        if matches!(
            args.first().map(String::as_str),
            Some("test" | "check" | "clippy" | "build")
        ) {
            return CommandRisk::Safe;
        }
        return CommandRisk::Moderate;
    }

    CommandRisk::Moderate
}

pub(crate) fn classify_command_risk(command: &str, args: &[String]) -> CommandRisk {
    classify_command_risk_inner(command, args, 0)
}

#[allow(dead_code)]
fn agent_command_is_dangerous(request: &ExecRequest) -> bool {
    matches!(
        classify_command_risk(&request.command, &request.args),
        CommandRisk::Dangerous
    )
}

fn authorize_exec(request: &ExecRequest) -> Result<(), String> {
    let Some(actor) = request.actor else {
        return Err("Terminal execution requires an explicit actor".into());
    };
    if !matches!(actor, TerminalActor::Agent) {
        return Ok(());
    }
    let Some(mode) = request.approval_mode.as_deref() else {
        return Err("Agent terminal execution requires a valid approval mode".into());
    };
    if !matches!(mode, "AGENT" | "AUTONOMOUS") {
        return Err("Agent terminal execution requires a valid approval mode".into());
    }
    match classify_command_risk(&request.command, &request.args) {
        CommandRisk::Dangerous if !request.approved => {
            Err("Dangerous agent terminal execution requires explicit approval".into())
        }
        CommandRisk::Moderate if mode == "AGENT" && !request.approved => {
            Err("Moderate agent terminal execution requires explicit approval in AGENT mode".into())
        }
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn terminal_exec(
    request: ExecRequest,
    workspace: State<'_, WorkspaceState>,
) -> Result<ExecResult, String> {
    authorize_exec(&request)?;
    let root = workspace_root_from_state(&workspace)?;
    tauri::async_runtime::spawn_blocking(move || execute(&root, request))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(command: &str, args: &[&str]) -> ExecRequest {
        ExecRequest {
            command: command.into(),
            args: args.iter().map(|s| (*s).into()).collect(),
            cwd: None,
            timeout_ms: 2000,
            env: HashMap::new(),
            actor: Some(TerminalActor::User),
            approval_mode: None,
            approved: false,
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_success_failure_cwd_env_and_invalid_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        assert_eq!(
            execute(&root, request("pwd", &[])).unwrap().stdout.trim(),
            root.to_string_lossy()
        );
        assert_eq!(
            execute(&root, request("sh", &["-c", "exit 7"]))
                .unwrap()
                .exit_code,
            Some(7)
        );
        let mut req = request("sh", &["-c", "printf %s \"$GF_TEST\""]);
        req.env.insert("GF_TEST".into(), "works".into());
        assert_eq!(execute(&root, req).unwrap().stdout, "works");
        let mut bad = request("pwd", &[]);
        bad.cwd = Some("../".into());
        assert!(execute(&root, bad).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_timeout_terminates_process() {
        let dir = tempfile::tempdir().unwrap();
        let result = execute(
            dir.path(),
            ExecRequest {
                timeout_ms: 50,
                ..request("sh", &["-c", "sleep 5"])
            },
        )
        .unwrap();
        assert!(result.timed_out);
        assert!(!result.success);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pty_streams_input_and_resizes() {
        use std::sync::mpsc;

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        pair.master
            .resize(PtySize {
                rows: 30,
                cols: 100,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let size = pair.master.get_size().unwrap();
        assert_eq!((size.rows, size.cols), (30, 100));

        let mut command = CommandBuilder::new("/bin/sh");
        command.args(["-c", "read value; printf 'reply:%s\\n' \"$value\""]);
        let mut child = pair.slave.spawn_command(command).unwrap();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        drop(pair.slave);

        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut output = Vec::new();
            let mut buffer = [0u8; 1024];
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                output.extend_from_slice(&buffer[..count]);
                if output
                    .windows(b"reply:hello".len())
                    .any(|part| part == b"reply:hello")
                {
                    break;
                }
            }
            let _ = tx.send(output);
        });

        writer.write_all(b"hello\n").unwrap();
        let output = rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|error| {
                let _ = child.kill();
                panic!("PTY output did not arrive: {error}");
            });
        assert!(String::from_utf8_lossy(&output).contains("reply:hello"));
        assert!(child.wait().unwrap().success());
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn classifies_extended_dangerous_commands_and_bypass_vectors() {
        for exe in [
            "rm",
            "rmdir",
            "del",
            "erase",
            "sudo",
            "shutdown",
            "reboot",
            "mkfs",
            "mkfs.ext4",
            "diskpart",
            "format",
            "chmod",
            "chown",
            "dd",
            "mv",
            "curl",
            "wget",
            "sh",
            "bash",
            "zsh",
            "dash",
            "fish",
            "ksh",
            "cmd",
            "powershell",
            "pwsh",
            "python",
            "python2",
            "python3",
            "python3.12",
            "node",
            "deno",
            "bun",
            "perl",
            "ruby",
            "awk",
            "gawk",
            "mawk",
            "nawk",
            "env",
            "xargs",
        ] {
            assert_eq!(
                classify_command_risk(exe, &[]),
                CommandRisk::Dangerous,
                "expected {exe} to be Dangerous"
            );
        }

        // find dangerous vs plain
        assert_eq!(
            classify_command_risk("find", &args(&[".", "-name", "*.rs"])),
            CommandRisk::Moderate
        );
        for flag in ["-exec", "-execdir", "-delete", "-ok", "-okdir"] {
            assert_eq!(
                classify_command_risk("find", &args(&[".", flag, "echo", "{}"])),
                CommandRisk::Dangerous,
                "expected find {flag} to be Dangerous"
            );
        }

        // git variants
        assert_eq!(
            classify_command_risk("git", &args(&["status"])),
            CommandRisk::Safe
        );
        assert_eq!(
            classify_command_risk("git", &args(&["-C", "subpkg", "status"])),
            CommandRisk::Safe
        );
        assert_eq!(
            classify_command_risk("git", &args(&["--no-pager", "diff"])),
            CommandRisk::Safe
        );
        assert_eq!(
            classify_command_risk("git", &args(&["-C", "subpkg", "reset", "--hard"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("git", &args(&["-c", "user.name=Dev", "clean", "-fd"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("git", &args(&["-c", "user.name=Dev", "status"])),
            CommandRisk::Moderate
        );
        assert_eq!(
            classify_command_risk("git", &args(&["-c", "alias.st=!sh", "status"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("git", &args(&["--exec-path=/tmp/x", "status"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("git", &args(&["--upload-pack", "evil", "status"])),
            CommandRisk::Dangerous
        );
        for push_args in [
            vec!["push", "--force"],
            vec!["push", "-f"],
            vec!["push", "-fu"],
            vec!["push", "--force-with-lease"],
            vec!["push", "--force-with-lease=main:abc"],
            vec!["push", "--force-if-includes"],
            vec!["push", "origin", "+main:main"],
            vec!["-C", "repo", "push", "--force"],
        ] {
            let owned: Vec<String> = push_args.into_iter().map(str::to_owned).collect();
            assert_eq!(
                classify_command_risk("git", &owned),
                CommandRisk::Dangerous,
                "expected git {owned:?} to be Dangerous"
            );
        }
        assert_eq!(
            classify_command_risk("git", &args(&["push", "origin", "main"])),
            CommandRisk::Moderate
        );

        // Path normalization, env prefixes, shell operators, spaced paths
        assert_eq!(
            classify_command_risk("/usr/bin/perl", &args(&["-e", "1"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk(r"C:\Windows\System32\cmd.exe", &[]),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("../evil", &[]),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("FOO=bar perl -e 1", &[]),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("ls && rm -rf .", &[]),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("echo $(id)", &[]),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk(r"C:\Program Files\MyApp\safe.exe", &[]),
            CommandRisk::Moderate
        );

        // Cross-platform outside-workspace args
        assert_eq!(
            classify_command_risk("ls", &args(&[r"C:\Windows\System32"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("cat", &args(&["~/.ssh/id_rsa"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk("cat", &args(&["--file=/etc/passwd"])),
            CommandRisk::Dangerous
        );
        assert_eq!(
            classify_command_risk(
                "cargo",
                &args(&["test", "--manifest-path", "src-tauri/Cargo.toml"])
            ),
            CommandRisk::Safe
        );
        assert_eq!(
            classify_command_risk("npm", &args(&["run", "build"])),
            CommandRisk::Safe
        );
        assert_eq!(
            classify_command_risk("npm", &args(&["install"])),
            CommandRisk::Moderate
        );
    }

    #[test]
    fn authorize_exec_enforces_agent_moderate_and_dangerous_policies() {
        let safe_req = ExecRequest {
            actor: Some(TerminalActor::Agent),
            approval_mode: Some("AGENT".into()),
            approved: false,
            ..request("git", &["status"])
        };
        assert!(authorize_exec(&safe_req).is_ok());

        let moderate_unapproved = ExecRequest {
            actor: Some(TerminalActor::Agent),
            approval_mode: Some("AGENT".into()),
            approved: false,
            ..request("npm", &["install"])
        };
        assert!(authorize_exec(&moderate_unapproved).is_err());

        let moderate_approved = ExecRequest {
            approved: true,
            ..moderate_unapproved.clone()
        };
        assert!(authorize_exec(&moderate_approved).is_ok());

        let moderate_autonomous = ExecRequest {
            approval_mode: Some("AUTONOMOUS".into()),
            ..moderate_unapproved
        };
        assert!(authorize_exec(&moderate_autonomous).is_ok());

        let dangerous_autonomous_unapproved = ExecRequest {
            actor: Some(TerminalActor::Agent),
            approval_mode: Some("AUTONOMOUS".into()),
            approved: false,
            ..request("perl", &["-e", "1"])
        };
        assert!(authorize_exec(&dangerous_autonomous_unapproved).is_err());

        let dangerous_approved = ExecRequest {
            approved: true,
            ..dangerous_autonomous_unapproved
        };
        assert!(authorize_exec(&dangerous_approved).is_ok());

        let missing_actor = ExecRequest {
            actor: None,
            ..request("pwd", &[])
        };
        assert!(authorize_exec(&missing_actor).is_err());

        let invalid_mode = ExecRequest {
            actor: Some(TerminalActor::Agent),
            approval_mode: Some("ASK".into()),
            approved: true,
            ..request("pwd", &[])
        };
        assert!(authorize_exec(&invalid_mode).is_err());
    }
}
