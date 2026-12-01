mod browser;
mod computer;
mod db;
mod filesystem;
mod git;
mod local_runtime;
mod mcp;
mod memory;
mod model;
mod security;
mod system;
mod terminal;
mod vision;
mod voice;
mod workspace;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            app.manage(db::DbState::open_default(app.handle())?);
            app.manage(workspace::initial_state(app.handle()));
            app.manage(terminal::TerminalManager::default());
            app.manage(model::ModelState::default());
            app.manage(local_runtime::LocalRuntimeManager::default());
            app.manage(computer::ComputerController::default());
            app.manage(browser::BrowserManager::default());
            app.manage(voice::VoiceEngine::default());
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                // MCP HTTP requests are stateless; no persistent MCP process remains to stop.
                window
                    .state::<local_runtime::LocalRuntimeManager>()
                    .shutdown();
                window.state::<computer::ComputerController>().stop();
                window.state::<browser::BrowserManager>().shutdown();
                window.state::<voice::VoiceEngine>().stop();
            }
        })
        .invoke_handler(tauri::generate_handler![
            system::platform_info,
            db::db_create_session,
            db::db_list_sessions,
            db::db_get_session,
            db::db_save_message,
            db::db_save_task,
            db::db_update_plan_steps,
            db::db_append_audit,
            db::db_query_audit,
            db::db_get_setting,
            db::db_set_setting,
            db::db_save_provider_profile,
            db::db_list_provider_profiles,
            db::db_set_provider_api_key,
            db::db_has_provider_api_key,
            db::db_save_memory,
            db::db_search_memory,
            db::db_delete_memory,
            memory::memory_store,
            memory::memory_search,
            memory::memory_delete,
            memory::memory_list,
            mcp::mcp_list_tools,
            mcp::mcp_call_tool,
            workspace::workspace_status,
            workspace::open_workspace,
            workspace::refresh_workspace,
            workspace::list_directory,
            workspace::read_workspace_file,
            workspace::write_workspace_file,
            workspace::file_stat,
            workspace::rename_workspace_path,
            workspace::delete_workspace_path,
            workspace::search_workspace_files,
            git::git_status,
            git::git_diff,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            git::git_branches,
            git::git_checkout,
            git::git_create_branch,
            git::git_log,
            git::git_push,
            git::git_pull,
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_interrupt,
            terminal::terminal_kill,
            terminal::terminal_close,
            terminal::terminal_status,
            terminal::terminal_exec,
            filesystem::filesystem_tool,
            local_runtime::local_runtime_hardware_profile,
            local_runtime::local_runtime_discovery,
            local_runtime::local_runtime_inspect_model,
            local_runtime::local_runtime_status,
            local_runtime::local_runtime_start,
            local_runtime::local_runtime_stop,
            local_runtime::local_runtime_restart,
            local_runtime::local_runtime_test_capabilities,
            model::model_set_api_key,
            model::model_list_models,
            model::model_health_check,
            model::model_probe_capabilities,
            model::model_chat,
            model::model_stream_chat,
            model::model_cancel,
            computer::computer_status,
            computer::computer_enable,
            computer::computer_disable,
            computer::computer_stop,
            computer::computer_execute,
            computer::computer_audit_log,
            browser::browser_status,
            browser::browser_navigate,
            browser::browser_dom_text,
            browser::browser_screenshot,
            voice::voice_status,
            voice::voice_devices,
            voice::voice_microphone_self_test,
            voice::voice_runtime_status,
            voice::voice_hardware_recommendation,
            voice::voice_runtime_load,
            voice::voice_runtime_unload,
            voice::voice_enable,
            voice::voice_disable,
            voice::voice_start_listening,
            voice::voice_stop_and_transcribe,
            voice::voice_capture_integrity_test,
            voice::voice_speak,
            voice::voice_interrupt,
            voice::voice_speak_stream_chunk,
            voice::voice_benchmark,
            vision::vision_status,
            vision::vision_ocr
        ])
        .run(tauri::generate_context!())
        .expect("failed to run GravityForge");
}
