// Public Releases only. The WebView cannot supply a URL or run an installer.
use super::{DesktopPlatform, Native};
use reqwest::{Client, StatusCode};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const FEED: &str = "https://api.github.com/repos/Dylanmengzhou/sonderdive/releases?per_page=30";
const SITE: &str = "https://github.com/Dylanmengzhou/sonderdive/releases/download";
const PERIOD: Duration = Duration::from_secs(6 * 3600);
const MAC: &str = "online-macOS-arm64.dmg";
const WIN: &str = "online-Windows-x64-Setup.exe";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
}

#[derive(Clone, Serialize)]
struct Status {
    current: String,
    platform: &'static str,
    automatic: bool,
    checking: bool,
    checked: Option<u64>,
    available: Option<String>,
    message: String,
    #[serde(skip)]
    url: Option<String>,
}

struct Updates {
    disabled_file: Option<PathBuf>,
    status: Mutex<Status>,
}

fn latest(releases: &[Release], suffix: &str) -> Option<(Version, String)> {
    releases
        .iter()
        .filter(|r| !r.draft && !r.prerelease)
        .filter_map(|r| {
            let tag = &r.tag_name;
            let version = Version::parse(tag.strip_prefix('v').unwrap_or(tag)).ok()?;
            if !version.pre.is_empty() || !version.build.is_empty() {
                return None;
            }
            let name = format!("Terra-{version}-{suffix}");
            r.assets
                .iter()
                .any(|a| a.name == name && a.state == "uploaded" && a.size > 0)
                .then(|| (version, format!("{SITE}/{tag}/{name}")))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
}

async fn fetch() -> Result<Vec<Release>, &'static str> {
    let offline = "无法连接 GitHub，请检查网络后重试";
    let client = Client::builder()
        .user_agent(concat!("Terra/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| offline)?;
    let mut response = client.get(FEED).send().await.map_err(|_| offline)?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => return Err("暂时无法访问公开仓库，请稍后重试"),
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            return Err("GitHub 暂时限制了请求，请稍后再试")
        }
        _ => return Err("GitHub 暂时不可用，请稍后重试"),
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| offline)? {
        if data.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("版本列表过大，请稍后重试");
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| "无法读取版本列表，请稍后重试")
}

fn publish(app: &AppHandle) {
    let state = app.state::<Updates>();
    let status = state.status.lock().unwrap().clone();
    let _ = app.emit_to("updates", "update-status", &status);
    if !status.checking {
        let name = if status.available.is_some() {
            "updateAvailable"
        } else {
            "updateCurrent"
        };
        let _ = app.run_on_main_thread(move || Native::action(name));
    }
}

async fn check(app: &AppHandle, manual: bool) {
    let updates = app.state::<Updates>();
    {
        let mut status = updates.status.lock().unwrap();
        if status.checking || (!manual && !status.automatic) {
            return;
        }
        status.checking = true;
    }
    publish(app);
    let result = fetch().await;
    {
        let mut status = updates.status.lock().unwrap();
        status.checking = false;
        status.checked = Some(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        );
        status.available = None;
        status.url = None;
        let suffix = if cfg!(windows) { WIN } else { MAC };
        status.message = match result {
            Err(message) => message,
            Ok(list) if list.is_empty() => "仓库尚未发布任何版本",
            Ok(list) => match latest(&list, suffix) {
                None => "暂时没有适用于此电脑的正式安装包",
                Some((version, url)) if version > app.package_info().version => {
                    status.available = Some(version.to_string());
                    status.url = Some(url);
                    if cfg!(target_os = "macos") {
                        "退出 Terra，打开磁盘映像，将 Terra 拖入「应用程序」并替换旧版"
                    } else {
                        "下载后退出 Terra，覆盖安装即可保留模型和设置"
                    }
                }
                _ => "当前已是最新版本",
            },
        }
        .into();
    }
    publish(app);
}

pub fn start(app: &AppHandle) {
    let disabled_file = app
        .path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("disable-update-checks"));
    let automatic = !disabled_file.as_ref().is_some_and(|file| file.exists());
    app.manage(Updates {
        disabled_file,
        status: Mutex::new(Status {
            current: app.package_info().version.to_string(),
            platform: if cfg!(windows) {
                "Windows x64"
            } else {
                "macOS · Apple 芯片"
            },
            automatic,
            checking: false,
            checked: None,
            available: None,
            message: "尚未检查更新".into(),
            url: None,
        }),
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            check(&app, false).await;
            tokio::time::sleep(PERIOD).await;
        }
    });
}

#[tauri::command]
pub async fn update_action(window: WebviewWindow, action: String) -> Result<(), String> {
    if window.label() != "updates" || !window.is_visible().unwrap_or(false) {
        return Err("请先打开软件更新".into());
    }
    let app = window.app_handle();
    let updates = app.state::<Updates>();
    match action.as_str() {
        "check" => check(app, true).await,
        "status" => publish(app),
        "enable" | "disable" => {
            let file = updates.disabled_file.as_ref().ok_or("无法定位设置目录")?;
            let enable = action == "enable";
            {
                let mut status = updates.status.lock().unwrap();
                if enable {
                    if let Err(e) = std::fs::remove_file(file) {
                        if e.kind() != std::io::ErrorKind::NotFound {
                            return Err("无法保存设置".into());
                        }
                    }
                } else {
                    std::fs::create_dir_all(file.parent().unwrap())
                        .and_then(|_| std::fs::write(file, b""))
                        .map_err(|_| "无法保存设置")?;
                }
                status.automatic = enable;
            }
            publish(app);
            if enable {
                check(app, false).await;
            }
        }
        "download" => {
            let url = updates
                .status
                .lock()
                .unwrap()
                .url
                .clone()
                .ok_or("请先检查更新")?;
            if !open_browser(&url) {
                return Err("无法打开默认浏览器".into());
            }
        }
        _ => return Err("未知更新操作".into()),
    }
    Ok(())
}

#[cfg(windows)]
fn open_browser(url: &str) -> bool {
    use std::ptr::null;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
    // The URL is generated exclusively from the fixed origin, version and platform.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    result as isize > 32
}

#[cfg(not(windows))]
fn open_browser(url: &str) -> bool {
    std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn release(tag: &str, suffix: &str) -> Release {
        Release {
            tag_name: tag.into(),
            draft: false,
            prerelease: false,
            assets: vec![Asset {
                name: format!("Terra-{}-{suffix}", tag.trim_start_matches('v')),
                size: 42,
                state: "uploaded".into(),
            }],
        }
    }

    #[test]
    fn only_finished_stable_platform_assets() {
        let mut list = vec![
            release("v2.0.10", WIN),
            release("2.0.9", WIN),
            release("v2.0.3", "online-macOS-arm64.dmg"),
            release("v2.0.4", "online-macOS-arm64.pkg"),
        ];
        let mut draft = release("v3.0.0", MAC);
        draft.draft = true;
        let mut pre = release("v4.0.0", WIN);
        pre.prerelease = true;
        let mut empty = release("5.0.0", MAC);
        empty.assets[0].size = 0;
        list.extend([
            draft,
            pre,
            empty,
            release("v7.0.1-beta", WIN),
            release("6.0.0/../../bad", MAC),
        ]);
        let (version, url) = latest(&list, WIN).unwrap();
        assert_eq!(version, Version::new(2, 0, 10));
        assert_eq!(url, format!("{SITE}/v2.0.10/Terra-2.0.10-{WIN}"));
        assert_eq!(latest(&list, MAC).unwrap().0, Version::new(2, 0, 3));
        assert!(latest(&list[..2], MAC).is_none());
        assert!(latest(&[], WIN).is_none());
    }
}
