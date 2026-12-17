//! Continuous local VAD/recognizer plus one optional streaming Volcengine
//! request per utterance. Only PCM acknowledged by the VAD may leave the Mac.
mod cloud;
mod context;
mod protocol;

use self::cloud::{Cloud, Context, Packet, Reply};
use crate::Trace;
use serde_json::{Value, json};
use std::{collections::VecDeque, process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{Notify, mpsc, watch},
    task::JoinHandle,
    time::{Duration, Instant, sleep_until},
};

const RING_BYTES: usize = 40 * 16000 * 2;
const PACKET_SAMPLES: u64 = 1024;
type Events = mpsc::UnboundedSender<Value>;

pub struct Speech {
    audio: mpsc::Sender<(Instant, Vec<u8>)>,
    context: watch::Sender<Context>,
    cancel: Arc<Notify>,
    overflow: Arc<Notify>,
    task: JoinHandle<()>,
}

impl Speech {
    pub fn audio(&self, pcm: &[u8]) {
        self.audio_at(pcm, Instant::now());
    }

    pub fn audio_at(&self, pcm: &[u8], stamp: Instant) {
        if !pcm.is_empty() && self.audio.try_send((stamp, pcm.to_vec())).is_err() {
            // Never drop an isolated block and silently corrupt the sample clock.
            self.overflow.notify_one();
        }
    }
    /// Supply the current snapshot immediately after each onset. A late update
    /// is excluded instead of exposing a previous turn’s stale privacy flags.
    pub fn context(&self, lines: Vec<Value>, app: Option<String>) {
        self.context.send_replace(Arc::new((lines, app)));
    }
    pub fn cancel_turn(&self) {
        self.cancel.notify_one();
    }
}

impl Drop for Speech {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn start(key: Option<String>, events: Events, trace: Trace) -> Speech {
    start_warm(key, events, trace, None)
}

pub fn start_warm(
    key: Option<String>,
    events: Events,
    trace: Trace,
    warm: Option<WarmDecoder>,
) -> Speech {
    let (audio, input) = mpsc::channel(128);
    let (context, updates) = watch::channel(Arc::new((vec![], None)));
    let engine = Engine::new(key, events.clone(), trace, updates);
    let cancel = Arc::new(Notify::new());
    let overflow = Arc::new(Notify::new());
    let runner = run(engine, input, cancel.clone(), overflow.clone(), warm);
    let task = tokio::spawn(async move {
        if runner.await.is_err() {
            let _ = events.send(json!({"event":"error","message":"语音中断 · 点击开始语音重试"}));
        }
    });
    Speech {
        audio,
        context,
        cancel,
        overflow,
        task,
    }
}

// One fresh local decoder per session. Prewarming loads only the weights
// and VAD. No PCM, cloud socket, context or key reaches a dormant worker.
pub struct WarmDecoder(JoinHandle<anyhow::Result<Decoder>>);

impl Drop for WarmDecoder {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Decoder {
    _child: tokio::process::Child,
    writer: tokio::process::ChildStdin,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}

fn launch(cloud: Option<bool>) -> anyhow::Result<Decoder> {
    let mut model_root = None;
    let mut cmd = if let Some(bundle) = crate::bundle_contents() {
        model_root = crate::model_paths::downloaded_root(&bundle)?;
        #[cfg(unix)]
        let command = Command::new(bundle.join("Helpers/terra-speech"));
        #[cfg(windows)]
        let command = {
            let mut c = Command::new(bundle.join("runtime/python.exe"));
            c.creation_flags(0x08000000)
                .args(["-I", "-X", "utf8", "-u", "-B"])
                .arg(bundle.join("runtime/asr.py"));
            c
        };
        command
    } else {
        let root = if cfg!(test) {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
        } else {
            std::env::current_dir()?
        };
        let mut cmd = Command::new(root.join("voice/.venv/bin/python"));
        cmd.current_dir(root).arg("voice/asr.py");
        cmd
    };
    if let Some(root) = model_root {
        cmd.arg("--model-dir").arg(root.join("voice/model"));
    }
    cmd.arg("--clock");
    match cloud {
        None => {
            cmd.arg("--defer-mode");
        }
        Some(true) => {
            cmd.args(["--fast-clock", "--no-preview"]);
        }
        Some(false) => {}
    }
    #[cfg(unix)]
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "en_US.UTF-8");
    let mut child = cmd
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(Decoder {
        writer: child.stdin.take().unwrap(),
        lines: BufReader::new(child.stdout.take().unwrap()).lines(),
        _child: child,
    })
}

impl Decoder {
    async fn expect(&mut self, expected: &str) -> anyhow::Result<()> {
        let line = self
            .lines
            .next_line()
            .await?
            .ok_or_else(|| anyhow::anyhow!("local decoder closed"))?;
        let value: Value = serde_json::from_str(&line)?;
        anyhow::ensure!(value["event"] == expected, "local decoder not ready");
        Ok(())
    }
}

pub fn prewarm() -> WarmDecoder {
    WarmDecoder(tokio::spawn(async {
        let mut decoder = launch(None)?;
        tokio::time::timeout(Duration::from_secs(30), decoder.expect("warm")).await??;
        Ok(decoder)
    }))
}

impl WarmDecoder {
    async fn activate(mut self, cloud: bool) -> anyhow::Result<Decoder> {
        let mut decoder = (&mut self.0).await??;
        decoder
            .writer
            .write_all(if cloud { b"C" } else { b"L" })
            .await?;
        tokio::time::timeout(Duration::from_secs(2), decoder.expect("ready")).await??;
        Ok(decoder)
    }
}

async fn run(
    mut engine: Engine,
    mut input: mpsc::Receiver<(Instant, Vec<u8>)>,
    cancel: Arc<Notify>,
    overflow: Arc<Notify>,
    warm: Option<WarmDecoder>,
) -> anyhow::Result<()> {
    let cloud = engine.key.is_some();
    let mut decoder = if let Some(warm) = warm
        && let Ok(decoder) = warm.activate(cloud).await
    {
        engine.local(json!({"event":"ready","prewarmed":true}));
        decoder
    } else {
        // Never retry after any input has been accepted.
        launch(Some(cloud))?
    };
    let writer = &mut decoder.writer;
    let lines = &mut decoder.lines;
    let mut pending = vec![];
    let mut pos = 0;
    let mut eof = false;
    loop {
        if eof && !engine.turn.as_ref().is_some_and(|s| s.endpoint.is_some()) {
            anyhow::bail!("local ASR closed");
        }
        // Child stdout, mic writes and the socket progress independently, even
        // while the local decoder is looking ahead or blocked on its input.
        tokio::select! {
            biased;
            _ = overflow.notified() => anyhow::bail!("local ASR stalled"),
            _ = cancel.notified() => engine.fail("manual"),
            response = engine.next_reply() => engine.cloud(response),
            line = lines.next_line(), if !eof => {
                if let Some(raw) = line? {
                    engine.local(serde_json::from_str(&raw)?);
                } else {
                    eof = true;
                }
            }
            block = input.recv(), if !eof && pos == pending.len() => {
                let Some((stamp, pcm)) = block else { return Ok(()) };
                anyhow::ensure!(pcm.len() <= RING_BYTES, "oversized PCM");
                engine.audio.write(&pcm, stamp);
                pending = pcm;
                pos = 0;
            }
            n = writer.write(&pending[pos..]), if !eof && pos < pending.len() => {
                let n = n?;
                anyhow::ensure!(n > 0, "local ASR closed");
                pos += n;
            }
        }
    }
}

struct Ring {
    data: Vec<u8>,
    bytes: u64,
    arrivals: VecDeque<(u64, Instant)>,
}
impl Ring {
    fn new() -> Self {
        Self {
            data: vec![0; RING_BYTES],
            bytes: 0,
            arrivals: VecDeque::new(),
        }
    }
    fn write(&mut self, pcm: &[u8], at: Instant) {
        let start = self.bytes as usize % RING_BYTES;
        let n = (RING_BYTES - start).min(pcm.len());
        self.data[start..start + n].copy_from_slice(&pcm[..n]);
        self.data[..pcm.len() - n].copy_from_slice(&pcm[n..]);
        self.bytes += pcm.len() as u64;
        self.arrivals.push_back((self.bytes, at));
        while self
            .arrivals
            .front()
            .is_some_and(|(end, _)| self.bytes - end >= RING_BYTES as u64)
        {
            self.arrivals.pop_front();
        }
    }
    fn range(&self, start: u64, end: u64) -> Option<Vec<u8>> {
        if start > end || end > self.bytes / 2 || self.bytes - start * 2 > RING_BYTES as u64 {
            return None;
        }
        let offset = (start * 2) as usize % RING_BYTES;
        let len = ((end - start) * 2) as usize;
        let n = (RING_BYTES - offset).min(len);
        let mut pcm = Vec::with_capacity(len);
        pcm.extend_from_slice(&self.data[offset..offset + n]);
        pcm.extend_from_slice(&self.data[..len - n]);
        Some(pcm)
    }
    fn lag(&self, endpoint: &Value) -> Option<u64> {
        let tail = endpoint["voiceEndSample"].as_u64()?;
        if tail <= endpoint["startSample"].as_u64()?
            || tail > endpoint["endSample"].as_u64()?
            || tail > self.bytes / 2
            || self.bytes - tail * 2 >= RING_BYTES as u64
        {
            return None;
        }
        let (end, at) = self.arrivals.iter().find(|(end, _)| *end >= tail * 2)?;
        Some((at.elapsed().as_secs_f64() * 1000. + (end - tail * 2) as f64 / 32.).round() as u64)
    }
}

struct Turn {
    id: u64,
    began: Instant,
    origin: u64,
    onset: u64,
    cursor: u64,
    limit: u64,
    sealed: Option<Instant>,
    endpoint: Option<Value>,
    cloud: Option<Cloud>,
    final_text: Option<String>,
    history: bool,
    first_partial: Option<u64>,
    last: String,
    local_hint: String,
}
impl Turn {
    fn new(id: u64, origin: u64, onset: u64, cloud: Option<Cloud>) -> Self {
        Self {
            id,
            began: Instant::now(),
            origin,
            onset,
            cursor: origin,
            limit: onset,
            sealed: None,
            endpoint: None,
            cloud,
            final_text: None,
            history: false,
            first_partial: None,
            last: String::new(),
            local_hint: String::new(),
        }
    }
    fn ms(&self) -> u64 {
        self.began.elapsed().as_millis() as u64
    }
    fn report(&self, trace: &Trace, name: &str, mut info: Value) {
        info["event"] = json!(name);
        info["segment"] = json!(self.id);
        info["ms"] = json!(self.ms());
        trace(info);
    }
    fn pump(&mut self, audio: &Ring) -> Result<(), &'static str> {
        let Some(ws) = self.cloud.as_ref() else {
            return Ok(());
        };
        loop {
            if self.cursor > self.limit {
                return Err("clock");
            }
            if self.sealed.is_none() && self.limit - self.cursor < PACKET_SAMPLES {
                return Ok(());
            }
            let end = (self.cursor + PACKET_SAMPLES).min(self.limit);
            let last = self.sealed.is_some() && end == self.limit;
            // Sealing an exact packet boundary uses an empty final packet.
            let block = audio.range(self.cursor, end).ok_or("clock")?;
            ws.tx
                .try_send(Packet::Pcm(block, last))
                .map_err(|_| "congestion")?;
            self.cursor = end;
            if last {
                return Ok(());
            }
        }
    }
}

struct Engine {
    key: Option<Arc<str>>,
    events: Events,
    trace: Trace,
    hints: watch::Receiver<Context>,
    audio: Ring,
    turn: Option<Turn>,
    standby: Option<Cloud>,
    cooldown: Instant,
    serial: u64,
}

impl Engine {
    fn new(
        key: Option<String>,
        events: Events,
        trace: Trace,
        hints: watch::Receiver<Context>,
    ) -> Self {
        Self {
            key: key.map(Arc::from),
            events,
            trace,
            hints,
            audio: Ring::new(),
            turn: None,
            standby: None,
            cooldown: Instant::now(),
            serial: 0,
        }
    }
    fn preheat(&mut self) {
        if self.cooldown <= Instant::now() && self.standby.as_ref().is_none_or(|c| c.tx.is_closed())
        {
            self.standby = self.key.clone().map(Cloud::open);
        }
    }
    async fn next_reply(&mut self) -> Reply {
        let Some(s) = self.turn.as_mut() else {
            return std::future::pending().await;
        };
        let Some(ws) = s.cloud.as_mut() else {
            return std::future::pending().await;
        };
        let (deadline, reason) = match s.sealed {
            Some(end) => (end + Duration::from_millis(1550), "final_timeout"),
            None => (s.began + Duration::from_secs(34), "utterance_limit"),
        };
        tokio::select! {
            biased;
            _ = sleep_until(deadline) => Reply::Failure(reason.into()),
            response = ws.rx.recv() => response.unwrap_or(Reply::Failure("closed".into()))
        }
    }
    fn fail(&mut self, reason: &str) {
        let Some(s) = self.turn.as_mut() else { return };
        if s.cloud.take().is_some() || s.final_text.take().is_some() {
            if reason == "handshake" || reason.starts_with("service_") {
                self.cooldown = Instant::now() + Duration::from_secs(5);
            }
            s.report(&self.trace, "asr_fallback", json!({"reason":reason}));
        }
        self.finish();
    }
    // A cloud final is only usable after the local VAD confirms its exact boundary.
    fn finish(&mut self) {
        let Some(s) = self.turn.as_mut() else { return };
        if s.cloud.is_some() {
            return;
        }
        let Some(mut endpoint) = s.endpoint.take() else {
            return;
        };
        let cloud = s.final_text.is_some();
        let provider = if cloud { "volcengine" } else { "local" };
        let local = endpoint["text"].as_str().unwrap_or_default();
        let text = s.final_text.as_deref().unwrap_or(local).to_string();
        let mut info = json!({"provider":provider,"text":text,"localText":local,
            "afterEndpointMs":s.sealed.map(|end|end.elapsed().as_millis() as u64).unwrap_or(0),
            "samples":endpoint["endSample"].as_u64().unwrap_or(0).saturating_sub(s.origin)
        });
        if let Some(ms) = s.first_partial {
            info["firstPartialMs"] = json!(ms);
        }
        if let Some(lag) = self.audio.lag(&endpoint) {
            endpoint["voiceEndLagMs"] = json!(lag);
            info["voiceEndLagMs"] = json!(lag);
            info["voiceEndSample"] = endpoint["voiceEndSample"].clone();
        }
        s.report(
            &self.trace,
            if cloud {
                "asr_cloud_final"
            } else {
                "asr_local_final"
            },
            info,
        );
        endpoint["event"] = json!(if text.is_empty() { "empty" } else { "final" });
        endpoint["text"] = json!(text);
        endpoint["provider"] = json!(provider);
        endpoint["allowHistory"] = json!(s.history);
        let _ = self.events.send(endpoint);
        self.turn = None;
        if cloud {
            self.preheat();
        }
    }
    fn cloud(&mut self, reply: Reply) {
        let Some(s) = self.turn.as_mut() else { return };
        if s.cloud.is_none() {
            return;
        }
        match reply {
            Reply::Failure(reason) => self.fail(&reason),
            Reply::Connected(stats) => {
                s.history = true;
                s.report(&self.trace, "asr_context", stats);
                s.report(&self.trace, "asr_connected", json!({}));
            }
            Reply::Text(text, true) => {
                if s.sealed.is_none() {
                    return self.fail("early_final");
                }
                s.cloud = None;
                s.final_text = Some(text);
                self.finish();
            }
            Reply::Text(text, false) => {
                if text.is_empty() || s.sealed.is_some() || s.last == text {
                    return;
                }
                s.last = text.clone();
                if s.first_partial.is_none() {
                    s.first_partial = Some(s.ms());
                }
                s.report(&self.trace, "asr_cloud_partial", json!({"text":text}));
                let mut event = json!({"event":"partial","text":text,"provider":"volcengine","flushing":false,
                    "speculative":false,"audioMs":(s.limit-s.onset+8)/16});
                if !s.local_hint.is_empty() && s.local_hint != text {
                    event["localHint"] = json!(s.local_hint);
                }
                let _ = self.events.send(event);
            }
        }
    }
    fn begin(&mut self, event: Value) {
        self.fail("next_utterance");
        let (Some(origin), Some(onset)) =
            (event["startSample"].as_u64(), event["endSample"].as_u64())
        else {
            return;
        };
        if onset < origin || onset > self.audio.bytes / 2 {
            return;
        }
        self.preheat();
        self.serial += 1;
        let mut s = Turn::new(self.serial, origin, onset, self.standby.take());
        let mut hints = self.hints.clone();
        hints.mark_unchanged();
        let _ = self.events.send(event);
        let result = if let Some(ws) = &s.cloud {
            ws.tx
                .try_send(Packet::Begin(hints, s.began))
                .map_err(|_| "handshake")
                .and_then(|_| s.pump(&self.audio))
        } else {
            if self.key.is_some() {
                s.report(&self.trace, "asr_fallback", json!({"reason":"cooldown"}));
            }
            Ok(())
        };
        self.turn = Some(s);
        if let Err(reason) = result {
            self.fail(reason);
        }
    }
    fn local(&mut self, mut event: Value) {
        let kind = event["event"].as_str().unwrap_or_default();
        if kind == "ready" {
            self.preheat();
            event["provider"] = json!(if self.key.is_some() {
                "volcengine"
            } else {
                "local"
            });
            let _ = self.events.send(event);
            return;
        }
        if kind == "onset" {
            return self.begin(event);
        }
        let Some(s) = self.turn.as_mut() else { return };
        let failed = s.cloud.is_none() && s.final_text.is_none();
        if kind == "partial" {
            let text = event["text"].as_str().unwrap_or_default();
            let preview = !text.is_empty() && event["flushing"] != true;
            if preview {
                s.local_hint = text.to_owned();
            }
            if !failed {
                // Local prefixes may pre-plan but never supersede a primary hypothesis.
                if !preview || s.sealed.is_some() || text == s.last || !text.starts_with(&s.last) {
                    return;
                }
                event["speculative"] = json!(true);
            }
            event["provider"] = json!("local");
            let _ = self.events.send(event);
            return;
        }
        let end = matches!(kind, "final" | "empty");
        if !end && kind != "position" {
            return;
        }
        if end {
            s.endpoint = Some(event.clone());
        }
        let limit = event["endSample"].as_u64().unwrap_or(u64::MAX);
        if event["startSample"] != s.origin
            || limit < s.limit
            || limit > self.audio.bytes / 2
            || (s.sealed.is_some() && (!end || limit != s.limit))
        {
            return self.fail("clock");
        }
        if end {
            if failed || s.final_text.is_some() {
                return self.finish();
            }
            let _ = self.events.send(
                json!({"event":"partial","text":s.last,"provider":"volcengine",
                "audioMs":event["audioMs"],"flushing":true,"speculative":false}),
            );
        }
        if s.sealed.is_none() {
            s.limit = limit;
            if end || event["flushing"] == true {
                s.sealed = Some(Instant::now());
            }
            if let Err(reason) = s.pump(&self.audio) {
                self.fail(reason);
            }
        }
        if !end {
            let _ = self.events.send(event);
        }
    }
}

#[cfg(test)]
mod tests;
