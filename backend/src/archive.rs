//! One ordered writer for both the rotating audit and per-recording timeline.
//! Media never enters the JSON audit. A full queue applies backpressure.
use crate::Trace;
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::{
    fs::Permissions,
    os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    },
};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{SyncSender, sync_channel},
    },
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const TEMPLATE: &str = include_str!("../../mac/replay.html");
const PRIVATE: &[&str] = &[
    "image",
    "jpeg",
    "thumb",
    "image_url",
    "audio",
    "pcm",
    "headers",
    "authorization",
    "apiKey",
    "volcKey",
    "baseUrl",
    "screenshot",
    "clipboard",
    "token",
    "appID",
];

fn scrub(v: &mut Value, secrets: &[String]) {
    match v {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("Buffer") {
                *v = Value::Null;
                return;
            }
            map.retain(|k, _| !PRIVATE.contains(&k.as_str()));
            for field in map.values_mut() {
                scrub(field, secrets);
            }
        }
        Value::Array(a) => {
            for item in a {
                scrub(item, secrets);
            }
        }
        Value::String(s) => {
            if s.starts_with("data:image/") || s.starts_with("data:audio/") {
                *v = Value::Null;
                return;
            }
            for secret in secrets {
                if !secret.is_empty() && s.contains(secret) {
                    *s = s.replace(secret, "[redacted]");
                }
            }
        }
        _ => {}
    }
}
#[cfg(windows)]
pub fn available_space(path: &Path) -> std::io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: NUL-terminated directory, one live writable output, others optional.
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(bytes)
}
#[cfg(windows)]
pub fn ensure_space(path: &Path) -> Result<()> {
    ensure!(
        available_space(path)? >= 1 << 30,
        "磁盘可用空间不足 1 GiB，已停止录制"
    );
    Ok(())
}
#[cfg(unix)]
pub fn ensure_space(path: &Path) -> Result<()> {
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: statvfs writes a complete structure on success, path is NUL terminated.
    let stat = unsafe {
        let mut output = std::mem::MaybeUninit::uninit();
        if libc::statvfs(path.as_ptr(), output.as_mut_ptr()) != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        output.assume_init()
    };
    ensure!(
        (stat.f_bavail as u128) * (stat.f_frsize as u128) >= 1 << 30,
        "磁盘可用空间不足 1 GiB，已停止录制"
    );
    Ok(())
}
fn private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    let m = fs::symlink_metadata(dir)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            m.is_dir() && m.file_attributes() & 0x400 == 0,
            "本地录制目录不安全"
        );
    }
    #[cfg(unix)]
    ensure!(
        m.is_dir() && m.uid() == unsafe { libc::getuid() },
        "本地录制目录不安全"
    );
    #[cfg(unix)]
    fs::set_permissions(dir, Permissions::from_mode(0o700))?;
    Ok(())
}
fn create(path: PathBuf) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    opts.mode(0o600);
    opts.create_new(true).write(true).open(path)
}
fn update_header(mut file: &File, bytes: u32) -> std::io::Result<()> {
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&wav(bytes))?;
    file.seek(SeekFrom::End(0))?;
    Ok(())
}
pub(crate) fn wav(n: u32) -> [u8; 44] {
    let mut h =
        *b"RIFF____WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data____";
    h[4..8].copy_from_slice(&(36 + n).to_le_bytes());
    h[40..].copy_from_slice(&n.to_le_bytes());
    h
}
struct Archive {
    dir: PathBuf,
    id: String,
    events: File,
    mic: Option<File>,
    bytes: u32,
}
impl Archive {
    fn new(root: &Path) -> Result<Self> {
        private_dir(root)?;
        ensure_space(root)?;
        let id = Uuid::new_v4().to_string();
        let dir = root.join(format!(
            "{}-{}",
            Utc::now().format("%Y-%m-%dT%H-%M-%S%.3fZ"),
            &id[..8]
        ));
        fs::create_dir(&dir)?;
        let events = create(dir.join("events.jsonl"))?;
        Ok(Self {
            dir,
            id,
            events,
            mic: None,
            bytes: 0,
        })
    }
    fn frame(&self, image: &str) -> Result<String> {
        let file = format!("frame-{:x}.jpg", Sha256::digest(image.as_bytes()));
        let path = self.dir.join(&file);
        if !path.exists() {
            create(path)?.write_all(&STANDARD.decode(image)?)?
        }
        Ok(file)
    }
    fn audio(&mut self, data: &[u8], at: i64) -> Result<()> {
        if self.mic.is_none() {
            let mut file = create(self.dir.join("mic.wav"))?;
            file.write_all(&wav(0))?;
            self.mic = Some(file);
            writeln!(
                self.events,
                "{}",
                json!({"session":self.id,"request":0,"event":"mic_start","file":"mic.wav","at":at-(data.len() as i64+16)/32})
            )?;
        }
        let bytes = self.bytes as u64 + data.len() as u64;
        ensure!(bytes <= u32::MAX as u64 - 60, "单次录音达到 WAV 上限");
        let file = self.mic.as_mut().unwrap();
        file.write_all(data)?;
        if self.bytes / 32000 != bytes as u32 / 32000 {
            update_header(file, bytes as u32)?;
        }
        self.bytes = bytes as u32;
        Ok(())
    }
    fn finish(mut self) -> Result<PathBuf> {
        if let Some(mic) = self.mic.take() {
            update_header(&mic, self.bytes)?;
        }
        drop(self.events);
        let mut events = vec![];
        for line in BufReader::new(File::open(self.dir.join("events.jsonl"))?).lines() {
            if let Ok(event) = serde_json::from_str::<Value>(&line?) {
                events.push(event);
            }
        }
        events.sort_by_key(|e| e["at"].as_i64());
        let data = serde_json::to_string(&events)?.replace('<', "\\u003c");
        let replay = self.dir.join("replay.html");
        let tmp = self.dir.join(".replay.tmp");
        create(tmp.clone())?
            .write_all(TEMPLATE.replacen("__TERRA_EVENTS__", &data, 1).as_bytes())?;
        fs::rename(tmp, &replay)?;
        Ok(replay)
    }
}
struct Writer {
    root: PathBuf,
    id: String,
    secrets: Vec<String>,
    archive: Option<Archive>,
}
impl Writer {
    fn audit(&self, event: &Value) -> Result<()> {
        let path = self.root.join("voice.jsonl");
        let data = serde_json::to_vec(event)?;
        if fs::symlink_metadata(&path)
            .is_ok_and(|m| m.len() + data.len() as u64 + 1 > 4 * 1024 * 1024)
        {
            fs::rename(&path, self.root.join("voice.1.jsonl"))?;
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        options
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .mode(0o600);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let mut file = options.append(true).create(true).open(path)?;
        let m = file.metadata()?;
        #[cfg(windows)]
        ensure!(m.is_file(), "语音日志文件不安全");
        #[cfg(unix)]
        ensure!(
            m.is_file() && m.uid() == unsafe { libc::getuid() } && m.nlink() == 1,
            "语音日志文件不安全"
        );
        #[cfg(unix)]
        if m.mode() & 0o777 != 0o600 {
            file.set_permissions(Permissions::from_mode(0o600))?
        }
        file.write_all(&data)?;
        file.write_all(b"\n")?;
        Ok(())
    }
    fn event(&mut self, mut e: Value) -> Result<()> {
        let image = e.as_object_mut().and_then(|m| m.remove("image"));
        scrub(&mut e, &self.secrets);
        e["session"] = json!(self.id);
        self.audit(&e)?;
        if let Some(archive) = self.archive.as_mut() {
            if let Some(Value::String(data)) = image
                && !data.is_empty()
            {
                e["preview"] = json!(archive.frame(&data)?);
            }
            e["session"] = json!(archive.id);
            writeln!(archive.events, "{e}")?;
        }
        Ok(())
    }
}
enum Record {
    Protect(String),
    Start(Archive),
    Event(Value),
    Audio(Vec<u8>, i64),
    Finish(u64, oneshot::Sender<Result<PathBuf>>),
    FinishText,
    Flush(oneshot::Sender<()>),
}
#[derive(Clone)]
pub struct Log {
    writer: SyncSender<Record>,
    request: Arc<AtomicU64>,
    base: PathBuf,
}
impl Log {
    pub fn new(
        root: PathBuf,
        secrets: Vec<String>,
        errors: mpsc::UnboundedSender<String>,
    ) -> Result<Self> {
        private_dir(&root)?;
        let base = root.join("recordings");
        let (writer, rx) = sync_channel(512);
        std::thread::Builder::new()
            .name("terra-archive".into())
            .spawn(move || {
                let mut w = Writer {
                    root,
                    secrets,
                    id: Uuid::new_v4().to_string(),
                    archive: None,
                };
                let mut failed = false;
                for task in rx {
                    let result = match task {
                        Record::Start(a) => {
                            w.archive = Some(a);
                            failed = false;
                            Ok(())
                        }
                        Record::Protect(key) => {
                            if !key.is_empty() && !w.secrets.contains(&key) { w.secrets.push(key); }
                            Ok(())
                        }
                        Record::Event(e) => w.event(e),
                        Record::Audio(data, at) => match &mut w.archive {
                            Some(a) => a.audio(&data, at),
                            None => Ok(()),
                        },
                        Record::FinishText => {
                            // All prior frames and events have been written. No synthetic mic_stop.
                            let result = w.archive.take()
                                .ok_or_else(|| anyhow::anyhow!("没有文字轨迹"))
                                .and_then(Archive::finish);
                            if result.is_err() {
                                let _ = errors.send("无法生成文字轨迹，请检查磁盘空间".into());
                            }
                            Ok(())
                        }
                        Record::Finish(id, ch) => {
                            let bytes=w.archive.as_ref().map_or(0,|a|a.bytes);
                            let logged=w.event(json!({"event":"mic_stop","request":id,"at":Utc::now().timestamp_millis(),"bytes":bytes,"durationMs":bytes as f64/32.0}));
                            let result = w
                                .archive
                                .take()
                                .ok_or_else(|| anyhow::anyhow!("没有录制"))
                                .and_then(Archive::finish)
                                .and_then(|path|logged.map(|_|path));
                            let _ = ch.send(result);
                            Ok(())
                        }
                        Record::Flush(ch) => {
                            let _ = ch.send(());
                            Ok(())
                        }
                    };
                    if result.is_err() && !failed {
                        failed = true;
                        let _ = errors.send("本机日志写入失败，已暂停".into());
                    }
                }
            })?;
        Ok(Self {
            writer,
            base,
            request: Default::default(),
        })
    }
    pub(crate) fn protect(&self, key: &str) -> Result<()> {
        self.writer
            .send(Record::Protect(key.to_owned()))
            .map_err(|_| anyhow::anyhow!("日志写入已中断"))
    }
    pub fn start(&self) -> Result<PathBuf> {
        let a = Archive::new(&self.base)?;
        let dir = a.dir.clone();
        if self.writer.send(Record::Start(a)).is_err() {
            bail!("无法启动本地录制")
        }
        Ok(dir)
    }
    pub fn latest(&self) -> Option<PathBuf> {
        fs::read_dir(&self.base)
            .ok()?
            .flatten()
            .map(|e| e.path().join("replay.html"))
            .filter(|p| p.is_file())
            .max()
    }
    pub fn audio(&self, data: Vec<u8>) {
        let _ = self
            .writer
            .send(Record::Audio(data, Utc::now().timestamp_millis()));
    }
    pub fn request(&self) -> u64 {
        self.request.load(Ordering::Relaxed)
    }
    pub fn next_request(&self) -> u64 {
        self.request.fetch_add(1, Ordering::Relaxed) + 1
    }
    pub fn trace(&self) -> Trace {
        let log = self.clone();
        Arc::new(move |e| log.event(e))
    }
    pub fn event(&self, e: Value) {
        self.at(e["request"].as_u64().unwrap_or_else(|| self.request()), e)
    }
    pub fn at(&self, id: u64, mut e: Value) {
        if !e.is_object() {
            return;
        }
        if e["at"].is_null() {
            e["at"] = json!(Utc::now().timestamp_millis());
        }
        e["request"] = json!(id);
        let _ = self.writer.send(Record::Event(e));
    }
    pub fn finish(&self) -> oneshot::Receiver<Result<PathBuf>> {
        let (tx, rx) = oneshot::channel();
        let _ = self.writer.send(Record::Finish(self.request(), tx));
        rx
    }
    pub(crate) fn finish_text(&self) {
        // Enqueue synchronously, before any subsequent start (including a switch to voice).
        let _ = self.writer.send(Record::FinishText);
    }
    pub async fn flush(&self) {
        let (tx, rx) = oneshot::channel();
        let _ = self.writer.send(Record::Flush(tx));
        let _ = rx.await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn preserves_replay_and_audio_but_excludes_secrets_and_embedded_markup() {
        let tmp = tempfile::tempdir().unwrap();
        let (tx, mut errors) = mpsc::unbounded_channel();
        let log = Log::new(tmp.path().to_owned(), vec!["fake-key".into()], tx).unwrap();
        let dir = log.start().unwrap();
        log.protect("second-test-key").unwrap();
        log.event(json!({"event":"test","text":"second-test-key","apiKey":"never-expose"}));
        log.event(json!({"event":"model_input","image":"YWJj","text":"</script>fake-key","payload":{"authorization":"hidden"}}));
        log.audio(vec![7; 32002]);
        let page = log.finish().await.unwrap().unwrap();
        let wav = fs::read(dir.join("mic.wav")).unwrap();
        assert_eq!(&wav[40..44], &32002u32.to_le_bytes());
        assert_eq!(log.latest().unwrap(), page);
        let html = fs::read_to_string(page).unwrap();
        assert!(html.contains("\\u003c/script>[redacted]") && html.contains("frame-"));
        assert!(!html.contains("second-test-key") && !html.contains("never-expose"));
        assert!(!html.contains("fake-key") && !html.contains("YWJj"));
        assert!(
            !fs::read_to_string(tmp.path().join("voice.jsonl"))
                .unwrap()
                .contains("authorization")
        );
        assert!(errors.try_recv().is_err());
    }
}
