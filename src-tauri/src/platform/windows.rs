//! The Windows adapter runs the same Rust session as macOS in-process.
//! The trusted local helper speaks JSONL on anonymous pipes. Only display
//! events and the sanitized model library may cross the webview boundary.
use super::*;
use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::{
    fs::{File, OpenOptions},
    path::PathBuf,
    process::Stdio,
    sync::OnceLock,
};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};
use terra_backend::{bridge::Native, Bridge};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};

pub struct Win;
struct Host {
    app: AppHandle,
    bridge: Bridge,
    menu: Menu<tauri::Wry>,
}
static HOST: OnceLock<Host> = OnceLock::new();
fn root() -> Result<PathBuf> {
    Ok(
        PathBuf::from(std::env::var_os("LOCALAPPDATA").context("无法访问本机用户数据目录")?)
            .join("Terra"),
    )
}

pub fn single_instance() -> Result<File> {
    let dir = root()?;
    std::fs::create_dir_all(&dir)?;
    let f = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("instance.lock"))?;
    f.try_lock().context("Terra 正在运行，请从系统托盘打开。")?;
    Ok(f)
}
pub fn alert(message: &str) {
    let msg: Vec<u16> = message.encode_utf16().chain([0]).collect();
    let title: Vec<u16> = "Terra".encode_utf16().chain([0]).collect();
    // SAFETY: both UTF-16 strings are NUL-terminated and live until the dialog returns.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            msg.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONWARNING,
        );
    }
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, name: &str| MenuItem::with_id(app, id, name, true, None::<&str>);
    Menu::with_items(
        app,
        &[
            &item("toggle", "开始 / 暂停聆听   Ctrl+Alt+空格")?,
            &item("reveal", "显示控制面板")?,
            &item("replies", "查看回复")?,
            &item("reset", "清空记忆")?,
            &PredefinedMenuItem::separator(app)?,
            &item("models", "模型设置…")?,
            &item("updates", "软件更新…")?,
            &item("permissions", "权限设置…")?,
            &item("replay", "回放日志")?,
            &item("recordings", "打开回放文件夹")?,
            &item("logs", "打开日志文件夹")?,
            &PredefinedMenuItem::separator(app)?,
            &item("quit", "退出 Terra")?,
        ],
    )
}

fn overlay(app: &AppHandle, menu: &Menu<tauri::Wry>) -> Result<()> {
    let window = WebviewWindowBuilder::new(app, "panel", WebviewUrl::App("panel.html".into()))
        .title("Terra")
        .inner_size(148., 102.)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .shadow(false)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .visible(false)
        .resizable(false)
        .on_navigation(|url| {
            matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
        })
        .build()?;
    if let Some(m) = window.primary_monitor()? {
        let work = m.work_area();
        window.set_position(PhysicalPosition::new(
            work.position.x + (work.size.width as i32 - window.outer_size()?.width as i32) / 2,
            work.position.y + 6,
        ))?;
    }
    let w = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            Win::action("stop");
            let _ = w.hide();
        }
    });
    TrayIconBuilder::new()
        .icon(app.default_window_icon().context("缺少应用图标")?.clone())
        .tooltip("Terra · Ctrl+Alt+空格")
        .menu(menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|_, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                Win::action("reveal");
            }
        })
        .build(app)?;
    window.show()?;
    Ok(())
}

#[tauri::command]
pub async fn panel(
    window: WebviewWindow,
    action: String,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), String> {
    if window.label() != "panel" {
        return Err("不支持此操作".into());
    }
    let host = HOST.get().ok_or("Terra 正在启动")?;
    match action.as_str() {
        "menu" => window.popup_menu(&host.menu).map_err(|e| e.to_string())?,
        "hide" => {
            Win::action("stop");
            let _ = window.hide();
        }
        "toggle" | "models" => Win::action(&action),
        "size" => {
            let width = width.unwrap_or(148).clamp(98, 420);
            let height = height.unwrap_or(102).clamp(80, 470);
            if let (Ok(pos), Ok(size), Ok(scale), Ok(Some(m))) = (
                window.outer_position(),
                window.outer_size(),
                window.scale_factor(),
                window.current_monitor(),
            ) {
                let work = m.work_area();
                let (w, h) = (
                    (width as f64 * scale).round() as i32,
                    (height as f64 * scale).round() as i32,
                );
                let x = (pos.x + (size.width as i32 - w) / 2).clamp(
                    work.position.x,
                    work.position.x + (work.size.width as i32 - w).max(0),
                );
                let y = pos.y.clamp(
                    work.position.y,
                    work.position.y + (work.size.height as i32 - h).max(0),
                );
                let _ = window.set_size(LogicalSize::new(width, height));
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
        }
        _ => return Err("不支持此操作".into()),
    }
    Ok(())
}

fn show_models(app: &AppHandle, msg: &Value) {
    if let Some(w) = app
        .get_webview_window("models")
        .filter(|w| w.is_visible().unwrap_or(false))
    {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = crate::present(
        app,
        &json!({"event":"models","payload":{"reload":true,"message":msg["message"]}}),
    );
}

async fn run(
    app: AppHandle,
    bridge: Bridge,
    mut requests: mpsc::UnboundedReceiver<Value>,
) -> Result<()> {
    let runtime = terra_backend::bundle_contents()
        .context("找不到安装位置")?
        .join("runtime");
    let panel = app.get_webview_window("panel").context("未找到浮窗")?;
    let panel_handle = panel.hwnd()?.0 as usize;
    let mut child = Command::new(runtime.join("python.exe"))
        .args(["-I", "-X", "utf8", "-B", "-u", "native.py"])
        .env("TERRA_PANEL_HANDLE", panel_handle.to_string())
        .current_dir(&runtime)
        .creation_flags(0x08000000)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Windows 本机服务启动失败，请检查安装文件。")?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let (events, rx) = mpsc::channel(128);
    let session = tokio::spawn(terra_backend::desktop::run(bridge.clone(), rx, root()?));
    let writer_app = app.clone();
    let mut writer = tokio::spawn(async move {
        while let Some(msg) = requests.recv().await {
            match msg["op"].as_str().unwrap_or("") {
                "status" => {
                    let _ = crate::present(&writer_app, &json!({"event":"panel","payload":msg}));
                }

                _ => {
                    let mut line = serde_json::to_vec(&msg)?;
                    line.push(b'\n');
                    input.write_all(&line).await?;
                    if msg["op"] == "exit" {
                        break;
                    }
                }
            }
        }
        Ok::<(), anyhow::Error>(())
    });
    loop {
        let line = tokio::select! {
            result=&mut writer=>{result??;break;}
            line=lines.next_line()=>line?,
        };
        let Some(line) = line else {
            let _ = events.send(Native::Closed).await;
            let _ = session.await;
            anyhow::bail!("Windows 本机服务已断开，请检查安装目录中的运行环境。");
        };
        let message: Value = serde_json::from_str(&line)?;
        match message["event"].as_str() {
            Some("pcm") => {
                let data = STANDARD.decode(message["data"].as_str().unwrap_or(""))?;
                events.send(Native::Audio(data)).await?;
            }
            Some("access") => {
                let _ = crate::present(
                    &app,
                    &json!({"event":"permissions","payload":message["payload"]}),
                );
            }
            Some("hidePermissions") => {
                let _ = crate::present(&app, &message);
            }
            Some("showModels") => show_models(&app, &message),
            Some("fault") => alert("Windows 本机服务无法执行该操作，请检查权限或重新启动。"),
            Some("toggle") if crate::downloads::pending(&app) => crate::downloads::reveal(&app),
            Some("toggle") => {
                Win::action("reveal");
                events.send(Native::Event(message)).await?;
            }
            Some(_) => events.send(Native::Event(message)).await?,
            None => bridge.reply(message),
        }
    }
    session.await??;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(4), child.wait()).await;
    Ok(())
}

impl DesktopPlatform for Win {
    fn start(app: &AppHandle) -> Result<(), String> {
        let (bridge, requests) = Bridge::local();
        let menu = menu(app).map_err(|e| e.to_string())?;
        HOST.set(Host {
            app: app.clone(),
            bridge: bridge.clone(),
            menu: menu.clone(),
        })
        .map_err(|_| "已启动")?;
        if let Err(e) = overlay(app, &menu) {
            alert(&format!("无法创建控制面板：{e}"));
            return Err(e.to_string());
        }
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let result = run(handle.clone(), bridge, requests).await;
            if let Err(error) = &result {
                alert(&error.to_string());
            }
            handle.exit(i32::from(result.is_err()));
        });
        Ok(())
    }
    fn style(_: &WebviewWindow) -> tauri::Result<()> {
        Ok(())
    }
    fn action(name: &str) {
        let Some(host) = HOST.get() else { return };
        match name {
            "modelsUnavailable" => host.bridge.send(json!({"op":"action","name":"stop"})),
            "updateAvailable" | "updateCurrent" => {
                if let Some(tauri::menu::MenuItemKind::MenuItem(item)) = host.menu.get("updates") {
                    let _ = item.set_text(if name == "updateAvailable" {
                        "软件更新 · 有新版本…"
                    } else {
                        "软件更新…"
                    });
                }
            }
            "logs" | "recordings" => {
                if let Ok(mut path) = root() {
                    if name == "recordings" {
                        path.push("recordings");
                    }
                    let _ = std::fs::create_dir_all(&path);
                    let _ = std::process::Command::new(
                        PathBuf::from(std::env::var_os("WINDIR").unwrap_or_default())
                            .join("explorer.exe"),
                    )
                    .arg(path)
                    .spawn();
                }
            }
            "reset" => {
                host.app
                    .state::<crate::Presentation>()
                    .0
                    .lock()
                    .unwrap()
                    .remove("panel");
                let _ = host.app.emit_to("panel", "reset", ());
                host.bridge.send(json!({"op":"action","name":name}));
            }
            "reopen" | "reveal" | "replies" => {
                if name == "replies" {
                    let _ = host.app.emit_to("panel", "replies", ());
                }
                if let Some(w) = host.app.get_webview_window("panel") {
                    let _ = w.show();
                }
            }
            "refresh"
            | "Privacy_Microphone"
            | "Privacy_ScreenCapture"
            | "Privacy_Accessibility" => {
                if host
                    .app
                    .get_webview_window("permissions")
                    .is_some_and(|w| w.is_visible().unwrap_or(false))
                {
                    host.bridge.send(json!({"op":"configure","name":name}));
                }
            }
            "modelsClosed" | "models" | "permissions" | "stop" | "toggle" | "replay" | "quit" => {
                host.bridge.send(json!({"op":"action","name":name}))
            }
            _ => {}
        }
    }
    fn settings(request: Value) -> Result<Value, String> {
        let host = HOST.get().ok_or("设置尚未就绪")?;
        let mut response =
            tauri::async_runtime::block_on(host.bridge.ask("settings", json!({"request":request})))
                .map_err(|e| e.to_string())?;
        Ok(response["library"].take())
    }
}
