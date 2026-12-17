//! Porting boundary. Keep hardware and credential operations disabled until
//! native capture, input, recording, overlays and credential storage are wired.
use super::*;
pub struct Pending;
const PENDING: &str = "此版本尚未接入本机的录音、录屏和系统控制服务。";
impl DesktopPlatform for Pending {
    fn start(app: &AppHandle) -> Result<(), String> {
        crate::present(app,&serde_json::json!({"event":"models","payload":{"message":PENDING,"reload":true,"unsupported":true}}))
            .map_err(|e|e.to_string())
    }
    fn style(_: &WebviewWindow) -> tauri::Result<()> {
        Ok(())
    }
    fn action(_: &str) {}
    fn settings(_: Value) -> Result<Value, String> {
        Err(PENDING.into())
    }
}
