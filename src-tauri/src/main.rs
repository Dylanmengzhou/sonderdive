#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(any(windows, target_os = "macos"))]
mod downloads;
mod platform;
mod updates;
use platform::{DesktopPlatform, Native};
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex};
#[cfg(not(windows))]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem as Item, Submenu};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

#[derive(Default)]
struct Presentation(Mutex<HashMap<String, Value>>);

fn present(app: &AppHandle, event: &Value) -> tauri::Result<()> {
    let label = match event["event"].as_str() {
        #[cfg(target_os = "macos")]
        Some("revealDownloads") => {
            downloads::reveal(app);
            return Ok(());
        }
        Some("quit") => {
            app.exit(0);
            return Ok(());
        }
        Some("hidePermissions") => {
            if let Some(w) = app.get_webview_window("permissions") {
                hide(&w)?;
            }
            return Ok(());
        }
        Some(label @ ("models" | "permissions" | "downloads" | "panel" | "updates")) => label,
        _ => return Ok(()),
    };
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    let payload = &event["payload"];
    // Window creation is asynchronous. Remember the latest presentation for
    // the first page load, without ever caching form data or keys here.
    app.state::<Presentation>()
        .0
        .lock()
        .unwrap()
        .insert(label.into(), payload.clone());

    if label == "models" || payload["show"] == true {
        #[cfg(target_os = "macos")]
        app.show()?;
        if window.is_minimized()? {
            window.unminimize()?;
        }
        window.show()?;
        window.set_focus()?;
    }
    window.emit_to(label, "present", payload)?;
    Ok(())
}

#[tauri::command]
fn current_presentation(
    window: WebviewWindow,
    state: tauri::State<'_, Presentation>,
) -> Option<Value> {
    state.0.lock().unwrap().get(window.label()).cloned()
}

fn hide(window: &WebviewWindow) -> tauri::Result<()> {
    if window.label() == "downloads" {
        #[cfg(any(windows, target_os = "macos"))]
        downloads::quit(window.app_handle());
        return Ok(());
    }
    window.hide()?;
    window
        .state::<Presentation>()
        .0
        .lock()
        .unwrap()
        .remove(window.label());
    window.emit_to(window.label(), "clear", ())?;
    match window.label() {
        "models" => Native::action("modelsClosed"),
        "permissions" => Native::action("permissionsClosed"),
        _ => {}
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    window.app_handle().exit(0);
    Ok(())
}

#[tauri::command]
fn dismiss(window: WebviewWindow) -> Result<(), String> {
    window
        .clone()
        .run_on_main_thread(move || {
            let _ = hide(&window);
        })
        .map_err(|_| "无法关闭窗口".into())
}

#[tauri::command]
fn permission(window: WebviewWindow, name: String) -> Result<(), String> {
    if window.label() != "permissions"
        || !matches!(
            name.as_str(),
            "refresh" | "Privacy_Microphone" | "Privacy_ScreenCapture" | "Privacy_Accessibility"
        )
    {
        return Err("无效的权限操作".into());
    }
    window
        .run_on_main_thread(move || Native::action(&name))
        .map_err(|_| "无法打开设置".into())
}

fn valid_settings(label: &str, request: &Value) -> bool {
    label == "models"
        && matches!(
            request["op"].as_str(),
            Some("load" | "save" | "remove" | "speech")
        )
        && request.to_string().len() <= 256 * 1024
}
#[tauri::command]
async fn settings(window: WebviewWindow, request: Value) -> Result<Value, String> {
    if !valid_settings(window.label(), &request) || !window.is_visible().unwrap_or(false) {
        return Err("请先打开模型设置".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        static WRITES: Mutex<()> = Mutex::new(());
        let _guard = WRITES.lock().map_err(|_| "设置服务不可用")?;
        Native::settings(request)
    })
    .await
    .map_err(|_| "保存设置失败")?
}

#[cfg(not(windows))]
fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let option =
        |id: &str, name: &str, key: Option<&str>| MenuItem::with_id(app, id, name, true, key);
    let main = Submenu::with_items(
        app,
        "Terra",
        true,
        &[
            &Item::about(app, Some("关于 Terra"), None)?,
            &Item::separator(app)?,
            &option("reveal", "显示控制面板", Some("CmdOrCtrl+0"))?,
            &option("models", "模型设置…", Some("CmdOrCtrl+,"))?,
            &option("updates", "软件更新…", None)?,
            &option("logs", "打开日志文件夹", None)?,
            &option("recordings", "打开回放文件夹", None)?,
            &Item::separator(app)?,
            &option("quit", "退出 Terra", Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &Item::undo(app, Some("撤销"))?,
            &Item::redo(app, Some("重做"))?,
            &Item::separator(app)?,
            &Item::cut(app, Some("剪切"))?,
            &Item::copy(app, Some("复制"))?,
            &Item::paste(app, Some("粘贴"))?,
            &Item::select_all(app, Some("全选"))?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "窗口",
        true,
        &[&Item::close_window(app, Some("关闭窗口"))?],
    )?;
    Menu::with_items(app, &[&main, &edit, &window])
}

fn create_window(
    app: &AppHandle,
    label: &str,
    title: &str,
    width: f64,
    height: f64,
) -> tauri::Result<()> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .visible(false)
        .focused(false)
        .center()
        .inner_size(width, height)
        .prevent_overflow()
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .accept_first_mouse(true)
        .disable_drag_drop_handler()
        .on_navigation(|url| {
            matches!(
                (url.scheme(), url.host_str()),
                ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
            )
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    #[cfg(windows)]
    let builder = builder.resizable(true).maximizable(true).minimizable(true);
    let window = builder.build()?;
    Native::style(&window)?;
    let target = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = target.emit_to(target.label(), "request-close", ());
        }
    });
    Ok(())
}

fn main() {
    #[cfg(windows)]
    let _lock = match platform::windows::single_instance() {
        Ok(lock) => lock,
        Err(e) => {
            platform::windows::alert(&e.to_string());
            return;
        }
    };
    let builder = tauri::Builder::default();
    #[cfg(not(windows))]
    let builder = builder.menu(menu);
    let app = builder
        .manage(Presentation::default())
        .invoke_handler(tauri::generate_handler![
            #[cfg(any(windows, target_os = "macos"))]
            downloads::download,
            #[cfg(windows)]
            platform::windows::panel,
            updates::update_action,
            current_presentation,
            settings,
            permission,
            dismiss
        ])
        .on_menu_event(|app, event| {
            let name = event.id().as_ref().to_owned();
            #[cfg(any(windows, target_os = "macos"))]
            if downloads::pending(app) {
                if name == "quit" {
                    downloads::quit(app);
                } else if name == "reveal" {
                    downloads::reveal(app);
                }
                return;
            }
            #[cfg(not(any(windows, target_os = "macos")))]
            if name == "quit" {
                app.exit(0);
                return;
            }
            if name == "updates" {
                let _ = present(
                    app,
                    &serde_json::json!({"event":"updates","payload":{"show":true}}),
                );
                return;
            }
            let _ = app.run_on_main_thread(move || Native::action(&name));
        })
        .setup(|app| {
            create_window(app.handle(), "updates", "Terra 软件更新", 438., 304.)?;
            updates::start(app.handle());
            create_window(app.handle(), "models", "Terra 模型设置", 800., 562.)?;
            create_window(app.handle(), "permissions", "Terra 权限设置", 784., 464.)?;
            #[cfg(any(windows, target_os = "macos"))]
            if downloads::bootstrap(app.handle())? {
                return Ok(());
            }
            if Native::start(app.handle()).is_err() {
                app.handle().exit(1)
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Terra 启动失败");
    app.run(|_app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } if downloads::pending(_app) => downloads::reveal(_app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => Native::action("reopen"),
        #[cfg(any(windows, target_os = "macos"))]
        RunEvent::ExitRequested {
            api, code: None, ..
        } => {
            api.prevent_exit();
            if downloads::pending(_app) {
                downloads::quit(_app);
            } else {
                Native::action("quit");
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_scope() {
        for op in ["load", "save", "remove", "speech"] {
            let value = serde_json::json!({"op":op});
            assert!(valid_settings("models", &value));
            assert!(!valid_settings("permissions", &value));
        }
        for op in [
            "modelProfile",
            "listen",
            "computer",
            "quit",
            "recordStart",
            "readKey",
        ] {
            assert!(!valid_settings("models", &serde_json::json!({"op":op})));
        }
    }
}
