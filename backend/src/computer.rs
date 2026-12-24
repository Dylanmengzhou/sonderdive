//! Single owner of action dispatch. Model streams and vision workers may overlap,
//! but only the actor can authorize a native event for the current (request, turn).
mod recovery;
use crate::{
    Bridge,
    archive::Log,
    planner::{Planner, Profile},
    vision::{Memory, Observation},
};
use recovery::Recovery;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{Instant, sleep_until},
};
type Reply = Result<Value, String>;
type Tag = (u64, u64);
const SETTLE: u64 = 145;
const RETRY: u64 = 180;
const PACE: u64 = 28;
// Incomplete openings cannot identify an action target. Don't occupy both
// prediction lanes before ASR has even supplied the object of the command.
fn opening_fragment(text: &str) -> bool {
    let mut rest = text.trim_end_matches(['，', '。', ',', ' ']);
    for prefix in ["你", "请", "帮我", "给我", "随便"] {
        if let Some(tail) = rest.strip_prefix(prefix) {
            rest = tail.trim_start();
        }
    }
    rest.is_empty()
        || matches!(rest, "打" | "帮" | "给")
        || ["打开", "搜一下", "搜索", "查一下", "找一下", "新建"]
            .iter()
            .any(|verb| {
                rest.strip_prefix(verb)
                    .is_some_and(|tail| matches!(tail.trim(), "" | "个" | "一" | "一个" | "一下"))
            })
}

fn after(ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(ms)
}
fn merge(mut a: Value, b: Value) -> Value {
    if let Value::Object(m) = b {
        a.as_object_mut().unwrap().extend(m);
    }
    a
}
#[derive(Default)]
pub struct Dialog {
    lines: Vec<Value>,
    speech: Vec<usize>,
    pub turns: usize,
}
impl Dialog {
    pub fn speech_lines(&self) -> Vec<Value> {
        self.speech.iter().map(|&i| self.lines[i].clone()).collect()
    }
    fn record(&mut self, t: &Turn, speech: bool) {
        if speech {
            self.speech.push(self.lines.len());
        }
        self.lines
            .push(json!({"role":"user","text":t.stable,"activity":t.activity}));
        self.turns += 1;
    }
    fn sync(&mut self, t: &Turn) {
        if t.is_final
            && let Some(last) = self.lines.last_mut()
        {
            last["activity"] = json!(t.activity);
        }
    }
    fn finish(&mut self, kind: &str, text: &str) {
        let mut e = json!({"role":"assistant","text":text});
        if kind != "ask" {
            e["kind"] = json!(kind);
        }
        self.lines.push(e);
    }
    pub fn manual(&mut self) -> bool {
        let Some(last) = self.lines.last_mut() else {
            return false;
        };
        let changed = last["boundary"] != "manual";
        last["boundary"] = json!("manual");
        changed
    }
}
/// A reply travels with the exact observation the planner was looking at.
/// Never send the archived JPEG back to the UI or reuse a speculative anchor.
#[derive(Debug, PartialEq)]
pub struct ComputerReply {
    kind: String,
    pub text: String,
    pub layout: Value,
}
impl ComputerReply {
    fn failed(text: impl Into<String>) -> Self {
        Self {
            kind: "failed".into(),
            text: text.into(),
            layout: Value::Null,
        }
    }
    fn from_job(kind: &str, job: &Job) -> Self {
        let mut reply = Self {
            kind: kind.into(),
            text: job.status["text"].as_str().unwrap_or_default().to_owned(),
            layout: Value::Null,
        };
        if let Some(frame) = job.frame.as_deref() {
            if frame["displays"].is_array() {
                // Composite coordinates cannot anchor a single-display reply.
                return reply;
            }
            let width = frame["width"].as_u64().unwrap_or_default();
            let height = frame["height"].as_u64().unwrap_or_default();
            let focus = crate::planner::reply_focus(&job.status["focus"], width, height);
            reply.layout = json!({"token":frame["token"], "displayID":frame["displayID"],
                "width":width,"height":height,"focus":focus});
            #[cfg(target_os = "macos")]
            {
                reply.layout["origin"] = if job.meta["screenInput"] == "ocr" {
                    Value::Null
                } else {
                    job.status["origin"].clone()
                };
                reply.layout["style"] = job.status["style"].clone();
                reply.layout["policy"] = json!(job.status["policy"].as_str().unwrap_or("replace"));
            }
        }
        reply
    }
}

struct Prepared {
    frame: Arc<Value>,
    memory: Memory,
    report: Observation,
    visual: Value,
}
enum Signal {
    Observed(Tag, Result<Box<Prepared>, String>),
    Unchanged(Tag),
    Piece(Tag, Value),
    End(Tag, Reply),
    Returned(Tag, Reply),
    Summary(u64, Value),
}

// seq, capture time and pointer motion alone don't change the task. The
// desktop inventory or the outcome of a quit may change without new pixels.
fn same_desktop(a: &Value, b: &Value) -> bool {
    [
        "app",
        "bundle",
        "workspace",
        "displays",
        "quitTargetRunning",
    ]
    .iter()
    .all(|key| a[key] == b[key])
}
// A workspace change ends the current batch. A successful input receipt only
// authorizes checking the new foreground, not assuming the switch succeeded.
fn workspace_change(action: &Value, frame: &Value) -> Option<Value> {
    if action["op"] == "dock" {
        return Some(json!({"kind":"dock","pid":action["pid"]}));
    }
    if action["op"] != "key" {
        return None;
    }
    let mut chord = action["key"].as_str()?.to_ascii_lowercase();
    // Match the native parser, which ignores spaces even inside key names.
    chord.retain(|c| !c.is_whitespace());
    let keys: Vec<_> = chord.split('+').collect();
    let control = keys.contains(&"ctrl") || keys.contains(&"control");
    let command = keys.contains(&"meta") || keys.contains(&"cmd") || keys.contains(&"command");
    let system = keys.contains(&"win") || command;
    if cfg!(target_os = "macos") {
        match keys.last().copied() {
            Some("q") if command && keys.len() == 2 => {
                return Some(json!({"kind":"quit","pid":frame["pid"]}));
            }
            Some("d")
                if command
                    && keys.len() == 3
                    && keys.contains(&"shift")
                    && frame["bundle"] == "com.apple.finder" =>
            {
                return Some(json!({"kind":"desktop"}));
            }
            Some("f11") if keys.len() == 1 => return Some(json!({"kind":"desktop"})),
            Some("f3") if command && keys.len() == 2 => return Some(json!({"kind":"desktop"})),
            _ => {}
        }
    }
    match keys.last().copied() {
        Some("tab") if system || keys.contains(&"alt") => Some(json!({"kind":"switch"})),
        Some("up" | "down" | "left" | "right")
            if control && (cfg!(target_os = "macos") || system) =>
        {
            Some(json!({"kind":"switch"}))
        }
        _ => None,
    }
}

struct Job {
    tag: Tag,
    lane: usize,
    version: u64,
    goal: String,
    partial: bool,
    saw_summary: bool,
    task: Option<JoinHandle<()>>,
    frame: Option<Arc<Value>>,
    meta: Value,
    preferred: bool,
    actions: VecDeque<Value>,
    seen: u64,
    plan_start_ms: i64,
    posted: u64,
    status: Value,
    assessment: Value,
    ended: Option<Reply>,
    last_focus: Option<Instant>,
    error: Option<String>,
    unknown: bool,
    switching: Option<Value>,
}
impl Drop for Job {
    fn drop(&mut self) {
        if let Some(h) = &self.task {
            h.abort()
        }
    }
}
struct Turn {
    id: u64,
    start: Instant,
    recovery: Recovery,
    goal: String,
    stable: String,
    is_final: bool,
    speculative: bool,
    flushing: bool,
    opening_only: bool,
    hint: Value,
    version: u64,
    round: u64,
    failures: u64,
    history: Vec<Value>,
    context: Arc<Vec<Value>>,
    activity: Vec<Value>,
    inputs: Vec<Value>,
    #[cfg(target_os = "macos")]
    pending_focus: Option<Value>,
    memory: Memory,
    // Last successful final plan, armed only for a wait or one settling
    // check after input. Skipped samples never replace its visual baseline.
    watch: Option<Arc<Value>>,
    had_frame: bool,
    initial: Option<Arc<Value>>,
    acted_on: Vec<String>,
    audiovisual: Value,
    first: Option<i64>,
    #[cfg(target_os = "macos")]
    reply_decided: bool,
    voice_end: Option<i64>,
    jobs: BTreeMap<u64, Job>,
    wake: Option<Instant>,
    log: Log,
}
impl Turn {
    fn new(id: u64, context: Vec<Value>, log: Log) -> Self {
        let now = Instant::now();
        Self {
            id,
            start: now,
            recovery: Recovery::default(),
            goal: String::new(),
            stable: String::new(),
            is_final: false,
            speculative: false,
            flushing: false,
            opening_only: false,
            hint: Value::Null,
            version: 0,
            round: 0,
            failures: 0,
            history: vec![],
            context: Arc::new(context),
            activity: vec![],
            inputs: vec![],
            #[cfg(target_os = "macos")]
            pending_focus: None,
            memory: Memory::default(),
            watch: None,
            had_frame: false,
            initial: None,
            acted_on: vec![],
            audiovisual: Value::Null,
            first: None,
            #[cfg(target_os = "macos")]
            reply_decided: false,
            voice_end: None,
            jobs: BTreeMap::new(),
            wake: None,
            log,
        }
    }
    fn elapsed(&self) -> i64 {
        self.start.elapsed().as_millis() as i64
    }
    fn log(&self, mut e: Value) {
        e["ms"] = json!(self.elapsed());
        self.log.at(self.id, e)
    }
    fn replan(&mut self, turn: u64, reason: &str) {
        self.log(json!({"event":"strategy_change","turn":turn,"reason":reason}));
        self.history.push(json!({"recovery":reason,"turn":turn}));
    }
    fn available(&self) -> Option<usize> {
        if self.flushing
            || self.opening_only
            || self.goal.is_empty()
            || self
                .jobs
                .values()
                .any(|j| j.goal == self.goal || j.posted > 0 || j.seen > 0)
        {
            return None;
        }
        if let Some(first) = self.jobs.values().next()
            && (self.is_final
                || !self.inputs.is_empty()
                || first.frame.is_none()
                || (self.speculative && self.stable.is_empty())
                || first.goal.starts_with(&self.goal))
        {
            return None;
        }
        (0..2).find(|i| !self.jobs.values().any(|j| j.lane == *i))
    }
    fn schedule(&mut self, ms: u64) {
        if self.wake.is_none() && self.available().is_some() {
            self.wake = Some(after(ms));
        }
    }
    fn frame_options(&self) -> Value {
        #[cfg(target_os = "macos")]
        {
            if let Some(mut focus) = self.pending_focus.clone() {
                if !self.is_final {
                    // Wait for a fresh observation, but never activate an app
                    // while the user might still revise the spoken target.
                    focus["partial"] = json!(true);
                }
                return json!({"focus":focus});
            }
            if self.is_final {
                return json!({"focus":{"kind":"resume"}});
            }
        }
        json!({})
    }
}

// A text-only planner sees OCR from exactly the frame used by the action
// validator. Keep the full local recording and visual comparison pipeline.
async fn prepare_screen_text(bridge: &Bridge, args: &mut Value) -> anyhow::Result<()> {
    let jpeg = args["image"].take();
    args["initial"] = Value::Null;
    let feedback = args["visual"]["feedback"].clone();
    args["visual"] = json!({"feedback":feedback});
    let mut result = bridge.ask("screenText", json!({"jpeg":jpeg})).await?;
    anyhow::ensure!(result["items"].is_array(), "未收到本机屏幕文字");
    args["screenText"] = result["items"].take();
    Ok(())
}

pub struct Computer {
    pub dialog: Dialog,
    bridge: Bridge,
    log: Log,
    planners: [Planner; 2],
    current: Option<Turn>,
    suspended: Option<Turn>,
    // Remains occupied through cancellation until the native call returns.
    posting: Option<Tag>,
    tx: mpsc::UnboundedSender<Signal>,
    rx: mpsc::UnboundedReceiver<Signal>,
    warming: [Option<JoinHandle<()>>; 2],
}
impl Computer {
    pub(crate) fn idle(bridge: Bridge, log: Log) -> Self {
        Self::new(
            Dialog::default(),
            bridge,
            log,
            std::array::from_fn(|_| Planner::new(String::new())),
        )
    }
    pub(crate) fn configure(&mut self, profile: Profile) {
        let profile = Arc::new(profile);
        self.planners = std::array::from_fn(|_| Planner::configured(profile.clone()));
    }
    pub fn new(dialog: Dialog, bridge: Bridge, log: Log, planners: [Planner; 2]) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        Self {
            dialog,
            bridge,
            log,
            planners,
            current: None,
            suspended: None,
            posting: None,
            tx,
            rx,
            warming: [None, None],
        }
    }
    pub fn warm(&mut self) {
        for (i, p) in self.planners.iter().cloned().enumerate() {
            if self.warming[i].as_ref().is_none_or(|h| h.is_finished()) {
                self.warming[i] = Some(tokio::spawn(async move { p.warm().await }));
            }
        }
    }
    fn dismiss(&self, t: &mut Turn, turn: u64, why: &str) {
        let Some(j) = t.jobs.remove(&turn) else {
            return;
        };
        // The only job allowed to acquire focus is the one still waiting
        // for its first frame. Never cancel a different job's posted input.
        let recovering = cfg!(target_os = "macos") && !j.partial && j.frame.is_none();
        if self.posting == Some(j.tag) || (recovering && self.posting.is_none()) {
            self.bridge.send(json!({"op":"cancelComputer"}));
        }
        t.log(json!({"event":"stream_cancelled","turn":turn,"posted":j.posted,"reason":why}));
    }
    fn revoke(&self, t: &mut Turn, why: &str) {
        t.watch = None;
        while let Some(i) = t.jobs.keys().next().copied() {
            self.dismiss(t, i, why);
        }
        t.wake = None;
    }
    fn abandon(&mut self, mut t: Turn, why: &str) {
        self.revoke(&mut t, why);
        t.log(json!({"event":"interrupted","reason":why}));
        if !t.is_final && !t.activity.is_empty() {
            self.dialog.record(&t, false);
        }
        if t.is_final || !t.activity.is_empty() {
            self.dialog.finish("interrupted", why);
        }
    }
    fn drop_suspended(&mut self, why: &str) {
        if let Some(t) = self.suspended.take() {
            self.abandon(t, why);
            if let Some(current) = &mut self.current {
                current.context = Arc::new(self.dialog.lines.clone());
            }
        }
    }
    pub fn cancel(&mut self, why: &str) {
        self.drop_suspended(why);
        if let Some(t) = self.current.take() {
            self.abandon(t, why);
        }
    }
    pub fn close(mut self) -> Dialog {
        self.cancel("pause");
        for task in self.warming.into_iter().flatten() {
            task.abort();
        }
        self.dialog
    }
    pub fn active(&self) -> bool {
        self.current.is_some()
    }
    pub fn begin(&mut self, id: u64) {
        if self.current.as_ref().is_some_and(|t| t.is_final) {
            let mut old = self.current.take().unwrap();
            self.revoke(&mut old, "voice_onset");
            self.suspended = Some(old);
        } else if self.active() {
            self.cancel("new_speech");
        }
        self.current = Some(Turn::new(id, self.dialog.lines.clone(), self.log.clone()));
        self.warm();
    }
    pub fn empty(&mut self) {
        if self
            .current
            .as_ref()
            .is_some_and(|s| !s.activity.is_empty())
        {
            self.cancel("empty_audio");
            return;
        }
        let old = self.suspended.take();
        self.cancel("empty_audio");
        if let Some(mut t) = old {
            t.schedule(0);
            self.current = Some(t);
        }
    }
    pub fn transcript(&mut self, e: &Value, summary: Option<oneshot::Receiver<Value>>) {
        let Some(t) = self.current.as_mut() else {
            return;
        };
        if t.is_final {
            return;
        }
        let final_text = e["event"] == "final";
        if !final_text && e["flushing"] == true {
            t.flushing = true;
            return;
        }
        let text = e["text"].as_str().unwrap_or("").trim();
        let speculative = !final_text && e["speculative"] == true;
        if text.is_empty() || (speculative && (!text.starts_with(&t.stable) || text == t.goal)) {
            return;
        }
        if !speculative {
            self.drop_suspended("new_speech");
        }
        let mut t = self.current.take().unwrap();
        if !speculative {
            t.stable = text.into();
        }
        if final_text {
            t.is_final = true;
            t.flushing = false;
            t.wake = None;
            t.context = Arc::new(self.dialog.lines.clone());
            self.dialog.record(&t, e["allowHistory"] != false);
            let ms = t.elapsed();
            t.voice_end = e["voiceEndLagMs"].as_i64().map(|lag| ms - lag);
            if e["provider"] != "text" {
                t.log(json!({"event":"speech_final","voiceEndSample":e["voiceEndSample"],"voiceEndLagMs":e["voiceEndLagMs"],"voiceEndMs":t.voice_end,"speechLeadMs":t.first.zip(t.voice_end).map(|(a,b)|b-a),"text":text,"provider":e["provider"],"early":t.activity.len(),"firstDispatchMs":t.first,"leadMs":t.first.map(|a|ms-a)}));
                t.log(json!({"event":"utterance","text":text,"contextTurns":self.dialog.turns-1,"provider":e["provider"]}));
            }
            if let Some(summary) = summary {
                let (id, tx) = (t.id, self.tx.clone());
                tokio::spawn(async move {
                    if let Ok(value) = summary.await {
                        let _ = tx.send(Signal::Summary(id, value));
                    }
                });
            }
        } else if !speculative {
            t.hint = e["localHint"].clone();
        }
        t.speculative = speculative;
        t.opening_only =
            !final_text && self.planners[0].profile.mac_sol() && opening_fragment(text);
        if t.goal != text {
            t.recovery = Recovery::default();
        }
        t.goal = text.into();
        t.version += 1;
        let revised = t
            .jobs
            .values()
            .filter(|j| {
                if !final_text && j.posted == 0 && j.goal.starts_with(text) {
                    return false;
                }
                !text.starts_with(&j.goal) || (final_text && text != j.goal && j.posted == 0)
            })
            .map(|j| j.tag.1)
            .collect::<Vec<_>>();
        for turn in revised {
            self.dismiss(&mut t, turn, "revised");
        }
        t.schedule(if final_text { 0 } else { PACE });
        self.current = Some(t);
    }
    fn observe(&self, t: &mut Turn) {
        let Some(mut lane) = t.available() else {
            return;
        };
        // Cancelling a stale prediction drops its WebSocket. Use the other
        // prewarmed lane if free, without starting a second paid prediction.
        if t.jobs.is_empty()
            && self.planners[0].profile.mac_sol()
            && !self.planners[lane].has_idle_socket()
            && self.planners[1 - lane].has_idle_socket()
        {
            lane = 1 - lane;
        }
        t.round += 1;
        let tag = (t.id, t.round);
        let mut job = Job {
            tag,
            lane,
            version: t.version,
            goal: t.goal.clone(),
            partial: !t.is_final,
            saw_summary: false,
            task: None,
            frame: None,
            meta: Value::Null,
            preferred: false,
            actions: VecDeque::new(),
            seen: 0,
            plan_start_ms: 0,
            posted: 0,
            status: Value::Null,
            assessment: Value::Null,
            ended: None,
            last_focus: None,
            error: None,
            unknown: false,
            switching: None,
        };
        if let Some(frame) = t.jobs.values().next().and_then(|j| j.frame.clone()) {
            self.plan(t, &mut job, frame, Value::Null, true);
        } else {
            let mut memory = t.memory.clone();
            let watch = t.watch.clone();
            let (inputs, tx, partial) = (t.inputs.clone(), self.tx.clone(), job.partial);
            // Enqueue before spawning so cancelComputer cannot overtake a
            // frame request that may restore the foreground application.
            let response = self.bridge.request("computerFrame", t.frame_options());
            job.task = Some(tokio::spawn(async move {
                let prepare = async {
                    let frame = response.await?;
                    anyhow::ensure!(
                        frame["jpeg"].as_str().is_some_and(|s| !s.is_empty())
                            && ["width", "height", "displayID", "pid"]
                                .iter()
                                .all(|k| frame[k].as_u64().unwrap_or(0) > 0),
                        "没有收到可用的桌面画面"
                    );
                    let item = tokio::task::spawn_blocking(move || {
                        let baseline = watch
                            .filter(|old| same_desktop(old, &frame))
                            .map(|_| memory.clone());
                        let report = memory.observe(&frame, &inputs, tag.1);
                        if !report.changed
                            && baseline.as_ref().is_some_and(|old| memory.same_screen(old))
                        {
                            return None;
                        }
                        let visual = if partial {
                            Value::Null
                        } else {
                            memory.evidence()
                        };
                        Some(Box::new(Prepared {
                            memory,
                            report,
                            visual,
                            frame: Arc::new(frame),
                        }))
                    })
                    .await?;
                    Ok::<_, anyhow::Error>(item)
                };
                let _ = tx.send(match prepare.await {
                    Ok(None) => Signal::Unchanged(tag),
                    Ok(Some(p)) => Signal::Observed(tag, Ok(p)),
                    Err(e) => Signal::Observed(tag, Err(e.to_string())),
                });
            }));
        }
        t.jobs.insert(t.round, job);
    }
    fn plan(&self, t: &Turn, j: &mut Job, frame: Arc<Value>, visual: Value, shared: bool) {
        let tag = j.tag;
        let planner = self.planners[j.lane].clone();
        j.plan_start_ms = t.elapsed();
        j.saw_summary = !t.audiovisual.is_null();
        j.meta = merge(
            planner.profile.public(),
            json!({"turn":tag.1,"app":frame["app"],"seq":frame["seq"],"width":frame["width"],"height":frame["height"],"partial":j.partial,"overlap":shared}),
        );
        t.log(merge(j.meta.clone(),json!({"event":if j.partial{"live_plan"}else{"model_input"},"image":frame["jpeg"],"text":j.goal,"localHint":t.hint})));
        let superseded: Vec<_> = t
            .acted_on
            .iter()
            .filter(|s| !j.goal.starts_with(*s))
            .collect();
        let baseline = t.initial.as_ref().filter(|a| {
            !j.partial
                && !superseded.is_empty()
                && ["pid", "displayID", "token"]
                    .iter()
                    .all(|k| a[k] == frame[k])
        });
        if !superseded.is_empty() && !j.partial {
            t.log(json!({"event":"reconcile","turn":tag.1,"superseded":superseded,"hasBaseline":baseline.is_some()}));
        }
        let mut args = json!({"computer":true,"goal":j.goal,"partial":j.partial,"visual":visual,"localHint":t.hint,"context":&*t.context,"history":&t.history[t.history.len().saturating_sub(40)..],"audiovisual":t.audiovisual,"image":frame["jpeg"],"width":frame["width"],"height":frame["height"],"app":frame["app"],"cursor":frame["cursor"],"displays":frame["displays"],"workspace":frame["workspace"]});
        if let Some(a) = baseline {
            args["initial"] = a["jpeg"].clone();
        }
        if !superseded.is_empty() {
            args["supersededSpeech"] = json!(superseded);
        }
        j.frame = Some(frame);
        let (bridge, tx) = (self.bridge.clone(), self.tx.clone());
        j.task = Some(tokio::spawn(async move {
            let stream = tx.clone();
            let done = async {
                if planner.profile.text_only() {
                    prepare_screen_text(&bridge, &mut args).await?;
                }
                planner
                    .plan(args, move |piece| {
                        let _ = stream.send(Signal::Piece(tag, piece));
                    })
                    .await
            }
            .await;
            let _ = tx.send(Signal::End(tag, done.map_err(|e| e.to_string())));
        }));
    }
    fn signal(&mut self, t: &mut Turn, s: Signal) -> Option<ComputerReply> {
        let tag = match &s {
            Signal::Summary(id, v) => {
                if *id == t.id {
                    t.audiovisual = v.clone();
                    if t.watch.take().is_some() && t.inputs.is_empty() {
                        t.wake = None;
                        t.schedule(0);
                    }
                }
                return None;
            }
            Signal::End(tag, _)
            | Signal::Observed(tag, _)
            | Signal::Unchanged(tag)
            | Signal::Piece(tag, _)
            | Signal::Returned(tag, _) => *tag,
        };
        if t.id != tag.0 {
            return None;
        }
        let Some(mut j) = t.jobs.remove(&tag.1) else {
            // A correction invalidates queued actions immediately. The in-flight
            // receipt still belongs to this turn and must inform the replacement.
            if let Signal::Returned(_, result) = s {
                match result{
                    Ok(r) if r["ok"]==true=>t.log(json!({"event":"native_return","turn":tag.1,"cancelled":true,"events":r["events"]})),
                    other=>{
                        let(error,posted)=match other{
                            Err(e)=>(e,json!("unknown")),
                            Ok(r)=>(r["reason"].as_str().unwrap_or("系统未完成输入").to_owned(),r["posted"].clone()),
                        };
                        if let Some(line)=t.activity.last_mut(){line["kind"]=json!("failed");line["reason"]=json!(error);}
                        if let Some(line)=t.history.iter_mut().rev().find(|v|v["dispatched"]==true){line["error"]=json!(error);line["posted"]=posted.clone();}
                        self.dialog.sync(t);
                        t.log(json!({"event":"input_interrupted","turn":tag.1,"error":error,"posted":posted}));
                    }
                }
            }
            return None;
        };
        match s {
            Signal::Unchanged(_) => {
                // The job has already been removed, so schedule() can wake
                // this same goal. A late AV summary must reach the planner.
                if t.watch.is_none() {
                    t.schedule(0);
                    return None;
                }
                let waiting = t.inputs.is_empty();
                t.log(json!({"event":"screen_unchanged","turn":tag.1,
                    "reason":if waiting {"wait"} else {"settle"}}));
                if waiting {
                    match t.recovery.unchanged_wait() {
                        Ok(Some(reason)) => {
                            t.watch = None;
                            t.replan(tag.1, reason);
                            t.schedule(0);
                        }
                        Err(reason) => return Some(ComputerReply::failed(reason)),
                        Ok(None) => t.schedule(2 * RETRY),
                    }
                } else {
                    // One extra local check for delayed UI feedback. Keep
                    // the input receipt for the real observation, even if
                    // the screen stays static (e.g. copying to clipboard).
                    t.watch = None;
                    t.schedule(RETRY);
                }
                return None;
            }
            Signal::Observed(_, Ok(p)) => {
                let new_evidence = t.watch.take().is_some();
                let Prepared {
                    frame,
                    memory,
                    report,
                    visual,
                } = *p;
                t.memory = memory;
                let recovery = t.recovery.observe(&frame, &t.inputs, &report, new_evidence);
                if t.had_frame {
                    let observed = json!({"observed":true,"changed":report.changed,"app":frame["app"],"returnedTo":report.feedback["returnedTo"],"pathCoverage":report.feedback["pathCoverage"]});
                    #[cfg(target_os = "macos")]
                    let observed =
                        match (t.pending_focus.take(), frame["quitTargetRunning"].as_bool()) {
                            (Some(focus), Some(running)) if focus["kind"] == "quit" => {
                                let status =
                                    json!({"quitPid":focus["pid"],"quitTargetRunning":running});
                                // A slow quit may complete during a planner wait.
                                // Keep checking the very same process until the next input.
                                if running {
                                    t.pending_focus = Some(focus);
                                }
                                merge(observed, status)
                            }
                            _ => observed,
                        };
                    t.log(merge(
                        merge(
                            json!({"event":"observation","turn":tag.1}),
                            observed.clone(),
                        ),
                        report.feedback,
                    ));
                    if !t.inputs.is_empty() || observed["quitTargetRunning"] == false {
                        t.history.push(observed);
                    }
                }
                if let Some(reason) = recovery {
                    t.replan(tag.1, reason);
                }
                t.had_frame = true;
                t.inputs.clear();
                self.plan(t, &mut j, frame, visual, false);
            }
            Signal::Observed(_, Err(e)) => {
                t.watch = None;
                j.ended = Some(Err(e));
            }
            Signal::Piece(_, piece) if piece.get("assessment").is_some() => {
                j.assessment = piece["assessment"].clone();
                let best = t.memory.assess(&j.assessment);
                let entry = merge(json!({"turn":tag.1,"bestTurn":best}), j.assessment.clone());
                t.log(merge(json!({"event":"visual_assessment"}), entry.clone()));
                t.history.push(entry);
            }
            Signal::Piece(_, _) if j.switching.is_some() => {}
            Signal::Piece(_, a) => {
                let mut event = json!({"event":"decision","turn":tag.1,"op":a["op"],"index":j.seen,"action":a,"partial":j.partial});
                if j.seen == 0 {
                    event["firstDecisionMs"] = json!(t.elapsed() - j.plan_start_ms);
                }
                t.log(event);
                j.seen += 1;
                if matches!(
                    a["op"].as_str(),
                    Some("wait" | "done" | "ask" | "blocked" | "recall")
                ) {
                    j.status = a
                } else if j.error.is_none() {
                    j.actions.push_back(a);
                }
            }
            Signal::End(_, res) => j.ended = Some(res),
            Signal::Returned(_, res) => {
                let line = t.activity.last_mut().unwrap();
                let op = line["op"].clone();
                let early = line["duringSpeech"] == true;
                let meta = json!({"turn":tag.1,"index":j.posted-1,"app":line["app"],"op":op,"duringSpeech":early});
                match res {
                    Ok(r) if r["ok"] == true => {
                        #[cfg(target_os = "macos")]
                        {
                            t.pending_focus = j.switching.clone();
                        }
                        if matches!(
                            op.as_str(),
                            Some(
                                "key" | "click" | "right" | "double" | "type" | "scroll" | "wheel"
                            )
                        ) {
                            j.last_focus = Some(after(SETTLE));
                        }
                        t.log(merge(
                            meta.clone(),
                            json!({"event":"native_return","events":r["events"]}),
                        ));
                        t.log(merge(meta,json!({"event":if early{"live_executed"}else{"executed"},"action":t.inputs.last(),"beforeFinal":!t.is_final})));
                    }
                    r => {
                        let (reason, posted) = match r {
                            Err(err) => {
                                self.bridge.send(json!({"op":"cancelComputer"}));
                                j.unknown = matches!(
                                    err.as_str(),
                                    "本机操作超时" | "Mac 操作超时" | "原生窗口已关闭"
                                );
                                (err, json!("unknown"))
                            }
                            Ok(v) => (
                                v["reason"].as_str().unwrap_or("系统未完成输入").to_string(),
                                v["posted"].clone(),
                            ),
                        };
                        line["kind"] = json!("failed");
                        line["reason"] = json!(reason);
                        self.dialog.sync(t);
                        if let Some(last) = t.history.last_mut() {
                            last["error"] = json!(reason);
                            last["posted"] = posted.clone();
                        }
                        t.log(merge(
                            meta,
                            json!({"event":"input_interrupted","posted":posted,"error":reason}),
                        ));
                        j.error = Some(reason);
                        j.actions.clear();
                    }
                }
            }
            Signal::Summary(..) => unreachable!(),
        }
        let behind = j.version != t.version;
        t.jobs.insert(tag.1, j);
        if behind && !t.is_final {
            t.schedule(PACE);
        }
        None
    }
    fn dispatch(&mut self, t: &mut Turn, turn: u64) {
        let job = &t.jobs[&turn];
        if job.posted > 0 && job.goal != t.goal {
            t.jobs.get_mut(&turn).unwrap().actions.clear();
            return;
        }
        if job.partial
            && job.posted == 0
            && !job.preferred
            && let Some(newer) = t
                .jobs
                .values()
                .find(|j| {
                    j.tag.1 > turn
                        && j.goal.starts_with(&job.goal)
                        && t.stable.starts_with(&j.goal)
                        && j.status.is_null()
                })
                .map(|j| j.tag.1)
        {
            t.jobs.get_mut(&newer).unwrap().preferred = true;
            self.dismiss(t, turn, "fresher_prefix");
            return;
        }
        for other in t
            .jobs
            .keys()
            .copied()
            .filter(|k| *k != turn)
            .collect::<Vec<_>>()
        {
            self.dismiss(t, other, "first_input");
        }
        let j = t.jobs.get_mut(&turn).unwrap();
        // In recovery only, wait for the complete proposed batch before
        // posting even its first gesture. Shared prefixes are not loops.
        if j.posted == 0 && t.recovery.check_batch() {
            if !matches!(&j.ended, Some(Ok(reply)) if reply["incomplete"] != true) {
                j.error = Some("重新规划时响应中断，未执行不完整的操作。".into());
            } else {
                // Dispatch stops at the first workspace switch. A discarded
                // suffix must not make a repeated switch look like a new plan.
                if let Some(index) = j
                    .actions
                    .iter()
                    .position(|a| workspace_change(a, j.frame.as_ref().unwrap()).is_some())
                {
                    j.actions.truncate(index + 1);
                }
                if t.recovery.rejects(&j.actions) {
                    j.error = Some("重新规划后仍在重复同一组无效操作。".into());
                }
            }
            if j.error.is_some() {
                j.actions.clear();
                return;
            }
        }
        let action = j.actions.pop_front().unwrap();
        // Keep presentation metadata out of native input, action comparison and
        // gesture history. It can only take effect at the dispatch boundary.
        #[cfg(target_os = "macos")]
        let (action, keep_reply) = {
            let mut action = action;
            let policy = action
                .as_object_mut()
                .and_then(|obj| obj.shift_remove("policy"));
            (action, policy.is_some_and(|v| v == "keep"))
        };
        let frame = j.frame.as_ref().unwrap();
        if action["op"] == "dock"
            && !frame["workspace"]
                .as_array()
                .is_some_and(|apps| apps.iter().any(|app| app["pid"] == action["pid"]))
        {
            j.error = Some("应用不在本次桌面清单中，请重新查看".into());
            j.actions.clear();
            return;
        }
        j.switching = workspace_change(&action, frame);
        // A second Cmd+Q would often land on whichever unrelated application
        // inherited focus. An intentional multi-app quit must target it first.
        let quit = j.switching.as_ref().is_some_and(|s| s["kind"] == "quit");
        if quit
            && t.activity
                .last()
                .is_some_and(|last| last["quitPid"].is_u64() && last["kind"] == "dispatched")
        {
            j.error =
                Some("已发出退出指令，请核实结果。退出其他应用前请先单独切换到指定应用。".into());
            j.actions.clear();
            return;
        }
        if j.switching.is_some() {
            j.actions.clear();
            j.status = Value::Null;
        }
        let early = !t.is_final;
        let mut record = if action["op"] == "drag" {
            let path = action["points"].as_array().unwrap();
            json!({"op":"drag","from":path.first(),"to":path.last(),"samples":path.len()})
        } else {
            action.clone()
        };
        record["app"] = frame["app"].clone();
        if quit {
            record["quitPid"] = frame["pid"].clone();
        }
        record["dispatched"] = json!(true);
        record["duringSpeech"] = json!(early);
        t.activity
            .push(merge(json!({"kind":"dispatched"}), record.clone()));
        t.history.push(record);
        t.inputs.push(action.clone());
        if early {
            t.initial.get_or_insert_with(|| frame.clone());
            if !t.acted_on.contains(&j.goal) {
                t.acted_on.push(j.goal.clone());
            }
        }
        let (tag, index) = (j.tag, j.posted);
        j.posted += 1;
        let pace = t.memory.pace();
        let request = json!({"pid":frame["pid"],"displayID":frame["displayID"],"width":frame["width"],"height":frame["height"],"action":action,"inputPace":pace,"displays":frame["displays"]});
        // A provisional transcript can still be corrected after a reversible
        // gesture. Only a committed plan for the final goal can retire a report.
        #[cfg(target_os = "macos")]
        let request = if t.is_final && !t.reply_decided && j.version == t.version {
            t.reply_decided = true;
            merge(request, json!({"hideReply": !keep_reply}))
        } else {
            request
        };
        let app = frame["app"].clone();
        let ms = t.elapsed();
        t.first.get_or_insert(ms);
        self.dialog.sync(t);
        t.log(json!({"event":"dispatch","turn":turn,"index":index,"app":app,"op":action["op"],"action":action,"inputPace":pace,"displays":request["displays"],"duringSpeech":early,"speechLeadMs":t.voice_end.map(|end|end-ms)}));
        self.posting = Some(tag);
        let reply = self.bridge.request("computer", request);
        let tx = self.tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(Signal::Returned(
                tag,
                reply.await.map_err(|e| e.to_string()),
            ));
        });
    }
    fn complete(&self, t: &mut Turn, mut j: Job) -> Option<ComputerReply> {
        let turn = j.tag.1;
        let mut error = j.error.take();
        let can_watch = !j.partial
            && j.version == t.version
            && (j.saw_summary || t.audiovisual.is_null())
            && matches!(&j.ended, Some(Ok(reply)) if reply["incomplete"] != true);
        match j.ended.take().unwrap() {
            Err(e) => {
                error.get_or_insert(e);
            }
            Ok(reply) => {
                t.log(merge(j.meta.clone(),json!({"event":"stream_end","count":j.seen,"firstTextMs":reply["firstTextMs"],"actualModel":reply["model"],"tokens":reply["usage"]["total_tokens"],"incomplete":reply["incomplete"]})));
                if j.seen == 0 {
                    error = Some("没有收到动作".into());
                }
                if reply["incomplete"] == true {
                    t.history
                        .push(json!({"incomplete":reply["reason"],"dispatched":j.posted}));
                    t.log(json!({"event":"retry_decision","reason":reply["reason"],"posted":j.posted}));
                }
                if j.status["op"] == "done" && j.assessment["alignment"] == "unintended" {
                    error = Some("仍有未处理的误操作。请先修正，或说明不能继续的原因。".into());
                }
            }
        }
        if let Some(reason) = error {
            t.history
                .push(json!({"error":reason,"dispatched":j.posted}));
            t.log(
                json!({"event":"retry_decision","turn":turn,"error":reason,"dispatched":j.posted}),
            );
            if j.unknown {
                return Some(ComputerReply::failed(
                    "电脑输入超时，未能核实这一步，已停止重发",
                ));
            }
            if j.partial {
                if t.version != j.version {
                    t.schedule(0);
                }
            } else {
                t.failures += 1;
                if t.failures > 2 {
                    return Some(ComputerReply::failed(reason));
                }
                t.schedule(t.failures * RETRY);
            }
            return None;
        }
        if j.posted > 0 {
            t.failures = 0;
            if can_watch && j.switching.is_none() {
                t.watch = j.frame.take();
            }
            if !j.partial || j.version != t.version || !t.memory.needs_change() {
                t.schedule(if j.switching.is_some() { 550 } else { SETTLE });
            }
        } else if j.version != t.version {
            t.schedule(0);
        } else if let Some(op) = j.status["op"].as_str() {
            if !j.partial && matches!(op, "wait" | "recall") {
                let entry = j.status["index"]
                    .as_u64()
                    .map(|i| i as usize)
                    .filter(|&i| op == "recall" && i < t.context.len());
                match t.recovery.passive(op == "wait", entry) {
                    Ok(Some(reason)) => t.replan(turn, reason),
                    Err(reason) => return Some(ComputerReply::failed(reason)),
                    Ok(None) if can_watch && op == "wait" => t.watch = j.frame.take(),
                    Ok(None) => {}
                }
            }
            if op == "recall" {
                let index = j.status["index"].as_u64().unwrap_or(u64::MAX) as usize;
                t.history
                    .push(json!({"op":op,"index":index,"entry":t.context.get(index)}));
                t.schedule(0);
            } else if !j.partial {
                if op == "wait" {
                    t.schedule(t.recovery.wait_ms())
                } else {
                    return Some(ComputerReply::from_job(op, &j));
                }
            }
        }
        None
    }
    fn next_input(t: &Turn) -> Option<(u64, Instant)> {
        t.jobs
            .values()
            .filter(|j| {
                !j.actions.is_empty()
                    && t.stable.starts_with(&j.goal)
                    && (!t.recovery.check_batch() || j.ended.is_some())
            })
            .map(|j| (j.tag.1, j.last_focus.unwrap_or(t.start)))
            .min_by_key(|p| p.1)
    }
    // Wake only for real work. The planner and native bridge enforce their
    // own I/O limits; reasoning, editing and undo have no task deadline.
    fn deadline(&self) -> Option<Instant> {
        let t = self.current.as_ref()?;
        if self.posting.is_some() {
            return None;
        }
        t.wake
            .into_iter()
            .chain(Self::next_input(t).map(|p| p.1))
            .min()
    }
    fn drive(&mut self, t: &mut Turn) -> Option<ComputerReply> {
        if self.posting.is_none() {
            if let Some((i, due)) = Self::next_input(t)
                && due <= Instant::now()
            {
                self.dispatch(t, i);
            }
            if t.wake.is_some_and(|d| d <= Instant::now()) && self.posting.is_none() {
                t.wake = None;
                self.observe(t);
            }
        }
        let finished = t
            .jobs
            .values()
            .filter(|j| j.ended.is_some() && j.actions.is_empty() && self.posting != Some(j.tag))
            .map(|j| j.tag.1)
            .collect::<Vec<_>>();
        for id in finished {
            let j = t.jobs.remove(&id).unwrap();
            if let Some(result) = self.complete(t, j) {
                return Some(result);
            }
        }
        None
    }
    /// Cancellation safe: there are no awaits between receiving and processing
    /// a signal, even when speech and the model finish in the same tick.
    pub async fn step(&mut self) -> Option<ComputerReply> {
        let due = self.deadline();
        let signal = tokio::select! {
            s=self.rx.recv()=>s,
            _=async{if let Some(at)=due{sleep_until(at).await}else{std::future::pending().await}}=>None,
        };
        if let Some(Signal::Returned(tag, _)) = &signal
            && self.posting == Some(*tag)
        {
            self.posting = None;
        }
        let mut t = self.current.take()?;
        let reply = signal.and_then(|s| self.signal(&mut t, s));
        if let Some(mut reply) = reply.or_else(|| self.drive(&mut t)) {
            let (kind, text) = (&reply.kind, &reply.text);
            self.revoke(&mut t, "finished");
            if !t.is_final {
                self.abandon(t, "unknown_result");
                return Some(ComputerReply::failed(format!("已停下 · {text}")));
            }
            self.dialog.finish(kind, text);
            if kind == "failed" {
                t.log(json!({"event":"command_failed","reason":text}));
            } else {
                t.log(json!({"event":"end","state":kind,"result":text,"layout":reply.layout}));
            }
            match kind.as_str() {
                "ask" => reply.text.insert_str(0, "请补充 · "),
                "failed" => reply.text.insert_str(0, "已停下 · "),
                _ => {}
            }
            return Some(reply);
        }
        self.current = Some(t);
        None
    }
}

#[cfg(test)]
mod tests;
