//! Single-flight transport to the local MiniCPM desktop process. Dropping a
//! caller skips unstarted jobs. An already written job drains its native reply
//! before the next turn can start or its temp files can be removed.
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    env,
    fs::OpenOptions,
    io::Write,
    path::Path,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    task::AbortHandle,
    time::timeout,
};

type Reply = oneshot::Sender<Result<Value>>;
struct Job {
    id: u64,
    op: Op,
    reply: Reply,
    cancelled: Arc<AtomicBool>,
}
enum Op {
    Warm,
    Start,
    Push {
        pcm: Vec<u8>,
        image: Option<String>,
        written: oneshot::Sender<()>,
    },
    End,
}

pub(super) struct Omni {
    tx: mpsc::UnboundedSender<Job>,
    task: AbortHandle,
}
impl Drop for Omni {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Omni {
    pub fn new() -> Self {
        Self::spawn(None)
    }
    fn spawn(mut current: Option<Session>) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<Job>();
        let task = tokio::spawn(async move {
            let native = current.is_none();
            while let Some(Job {
                id,
                op,
                reply,
                cancelled,
            }) = rx.recv().await
            {
                if reply.is_closed() || cancelled.load(Ordering::Acquire) {
                    continue;
                }
                if current.as_mut().is_some_and(|s| s.exited()) {
                    current = None;
                }
                if current.is_none() {
                    if !native || !matches!(op, Op::Warm | Op::Start) {
                        let _ = reply.send(Err(anyhow::anyhow!("音视频进程已断开")));
                        continue;
                    }
                    match Session::launch().await {
                        Ok(s) => current = Some(s),
                        Err(e) => {
                            let _ = reply.send(Err(e));
                            continue;
                        }
                    }
                }
                // A startup or previous GPU request can outlive its caller.
                if reply.is_closed() || cancelled.load(Ordering::Acquire) {
                    continue;
                }
                let s = current.as_mut().unwrap();
                let result = timeout(
                    Duration::from_secs(if cfg!(windows) { 120 } else { 30 }),
                    s.execute(id, op),
                )
                .await
                .context("MiniCPM 进程未响应")
                .and_then(|r| r);
                // Recover a stalled or desynchronized transport next turn.
                if result.is_err() {
                    current = None;
                }
                let _ = reply.send(result);
            }
        });
        Self {
            tx,
            task: task.abort_handle(),
        }
    }

    pub fn client(&self, id: u64) -> Client {
        Client {
            tx: self.tx.clone(),
            id,
            cancelled: Arc::default(),
        }
    }
}

pub(super) struct Client {
    pub(super) cancelled: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<Job>,
    id: u64,
}
impl Client {
    async fn execute(&self, op: Op) -> Result<Value> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(Job {
                id: self.id,
                cancelled: self.cancelled.clone(),
                op,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("音视频通道已关闭"))?;
        let value = rx.await.context("音视频通道已关闭")??;
        if value["event"] == "error" {
            bail!("{}", value["message"].as_str().unwrap_or("音视频处理失败"))
        }
        Ok(value)
    }
    pub async fn warm(&self) -> Result<()> {
        self.execute(Op::Warm).await.map(drop)
    }
    pub async fn start(&self) -> Result<()> {
        self.execute(Op::Start).await.map(drop)
    }
    pub async fn end(&self) -> Result<String> {
        let r = self.execute(Op::End).await?;
        Ok(r["text"].as_str().unwrap_or_default().trim().to_owned())
    }
    pub async fn push(
        &self,
        pcm: Vec<u8>,
        image: Option<String>,
        on_written: impl FnOnce(),
    ) -> Result<Value> {
        let (written, mut received) = oneshot::channel();
        let result = self.execute(Op::Push {
            pcm,
            image,
            written,
        });
        tokio::pin!(result);
        tokio::select! {
            biased;
            done=&mut received=>{ if done.is_ok(){on_written()} result.await }
            out=&mut result=>{ if received.try_recv().is_ok(){on_written()} out }
        }
    }
}

struct Session {
    child: Option<Child>,
    input: Box<dyn AsyncWrite + Send + Unpin>,
    lines: Lines<BufReader<Box<dyn AsyncRead + Send + Unpin>>>,
    dir: TempDir,
}
fn worker_name() -> &'static str {
    #[cfg(all(windows, target_arch = "x86_64"))]
    if std::is_x86_feature_detected!("avx2") && std::is_x86_feature_detected!("fma") {
        return "terra-omni-avx2.exe";
    }
    if cfg!(windows) {
        "terra-omni.exe"
    } else {
        "Helpers/terra-omni"
    }
}
impl Session {
    fn exited(&mut self) -> bool {
        self.child
            .as_mut()
            .is_some_and(|p| !matches!(p.try_wait(), Ok(None)))
    }
    async fn launch() -> Result<Self> {
        let (worker, model) = if let Some(bundle) = crate::bundle_contents() {
            (
                bundle.join(worker_name()),
                crate::model_paths::downloaded_root(&bundle)?
                    .unwrap_or_else(|| bundle.join("Resources"))
                    .join("minicpm/model"),
            )
        } else {
            let local = if cfg!(test) {
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../minicpm/.local")
            } else {
                env::current_dir()?.join("minicpm/.local")
            };
            (local.join("build/bin/terra-omni"), local.join("model"))
        };
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        builder.permissions(std::fs::Permissions::from_mode(0o700));
        let dir = builder.prefix("terra-omni-").tempdir()?;
        let mut command = Command::new(worker);
        #[cfg(unix)]
        command.env_clear().env("PATH", "/usr/bin:/bin");
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .arg(model)
            .arg("--desktop")
            .current_dir(dir.path())
            .env("TMPDIR", dir.path())
            .env("HOME", env::var_os("HOME").unwrap_or_default())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("无法启动 MiniCPM")?;
        let input = Box::new(child.stdin.take().context("MiniCPM 输入不可用")?);
        let stdout: Box<dyn AsyncRead + Send + Unpin> =
            Box::new(child.stdout.take().context("MiniCPM 输出不可用")?);
        let mut s = Self {
            child: Some(child),
            input,
            lines: BufReader::new(stdout).lines(),
            dir,
        };
        let ready = timeout(
            Duration::from_secs(if cfg!(windows) { 180 } else { 60 }),
            s.read(),
        )
        .await
        .context("MiniCPM 预热超时")??;
        ensure!(ready["event"] == "ready", "MiniCPM 没有就绪");
        Ok(s)
    }
    async fn read(&mut self) -> Result<Value> {
        let line = self
            .lines
            .next_line()
            .await?
            .context("MiniCPM 进程不可用")?;
        Ok(serde_json::from_str(&line)?)
    }
    async fn execute(&mut self, id: u64, op: Op) -> Result<Value> {
        let mut files = None;
        let (mut body, expected, written) = match op {
            Op::Warm => return Ok(Value::Null),
            Op::Start => (json!({"op":"start","visual":true}), "started", None),
            Op::End => (json!({"op":"end"}), "done", None),
            Op::Push {
                pcm,
                image,
                written,
            } => {
                let base = self.dir.path().to_owned();
                let (dir, unit) =
                    tokio::task::spawn_blocking(move || unit(&base, &pcm, image.as_deref()))
                        .await??;
                files = Some(dir);
                (
                    json!({"op":"push","units":[unit]}),
                    "encoded",
                    Some(written),
                )
            }
        };
        body["turnId"] = json!(id);
        let mut wire = serde_json::to_vec(&body)?;
        wire.push(b'\n');
        self.input.write_all(&wire).await?;
        self.input.flush().await?;
        if let Some(tx) = written {
            let _ = tx.send(());
        }
        let mut text = String::new();
        loop {
            let mut msg = self.read().await?;
            if msg["turnId"].as_u64() != Some(id) {
                continue;
            }
            if expected == "done" && msg["event"] == "text" {
                text.push_str(msg["text"].as_str().context("无效音视频摘要")?);
                continue;
            }
            ensure!(
                msg["event"] == expected || msg["event"] == "error",
                "音视频回复时序错误"
            );
            if expected == "done" {
                msg["text"] = Value::String(text);
            }
            drop(files);
            return Ok(msg);
        }
    }
}

#[cfg(target_os = "macos")]
const PREVIEW_LIMITS: (u16, u16, usize) = (1440, 1440, 4_000_000);
#[cfg(not(target_os = "macos"))]
const PREVIEW_LIMITS: (u16, u16, usize) = (640, 480, 600_000);

pub(super) fn unit(base: &Path, pcm: &[u8], image: Option<&str>) -> Result<(TempDir, Value)> {
    let dir = tempfile::Builder::new().prefix("chunk-").tempdir_in(base)?;
    let store = |name: &str, data: &[u8]| -> Result<String> {
        let path = dir.path().join(name);
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        options.mode(0o600);
        options
            .write(true)
            .create_new(true)
            .open(&path)?
            .write_all(data)?;
        Ok(path.to_str().context("无效临时路径")?.to_owned())
    };
    let mut wave = Vec::with_capacity(pcm.len() + 44);
    wave.extend_from_slice(&crate::archive::wav(pcm.len() as u32));
    wave.extend_from_slice(pcm);
    let audio = store("audio.wav", &wave)?;
    let frame = if let Some(s) = image {
        ensure!(s.len() <= PREVIEW_LIMITS.2, "无效画面");
        let data = STANDARD.decode(s)?;
        ensure!(
            preview(&data),
            "画面必须是 {} × {} 以内的 JPEG",
            PREVIEW_LIMITS.0,
            PREVIEW_LIMITS.1
        );
        store("video.jpg", &data)?
    } else {
        String::new()
    };
    Ok((dir, json!({"audio":audio,"frame":frame})))
}
fn preview(bytes: &[u8]) -> bool {
    if !bytes.starts_with(&[255, 216]) || !bytes.ends_with(&[255, 217]) {
        return false;
    }
    let mut b = &bytes[2..];
    while b.len() >= 10 && b[0] == 255 && b[1] != 218 {
        let len = u16::from_be_bytes([b[2], b[3]]) as usize;
        if len < 2 || len + 2 > b.len() {
            return false;
        }
        if matches!(b[1], 192 | 194) && len >= 8 {
            let h = u16::from_be_bytes([b[5], b[6]]);
            let w = u16::from_be_bytes([b[7], b[8]]);
            return (1..=PREVIEW_LIMITS.0).contains(&w) && (1..=PREVIEW_LIMITS.1).contains(&h);
        }
        b = &b[len + 2..];
    }
    false
}

#[cfg(test)]
pub(super) fn mock() -> (Omni, tokio::io::DuplexStream) {
    let (socket, server) = tokio::io::duplex(4096);
    let (r, w) = tokio::io::split(socket);
    let stdout: Box<dyn AsyncRead + Send + Unpin> = Box::new(r);
    let session = Session {
        child: None,
        input: Box::new(w),
        lines: BufReader::new(stdout).lines(),
        dir: tempfile::tempdir().unwrap(),
    };
    (Omni::spawn(Some(session)), server)
}
