// The manifest is compiled into the host. No webview supplies URLs, hashes,
// archive members, commands or filesystem paths.
use anyhow::{bail, ensure, Context, Result};
use reqwest::{header, Client, StatusCode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, UNIX_EPOCH},
};

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(unix)]
use std::{
    ffi::CString,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, OpenOptionsExt},
    },
    process::Command,
};

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    options
}

const MANIFEST: &str = include_str!("../models.json");

#[derive(Deserialize)]
struct Weight {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Deserialize)]
struct Asset {
    label: String,
    url: String,
    #[serde(flatten)]
    file: Weight,
    #[serde(default)]
    extract: Vec<Weight>,
}

fn directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    builder.mode(0o700);
    builder.recursive(true).create(path)?;
    ensure!(path.symlink_metadata()?.is_dir(), "模型目录不可用");
    Ok(())
}

fn length(path: &Path) -> Option<u64> {
    path.symlink_metadata()
        .ok()
        .filter(|m| m.is_file())
        .map(|m| m.len())
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(out, "{byte:02x}").unwrap();
    }
    out
}

fn valid(path: &Path, weight: &Weight) -> Result<bool> {
    if length(path) != Some(weight.bytes) {
        return Ok(false);
    }
    let mut input = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buf = vec![0; 1024 * 1024];
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    Ok(hex(&digest.finalize()) == weight.sha256)
}

impl Asset {
    fn targets(&self) -> &[Weight] {
        if self.extract.is_empty() {
            std::slice::from_ref(&self.file)
        } else {
            &self.extract
        }
    }
    fn partial(&self, root: &Path) -> PathBuf {
        root.join(format!("{}.part", self.file.path))
    }
    fn complete_size(&self, root: &Path) -> bool {
        self.targets()
            .iter()
            .all(|w| length(&root.join(&w.path)) == Some(w.bytes))
    }
    fn present(&self, root: &Path) -> u64 {
        if self.complete_size(root) {
            return self.file.bytes;
        }
        length(&self.partial(root))
            .filter(|n| *n <= self.file.bytes)
            .unwrap_or(0)
    }
    fn validated(&self, root: &Path) -> Result<bool> {
        for w in self.targets() {
            if !valid(&root.join(&w.path), w)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn install(&self, root: &Path) -> Result<()> {
        let part = self.partial(root);
        if !valid(&part, &self.file)? {
            fs::remove_file(&part)?;
            bail!("文件校验失败，重试将重新下载当前文件");
        }
        if self.extract.is_empty() {
            fs::rename(part, root.join(&self.file.path))?;
            return Ok(());
        }
        // Only extract the four expected data files from the pinned archive.
        // Keep the verified archive until every output has also been checked.
        let staging = root.join(".extract");
        directory(&staging)?;
        let prefix = self
            .file
            .path
            .strip_suffix(".tar.bz2")
            .context("语音模型格式错误")?;
        #[cfg(unix)]
        {
            let mut tar = Command::new("/usr/bin/tar");
            tar.env_clear()
                .args(["-xjf"])
                .arg(&part)
                .arg("-C")
                .arg(&staging)
                .args(["--strip-components", "1", "--no-same-owner"]);
            for w in &self.extract {
                let name = Path::new(&w.path).file_name().unwrap();
                let target = staging.join(name);
                if target.try_exists()? {
                    fs::remove_file(&target)?;
                }
                tar.arg(Path::new(prefix).join(name));
            }
            ensure!(
                tar.status()?.success(),
                "解压语音模型失败，请检查剩余磁盘空间"
            );
        }
        #[cfg(windows)]
        {
            // Never unpack arbitrary archive paths, links or extended attributes.
            let decoder = bzip2::read::BzDecoder::new(File::open(&part)?);
            let mut archive = tar::Archive::new(decoder);
            let mut found = std::collections::HashSet::new();
            for entry in archive.entries()? {
                let mut entry = entry?;
                let path = entry.path()?.into_owned();
                for w in &self.extract {
                    let name = Path::new(&w.path).file_name().unwrap();
                    if path != Path::new(prefix).join(name) {
                        continue;
                    }
                    ensure!(
                        entry.header().entry_type().is_file()
                            && found.insert(name)
                            && entry.size() == w.bytes,
                        "语音模型内容有误"
                    );
                    let target = staging.join(name);
                    if target.try_exists()? {
                        fs::remove_file(&target)?;
                    }
                    let mut output = private_file().create_new(true).write(true).open(target)?;
                    std::io::copy(&mut entry, &mut output)?;
                }
            }
            ensure!(found.len() == self.extract.len(), "语音模型文件不完整");
        }
        for w in &self.extract {
            let dest = root.join(&w.path);
            let source = staging.join(dest.file_name().unwrap());
            ensure!(valid(&source, w)?, "语音模型内容校验失败");
            directory(dest.parent().unwrap())?;
            fs::rename(source, dest)?;
        }
        fs::remove_file(part)?;
        let _ = fs::remove_dir(staging);
        Ok(())
    }
}

// Keep interrupted writes separate. A server that ignores Range must restart
// the file, never append a full 200 response to an existing prefix.
async fn transfer(
    client: &Client,
    asset: &Asset,
    root: &Path,
    progress: &mut impl FnMut(u64),
) -> Result<()> {
    let part = asset.partial(root);
    directory(part.parent().unwrap())?;
    let total = asset.file.bytes;
    let mut offset = length(&part).unwrap_or(0);
    if offset == total {
        return Ok(());
    }
    if offset > total {
        offset = 0;
    }
    let mut request = client
        .get(&asset.url)
        .header(header::ACCEPT_ENCODING, "identity");
    if offset > 0 {
        request = request.header(header::RANGE, format!("bytes={offset}-"));
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法连接下载站点，请检查网络"))?;
    match response.status() {
        StatusCode::OK => offset = 0,
        StatusCode::PARTIAL_CONTENT => {
            let expected = format!("bytes {offset}-{}/{total}", total - 1);
            ensure!(
                response
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|h| h.to_str().ok())
                    == Some(&expected),
                "下载站点返回了错误的文件范围"
            );
        }
        StatusCode::RANGE_NOT_SATISFIABLE if offset > 0 => {
            fs::remove_file(part)?;
            bail!("服务器不支持续传，正在重新连接");
        }
        status => bail!("下载站点返回 HTTP {}", status.as_u16()),
    }
    if let Some(n) = response.content_length() {
        ensure!(n == total - offset, "下载文件大小与清单不符");
    }
    let mut output = private_file()
        .write(true)
        .create(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(&part)?;
    ensure!(output.metadata()?.len() == offset, "临时文件已被更改");
    let mut last = Instant::now();
    progress(offset);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("网络中断，请检查网络后继续"))?
    {
        ensure!(chunk.len() as u64 <= total - offset, "下载文件超出预期大小");
        output.write_all(&chunk)?;
        offset += chunk.len() as u64;
        if last.elapsed() >= Duration::from_millis(200) {
            progress(offset);
            last = Instant::now();
        }
    }
    ensure!(offset == total, "下载未完成，请重试");
    output.sync_all()?;
    progress(total);
    Ok(())
}

pub struct Store {
    root: PathBuf,
    assets: Vec<Asset>,
}
impl Store {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            assets: serde_json::from_str(MANIFEST).expect("invalid model manifest"),
        }
    }
    pub fn total(&self) -> u64 {
        self.assets.iter().map(|f| f.file.bytes).sum()
    }
    pub fn bytes(&self) -> u64 {
        self.assets.iter().map(|f| f.present(&self.root)).sum()
    }
    pub(super) fn repairs(&self, invalid: &str) -> Vec<(String, u64)> {
        self.assets
            .iter()
            .filter(|a| a.label == invalid || !a.complete_size(&self.root))
            .map(|a| {
                let n = length(&a.partial(&self.root))
                    .filter(|n| *n <= a.file.bytes)
                    .unwrap_or(0);
                (a.label.clone(), a.file.bytes - n)
            })
            .collect()
    }
    pub(super) fn previously_installed(&self) -> bool {
        self.root.join(".ready").is_file()
    }
    // Revalidate when the manifest or any individual file changes. Don't
    // rehash 7 GB or contact a server on ordinary offline launches.
    pub(super) fn stamp(&self) -> Option<String> {
        let mut text = hex(&Sha256::digest(MANIFEST.as_bytes()));
        for file in self.assets.iter().flat_map(Asset::targets) {
            let m = self.root.join(&file.path).symlink_metadata().ok()?;
            if !m.is_file() || m.len() != file.bytes {
                return None;
            }
            let t = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
            text.push_str(&format!(" {}:{}", m.len(), t.as_nanos()));
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                text.push_str(&format!(":{}:{}:{}", m.ino(), m.ctime(), m.ctime_nsec()));
            }
        }
        Some(text)
    }
    // A missing/outdated marker is a cache miss, not a request to download.
    // Only accept hashes from a stable snapshot. Cache writes are best effort:
    // a read-only but intact model directory is sufficient to start Terra.
    pub(super) fn check_local(&self) -> Result<String, String> {
        let Some(stamp) = self.stamp() else {
            let missing = self.assets.iter().find(|a| !a.complete_size(&self.root));
            return Err(missing
                .map(|a| a.label.clone())
                .unwrap_or("本机模型".into()));
        };
        if fs::read_to_string(self.root.join(".ready")).as_deref().ok() == Some(&stamp) {
            return Ok(stamp);
        }
        for asset in &self.assets {
            if !asset.validated(&self.root).unwrap_or(false) {
                return Err(asset.label.clone());
            }
        }
        if self.stamp().as_ref() != Some(&stamp) {
            return Err("本机模型".into());
        }
        if let Ok(_lock) = self.acquire() {
            let _ = self.save_stamp(&stamp);
        }
        Ok(stamp)
    }
    fn save_stamp(&self, stamp: &str) -> Result<()> {
        let temp = self.root.join(".ready.tmp");
        let mut marker = private_file()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&temp)?;
        marker.write_all(stamp.as_bytes())?;
        drop(marker);
        fs::rename(temp, self.root.join(".ready"))?;
        Ok(())
    }
    fn acquire(&self) -> Result<File> {
        directory(&self.root).context("无法创建模型目录")?;
        let lock = private_file()
            .create(true)
            .write(true)
            .truncate(false)
            .open(self.root.join(".lock"))?;
        lock.try_lock()
            .context("另一个 Terra 正在下载，请稍后再试")?;
        Ok(lock)
    }
    fn check_space(&self) -> Result<()> {
        #[cfg(unix)]
        let available = {
            let mut status = std::mem::MaybeUninit::<libc::statvfs>::uninit();
            let path = CString::new(self.root.as_os_str().as_bytes())?;
            // SAFETY: the CString and the output remain alive across statvfs.
            if unsafe { libc::statvfs(path.as_ptr(), status.as_mut_ptr()) } != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            let info = unsafe { status.assume_init() };
            u64::from(info.f_bavail) * info.f_frsize
        };
        #[cfg(windows)]
        let available = terra_backend::archive::available_space(&self.root)?;
        {
            let required = self.total() - self.bytes() + 350_000_000;
            ensure!(
                available >= required,
                "空间不足，请至少留出 {:.1} GB",
                required as f64 / 1e9
            );
        }
        Ok(())
    }
    pub async fn prepare(&self, mut report: impl FnMut(&str, u64)) -> Result<String> {
        // The user may have restored the file while the repair window was open.
        if let Ok(stamp) = self.check_local() {
            return Ok(stamp);
        }
        let _lock = self.acquire()?;
        self.check_space()?;
        let client = Client::builder()
            .https_only(true)
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(60))
            .user_agent("Terra/2 model installer")
            .build()
            .context("无法初始化网络连接")?;
        for asset in &self.assets {
            let label = &asset.label;
            report(&format!("正在检查{label}"), self.bytes());
            if asset.validated(&self.root)? {
                continue;
            }
            let done = self.bytes().saturating_sub(asset.present(&self.root));
            for attempt in 0..3 {
                if attempt > 0 {
                    report(&format!("网络中断，即将重试{label}"), self.bytes());
                    tokio::time::sleep(Duration::from_secs(2 * attempt)).await;
                }
                report(&format!("正在连接 · {label}"), self.bytes());
                let result =
                    transfer(&client, asset, &self.root, &mut |n| report(label, done + n)).await;
                match result {
                    Ok(()) => break,
                    Err(e) if attempt == 2 || e.is::<std::io::Error>() => {
                        return Err(e.context(label.clone()))
                    }
                    Err(_) => continue,
                }
            }
            report(&format!("正在校验{label}"), done + asset.file.bytes);
            asset.install(&self.root).with_context(|| label.clone())?;
        }
        drop(_lock);
        self.check_local()
            .map_err(|label| anyhow::anyhow!("{label}校验失败，请重试"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    fn sample(url: String) -> Asset {
        Asset {
            url,
            label: "fixture".into(),
            extract: vec![],
            file: Weight {
                path: "sample.bin".into(),
                bytes: 6,
                sha256: hex(&Sha256::digest(b"abcdef")),
            },
        }
    }
    #[cfg(windows)]
    #[test]
    fn windows_archive_installs_only_pinned_files() {
        let dir = std::env::temp_dir().join(format!("terra-语音 test-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
        let mut tar = tar::Builder::new(encoder);
        for path in ["pinned/decoder.onnx", "pinned/extra.txt"] {
            let mut header = tar::Header::new_gnu();
            header.set_size(6);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, path, &b"abcdef"[..]).unwrap();
        }
        let data = tar.into_inner().unwrap().finish().unwrap();
        let mut item = sample(String::new());
        item.extract.push(Weight {
            path: "voice/model/decoder.onnx".into(),
            ..item.file
        });
        item.file = Weight {
            path: "pinned.tar.bz2".into(),
            bytes: data.len() as u64,
            sha256: hex(&Sha256::digest(&data)),
        };
        fs::write(item.partial(&dir), data).unwrap();
        item.install(&dir).unwrap();
        assert!(item.validated(&dir).unwrap());
        assert!(!item.partial(&dir).exists());
        assert!(!dir.join(".extract").exists());
        assert!(!dir.join("voice/model/extra.txt").exists());
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn resume_and_restart() {
        for (status, range, data, ok) in [
            (
                "206 Partial Content",
                "Content-Range: bytes 3-5/6\r\n",
                "def",
                true,
            ),
            ("200 OK", "", "abcdef", true),
            (
                "206 Partial Content",
                "Content-Range: bytes 2-4/6\r\n",
                "cde",
                false,
            ),
            ("200 OK", "", "bad", false),
        ] {
            let dir = std::env::temp_dir().join(format!("terra-resume-{}", std::process::id()));
            fs::create_dir(&dir).unwrap();
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let item = sample(format!("http://{}/", server.local_addr().unwrap()));
            let thread = std::thread::spawn(move || {
                let (mut socket, _) = server.accept().unwrap();
                let headers = BufReader::new(&socket)
                    .lines()
                    .map_while(Result::ok)
                    .take_while(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n");
                assert!(headers.to_lowercase().contains("range: bytes=3-"));
                write!(socket,"HTTP/1.1 {status}\r\n{range}Content-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).unwrap();
            });
            let part = item.partial(&dir);
            fs::write(&part, b"abc").unwrap();
            let http = Client::builder().no_proxy().build().unwrap();
            let result = transfer(&http, &item, &dir, &mut |_| {}).await;
            thread.join().unwrap();
            assert_eq!(result.is_ok(), ok);
            if ok {
                item.install(&dir).unwrap();
                assert!(item.validated(&dir).unwrap());
            } else {
                assert_eq!(fs::read(&part).unwrap(), b"abc");
            }
            fs::remove_dir_all(dir).unwrap();
        }
    }
    #[test]
    fn rejects_bad_hash_and_stale_markers() {
        let dir = std::env::temp_dir().join(format!("terra-hash-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let item = sample(String::new());
        let part = item.partial(&dir);
        fs::write(&part, b"broken").unwrap();
        assert!(item.install(&dir).is_err());
        assert!(!part.exists());
        fs::write(&part, b"abcdef").unwrap();
        item.install(&dir).unwrap();
        let store = Store {
            root: dir.clone(),
            assets: vec![item],
        };
        fs::write(dir.join(".ready"), store.stamp().unwrap()).unwrap();
        assert!(store.check_local().is_ok());
        fs::remove_file(dir.join("sample.bin")).unwrap();
        assert!(store.check_local().is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[tokio::test]
    async fn upgrade_loss_and_repair_reuse_healthy_weights() {
        let dir = std::env::temp_dir().join(format!("terra-repair-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let first = sample(String::new());
        let mut other = sample(String::new());
        other.file.path = "other.bin".into();
        other.label = "second".into();
        let good = dir.join(&first.file.path);
        let missing = dir.join(&other.file.path);
        let store = Store {
            root: dir.clone(),
            assets: vec![first, other],
        };
        fs::write(&good, b"abcdef").unwrap();
        fs::write(&missing, b"abcdef").unwrap();
        let initial = store.check_local().unwrap();
        for marker in [None, Some("previous release")] {
            if let Some(value) = marker {
                fs::write(dir.join(".ready"), value).unwrap();
            } else {
                fs::remove_file(dir.join(".ready")).unwrap();
            }
            assert_eq!(
                store.prepare(|_, _| panic!("no network")).await.unwrap(),
                initial
            );
            assert_eq!(fs::read_to_string(dir.join(".ready")).unwrap(), initial);
        }
        let untouched = fs::metadata(&good).unwrap().modified().unwrap();
        for damage in [None, Some(b"broken")] {
            if let Some(data) = damage {
                fs::write(&missing, data).unwrap();
            } else {
                fs::remove_file(&missing).unwrap();
            }
            assert_ne!(store.stamp().as_ref(), Some(&initial));
            assert_eq!(store.check_local().unwrap_err(), "second");
            assert_eq!(store.repairs("second"), vec![("second".to_owned(), 6)]);
            // A complete .part simulates an interrupted install. Both URLs are invalid:
            // even one redundant network request would make this fail.
            fs::write(store.assets[1].partial(&dir), b"abcdef").unwrap();
            store.prepare(|_, _| {}).await.unwrap();
            assert_eq!(fs::read(&missing).unwrap(), b"abcdef");
            assert_eq!(fs::metadata(&good).unwrap().modified().unwrap(), untouched);
            assert!(store.check_local().is_ok());
        }
        fs::remove_dir_all(dir).unwrap();
    }
    // Use an isolated cache; a developer may seed *.part with known prefixes.
    #[tokio::test]
    #[ignore = "downloads missing model data from release servers"]
    async fn real_downloads() {
        let root = PathBuf::from(std::env::var_os("TERRA_TEST_CACHE").unwrap());
        let store = Store::new(root);
        store
            .prepare(|label, n| println!("{label} {n}"))
            .await
            .unwrap();
        assert!(store.check_local().is_ok());
        assert_eq!(store.bytes(), store.total());
        store
            .prepare(|_, _| panic!("warm launch should not download"))
            .await
            .unwrap();
    }
}
