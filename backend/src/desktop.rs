//! Session lifecycle for the native voice panel. All asynchronous startup replies
//! carry a generation. Stop retires a generation before mute or file flushing.
use crate::{
    Bridge,
    archive::{Log, ensure_space},
    av::Av,
    bridge::Native,
    computer::{Computer, Dialog},
    planner::Profile,
    speech::{self, Speech},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};
use tokio::{
    process::Command,
    sync::mpsc,
    time::{Instant, timeout},
};

#[derive(PartialEq, Eq, Debug, Clone, Copy)]
enum Phase {
    Idle,
    Checking,
    Starting,
    Listening,
    Text,
    Saving,
}
enum Update {
    Warm(bool),
    Permissions(Value),
    Configured(Result<Profile>),
    Typed(String, Result<Profile>),
    TextRecording(String, Value),
    TextSaved(Option<String>),
    Recording(Value),
    MicOpen,
    Ready(Value, tokio::sync::oneshot::Receiver<bool>),
    Video(bool),
    Context(u64, Option<String>),
    Speech(Value),
    Notice(String),
    Error(String),
    Saved(Option<String>),
}
type Sender = mpsc::UnboundedSender<(u64, Update)>;

// The visible Swift app reports AVAuthorizationStatus.authorized as 3.
// Older clients ask for microphone access during listen instead.
fn permissions_ready(state: &Value) -> bool {
    state["ax"] == true
        && state["screen"] == true
        && (state["enforceAll"] != true || state["mic"] == 3)
}

// Microphone buffers may arrive before the local recognizer has loaded. Group
// short tap buffers so even a slow cold launch fits in the speech queue. Keep
// original arrival times for speech-end measurements and never truncate words.
#[derive(Default)]
struct StartupAudio(Vec<(Instant, Vec<u8>)>);

impl StartupAudio {
    fn push(&mut self, mut data: &[u8], stamp: Instant) -> bool {
        const BLOCK: usize = 8192;
        while !data.is_empty() {
            if self.0.last().is_none_or(|(_, pcm)| pcm.len() == BLOCK) {
                if self.0.len() >= 100 {
                    return false;
                }
                self.0.push((stamp, Vec::with_capacity(BLOCK)));
            }
            let (time, pcm) = self.0.last_mut().unwrap();
            let count = data.len().min(BLOCK - pcm.len());
            *time = stamp;
            pcm.extend_from_slice(&data[..count]);
            data = &data[count..];
        }
        true
    }
    fn silence(&mut self) {
        // Manual takeover before ASR is ready invalidates earlier instructions.
        // Retain sample offsets so the screen, VAD, and recordings stay aligned.
        for (_, pcm) in &mut self.0 {
            pcm.fill(0);
        }
    }
}

struct Desktop {
    volc: Option<String>,
    log: Log,
    bridge: Bridge,
    computer: Computer,
    av: Av,
    generation: u64,
    phase: Phase,
    archive: Option<PathBuf>,
    speech: Option<Speech>,
    decoder: Option<speech::WarmDecoder>,
    startup_audio: StartupAudio,
    tx: Sender,
    ignored: bool,
    models_pending: bool,
    compose_pending: bool,
    release: Option<Instant>,
}
impl Desktop {
    fn listening(&self) -> bool {
        matches!(
            self.phase,
            Phase::Checking | Phase::Starting | Phase::Listening
        )
    }
    fn status(&self, phase: &str, text: &str, caption: &str) -> Value {
        let notice = if self.phase == Phase::Text {
            "文字指令 · 本机录屏，不使用麦克风"
        } else if self.volc.is_some() {
            "火山识别 · 指令和屏幕信息交给所选模型 · 本机录音录屏"
        } else {
            "本机识别 · 指令和屏幕信息交给所选模型 · 本机录音录屏"
        };
        json!({"op":"status","text":text,"phase":phase,"caption":caption,"notice":notice,"turns":self.computer.dialog.turns,"listening":self.listening(),"typingTask":self.phase == Phase::Text,"recording":self.archive.is_some()})
    }
    fn show(&self, phase: &str, text: &str, caption: &str) {
        self.bridge.send(self.status(phase, text, caption));
    }
    fn post(&self, task: impl Future<Output = Result<Update>> + Send + 'static) {
        let (tx, generation) = (self.tx.clone(), self.generation);
        tokio::spawn(async move {
            let event = task.await.unwrap_or_else(|e| Update::Error(e.to_string()));
            let _ = tx.send((generation, event));
        });
    }
    fn warm(&self) {
        let av = self.av.clone();
        self.post(async move { Ok(Update::Warm(av.warm().await.is_ok())) });
    }
    // Use the same round trip at launch and on every start. Preflight does
    // not open the microphone, record the screen, or ask for permissions.
    fn permissions(
        &self,
        stage: &'static str,
    ) -> impl Future<Output = Result<Value>> + Send + 'static {
        let start = Instant::now();
        let log = self.log.clone();
        let reply = self.bridge.request("permissions", json!({}));
        async move {
            let result = reply.await;
            let mut event =
                json!({"event":"native_check","stage":stage,"ms":start.elapsed().as_millis()});
            match &result {
                Ok(state) => {
                    for field in ["ax", "screen", "mic", "enforceAll"] {
                        event[field] = state[field].clone();
                    }
                }
                Err(err) => event["error"] = json!(err.to_string()),
            }
            log.event(event);
            result
        }
    }
    // A typed turn uses the same planner and dialogue, but never starts ASR,
    // or the microphone. Its silent recording lasts exactly one task.
    fn start_text(&mut self, input: &str) {
        let text = input.trim();
        if self.phase != Phase::Idle
            || self.models_pending
            || text.is_empty()
            || text.chars().count() > 8192
        {
            return;
        }
        self.generation += 1;
        self.phase = Phase::Text;
        self.ignored = false;
        self.show("working", "正在处理文字指令", "");
        let text = text.to_owned();
        let profile = self
            .bridge
            .request("modelProfile", json!({"textOnly":true}));
        self.post(async move { Ok(Update::Typed(text, profile.await.and_then(Profile::parse))) });
    }

    fn finish_text(&mut self, message: Option<String>) {
        if self.phase != Phase::Text {
            return;
        }
        self.generation += 1;
        let idle = Computer::idle(self.bridge.clone(), self.log.clone());
        let interrupted = self.computer.active();
        self.computer.dialog = std::mem::replace(&mut self.computer, idle).close();
        if self.archive.is_some() {
            let notice = message.or_else(|| (!interrupted).then(|| "已完成".into()));
            self.save_recording(true, notice);
        } else {
            // Cancelled during profile lookup, before capture was requested.
            self.phase = Phase::Idle;
            self.show("paused", message.as_deref().unwrap_or("已暂停"), "");
        }
    }

    fn compose(&mut self) {
        self.finish_text(None);
        if self.phase == Phase::Idle {
            self.show("paused", "等待文字指令", "");
            self.bridge.send(json!({"op":"openText"}));
        } else {
            // Do not expose the editor or its draft in an ongoing recording.
            self.compose_pending = true;
            if self.listening() {
                self.pause(None);
            }
        }
    }
    fn start(&mut self) {
        if self.phase != Phase::Idle || self.models_pending {
            return;
        }
        self.generation += 1;
        self.phase = Phase::Checking;
        self.ignored = false;
        self.show("starting", "正在检查麦克风、录屏和辅助功能…", "");
        self.log.event(json!({"event":"start_requested"}));
        let permissions = self.permissions("start");
        self.post(async move { Ok(Update::Permissions(permissions.await?)) });
    }
    fn prepare_model(&mut self, p: Value) -> Result<()> {
        if p["enforceAll"] == true && !permissions_ready(&p) {
            // Nothing has started yet. Leave the panel idle and invalidate
            // this attempt without sending any audio or recording commands.
            self.generation += 1;
            self.phase = Phase::Idle;
            self.av.close();
            self.show("ready", "Terra", "");
            self.bridge.send(json!({"op":"request"}));
            return Ok(());
        }
        let missing = match (p["ax"] == true, p["screen"] == true) {
            (false, false) => Some("辅助功能和屏幕录制"),
            (false, true) => Some("辅助功能"),
            (true, false) => Some("屏幕录制"),
            (true, true) => None,
        };
        if let Some(permission) = missing {
            self.pause(Some(format!("请在系统设置允许{permission}，再重启 Terra")));
            self.bridge.send(json!({"op":"request"}));
            return Ok(());
        }
        let choice = self.bridge.request("modelProfile", json!({}));
        self.post(async move { Ok(Update::Configured(choice.await.and_then(Profile::parse))) });
        Ok(())
    }
    fn start_recording(&mut self, mut profile: Profile) -> Result<()> {
        self.log.protect(&profile.key)?;
        // The speech credential belongs only to the local speech lane. Never
        // forward it to a custom model, even when both are selected together.
        self.volc = profile.volc_key.take();
        if let Some(key) = &self.volc {
            self.log.protect(key)?;
        }
        let selection = profile.public();
        self.phase = Phase::Starting;
        self.release = None;
        self.computer.configure(profile);
        self.computer.warm();
        self.warm();
        let dir = self.log.start()?;
        self.archive = Some(dir.clone());
        self.log.event(
            json!({"event":"starting","mode":"computer","planner":selection,"speech":if self.volc.is_some() {"volcengine"} else {"local"},"contextTurns":self.computer.dialog.turns}),
        );
        self.show("starting", "正在启动屏幕视频流和语音…", "");
        let started = self.bridge.request("recordStart", json!({"directory":dir}));
        self.post(async move { Ok(Update::Recording(started.await?)) });
        Ok(())
    }
    fn start_speech(&mut self, mut stats: Value) {
        stats["event"] = json!("recording");
        self.log.event(stats);
        let (events, mut rx) = mpsc::unbounded_channel();
        let (tx, generation, log) = (self.tx.clone(), self.generation, self.log.clone());
        let notify = tx.clone();
        let trace = std::sync::Arc::new(move |e: Value| {
            if e["event"] == "asr_fallback" {
                let _ = notify.send((generation, Update::Notice("本句使用本机识别".into())));
            }
            log.event(e);
        });
        let screen = self
            .bridge
            .request("computerFrame", json!({"preview":true}));
        self.speech = Some(speech::start_warm(
            self.volc.clone(),
            events,
            trace,
            self.decoder.take(),
        ));
        // Queue listen synchronously after all checks and recordStart. A stop
        // always queues mute after listen, even when the decoder is still cold.
        let listen = self.bridge.request("listen", json!({}));
        tokio::spawn(async move {
            let (frame_tx, frame_rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let _ = frame_tx.send(screen.await.is_ok_and(|f| f["jpeg"].is_string()));
            });
            if let Err(error) = listen.await {
                let _ = tx.send((generation, Update::Error(error.to_string())));
                return;
            }
            let _ = tx.send((generation, Update::MicOpen));
            let mut first_frame = Some(frame_rx);
            while let Some(e) = rx.recv().await {
                if e["event"] == "ready" {
                    if let Some(frame) = first_frame.take()
                        && tx.send((generation, Update::Ready(e, frame))).is_err()
                    {
                        return;
                    }
                } else if tx.send((generation, Update::Speech(e))).is_err() {
                    return;
                }
            }
            let _ = tx.send((
                generation,
                Update::Error("语音中断 · 点击开始语音重试".into()),
            ));
        });
    }
    fn audio(&mut self, data: Vec<u8>) {
        let Some(speech) = &self.speech else { return };
        let now = Instant::now();
        self.av.audio(&data);
        let queued = if self.phase == Phase::Starting {
            self.startup_audio.push(&data, now)
        } else {
            speech.audio_at(&data, now);
            true
        };
        if self.archive.is_some() {
            self.log.audio(data);
        }
        if !queued {
            self.pause(Some("语音识别启动超时 · 已暂停，请重试".into()));
        }
    }
    fn pause(&mut self, message: Option<String>) {
        if self.phase == Phase::Text {
            if let Some(reason) = &message {
                self.log.event(json!({"event":"failure","reason":reason}));
            }
            self.finish_text(message);
            return;
        }
        if self.phase == Phase::Saving {
            return;
        }
        self.generation += 1;
        self.release = None;
        self.speech = None;
        self.startup_audio.0.clear();
        self.volc = None;
        self.av.close();
        let idle = Computer::idle(self.bridge.clone(), self.log.clone());
        let previous = std::mem::replace(&mut self.computer, idle);
        self.computer.dialog = previous.close();
        self.log.event(json!({"event":"pause","reason":message.as_deref().unwrap_or("已暂停 · 保留会话，点击继续语音")}));
        self.save_recording(false, message);
    }
    // Keep the archive open through the native MP4 finalization callback.
    // Saving gates the next recording, editor, settings window and application exit.
    fn save_recording(&mut self, typed: bool, message: Option<String>) {
        self.phase = Phase::Saving;
        self.show("saving", "正在保存本机回放…", "");
        let mute = (!typed).then(|| self.bridge.request("mute", json!({})));
        let stop = self
            .archive
            .as_ref()
            .map(|_| self.bridge.request("recordStop", json!({})));
        let log = self.log.clone();
        self.post(async move {
            let mut outcome = message;
            if let Some(mute) = mute {
                let _ = mute.await;
            }
            if let Some(stop) = stop {
                match stop.await {
                    Ok(mut e) => {
                        e["event"] = json!("recording_end");
                        log.event(e);
                    }
                    Err(e) => {
                        log.event(json!({"event":"failure","reason":e.to_string()}));
                        outcome = Some(format!("录屏保存异常 · {e}"));
                    }
                }
                let saved = if typed {
                    log.finish_text()
                } else {
                    log.finish()
                };
                if !matches!(saved.await, Ok(Ok(_))) {
                    outcome = Some("无法生成本机回放".into());
                }
            }
            Ok(if typed {
                Update::TextSaved(outcome)
            } else {
                Update::Saved(outcome)
            })
        });
    }
    fn transcript(&mut self, e: Value) {
        let text = e["text"].as_str().unwrap_or_default();
        match e["event"].as_str().unwrap_or_default() {
            "onset" => {
                self.ignored = false;
                let id = self.log.next_request();
                self.log.event(e.clone());
                self.computer.begin(id);
                self.av.begin(id, &e);
                self.show("speaking", "正在听…", "");
                let front = self.bridge.request("front", json!({}));
                self.post(async move {
                    let app = timeout(Duration::from_millis(65), front)
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .and_then(|v| v["app"].as_str().map(str::to_owned));
                    Ok(Update::Context(id, app))
                });
            }
            "position" if !self.ignored => self.av.advance(&e),
            "partial" => {
                self.log.event(e.clone());
                if self.ignored {
                    return;
                }
                if e["flushing"] != true && !text.is_empty() {
                    let prefix = if e["speculative"] == true {
                        "预听"
                    } else {
                        "正在听"
                    };
                    self.show("speaking", &format!("{prefix} · {text}"), text);
                }
                self.computer.transcript(&e, None);
            }
            "final" | "empty" => {
                if self.ignored {
                    self.log.event(
                        json!({"event":"utterance","role":"ignored","text":text,"reason":"manual"}),
                    );
                    return;
                }
                if text.trim().is_empty() || e["event"] == "empty" {
                    self.av.cancel("empty");
                    self.computer.empty();
                    self.log.event(json!({"event":"empty_audio"}));
                    if self.computer.active() {
                        self.show("working", "继续执行…", "");
                    } else {
                        self.show("listening", "正在听…", "");
                    }
                    return;
                }
                let summary = self.av.finish_live(&e);
                self.computer.transcript(&e, Some(summary));
                self.show("working", &format!("Terra · {text}"), text);
            }
            "error" => self.pause(Some(
                e["message"].as_str().unwrap_or("语音中断").to_string(),
            )),
            _ => {}
        }
    }
    fn update(&mut self, generation: u64, event: Update) -> Result<()> {
        if generation != self.generation {
            return Ok(());
        }
        match event {
            Update::Warm(ready) => {
                if self.phase == Phase::Idle {
                    if ready {
                        self.log.event(json!({"event":"av_warm"}));
                        self.show("ready", "已就绪", "");
                    } else {
                        self.show("notice", "本机摘要未就绪", "");
                    }
                    self.release = Some(Instant::now() + Duration::from_secs(300));
                } else if !ready {
                    self.log
                        .event(json!({"event":"av_deferred","reason":"warm_failed"}));
                }
            }
            Update::Permissions(p) => self.prepare_model(p)?,
            Update::Typed(text, Ok(profile)) => {
                self.log.protect(&profile.key)?;
                self.archive = Some(self.log.start()?);
                let request = self.log.next_request();
                self.log
                    .event(json!({"event":"starting","mode":"computer","input":"text",
                    "planner":profile.public(),"contextTurns":self.computer.dialog.turns}));
                self.computer.configure(profile);
                self.computer.begin(request);
                // Keep the prompt even if the user interrupts during capture startup.
                self.log
                    .event(json!({"event":"utterance","provider":"text","text":text,
                    "contextTurns":self.computer.dialog.turns}));
                let start = self.bridge.request(
                    "recordStart",
                    json!({
                        "directory":self.archive,"textOnly":true
                    }),
                );
                self.post(async move { Ok(Update::TextRecording(text, start.await?)) });
            }
            Update::TextRecording(text, mut stats) => {
                stats["event"] = json!("recording");
                self.log.event(stats);
                self.show("working", "正在执行文字指令", "");
                self.computer.transcript(
                    &json!({"event":"final","provider":"text","text":text}),
                    None,
                );
            }
            Update::Typed(_, Err(error)) => {
                self.finish_text(None);
                self.show("notice", "请检查模型设置", "");
                self.bridge
                    .send(json!({"op":"openModels","message":error.to_string()}));
            }
            Update::Configured(Ok(profile)) => self.start_recording(profile)?,
            Update::Configured(Err(error)) => {
                self.phase = Phase::Idle;
                self.show("notice", "请检查模型设置", "");
                self.bridge
                    .send(json!({"op":"openModels","message":error.to_string()}));
            }
            Update::Recording(stats) => self.start_speech(stats),
            Update::MicOpen => {
                self.log.event(json!({"event":"mic_open"}));
                self.show("notice", "已开麦 · 正在准备识别", "");
            }
            Update::Ready(mut e, video) => {
                self.phase = Phase::Listening;
                let mut buffered = 0;
                if let Some(speech) = &self.speech {
                    for (stamp, pcm) in self.startup_audio.0.drain(..) {
                        buffered += pcm.len();
                        speech.audio_at(&pcm, stamp);
                    }
                }
                e["bufferedMs"] = json!(buffered / 32);
                self.log.event(e);
                self.show("listening", "正在听 · Esc 暂停", "");
                self.post(async move { Ok(Update::Video(video.await.unwrap_or(false))) });
            }
            Update::Video(video) => {
                self.log
                    .event(json!({"event":"av_ready","videoReady":video}));
                if !video && !self.computer.active() {
                    self.show("notice", "正在听 · 等待屏幕画面，Esc 暂停", "");
                }
            }
            Update::Context(id, app) if self.log.request() == id && !self.ignored => {
                if let Some(speech) = &self.speech {
                    speech.context(self.computer.dialog.speech_lines(), app);
                }
            }
            Update::Speech(e) => self.transcript(e),
            Update::Notice(msg) if !self.ignored => self.show("notice", &msg, ""),
            Update::Error(msg) => self.pause(Some(msg)),
            Update::Saved(message) | Update::TextSaved(message) => {
                self.archive = None;
                self.phase = Phase::Idle;
                if std::mem::take(&mut self.models_pending) {
                    self.bridge.send(json!({"op":"openModels"}));
                }
                if std::mem::take(&mut self.compose_pending) {
                    self.bridge.send(json!({"op":"openText"}));
                }
                if let Some(msg) = message {
                    self.show("notice", &msg, "");
                } else {
                    self.show("paused", "已暂停 · 保留会话，点击继续语音", "");
                }
            }
            _ => {}
        }
        Ok(())
    }
    fn control(&mut self, event: Value) {
        if event["event"] == "takeover" && self.phase == Phase::Starting {
            self.startup_audio.silence();
        }
        match event["event"].as_str().unwrap_or_default() {
            "compose" => self.compose(),
            "text" => self.start_text(event["text"].as_str().unwrap_or("")),
            "reply_placed" => self.log.event(event),
            "permission_change" => {
                let revoked = !permissions_ready(&event);
                if self.phase == Phase::Text && (event["screen"] != true || event["ax"] != true) {
                    self.pause(Some("屏幕录制或辅助功能权限已关闭".into()));
                }
                self.log.event(event);
                if revoked && self.listening() {
                    // Retire pending permission/recorder/ASR replies before
                    // closing the archive. Restoring access never starts it.
                    self.pause(None);
                }
            }
            "models" => {
                self.compose_pending = false;
                self.finish_text(None);
                if self.phase == Phase::Idle {
                    self.bridge.send(json!({"op":"openModels"}));
                } else {
                    self.models_pending = true;
                    if self.listening() {
                        self.pause(None);
                    }
                }
            }
            "modelsUnavailable" => {
                self.compose_pending = false;
                self.finish_text(None);
                self.decoder = None;
                self.release = None;
                if self.listening() {
                    self.pause(Some("本机模型不完整，已暂停".into()));
                } else {
                    self.av.close();
                }
            }
            "stop" | "toggle" | "takeover" if self.phase == Phase::Text => {
                self.pause(None);
            }
            "toggle" if !self.listening() => self.start(),
            "stop" | "toggle" if self.listening() => self.pause(None),
            "recordError" if self.phase == Phase::Text => {
                self.pause(Some(event["message"].as_str().unwrap_or("录屏中断").into()))
            }
            "micError" | "recordError" if self.listening() => {
                self.pause(Some(event["message"].as_str().unwrap_or("录制中断").into()))
            }
            "reset" => {
                self.finish_text(None);
                self.computer.cancel("reset");
                self.computer.dialog = Dialog::default();
                self.log.event(json!({"event":"reset"}));
                if self.listening() {
                    self.pause(Some("记忆已清空 · 录制已保存，点击开始语音".into()));
                } else {
                    self.show("notice", "记忆已清空 · 之前的本机回放仍保留", "");
                }
            }
            "takeover"
                if self.listening()
                    && (self.computer.active() || self.computer.dialog.turns > 0) =>
            {
                let active = self.computer.active();
                // Changes outside a running turn invalidate the old screen context.
                // On Windows they must not cancel idle speech or report a takeover.
                if cfg!(windows) && !active {
                    self.computer.dialog.manual();
                    return;
                }
                self.ignored = true;
                self.computer.cancel("manual");
                self.av.cancel("manual");
                if let Some(s) = &self.speech {
                    s.cancel_turn();
                }
                if self.computer.dialog.manual() || active {
                    let mut record = json!({"event":"manual"});
                    if let Some(source @ ("keyboard" | "button" | "wheel")) =
                        event["source"].as_str()
                    {
                        record["source"] = json!(source);
                    }
                    self.log.event(record);
                    self.show("notice", "已接管 · 保留上下文，可以接着说", "");
                }
            }
            "replay" if self.phase == Phase::Idle => {
                if let Some(path) = self.log.latest() {
                    tokio::spawn(async move {
                        #[cfg(unix)]
                        let mut open = Command::new("/usr/bin/open");
                        #[cfg(windows)]
                        let mut open = Command::new(
                            std::path::PathBuf::from(
                                std::env::var_os("WINDIR").unwrap_or_default(),
                            )
                            .join("explorer.exe"),
                        );
                        let _ = open.arg(path).status().await;
                    });
                } else {
                    self.show("notice", "暂无回放，完成文字任务或暂停语音后可查看", "");
                }
            }
            _ => {}
        }
    }
}

pub async fn run(bridge: Bridge, mut native: mpsc::Receiver<Native>, root: PathBuf) -> Result<()> {
    #[cfg(unix)]
    use tokio::signal::unix::{SignalKind, signal};
    #[cfg(unix)]
    let (mut term, mut hup, mut interrupt) = (
        signal(SignalKind::terminate())?,
        signal(SignalKind::hangup())?,
        signal(SignalKind::interrupt())?,
    );
    let shutdown = async move {
        #[cfg(unix)]
        tokio::select! { _=term.recv()=>{}, _=hup.recv()=>{}, _=interrupt.recv()=>{} }
        #[cfg(windows)]
        std::future::pending::<()>().await;
    };
    tokio::pin!(shutdown);
    let (mut exiting, mut closed) = (false, false);
    let (errors, mut failures) = mpsc::unbounded_channel();
    let log = Log::new(root, vec![], errors)?;
    let (tx, mut updates) = mpsc::unbounded_channel();
    let computer = Computer::idle(bridge.clone(), log.clone());
    let av = Av::new(bridge.clone(), log.trace());
    let mut app = Desktop {
        bridge,
        volc: None,
        log,
        computer,
        av,
        generation: 0,
        phase: Phase::Idle,
        archive: None,
        speech: None,
        decoder: None,
        startup_audio: StartupAudio::default(),
        tx,
        ignored: false,
        models_pending: false,
        compose_pending: false,
        release: None,
    };
    app.log
        .event(json!({"event":"launch","mode":"computer","backend":"rust"}));
    app.show("boot", "Terra", "");
    if crate::bundle_contents().is_some() {
        let preflight = app.permissions("launch");
        tokio::spawn(async move {
            let _ = preflight.await;
        });
    }
    app.decoder = Some(speech::prewarm());
    app.release = Some(Instant::now() + Duration::from_secs(300));
    app.warm();
    let mut check = tokio::time::interval(Duration::from_secs(5));
    println!("Terra Voice ready · Rust · ⌃⌥Space / Esc");
    loop {
        tokio::select! {
            biased;
            _=&mut shutdown, if !exiting=>exiting=true,
            n=native.recv(),if !closed=>match n{
                None|Some(Native::Closed)=>{closed=true;exiting=true;}
                Some(Native::Event(e)) if e["event"]=="quit"=>exiting=true,
                Some(Native::Event(e)) if !exiting=>app.control(e),
                Some(Native::Audio(data)) if app.listening() => app.audio(data),
                _=>{}
            },
            Some((generation,event))=updates.recv()=>{
                let saved = matches!(event, Update::Saved(_)) && generation == app.generation;
                if let Err(err)=app.update(generation,event){app.pause(Some(err.to_string()));}
                if saved && !exiting && app.phase == Phase::Idle {
                    app.decoder = Some(speech::prewarm());
                    app.release = Some(Instant::now() + Duration::from_secs(300));
                }
            }
            result=app.computer.step()=>if let Some(reply)=result{
                // Freeze the current observation for placement before stopping capture.
                let mut status=app.status("result",&reply.text,"");
                status["typingTask"]=json!(false);
                if app.phase == Phase::Text { status["recording"]=json!(false); }
                status["layout"]=reply.layout;
                app.bridge.send(status);
                app.finish_text(None);
            },
            Some(msg)=failures.recv()=>{
                if app.listening() || app.phase == Phase::Text {
                    app.pause(Some(msg));
                } else {
                    app.show("notice", &msg, "");
                }
            },
            _=check.tick()=>{
                if app.phase == Phase::Idle && app.release.is_some_and(|d|d<=Instant::now()){
                    app.release=None;
                    app.av.close();
                    app.decoder=None;
                }
                if (app.listening() || app.phase == Phase::Text)
                    && let Some(dir) = &app.archive && let Err(e) = ensure_space(dir) {
                    app.pause(Some(e.to_string()));
                }
            }
        }
        if exiting {
            app.finish_text(None);
            if app.phase == Phase::Idle {
                break;
            }
            if app.listening() {
                app.pause(None);
            }
        }
    }
    app.av.close();
    app.log.event(json!({"event":"quit"}));
    app.log.flush().await;
    app.bridge.send(json!({"op":"exit"}));
    if closed {
        anyhow::bail!("Terra 原生窗口已关闭")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::Planner;
    use std::sync::{Arc, Mutex};
    type Calls = Arc<Mutex<Vec<Value>>>;
    fn setup(
        tmp: &tempfile::TempDir,
        permissions: Value,
    ) -> (Desktop, mpsc::UnboundedReceiver<(u64, Update)>, Calls) {
        let (errors, _) = mpsc::unbounded_channel();
        let log = Log::new(tmp.path().to_path_buf(), vec![], errors).unwrap();
        let ops = Arc::new(Mutex::new(vec![]));
        let requests = ops.clone();
        let bridge = Bridge::mock(move |msg| {
            requests.lock().unwrap().push(msg.clone());
            if msg["op"] == "permissions" {
                permissions.clone()
            } else {
                json!({})
            }
        });
        let (tx, rx) = mpsc::unbounded_channel();
        let av = Av::new(bridge.clone(), log.trace());
        let computer = Computer::new(
            Dialog::default(),
            bridge.clone(),
            log.clone(),
            std::array::from_fn(|_| Planner::mock(|_| vec![])),
        );
        let app = Desktop {
            bridge,
            volc: None,
            log,
            computer,
            av,
            generation: 0,
            phase: Phase::Idle,
            archive: None,
            speech: None,
            decoder: None,
            startup_audio: StartupAudio::default(),
            tx,
            ignored: false,
            models_pending: false,
            compose_pending: false,
            release: None,
        };
        (app, rx, ops)
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_manual_input_only_interrupts_active_turns() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, _, calls) = setup(&tmp, json!({}));
        app.phase = Phase::Listening;
        app.computer.dialog.turns = 1;
        let click = json!({"event":"takeover", "source":"button"});
        app.control(click.clone());
        assert!(!app.ignored);
        app.computer.begin(2);
        assert!(app.computer.active());
        app.control(click.clone());
        assert!(app.ignored);
        assert!(!app.computer.active());
        app.control(click);
        tokio::task::yield_now().await;
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|v| v["phase"] == "notice")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn startup_audio_is_contiguous_and_can_be_cancelled_before_ready() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, _, _) = setup(&tmp, json!({}));
        app.phase = Phase::Starting;
        let t = Instant::now();
        for _ in 0..1000 {
            assert!(app.startup_audio.push(&[13; 640], t));
        }
        assert!(app.startup_audio.0.len() < 100);
        let bytes = |audio: &StartupAudio| {
            audio
                .0
                .iter()
                .flat_map(|(_, b)| b.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(bytes(&app.startup_audio), vec![13; 640000]);
        app.control(json!({"event":"takeover"}));
        assert!(
            app.startup_audio
                .push(&[21; 1280], t + Duration::from_millis(40))
        );
        let data = bytes(&app.startup_audio);
        assert_eq!(data[..640000], vec![0; 640000]);
        assert_eq!(data[640000..], vec![21; 1280]);
        assert_eq!(
            app.startup_audio.0.last().unwrap().0,
            t + Duration::from_millis(40)
        );
        assert!(!app.startup_audio.push(&vec![0; 200000], t));
        app.control(json!({"event":"stop"}));
        assert!(app.startup_audio.0.is_empty());
    }

    #[tokio::test]
    #[ignore = "needs local Python models and a synthetic TERRA_TEST_PCM"]
    async fn early_speech_reaches_cold_decoder_with_no_user_devices() {
        let pcm = std::fs::read(std::env::var_os("TERRA_TEST_PCM").unwrap()).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, calls) = setup(&tmp, json!({}));
        app.phase = Phase::Starting;
        app.start_speech(json!({}));
        // Feed the entire synthetic utterance before processing any ready event.
        app.audio(vec![0; 8192]);
        for block in pcm.chunks(640) {
            app.audio(block.to_vec());
        }
        app.audio(vec![0; 32000]);
        assert!(!app.startup_audio.0.is_empty());
        let mut opened = false;
        let mut partial = false;
        timeout(Duration::from_secs(30), async {
            loop {
                let (id, event) = rx.recv().await.unwrap();
                match event {
                    Update::MicOpen => opened = true,
                    Update::Ready(..) => assert!(opened),
                    Update::Speech(ref e) if e["event"] == "final" => {
                        assert!(partial && app.phase == Phase::Listening);
                        assert_eq!(e["provider"], "local");
                        assert!(!e["text"].as_str().unwrap().is_empty());
                        break;
                    }
                    Update::Speech(ref e) => {
                        assert_ne!(e["event"], "error");
                        partial |= e["event"] == "partial";
                        continue; // Don't forward synthetic text to the planner.
                    }
                    Update::Error(e) => panic!("{e}"),
                    _ => {}
                }
                app.update(id, event).unwrap();
            }
        })
        .await
        .unwrap();
        assert!(app.startup_audio.0.is_empty());
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|call| call["op"] == "listen")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn model_settings_wait_for_capture_shutdown_and_retire_inflight_profiles() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(&tmp, json!({"ax":true,"screen":true}));
        app.phase = Phase::Listening;
        app.computer.dialog.turns = 3;
        app.archive = Some(app.log.start().unwrap());
        let old = app.generation;
        app.control(json!({"event":"models"}));
        assert_eq!(app.phase, Phase::Saving);
        app.bridge.ask("barrier", json!({})).await.unwrap();
        assert!(!ops.lock().unwrap().iter().any(|r| r["op"] == "openModels"));
        app.update(old, Update::Configured(Err(anyhow::anyhow!("late reply"))))
            .unwrap();
        let (id, saved) = timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        app.update(id, saved).unwrap();
        assert_eq!(app.phase, Phase::Idle);
        assert_eq!(app.computer.dialog.turns, 3);
        app.bridge.ask("barrier", json!({})).await.unwrap();
        let ops = ops.lock().unwrap();
        let order: Vec<_> = ops
            .iter()
            .map(|v| v["op"].as_str().unwrap())
            .filter(|op| ["mute", "recordStop", "openModels"].contains(op))
            .collect();
        assert_eq!(order, ["mute", "recordStop", "openModels"]);
    }

    #[tokio::test]
    async fn unavailable_model_profile_keeps_voice_idle_without_starting_default_model() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(
            &tmp,
            json!({"ax":true,"screen":true,"mic":3,"enforceAll":true}),
        );
        app.control(json!({"event":"toggle"}));
        for _ in 0..2 {
            let (id, e) = timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.update(id, e).unwrap();
        }
        app.bridge.ask("barrier", json!({})).await.unwrap();
        let ops = ops.lock().unwrap();
        assert!(ops.iter().any(|r| r["op"] == "openModels"));
        assert!(
            !ops.iter()
                .any(|r| r["op"] == "recordStart" || r["op"] == "listen")
        );
        assert_eq!(app.phase, Phase::Idle);
    }

    #[test]
    fn microphone_approval_is_required_only_for_visible_clients() {
        let mut p = json!({"ax":true,"screen":true});
        assert!(permissions_ready(&p));
        p["enforceAll"] = json!(true);
        assert!(!permissions_ready(&p));
        for mic in [0, 1, 2, 3] {
            p["mic"] = json!(mic);
            assert_eq!(permissions_ready(&p), mic == 3);
        }
    }

    #[tokio::test]
    async fn missing_permissions_open_the_panel_without_capture() {
        for granted in 0..7 {
            let tmp = tempfile::tempdir().unwrap();
            let p = json!({"enforceAll":true,"ax":granted & 1 != 0,"screen":granted & 2 != 0,
                "mic":if granted & 4 != 0 {3} else {2}});
            let (mut app, mut rx, ops) = setup(&tmp, p);
            app.control(json!({"event":"toggle"}));
            let (id, e) = timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.update(id, e).unwrap();
            assert_eq!(app.phase, Phase::Idle);
            assert!(app.speech.is_none() && app.archive.is_none());
            // A bridge round trip also drains the earlier one-way messages.
            app.bridge.ask("barrier", json!({})).await.unwrap();
            let calls = ops.lock().unwrap();
            let controls: Vec<_> = calls
                .iter()
                .filter_map(|e| e["op"].as_str())
                .filter(|op| *op != "status")
                .collect();
            assert_eq!(controls, ["permissions", "request", "barrier"]);
        }
    }

    #[tokio::test]
    async fn revocation_retires_pending_replies_and_recovery_stays_idle() {
        let ready =
            json!({"event":"permission_change","enforceAll":true,"ax":true,"screen":true,"mic":3});
        for (phase, field) in [
            (Phase::Checking, "mic"),
            (Phase::Starting, "screen"),
            (Phase::Listening, "ax"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let (mut app, mut rx, ops) = setup(&tmp, ready.clone());
            app.phase = phase;
            if phase != Phase::Checking {
                app.archive = Some(app.log.start().unwrap());
                app.log.audio(vec![0; 640]);
            }
            let stale = app.generation;
            let mut missing = ready.clone();
            missing[field] = if field == "mic" {
                json!(2)
            } else {
                json!(false)
            };
            app.control(missing.clone());
            app.control(missing);
            app.control(ready.clone());
            assert_eq!(app.phase, Phase::Saving);
            app.update(stale, Update::Permissions(ready.clone()))
                .unwrap();
            app.update(stale, Update::Recording(json!({}))).unwrap();
            let (_, video) = tokio::sync::oneshot::channel();
            app.update(stale, Update::Ready(json!({}), video)).unwrap();
            let (id, e) = timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.update(id, e).unwrap();
            app.update(stale, Update::Video(true)).unwrap();
            app.control(ready.clone());
            assert_eq!(app.phase, Phase::Idle);
            assert!(app.archive.is_none() && app.speech.is_none());
            assert_eq!(app.log.latest().is_some(), phase != Phase::Checking);
            app.bridge.ask("barrier", json!({})).await.unwrap();
            let calls = ops.lock().unwrap();
            assert_eq!(calls.iter().filter(|e| e["op"] == "mute").count(), 1);
            assert_eq!(
                calls.iter().filter(|e| e["op"] == "recordStop").count(),
                usize::from(phase != Phase::Checking)
            );
            assert!(!calls.iter().any(|e| matches!(
                e["op"].as_str(),
                Some("listen" | "recordStart" | "permissions")
            )));
        }
    }

    #[tokio::test]
    async fn interrupted_text_turns_save_separate_replays_without_audio() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(&tmp, json!({}));
        let mut dirs = vec![];
        for event in ["stop", "takeover", "modelsUnavailable"] {
            let profile = Profile::parse(json!({
                "provider":"chat","model":"mock","baseUrl":"http://127.0.0.1:1/v1"
            }))
            .unwrap();
            app.phase = Phase::Text;
            app.update(app.generation, Update::Typed(event.into(), Ok(profile)))
                .unwrap();
            assert_eq!(app.status("working", "", "")["recording"], true);
            let (id, start) = rx.recv().await.unwrap();
            if event != "stop" {
                app.update(id, start).unwrap();
            }
            let dir = app.archive.clone().unwrap();
            app.log.event(json!({"event":"model_input","image":"YWJj"}));
            app.control(json!({"event":event}));
            assert_eq!(app.phase, Phase::Saving);
            // An old capture callback must never launch a task after cancellation.
            app.update(id, Update::TextRecording("stale".into(), json!({})))
                .unwrap();
            let (id, saved) = rx.recv().await.unwrap();
            assert!(matches!(saved, Update::TextSaved(_)));
            app.update(id, saved).unwrap();
            assert_eq!(app.phase, Phase::Idle);
            assert!(app.archive.is_none());
            dirs.push((dir, event));
        }
        let ops = ops.lock().unwrap();
        assert_eq!(
            ops.iter()
                .filter(|e| e["op"] == "recordStart" && e["textOnly"] == true)
                .count(),
            3
        );
        assert_eq!(ops.iter().filter(|e| e["op"] == "recordStop").count(), 3);
        assert!(!ops.iter().any(|e| e["op"] == "listen" || e["op"] == "mute"));
        for (dir, event) in dirs {
            let html = std::fs::read_to_string(dir.join("replay.html")).unwrap();
            let data = std::fs::read_to_string(dir.join("events.jsonl")).unwrap();
            let events: Vec<Value> = data
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(events[0]["input"], "text");
            let prompts: Vec<_> = events
                .iter()
                .filter(|e| e["event"] == "utterance")
                .collect();
            assert_eq!(prompts.len(), 1);
            assert_eq!(prompts[0]["text"], event);
            assert!(events.iter().any(|e| e["event"] == "interrupted"));
            assert_eq!(events.last().unwrap()["event"], "recording_end");
            assert_eq!(
                events.iter().filter(|e| e["event"] == "recording").count(),
                usize::from(event != "stop")
            );
            assert!(!data.contains("mic_stop") && !data.contains("speech_final"));
            assert!(!dir.join("mic.wav").exists());
            let frame = events.iter().find_map(|e| e["preview"].as_str()).unwrap();
            assert!(html.contains(frame) && dir.join(frame).is_file());
        }
    }

    #[tokio::test]
    async fn composing_waits_for_recording_and_text_does_not_start_audio() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(&tmp, json!({}));
        app.phase = Phase::Listening;
        app.archive = Some(app.log.start().unwrap());
        app.control(json!({"event":"compose"}));
        assert_eq!(app.phase, Phase::Saving);
        let (id, event) = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(!ops.lock().unwrap().iter().any(|e| e["op"] == "openText"));
        app.update(id, event).unwrap();
        assert_eq!(app.phase, Phase::Idle);
        for text in ["  ", &"a".repeat(8193)] {
            app.control(json!({"event":"text","text":text}));
            assert_eq!(app.phase, Phase::Idle);
        }
        app.control(json!({"event":"text","text":"帮我看看"}));
        assert_eq!(app.phase, Phase::Text);
        assert!(!app.listening());
        app.control(json!({"event":"stop"}));
        let (id, stale) = rx.recv().await.unwrap();
        app.update(id, stale).unwrap();
        assert_eq!(app.phase, Phase::Idle);
        app.bridge.ask("barrier", json!({})).await.unwrap();
        let calls = ops.lock().unwrap();
        assert!(calls.iter().any(|e| e["op"] == "openText"));
        assert!(
            calls
                .iter()
                .any(|e| e["op"] == "modelProfile" && e["textOnly"] == true)
        );
        assert!(!calls.iter().any(|e| matches!(
            e["op"].as_str(),
            Some("listen" | "recordStart" | "openModels")
        )));
    }

    #[tokio::test]
    async fn model_loss_pauses_and_retires_pending_input() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(&tmp, json!({}));
        app.phase = Phase::Listening;
        app.archive = Some(app.log.start().unwrap());
        let generation = app.generation;
        app.control(json!({"event":"modelsUnavailable"}));
        assert_eq!(app.phase, Phase::Saving);
        assert_ne!(generation, app.generation);
        assert!(!app.listening());
        let (id, event) = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        app.update(id, event).unwrap();
        assert_eq!(app.phase, Phase::Idle);
        assert!(app.archive.is_none());
        let calls = ops.lock().unwrap();
        for op in ["mute", "recordStop"] {
            assert_eq!(calls.iter().filter(|e| e["op"] == op).count(), 1);
        }
        assert!(!calls.iter().any(|e| e["op"] == "listen"));
    }

    #[tokio::test]
    async fn pause_retires_permissions_and_pending_mic_start_then_shutdown_flushes() {
        let tmp = tempfile::tempdir().unwrap();
        let (mut app, mut rx, ops) = setup(&tmp, json!({"ax":true,"screen":true}));
        app.control(json!({"event":"toggle"}));
        let stale = app.generation;
        app.control(json!({"event":"stop"}));
        app.control(json!({"event":"toggle"}));
        assert_eq!(app.phase, Phase::Saving);
        let (_, video) = tokio::sync::oneshot::channel();
        app.update(stale, Update::Ready(json!({"event":"ready"}), video))
            .unwrap();
        for _ in 0..2 {
            let (id, e) = timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            app.update(id, e).unwrap();
        }
        assert_eq!(app.phase, Phase::Idle);
        assert!(app.speech.is_none() && app.archive.is_none());
        // Exercise a recording without accessing a real device.
        app.phase = Phase::Listening;
        app.archive = Some(app.log.start().unwrap());
        app.log.audio(vec![0; 640]);
        app.pause(None);
        let (id, e) = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        app.update(id, e).unwrap();
        assert_eq!(app.phase, Phase::Idle);
        assert!(app.log.latest().unwrap().exists());
        let calls = ops.lock().unwrap();
        assert!(
            !calls
                .iter()
                .any(|e| e["op"] == "listen" || e["op"] == "recordStart")
        );
        assert_eq!(calls.iter().filter(|e| e["op"] == "recordStop").count(), 1);
        assert_eq!(calls.iter().filter(|e| e["op"] == "mute").count(), 2);
    }
}

#[cfg(test)]
mod fixture;
