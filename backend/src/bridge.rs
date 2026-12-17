//! The Swift application owns macOS permissions and input. JSON commands use
//! stdin/stdout, raw PCM stays on a separate lossless file descriptor.
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
#[cfg(unix)]
use std::{io, os::fd::AsRawFd, path::Path, process::Stdio};
use tokio::sync::{mpsc, oneshot};
#[cfg(unix)]
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::Command,
    task::JoinHandle,
};

#[derive(Debug)]
pub enum Native {
    Event(Value),
    Audio(Vec<u8>),
    Closed,
}
type Replies = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;
#[derive(Clone)]
pub struct Bridge {
    send: mpsc::UnboundedSender<Value>,
    next: Arc<AtomicU64>,
    replies: Replies,
}
struct Pending(u64, Replies);
impl Drop for Pending {
    fn drop(&mut self) {
        self.1.lock().unwrap().remove(&self.0);
    }
}

impl Bridge {
    fn channel() -> (Self, mpsc::UnboundedReceiver<Value>) {
        let (send, rx) = mpsc::unbounded_channel();
        (
            Self {
                send,
                next: Arc::new(AtomicU64::new(1)),
                replies: Default::default(),
            },
            rx,
        )
    }
    // The Windows host runs the planner in-process. Only the trusted
    // native worker may submit replies to this channel.
    #[cfg(windows)]
    pub fn local() -> (Self, mpsc::UnboundedReceiver<Value>) {
        Self::channel()
    }

    #[cfg(windows)]
    pub fn reply(&self, value: Value) {
        if let Some(id) = value["id"].as_u64()
            && let Some(sender) = self.replies.lock().unwrap().remove(&id)
        {
            let _ = sender.send(value);
        }
    }
    #[cfg(unix)]
    pub fn spawn(
        path: &Path,
        quiet: bool,
    ) -> Result<(
        Self,
        mpsc::Receiver<Native>,
        JoinHandle<io::Result<std::process::ExitStatus>>,
    )> {
        let (mic, remote) = UnixStream::pair()?;
        // The native AVAudio tap writes from a dedicated queue with blocking writes.
        let remote = remote.into_std()?;
        remote.set_nonblocking(false)?;
        let fd = remote.as_raw_fd();
        let mut cmd = Command::new(path);
        if quiet {
            cmd.arg("--quiet");
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        // SAFETY: fd remains open through spawn. Only async-signal-safe operations
        // run in the child between fork and exec, with no heap allocation.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(fd, 3) < 0 || libc::fcntl(3, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        drop(remote);
        let (tx, rx) = mpsc::channel(128);
        let (bridge, _writer) = Self::connect(
            child.stdin.take().unwrap(),
            child.stdout.take().unwrap(),
            mic,
            tx.clone(),
        );
        let wait = tokio::spawn(async move {
            let exit = child.wait().await;
            let _ = tx.try_send(Native::Closed);
            exit
        });
        Ok((bridge, rx, wait))
    }

    /// Finder launches the Swift UI. The Rust helper uses private, inherited
    /// sockets, so no listening port or shared socket file is needed.
    #[cfg(unix)]
    pub fn attach(
        control: UnixStream,
        mic: UnixStream,
    ) -> (Self, mpsc::Receiver<Native>, JoinHandle<()>) {
        let (reader, writer) = control.into_split();
        let (tx, rx) = mpsc::channel(128);
        let (bridge, drained) = Self::connect(writer, reader, mic, tx);
        (bridge, rx, drained)
    }

    #[cfg(unix)]
    fn connect(
        mut input: impl tokio::io::AsyncWrite + Unpin + Send + 'static,
        output: impl tokio::io::AsyncRead + Unpin + Send + 'static,
        mut mic: UnixStream,
        tx: mpsc::Sender<Native>,
    ) -> (Self, JoinHandle<()>) {
        let mut lines = BufReader::new(output).lines();
        let (bridge, mut outgoing) = Self::channel();
        let replies = bridge.replies.clone();
        let events = tx.clone();
        let audio = tx.clone();
        let drained = tokio::spawn(async move {
            while let Some(msg) = outgoing.recv().await {
                let Ok(mut line) = serde_json::to_vec(&msg) else {
                    continue;
                };
                line.push(b'\n');
                if input.write_all(&line).await.is_err() || msg["op"] == "exit" {
                    break;
                }
            }
        });
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(value) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                if value.get("event").is_some() {
                    if events.send(Native::Event(value)).await.is_err() {
                        break;
                    }
                } else if let Some(id) = value["id"].as_u64()
                    && let Some(sender) = replies.lock().unwrap().remove(&id)
                {
                    let _ = sender.send(value);
                }
            }
            replies.lock().unwrap().clear();
            let _ = events.send(Native::Closed).await;
        });
        tokio::spawn(async move {
            let mut buf = [0u8; 8192];
            let mut carry = 0;
            while let Ok(n) = mic.read(&mut buf[carry..]).await {
                if n == 0 {
                    break;
                }
                let end = n + carry;
                let aligned = end & !1;
                if aligned > 0
                    && audio
                        .send(Native::Audio(buf[..aligned].to_vec()))
                        .await
                        .is_err()
                {
                    return;
                }
                carry = end - aligned;
                if carry > 0 {
                    buf[0] = buf[aligned];
                }
            }
        });
        (bridge, drained)
    }
    pub fn send(&self, msg: Value) {
        let _ = self.send.send(msg);
    }
    // Enqueue synchronously so a cancellation always follows the action it cancels.
    pub fn request(
        &self,
        op: &str,
        mut args: Value,
    ) -> impl Future<Output = Result<Value>> + Send + 'static {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.replies.lock().unwrap().insert(id, tx);
        let guard = Pending(id, self.replies.clone());
        args["id"] = json!(id);
        args["op"] = json!(op);
        let sent = self.send.send(args).is_ok();
        let ms = match op {
            "listen" | "modelProfile" => 45000,
            "computer" => 60000,
            "recordStart" | "recordStop" | "catalog" => 21000,
            _ => 6500,
        };
        async move {
            let _guard = guard;
            if !sent {
                bail!("原生窗口已关闭")
            }
            let result = tokio::time::timeout(Duration::from_millis(ms), rx)
                .await
                .map_err(|_| anyhow!("本机操作超时"))?
                .map_err(|_| anyhow!("原生窗口已关闭"))?;
            if let Some(err) = result["error"].as_str() {
                bail!("{}", err)
            }
            Ok(result)
        }
    }
    pub async fn ask(&self, op: &str, args: Value) -> Result<Value> {
        self.request(op, args).await
    }
    #[cfg(test)]
    pub(crate) fn mock(reply: impl Fn(Value) -> Value + Send + 'static) -> Self {
        let (bridge, mut rx) = Self::channel();
        let replies = bridge.replies.clone();
        tokio::spawn(async move {
            while let Some(req) = rx.recv().await {
                let id = req["id"].as_u64().unwrap_or_default();
                let response = reply(req);
                if let Some(tx) = replies.lock().unwrap().remove(&id) {
                    let _ = tx.send(response);
                }
            }
        });
        bridge
    }
}
