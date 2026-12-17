use super::*;
use std::{
    ffi::{c_char, c_void, CStr, CString},
    sync::OnceLock,
};

static APP: OnceLock<AppHandle> = OnceLock::new();
pub struct Mac;

extern "C" {
    fn terra_start(sink: extern "C" fn(*const c_char), root: *const c_char) -> i32;
    fn terra_style_window(window: *mut c_void);
    fn terra_action(name: *const c_char);
    fn terra_settings(input: *const c_char) -> *mut c_char;
    fn terra_free(data: *mut c_char);
}

extern "C" fn receive(data: *const c_char) {
    let Some(app) = APP.get() else { return };
    // Swift passes a borrowed, NUL-terminated JSON string on the main thread.
    let bytes = unsafe { CStr::from_ptr(data) }.to_bytes();
    if let Ok(message) = serde_json::from_slice::<Value>(bytes) {
        if let Err(error) = crate::present(app, &message) {
            eprintln!("无法显示 Terra 窗口: {error}");
        }
    }
}

impl DesktopPlatform for Mac {
    fn start(app: &AppHandle) -> Result<(), String> {
        APP.set(app.clone()).map_err(|_| "重复启动")?;
        let bundled = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent()?.parent().map(|p| p.join("Info.plist")))
            .is_some_and(|p| p.is_file());
        let root = CString::new(concat!(env!("CARGO_MANIFEST_DIR"), "/..")).unwrap();
        // Swift copies the path and stores the static callback until process exit.
        let rc = unsafe {
            terra_start(
                receive,
                if bundled {
                    std::ptr::null()
                } else {
                    root.as_ptr()
                },
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err("无法启动 Mac 原生层".into())
        }
    }
    fn style(window: &WebviewWindow) -> tauri::Result<()> {
        // The NSWindow is owned by Tauri and borrowed for this call only.
        unsafe { terra_style_window(window.ns_window()?) };
        Ok(())
    }
    fn action(name: &str) {
        if let Ok(s) = CString::new(name) {
            unsafe { terra_action(s.as_ptr()) }
        }
    }
    fn settings(request: Value) -> Result<Value, String> {
        let input = CString::new(request.to_string()).map_err(|_| "设置格式无效")?;
        let raw = unsafe { terra_settings(input.as_ptr()) };
        if raw.is_null() {
            return Err("无法读取本机设置".into());
        }
        // Swift allocates one buffer per response. Always free it, even on invalid JSON.
        let result = unsafe { serde_json::from_slice::<Value>(CStr::from_ptr(raw).to_bytes()) };
        unsafe { terra_free(raw) };
        let data = result.map_err(|_| "设置响应无效")?;
        if let Some(error) = data["error"].as_str() {
            return Err(error.into());
        }
        Ok(data)
    }
}
