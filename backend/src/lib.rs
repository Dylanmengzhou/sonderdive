pub mod bridge;
#[path = "../../shared/model_paths.rs"]
mod model_paths;
pub use bridge::Bridge;
pub type Trace = std::sync::Arc<dyn Fn(serde_json::Value) + Send + Sync>;

pub mod archive;
pub mod av;
pub mod computer;
pub mod desktop;
pub mod planner;
pub mod speech;
pub mod vision;

/// The installed helper lives at Terra.app/Contents/Helpers/terra-backend.
/// Development and test binaries continue to resolve the project-local assets.
#[cfg(unix)]
pub fn bundle_contents() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let helpers = exe.parent()?;
    let contents = helpers.parent()?;
    (helpers.file_name()? == "Helpers"
        && contents.file_name()? == "Contents"
        && contents.join("Info.plist").is_file())
    .then(|| contents.to_owned())
}

#[cfg(windows)]
pub fn bundle_contents() -> Option<std::path::PathBuf> {
    Some(std::env::current_exe().ok()?.parent()?.to_owned())
}
