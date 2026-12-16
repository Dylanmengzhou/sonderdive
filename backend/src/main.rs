use anyhow::{Context, Result, ensure};
use std::{
    os::fd::{FromRawFd, RawFd},
    os::unix::net::UnixStream,
    path::Path,
    time::Duration,
};
use terra_backend::{Bridge, bundle_contents, desktop, planner, speech};

/// Finder's Swift process gives the helper two owned, connected sockets. Adopt
/// them before starting the runtime so the descriptors cannot be Tokio's own.
fn inherited_socket(fd: RawFd) -> Result<UnixStream> {
    // SAFETY: only called in the bundled child with distinct descriptors from
    // posix_spawn. Restore close-on-exec before spawning model subprocesses.
    ensure!(
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0,
        "启动通道不可用"
    );
    let stream = unsafe { UnixStream::from_raw_fd(fd) };
    stream.peer_addr()?;
    stream.set_nonblocking(true)?;
    Ok(stream)
}
fn main() -> Result<()> {
    // Set once, before Tokio workers and child processes inherit the mask.
    unsafe {
        libc::umask(0o077);
    }
    let attached = if bundle_contents().is_some() {
        Some((inherited_socket(3)?, inherited_socket(4)?))
    } else {
        let root = std::env::current_exe()?
            .ancestors()
            .nth(4)
            .context("无法定位 Terra")?
            .to_owned();
        if root.join("mac/main.swift").exists() {
            std::env::set_current_dir(root)?;
        }
        None
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        if let Some((control, audio)) = attached {
            let (bridge, native, writer) = Bridge::attach(
                tokio::net::UnixStream::from_std(control)?,
                tokio::net::UnixStream::from_std(audio)?,
            );
            let root = std::env::home_dir()
                .context("无法定位用户目录")?
                .join("Library/Application Support/Terra");
            let result = async {
                let key = planner::read_key()?;
                desktop::run(bridge.clone(), native, key, speech::read_volc_key(), root).await
            }
            .await;
            if let Err(err) = &result {
                bridge.send(serde_json::json!({"op":"launchError","message":err.to_string()}));
            }
            drop(bridge);
            let _ = tokio::time::timeout(Duration::from_secs(3), writer).await;
            return result;
        }
        let key = planner::read_key()?;
        let volc = speech::read_volc_key();
        let (bridge, native, child) =
            Bridge::spawn(Path::new("mac/bin/terra"), false).context("请先构建 Swift 面板")?;
        let result = desktop::run(
            bridge,
            native,
            key,
            volc,
            std::env::current_dir()?.join(".debug"),
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(3), child).await;
        result
    })
}
