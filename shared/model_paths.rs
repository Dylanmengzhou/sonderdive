// The Tauri bootstrap and the attached worker must agree on the model layout.
// Only the online app carries this marker. Never write into a signed bundle.
use std::{
    io,
    path::{Path, PathBuf},
};

#[cfg(not(windows))]
pub fn downloaded_root(contents: &Path) -> io::Result<Option<PathBuf>> {
    if !contents.join("Resources/TerraOnline").try_exists()? {
        return Ok(None);
    }
    let home = std::env::home_dir().ok_or_else(|| io::Error::other("无法定位用户目录"))?;
    Ok(Some(
        home.join("Library/Application Support/Terra/models/v1"),
    ))
}

#[cfg(windows)]
pub fn data_root() -> io::Result<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("Terra"))
        .ok_or_else(|| io::Error::other("无法定位本机应用数据目录"))
}

#[cfg(windows)]
pub fn downloaded_root(_: &Path) -> io::Result<Option<PathBuf>> {
    Ok(Some(data_root()?.join("models/v1")))
}
