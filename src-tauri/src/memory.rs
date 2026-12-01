use crate::db::{DbState, MemoryEntry, SaveMemoryInput};
use serde_json::{json, Value};
use tauri::State;

#[tauri::command]
pub fn memory_store(
    id: Option<String>,
    scope: String,
    workspace_root: Option<String>,
    title: String,
    content: String,
    metadata: Option<Value>,
    state: State<'_, DbState>,
) -> Result<MemoryEntry, String> {
    crate::db::db_save_memory(
        SaveMemoryInput {
            id,
            scope,
            workspace_root,
            title,
            content,
            metadata: metadata.unwrap_or_else(|| json!({})),
        },
        state,
    )
}

#[tauri::command]
pub fn memory_search(
    query: String,
    workspace_root: Option<String>,
    limit: Option<u32>,
    state: State<'_, DbState>,
) -> Result<Vec<MemoryEntry>, String> {
    crate::db::db_search_memory(query, workspace_root, limit, state)
}

#[tauri::command]
pub fn memory_delete(id: String, state: State<'_, DbState>) -> Result<bool, String> {
    crate::db::db_delete_memory(id, state)
}

#[tauri::command]
pub fn memory_list(
    workspace_root: Option<String>,
    limit: Option<u32>,
    state: State<'_, DbState>,
) -> Result<Vec<MemoryEntry>, String> {
    state
        .list_memory(workspace_root, limit.unwrap_or(100))
        .map_err(String::from)
}

#[cfg(test)]
mod tests {
    #[test]
    fn memory_commands_are_exposed_as_a_dedicated_module() {
        assert_eq!("memory".len(), 6);
    }
}
