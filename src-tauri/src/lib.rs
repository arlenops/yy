mod menu;
mod yycode;

use std::sync::Arc;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("yycode-desktop"));
            let state = Arc::new(yycode::YycodeState::new(data_dir));
            app.manage(state);

            if let Ok(m) = menu::build_menu(app.handle()) {
                let _ = app.set_menu(m);
            }
            app.on_menu_event(|app_handle, event| {
                menu::handle_menu_event(app_handle, event);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            yycode::yycode_auth_status,
            yycode::yycode_pair_login,
            yycode::yycode_refresh_balance,
            yycode::yycode_fetch_models,
            yycode::yycode_logout,
            yycode::yycode_chat_stream,
            yycode::yycode_chat_cancel,
            yycode::yycode_generate_image,
            yycode::yycode_save_image,
        ])
        .run(tauri::generate_context!())
        .expect("error while running YYcode desktop");
}
