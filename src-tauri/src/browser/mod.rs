use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::Mutex,
};

struct Worker {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    next_id: u64,
}
pub struct BrowserManager(Mutex<Option<Worker>>);

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCapability {
    pub available: bool,
    pub engine: String,
    pub reason: Option<String>,
}

impl Default for BrowserManager {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

impl BrowserManager {
    fn script_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/browser-worker.mjs")
    }
    fn start() -> Result<Worker, String> {
        let mut child = Command::new("node")
            .arg(Self::script_path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Browser worker unavailable: {error}"))?;
        let input = child
            .stdin
            .take()
            .ok_or("Browser worker stdin unavailable")?;
        let output = BufReader::new(
            child
                .stdout
                .take()
                .ok_or("Browser worker stdout unavailable")?,
        );
        Ok(Worker {
            child,
            input,
            output,
            next_id: 1,
        })
    }
    fn request(&self, action: &str, payload: Value) -> Result<Value, String> {
        let mut guard = self.0.lock().map_err(|_| "Browser worker lock failed")?;
        if guard.is_none() {
            *guard = Some(Self::start()?);
        }
        let worker = guard.as_mut().unwrap();
        let id = worker.next_id;
        worker.next_id += 1;
        let mut request = payload;
        request["id"] = json!(id);
        request["action"] = json!(action);
        writeln!(worker.input, "{}", request)
            .and_then(|_| worker.input.flush())
            .map_err(|error| format!("Browser worker write failed: {error}"))?;
        let mut line = String::new();
        worker
            .output
            .read_line(&mut line)
            .map_err(|error| format!("Browser worker read failed: {error}"))?;
        let response: Value = serde_json::from_str(&line)
            .map_err(|error| format!("Invalid browser worker response: {error}"))?;
        if response.get("id") != Some(&json!(id)) {
            return Err("Browser worker response ID mismatch".into());
        }
        if response.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(response
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Browser worker failed")
                .to_owned());
        }
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut worker) = guard.take() {
                let _ = writeln!(worker.input, "{{\"id\":0,\"action\":\"shutdown\"}}");
                let _ = worker.child.kill();
                let _ = worker.child.wait();
            }
        }
    }
}

#[tauri::command]
pub fn browser_status(state: tauri::State<'_, BrowserManager>) -> BrowserCapability {
    match state
        .request("capabilities", json!({}))
        .and_then(|value| serde_json::from_value(value).map_err(|e| e.to_string()))
    {
        Ok(status) => status,
        Err(reason) => BrowserCapability {
            available: false,
            engine: "unavailable".into(),
            reason: Some(reason),
        },
    }
}
#[tauri::command]
pub fn browser_navigate(
    url: String,
    state: tauri::State<'_, BrowserManager>,
) -> Result<Value, String> {
    state.request("navigate", json!({"url":url}))
}
#[tauri::command]
pub fn browser_dom_text(state: tauri::State<'_, BrowserManager>) -> Result<Value, String> {
    state.request("domText", json!({}))
}
#[tauri::command]
pub fn browser_screenshot(state: tauri::State<'_, BrowserManager>) -> Result<Value, String> {
    state.request("screenshot", json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn worker_reports_a_truthful_capability() {
        let manager = BrowserManager::default();
        let value = manager.request("capabilities", json!({})).unwrap();
        let status: BrowserCapability = serde_json::from_value(value).unwrap();
        assert_eq!(status.available, status.engine != "unavailable");
        manager.shutdown();
    }
}
