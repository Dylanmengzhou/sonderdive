// Online bundles prepare the complete model set before starting the native
// session. Closing this window is safe even if no permissions are granted.
#[path = "../../../shared/model_paths.rs"]
mod model_paths;
mod store;

use super::*;
use serde_json::json;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::watch;

struct Bootstrap {
    store: Arc<store::Store>,
    pending: AtomicBool,
    started: AtomicBool,
    repairs: Mutex<Vec<(String, u64)>>,
    cancel: Mutex<Option<watch::Sender<()>>>,
}

pub fn pending(app: &AppHandle) -> bool {
    app.try_state::<Bootstrap>()
        .is_some_and(|s| s.pending.load(Ordering::Acquire))
}

fn update(app: &AppHandle, phase: &str, message: &str, bytes: u64, show: bool) {
    let state = app.state::<Bootstrap>();
    let total = state.store.total();
    let paused = state.started.load(Ordering::Acquire);
    let repairs = state.repairs.lock().unwrap().clone();
    let _ = present(
        app,
        &json!({"event":"downloads","payload":{
            "paused":paused, "repairs":repairs, "phase":phase, "message":message, "bytes":bytes, "total":total, "show":show
        }}),
    );
}

pub fn bootstrap(app: &AppHandle) -> anyhow::Result<bool> {
    let exe = std::env::current_exe()?;
    #[cfg(windows)]
    let contents = exe
        .parent()
        .ok_or_else(|| anyhow::anyhow!("无法定位安装目录"))?;
    #[cfg(unix)]
    let Some(contents) = exe
        .parent()
        .and_then(|p| p.parent())
        .filter(|p| p.ends_with("Contents"))
    else {
        return Ok(false);
    };
    let Some(root) = model_paths::downloaded_root(contents)? else {
        return Ok(false);
    };
    let store = Arc::new(store::Store::new(root));
    app.manage(Bootstrap {
        store: store.clone(),
        pending: AtomicBool::new(true),
        started: AtomicBool::new(false),
        repairs: Mutex::new(Vec::new()),
        cancel: Mutex::new(None),
    });
    // Never block the UI thread on a cold SHA-256 pass.
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = store.check_local();
        let target = handle.clone();
        let _ = handle.run_on_main_thread(move || match result {
            Ok(stamp) => activate(&target, stamp),
            Err(label) => prompt(&target, &label),
        });
    });
    Ok(true)
}

pub fn quit(app: &AppHandle) {
    let state = app.state::<Bootstrap>();
    if let Some(tx) = state.cancel.lock().unwrap().as_ref() {
        let _ = tx.send(());
    }
    if state.started.load(Ordering::Acquire) {
        Native::action("quit");
    } else {
        app.exit(0);
    }
}

fn prompt(app: &AppHandle, label: &str) {
    let state = app.state::<Bootstrap>();
    let repairing = state.started.load(Ordering::Acquire);
    state.pending.store(true, Ordering::Release);
    if repairing {
        Native::action("modelsUnavailable");
    }
    if app.get_webview_window("downloads").is_none() {
        if let Err(err) = create_window(app, "downloads", "Terra 下载模型", 520., 364.) {
            eprintln!("无法显示模型下载窗口: {err}");
            quit(app);
            return;
        }
    }
    let bytes = state.store.bytes();
    if repairing || state.store.previously_installed() || bytes == state.store.total() {
        *state.repairs.lock().unwrap() = state.store.repairs(label);
    }
    update(app, "idle", "", bytes, true);
}

fn activate(app: &AppHandle, stamp: String) {
    let state = app.state::<Bootstrap>();
    if let Some(w) = app.get_webview_window("downloads") {
        let _ = w.destroy();
        app.state::<Presentation>()
            .0
            .lock()
            .unwrap()
            .remove("downloads");
    }
    state.pending.store(false, Ordering::Release);
    if state.started.swap(true, Ordering::AcqRel) {
        // Keep the session and existing native callbacks. Never resume listening automatically.
        Native::action("modelsRestored");
    } else if Native::start(app).is_err() {
        app.exit(1);
        return;
    }
    let store = state.store.clone();
    let handle = app.clone();
    // Exactly one monitor per verified set. It retires before repair can start.
    std::thread::spawn(move || {
        let mut verified = stamp;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            if store.stamp().as_ref() == Some(&verified) {
                continue;
            }
            match store.check_local() {
                Ok(next) => verified = next,
                Err(label) => {
                    let target = handle.clone();
                    let _ = handle.run_on_main_thread(move || prompt(&target, &label));
                    break;
                }
            }
        }
    });
}

pub fn reveal(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("downloads") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[tauri::command]
pub fn download(window: WebviewWindow, action: String) -> Result<(), String> {
    let app = window.app_handle().clone();
    if window.label() != "downloads" || !pending(&app) || !window.is_visible().unwrap_or(false) {
        return Err("请先打开下载窗口".into());
    }
    let state = app.state::<Bootstrap>();
    let mut cancel = state.cancel.lock().unwrap();
    if action == "pause" {
        if let Some(tx) = cancel.as_ref() {
            let _ = tx.send(());
        }
        return Ok(());
    }
    if action != "start" || cancel.is_some() {
        return Err("请等待当前下载完成".into());
    }
    let (tx, mut rx) = watch::channel(());
    *cancel = Some(tx);
    let store = state.store.clone();
    drop(cancel);
    update(&app, "running", "正在检查本机模型", store.bytes(), false);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = tauri::async_runtime::block_on(async {
            tokio::select! {
                biased;
                _ = rx.changed() => None,
                result=store.prepare(|status,n|update(&handle,"running",status,n,false))=>Some(result),
            }
        });
        let _ = app.run_on_main_thread(move || {
            let state = handle.state::<Bootstrap>();
            state.cancel.lock().unwrap().take();
            match result {
                Some(Ok(stamp)) => activate(&handle, stamp),
                None => update(&handle, "paused", "", store.bytes(), false),
                Some(Err(e)) => update(&handle, "failed", &format!("{e:#}"), store.bytes(), false),
            }
        });
    });
    Ok(())
}
