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
    cancel: Mutex<Option<watch::Sender<()>>>,
}

pub fn pending(app: &AppHandle) -> bool {
    app.try_state::<Bootstrap>()
        .is_some_and(|s| s.pending.load(Ordering::Acquire))
}

fn update(app: &AppHandle, phase: &str, message: &str, bytes: u64, show: bool) {
    let total = app.state::<Bootstrap>().store.total();
    let _ = present(
        app,
        &json!({"event":"downloads","payload":{
            "phase":phase, "message":message, "bytes":bytes, "total":total, "show":show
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
    if store.ready() {
        return Ok(false);
    }
    let bytes = store.bytes();
    app.manage(Bootstrap {
        store,
        pending: AtomicBool::new(true),
        cancel: Mutex::new(None),
    });
    create_window(app, "downloads", "Terra 下载模型", 520., 364.)?;
    update(app, "idle", "", bytes, true);
    Ok(true)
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
                Some(Ok(())) => {
                    state.pending.store(false, Ordering::Release);
                    let _ = window.destroy();
                    if Native::start(&handle).is_err() {
                        handle.exit(1);
                    }
                }
                None => update(&handle, "paused", "", store.bytes(), false),
                Some(Err(e)) => update(&handle, "failed", &format!("{e:#}"), store.bytes(), false),
            }
        });
    });
    Ok(())
}
