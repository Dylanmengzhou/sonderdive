use anyhow::{Context, Result};
use std::{path::Path, time::Duration};
use terra_backend::{Bridge, desktop, planner, speech};

fn main() -> Result<()> {
    // Set once, before Tokio workers and child processes inherit the mask.
    unsafe {
        libc::umask(0o077);
    }
    let root = std::env::current_exe()?
        .ancestors()
        .nth(4)
        .context("无法定位 Terra")?
        .to_owned();
    if root.join("mac/main.swift").exists() {
        std::env::set_current_dir(root)?;
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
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
