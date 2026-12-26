use tauri::menu::{Menu, MenuEvent, MenuItemBuilder, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let about_item = MenuItemBuilder::with_id("yy_about", "关于 YYcode").build(app)?;
    let new_chat_item = MenuItemBuilder::with_id("yy_new_chat", "新聊天")
        .accelerator("CmdOrCtrl+N")
        .build(app)?;
    let settings_item = MenuItemBuilder::with_id("yy_settings", "设置…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;

    #[cfg(target_os = "macos")]
    let app_menu = Submenu::with_items(
        app,
        "YYcode",
        true,
        &[
            &about_item,
            &settings_item,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &new_chat_item,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    #[cfg(not(target_os = "macos"))]
    let file_menu = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &new_chat_item,
            &settings_item,
            &PredefinedMenuItem::separator(app)?,
            &about_item,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    {
        Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &window_menu])
    }
    #[cfg(not(target_os = "macos"))]
    {
        Menu::with_items(app, &[&file_menu, &edit_menu, &window_menu])
    }
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let target = app.get_webview_window("main");
    match event.id().as_ref() {
        "yy_new_chat" => {
            if let Some(w) = target {
                let _ = w.show();
                let _ = w.set_focus();
                let _ = w.emit("yycode-menu-new-chat", ());
            }
        }
        "yy_about" => {
            if let Some(w) = target {
                let _ = w.show();
                let _ = w.set_focus();
                let _ = w.emit("yycode-menu-about", ());
            }
        }
        "yy_settings" => {
            if let Some(w) = target {
                let _ = w.show();
                let _ = w.set_focus();
                let _ = w.emit("yycode-menu-settings", ());
            }
        }
        _ => {}
    }
}
