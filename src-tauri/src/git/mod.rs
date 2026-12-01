use crate::workspace::WorkspaceState;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    path::{Component, Path},
    process::{Command, Output},
};
use tauri::State;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    pub path: String,
    pub original_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
}

fn workspace_root(state: &WorkspaceState) -> Result<std::path::PathBuf, String> {
    let manager = state.0.lock().map_err(|_| "Workspace lock failed")?;
    Ok(manager.root()?.to_path_buf())
}

fn validate_path(path: &str) -> Result<&str, String> {
    if path.is_empty()
        || Path::new(path).is_absolute()
        || Path::new(path).components().any(|part| {
            matches!(
                part,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err("Git path must be a non-empty workspace-relative path".into());
    }
    Ok(path)
}

fn run(root: &Path, args: &[&str]) -> Result<Output, String> {
    let output = Command::new("git")
        .current_dir(root)
        .args(["--no-pager"])
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| format!("Unable to run Git: {error}"))?;
    if output.status.success() {
        return Ok(output);
    }
    let message = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(if message.is_empty() {
        "Git command failed".into()
    } else {
        message
    })
}

fn parse_status(bytes: &[u8]) -> Result<Vec<GitChange>, String> {
    let mut fields = bytes
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty());
    let mut changes = Vec::new();
    while let Some(field) = fields.next() {
        if field.len() < 4 || field[2] != b' ' {
            return Err("Git returned an invalid status record".into());
        }
        let index_status = char::from(field[0]).to_string();
        let worktree_status = char::from(field[1]).to_string();
        let path =
            String::from_utf8(field[3..].to_vec()).map_err(|_| "Git path is not valid UTF-8")?;
        let original_path = if index_status == "R"
            || index_status == "C"
            || worktree_status == "R"
            || worktree_status == "C"
        {
            Some(
                String::from_utf8(
                    fields
                        .next()
                        .ok_or("Git rename record is incomplete")?
                        .to_vec(),
                )
                .map_err(|_| "Git path is not valid UTF-8")?,
            )
        } else {
            None
        };
        changes.push(GitChange {
            path,
            original_path,
            index_status,
            worktree_status,
        });
    }
    Ok(changes)
}

fn status_at(root: &Path) -> Result<Vec<GitChange>, String> {
    parse_status(
        &run(
            root,
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?
        .stdout,
    )
}

#[tauri::command]
pub fn git_status(state: State<'_, WorkspaceState>) -> Result<Vec<GitChange>, String> {
    status_at(&workspace_root(&state)?)
}

#[tauri::command]
pub fn git_diff(
    path: String,
    staged: bool,
    state: State<'_, WorkspaceState>,
) -> Result<String, String> {
    let root = workspace_root(&state)?;
    let path = validate_path(&path)?;
    let args = if staged {
        vec!["diff", "--cached", "--", path]
    } else {
        vec!["diff", "--", path]
    };
    String::from_utf8(run(&root, &args)?.stdout).map_err(|_| "Git diff is not valid UTF-8".into())
}

#[tauri::command]
pub fn git_stage(path: String, state: State<'_, WorkspaceState>) -> Result<Vec<GitChange>, String> {
    let root = workspace_root(&state)?;
    run(&root, &["add", "--", validate_path(&path)?])?;
    status_at(&root)
}

#[tauri::command]
pub fn git_unstage(
    path: String,
    state: State<'_, WorkspaceState>,
) -> Result<Vec<GitChange>, String> {
    let root = workspace_root(&state)?;
    let path = validate_path(&path)?;
    let is_new = status_at(&root)?
        .iter()
        .any(|change| change.path == path && change.index_status == "A");
    // `restore --staged` requires HEAD. A repository's first staged file has no
    // HEAD yet, so remove only that new entry from the index (never the worktree).
    if is_new {
        run(&root, &["rm", "--cached", "--", path])?;
    } else {
        run(&root, &["restore", "--staged", "--", path])?;
    }
    status_at(&root)
}

fn validate_ref(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value.len() > 255
        || value.chars().any(char::is_whitespace)
        || value.contains("..")
        || value.starts_with('-')
    {
        return Err("Invalid Git ref name".into());
    }
    Ok(value)
}

#[tauri::command]
pub fn git_commit(message: String, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    let message = message.trim();
    if message.is_empty() || message.len() > 10_000 {
        return Err("Commit message is required".into());
    }
    let root = workspace_root(&state)?;
    run(&root, &["commit", "-m", message])?;
    let sha = String::from_utf8(run(&root, &["rev-parse", "HEAD"])?.stdout)
        .map_err(|_| "Commit id is not UTF-8")?;
    Ok(json!({"sha": sha.trim(), "message": message}))
}

#[tauri::command]
pub fn git_branches(state: State<'_, WorkspaceState>) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let text =
        String::from_utf8(run(&root, &["branch", "--format=%(HEAD)|%(refname:short)"])?.stdout)
            .map_err(|_| "Branch output is not UTF-8")?;
    let branches: Vec<Value> = text
        .lines()
        .filter_map(|line| line.split_once('|'))
        .map(|(head, name)| json!({"name":name,"current":head.trim()=="*"}))
        .collect();
    let current = branches
        .iter()
        .find(|item| item["current"] == true)
        .and_then(|item| item["name"].as_str());
    Ok(json!({"current":current,"branches":branches}))
}

#[tauri::command]
pub fn git_checkout(name: String, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let name = validate_ref(&name)?;
    run(&root, &["checkout", name])?;
    Ok(json!({"current":name}))
}

#[tauri::command]
pub fn git_create_branch(name: String, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let name = validate_ref(&name)?;
    run(&root, &["checkout", "-b", name])?;
    Ok(json!({"current":name}))
}

#[tauri::command]
pub fn git_log(limit: Option<u16>, state: State<'_, WorkspaceState>) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let count = limit.unwrap_or(20).clamp(1, 200).to_string();
    let text = String::from_utf8(
        run(
            &root,
            &[
                "log",
                "-n",
                &count,
                "--pretty=format:%H%x1f%s%x1f%an%x1f%at",
            ],
        )?
        .stdout,
    )
    .map_err(|_| "Git log is not UTF-8")?;
    Ok(Value::Array(text.lines().filter_map(|line| { let mut p=line.split('\u{1f}'); Some(json!({"sha":p.next()?,"message":p.next()?,"author":p.next()?,"timestamp":p.next()?.parse::<u64>().ok()?*1000})) }).collect()))
}

#[tauri::command]
pub fn git_push(
    remote: Option<String>,
    branch: Option<String>,
    force: Option<bool>,
    state: State<'_, WorkspaceState>,
) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let remote = remote.as_deref().unwrap_or("origin");
    validate_ref(remote)?;
    let mut args = vec!["push"];
    if force.unwrap_or(false) {
        args.push("--force-with-lease");
    }
    args.push(remote);
    if let Some(ref branch) = branch {
        args.push(validate_ref(branch)?);
    }
    run(&root, &args)?;
    Ok(json!({"ok":true}))
}

#[tauri::command]
pub fn git_pull(
    remote: Option<String>,
    branch: Option<String>,
    state: State<'_, WorkspaceState>,
) -> Result<Value, String> {
    let root = workspace_root(&state)?;
    let remote = remote.as_deref().unwrap_or("origin");
    validate_ref(remote)?;
    let mut args = vec!["pull", "--ff-only", remote];
    if let Some(ref branch) = branch {
        args.push(validate_ref(branch)?);
    }
    run(&root, &args)?;
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn git(root: &Path, args: &[&str]) {
        assert!(Command::new("git")
            .current_dir(root)
            .args(args)
            .status()
            .unwrap()
            .success());
    }

    #[test]
    fn rejects_paths_outside_workspace() {
        assert!(validate_path("../secret").is_err());
        assert!(validate_path("/tmp/secret").is_err());
        assert_eq!(validate_path("src/main.rs").unwrap(), "src/main.rs");
    }

    #[test]
    fn reads_staged_and_worktree_state() {
        let dir = tempdir().unwrap();
        git(dir.path(), &["init", "-q"]);
        fs::write(dir.path().join("file.txt"), "one\n").unwrap();
        git(dir.path(), &["add", "--", "file.txt"]);
        let changes = status_at(dir.path()).unwrap();
        assert_eq!(
            changes,
            vec![GitChange {
                path: "file.txt".into(),
                original_path: None,
                index_status: "A".into(),
                worktree_status: " ".into()
            }]
        );
        fs::write(dir.path().join("file.txt"), "two\n").unwrap();
        let changes = status_at(dir.path()).unwrap();
        assert_eq!(changes[0].worktree_status, "M");
    }
}
