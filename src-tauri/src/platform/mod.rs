//! OS services stay in-process. Only the settings DTO and permission state
//! reach the local webviews. Audio, frames, key reads and input are private.
use serde_json::Value;
use tauri::{AppHandle, WebviewWindow};

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::Mac as Native;
#[cfg(windows)]
pub(crate) mod windows;
#[cfg(windows)]
pub use windows::Win as Native;
#[cfg(not(any(windows, target_os = "macos")))]
mod unsupported;
#[cfg(not(any(windows, target_os = "macos")))]
pub use unsupported::Pending as Native;

pub trait DesktopPlatform {
    /// Called once on the event-loop thread.
    fn start(app: &AppHandle) -> Result<(), String>;
    fn style(window: &WebviewWindow) -> tauri::Result<()>;
    /// Called on the main thread for menu and permission requests.
    fn action(name: &str);
    /// Called on a blocking thread. Only return public model metadata.
    fn settings(request: Value) -> Result<Value, String>;
}
