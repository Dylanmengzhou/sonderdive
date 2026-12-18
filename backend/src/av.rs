//! Synchronize the VAD sample clock with desktop previews. The local summary
//! runs independently of the desktop planner, including on timeout or failure.
mod omni;

use crate::{Bridge, Trace};
use anyhow::{Context, Result, ensure};
use omni::{Client, Omni};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::Instant,
};

const RATE: u64 = 16000;
const TAIL: u64 = RATE / 10;
const RING: usize = RATE as usize * 2 * 40;
type Frame = watch::Receiver<Option<Arc<Value>>>;

#[derive(Clone)]
pub struct Av {
    state: Arc<Mutex<State>>,
    bridge: Bridge,
    trace: Trace,
}
#[derive(Default)]
struct State {
    worker: Option<Omni>,
    audio: Audio,
    turn: Option<Turn>,
}
impl State {
    fn client(&mut self, id: u64) -> Client {
        self.worker.get_or_insert_with(Omni::new).client(id)
    }
    fn cancel(&mut self, reason: &str) {
        if let Some(t) = self.turn.take()
            && !t.task.is_finished()
        {
            let trace = t.capture.trace.clone();
            drop(t);
            trace(json!({"event":"av_cancelled","reason":reason}));
        }
    }
}

struct Audio {
    bytes: u64,
    data: Vec<u8>,
}
impl Default for Audio {
    fn default() -> Self {
        Self {
            bytes: 0,
            data: vec![0; RING],
        }
    }
}
impl Audio {
    fn put(&mut self, mut pcm: &[u8]) {
        self.bytes += pcm.len() as u64;
        pcm = &pcm[pcm.len().saturating_sub(RING)..];
        let at = ((self.bytes - pcm.len() as u64) % RING as u64) as usize;
        let n = pcm.len().min(RING - at);
        self.data[at..at + n].copy_from_slice(&pcm[..n]);
        self.data[..pcm.len() - n].copy_from_slice(&pcm[n..]);
    }
    fn read(&self, start: u64, end: u64) -> Result<Vec<u8>> {
        ensure!(
            start < end
                && end <= self.bytes / 2
                && 2 * start >= self.bytes.saturating_sub(RING as u64),
            "原声音频与转写时间未对齐"
        );
        let at = (2 * start % RING as u64) as usize;
        let len = (2 * (end - start)) as usize;
        let n = len.min(RING - at);
        let mut pcm = Vec::with_capacity(len);
        pcm.extend_from_slice(&self.data[at..at + n]);
        pcm.extend_from_slice(&self.data[..len - n]);
        Ok(pcm)
    }
}
fn span(e: &Value) -> Result<(u64, u64)> {
    let start = e["startSample"].as_u64().context("没有语音起点")?;
    let end = e["endSample"].as_u64().context("没有语音终点")?;
    ensure!(end > start, "语音时序错误");
    Ok((start, end))
}

// The worker can be behind, so issue the native read at speech time. Share an
// unfinished read within one utterance only, never across microphone turns.
struct Capture {
    bridge: Bridge,
    trace: Trace,
    pending: Mutex<Option<Frame>>,
}
impl Capture {
    fn read(&self) -> Frame {
        let mut pending = self.pending.lock().unwrap();
        if let Some(rx) = pending.as_ref()
            && rx.has_changed().is_ok()
            && rx.borrow().is_none()
        {
            return rx.clone();
        }
        let (tx, rx) = watch::channel(None);
        let request = self
            .bridge
            .request("computerFrame", json!({"preview":true}));
        let trace = self.trace.clone();
        tokio::spawn(async move {
            let frame = tokio::select! {
                _=tx.closed()=>return,
                r=request=>r,
            };
            match frame.and_then(|frame| {
                ensure!(
                    frame["jpeg"].as_str().is_some_and(|s| !s.is_empty())
                        && frame["pid"].as_u64().is_some_and(|x| x > 0)
                        && frame["seq"].as_u64().is_some_and(|x| x > 0),
                    "没有有效的窗口视频"
                );
                Ok(frame)
            }) {
                Ok(frame) => {
                    let _ = tx.send(Some(Arc::new(frame)));
                }
                Err(e) => trace(json!({"event":"av_frame_missed","reason":e.to_string()})),
            }
        });
        *pending = Some(rx.clone());
        rx
    }
    async fn resolve(&self, mut frame: Frame, last: bool) -> Result<Arc<Value>> {
        for attempt in 0..=if last { 2 } else { 1 } {
            if attempt > 0 {
                frame = self.read()
            }
            if let Ok(value) = frame.wait_for(Option::is_some).await {
                return Ok(value.as_ref().unwrap().clone());
            }
        }
        anyhow::bail!("没有收到窗口视频，请把要操作的窗口放到前台再说一次")
    }
}
fn new_view(previous: &Value, current: &Value) -> bool {
    ["pid", "token", "width", "height", "jpeg"]
        .iter()
        .any(|k| previous[k] != current[k])
}
struct Segment {
    start: u64,
    end: u64,
    pcm: Vec<u8>,
    frame: Frame,
    last: bool,
}

#[derive(Default)]
struct Progress {
    encoded_samples: u64,
    frames: u64,
    samples: u64,
    final_at: Option<Instant>,
    announced: bool,
}
impl Progress {
    fn announce(&mut self, trace: &Trace) {
        if let Some(at) = self.final_at
            && !self.announced
            && self.frames > 0
            && self.samples > 0
        {
            self.announced = true;
            trace(
                json!({"event":"av_submitted","frames":self.frames,"samples":self.samples,
                         "pending":true,"afterSpeechMs":at.elapsed().as_millis()}),
            );
        }
    }
}

struct Turn {
    start: u64,
    next: u64,
    capture: Arc<Capture>,
    frame: Frame,
    segments: mpsc::UnboundedSender<Segment>,
    progress: Arc<Mutex<Progress>>,
    deadline: Option<oneshot::Sender<Instant>>,
    output: Option<oneshot::Receiver<Value>>,
    task: JoinHandle<()>,
    cancelled: Arc<AtomicBool>,
}
impl Drop for Turn {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.task.abort();
    }
}
impl Turn {
    fn enqueue(&mut self, audio: &Audio, end: u64, last: bool) -> Result<()> {
        ensure!(
            end > self.next && end - self.start <= 32 * RATE,
            "语音长度超出单次处理范围"
        );
        let pcm = audio.read(self.next, end)?;
        let frame = if last {
            self.capture.read()
        } else {
            self.frame.clone()
        };
        self.segments
            .send(Segment {
                start: self.next,
                end,
                pcm,
                frame,
                last,
            })
            .map_err(|_| anyhow::anyhow!("音视频已中断"))?;
        self.next = end;
        Ok(())
    }
    fn advance(&mut self, audio: &Audio, e: &Value, last: bool) -> Result<()> {
        let (start, end) = span(e)?;
        ensure!(end <= audio.bytes / 2, "语音末尾与音频不一致");
        ensure!(start == self.start, "语音时序错误");
        if last {
            ensure!(end > self.next, "语音末尾与音频不一致");
            let now = Instant::now();
            if let Some(tx) = self.deadline.take() {
                let _ = tx.send(now);
            }
            let mut p = self.progress.lock().unwrap();
            p.final_at = Some(now);
            p.announce(&self.capture.trace);
            drop(p);
            return self.enqueue(audio, end, true);
        }
        loop {
            let offset = self.next - start;
            // One audio chunk per image. Speed up short Mac commands only when
            // the worker has acknowledged the previous chunk. Reserve space
            // for the full 32 seconds and the final view (40 units on macOS).
            let fast = cfg!(target_os = "macos")
                && offset < 6 * RATE
                && self.progress.lock().unwrap().encoded_samples == offset;
            let step = if offset == 0 || fast { RATE / 2 } else { RATE };
            if end.saturating_sub(self.next) < step + TAIL {
                break;
            }
            // Preserve the onset view, then sample the latest available buffer.
            if cfg!(target_os = "macos") && offset > 0 {
                self.frame = self.capture.read();
            }
            self.enqueue(audio, self.next + step, false)?;
            if !cfg!(target_os = "macos") {
                self.frame = self.capture.read();
            }
        }
        Ok(())
    }
    fn run(start: u64, capture: Arc<Capture>, client: Client) -> Self {
        let (segments, receiver) = mpsc::unbounded_channel();
        let (done, output) = oneshot::channel();
        let (deadline, when) = oneshot::channel::<Instant>();
        let progress = Arc::new(Mutex::new(Progress::default()));
        let frame = capture.read();
        let cancelled = client.cancelled.clone();
        let reader = capture.clone();
        let shared = progress.clone();
        let task = tokio::spawn(async move {
            let expire = async {
                if let Ok(at) = when.await {
                    tokio::time::sleep_until(at + Duration::from_secs(14)).await
                }
            };
            let result = tokio::select! {
                value=process(start,&reader,client,receiver,shared)=>value,
                _=expire=>Err(anyhow::anyhow!("MiniCPM 处理超时，已停止本轮摘要")),
            };
            match result {
                Ok(value) => {
                    let _ = done.send(value);
                }
                Err(e) => (reader.trace)(json!({"event":"av_failed","reason":e.to_string()})),
            }
        });
        Self {
            start,
            next: start,
            capture,
            frame,
            segments,
            progress,
            deadline: Some(deadline),
            output: Some(output),
            task,
            cancelled,
        }
    }
}

async fn process(
    start: u64,
    capture: &Capture,
    client: Client,
    mut queue: mpsc::UnboundedReceiver<Segment>,
    progress: Arc<Mutex<Progress>>,
) -> Result<Value> {
    let began = Instant::now();
    let trace = &capture.trace;
    let mut previous: Option<Arc<Value>> = None;
    let mut segments = 0u64;
    let mut visual = 0u64;
    client.start().await?;
    loop {
        let unit = queue.recv().await.context("音视频已中断")?;
        let input = capture.resolve(unit.frame, unit.last).await?;
        // Keep every audio sample. Under GPU pressure, shed only intermediate
        // images, preserving the first image and the last changed view.
        let include = previous
            .as_ref()
            .is_none_or(|p| new_view(p, &input) && (unit.last || queue.len() < 2));
        let image = include.then(|| input["jpeg"].as_str().unwrap().to_owned());
        if include && previous.is_none() {
            trace(json!({"event":"av_paired","samples":unit.pcm.len()/2,
                     "videoSeq":input["seq"],"ms":began.elapsed().as_millis()}));
        }
        segments += 1;
        let ack = client.push(unit.pcm, image, || {
            let mut entry = json!({
                "event":"av_input", "index":segments, "startSample":unit.start,
                "endSample":unit.end,"app":input["app"],"videoSeq":input["seq"],"videoAt":input["at"],
                "width":input["width"],"height":input["height"],"visual":include,
                "ms":began.elapsed().as_millis()
            });
            if include { entry["image"] = input["jpeg"].clone(); }
            trace(entry);
            let mut p = progress.lock().unwrap();
            p.frames += u64::from(include);
            p.samples = unit.end - start;
            p.announce(trace);
        }).await?;
        ensure!(
            ack["index"] == segments
                && ack["visual"] == include
                && ack["added"].as_u64().is_some_and(|n| n > 0),
            "模型没有确认本段音视频"
        );
        if include {
            visual += 1;
            previous = Some(input);
        }
        let before_final = {
            let mut p = progress.lock().unwrap();
            p.encoded_samples = unit.end - start;
            p.final_at.is_none()
        };
        trace(
            json!({"event":"av_encoded","index":segments,"visual":include,
            "tokens":ack["added"],"beforeFinal":before_final,"ms":began.elapsed().as_millis()}),
        );
        if unit.last {
            break;
        }
    }
    let summary = client.end().await?;
    let p = progress.lock().unwrap();
    let at = p.final_at.context("没有语音终点")?;
    if summary.is_empty() || visual == 0 || visual != p.frames {
        trace(
            json!({"event":"av_incomplete","submitted":true,"summaryPresent":!summary.is_empty(),
            "frames":p.frames,"visual":visual,"encoded":segments,"segments":segments}),
        );
        anyhow::bail!("MiniCPM 没有完整接收语音和画面");
    }
    trace(
        json!({"event":"av_result","summary":summary,"frames":visual,"samples":p.samples,
        "segments":segments,"afterSpeechMs":at.elapsed().as_millis(),"ms":began.elapsed().as_millis()}),
    );
    Ok(json!({"summary":summary,"frames":visual,"samples":p.samples}))
}

impl Av {
    pub fn new(bridge: Bridge, trace: Trace) -> Self {
        Self {
            state: Default::default(),
            bridge,
            trace,
        }
    }
    pub async fn warm(&self) -> Result<()> {
        let client = self.state.lock().unwrap().client(0);
        client.warm().await
    }
    pub fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.cancel("close");
        state.worker = None;
        state.audio.data.fill(0);
        state.audio.bytes = 0;
    }
    pub fn audio(&self, pcm: &[u8]) {
        self.state.lock().unwrap().audio.put(pcm);
    }
    pub fn cancel(&self, reason: &str) {
        self.state.lock().unwrap().cancel(reason)
    }
    pub fn begin(&self, id: u64, event: &Value) {
        let mut state = self.state.lock().unwrap();
        state.cancel("new_onset");
        let log = self.trace.clone();
        let trace: Trace = Arc::new(move |mut data| {
            data["request"] = json!(id);
            log(data)
        });
        trace(json!({"event":"av_begin","startSample":event["startSample"]}));
        let result = (|| -> Result<Turn> {
            let (start, end) = span(event)?;
            ensure!(end <= state.audio.bytes / 2, "语音起点与音频不一致");
            let capture = Arc::new(Capture {
                bridge: self.bridge.clone(),
                trace: trace.clone(),
                pending: Mutex::new(None),
            });
            let mut turn = Turn::run(start, capture, state.client(id));
            if end - start >= TAIL * 3 {
                turn.enqueue(&state.audio, end - TAIL, false)?;
            }
            Ok(turn)
        })();
        match result {
            Ok(t) => state.turn = Some(t),
            Err(e) => trace(json!({"event":"av_failed","reason":e.to_string()})),
        }
    }
    pub fn advance(&self, event: &Value) {
        self.progress(event, false);
    }
    pub fn finish_live(&self, event: &Value) -> oneshot::Receiver<Value> {
        self.progress(event, true)
            .unwrap_or_else(|| oneshot::channel().1)
    }
    fn progress(&self, e: &Value, last: bool) -> Option<oneshot::Receiver<Value>> {
        let mut state = self.state.lock().unwrap();
        let State { audio, turn, .. } = &mut *state;
        let t = turn.as_mut()?;
        if t.output.is_none() || t.task.is_finished() {
            return None;
        }
        if let Err(error) = t.advance(audio, e, last) {
            (t.capture.trace)(json!({"event":"av_failed","reason":error.to_string()}));
            *turn = None;
            return None;
        }
        if last { t.output.take() } else { None }
    }
}

#[cfg(test)]
mod tests;
