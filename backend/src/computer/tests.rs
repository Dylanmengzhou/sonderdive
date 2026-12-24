//! Offline actor tests. Only the planner and native boundaries are replaced.
//! Use real mailboxes, the input lane, synthetic JPEGs and a private audit log.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::Mutex;
use tokio::time::timeout;

fn done() -> Value {
    json!({"op":"done","text":"已核对结果"})
}
fn drag() -> Value {
    json!({"op":"drag","points":[[5,10],[17,20],[36,40]]})
}
fn key() -> Value {
    json!({"op":"key","key":"enter"})
}
fn ack(_: &Value) -> Value {
    json!({"ok":true,"events":1})
}
fn frame(seq: u64) -> Value {
    let mut bytes = vec![];
    jpeg_encoder::Encoder::new(&mut bytes, 100)
        .encode(
            &vec![(seq * 16) as u8; 64 * 64 * 3],
            64,
            64,
            jpeg_encoder::ColorType::Rgb,
        )
        .unwrap();
    json!({"pid":14,"token":"desktop","displayID":1,"seq":seq,"app":"Demo","width":64,"height":64,"jpeg":STANDARD.encode(bytes)})
}

type Records = Arc<Mutex<Vec<Value>>>;
struct Rig {
    c: Computer,
    calls: Records,
    native: Records,
    log_dir: tempfile::TempDir,
}
fn rig(
    plan: impl Fn(usize, &Value) -> Vec<Value> + Send + Sync + 'static,
    native: impl Fn(&Value) -> Value + Send + 'static,
) -> Rig {
    rig_with_frames(plan, native, frame)
}
fn rig_with_frames(
    plan: impl Fn(usize, &Value) -> Vec<Value> + Send + Sync + 'static,
    native: impl Fn(&Value) -> Value + Send + 'static,
    capture: impl Fn(u64) -> Value + Send + 'static,
) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let log = Log::new(dir.path().into(), vec![], mpsc::unbounded_channel().0).unwrap();
    let calls = Records::default();
    let requests = Records::default();
    let planner = Planner::mock({
        let calls = calls.clone();
        move |args| {
            let mut items = calls.lock().unwrap();
            let output = plan(items.len(), &args);
            items.push(args);
            output
        }
    });
    let bridge = Bridge::mock({
        let requests = requests.clone();
        let seq = std::cell::Cell::new(0);
        let target = std::cell::Cell::new(None);
        move |request| {
            requests.lock().unwrap().push(request.clone());
            match request["op"].as_str().unwrap() {
                "computerFrame" => {
                    seq.set(seq.get() + 1);
                    let result = capture(seq.get());
                    target.set(result["pid"].as_u64());
                    result
                }
                "computer" => {
                    assert_eq!(request["pid"].as_u64(), Some(target.get().unwrap()));
                    assert_eq!(request["displayID"], 1);
                    native(&request)
                }
                "cancelComputer" => json!({}),
                _ => panic!("unexpected native request"),
            }
        }
    });
    let mut c = Computer::new(Dialog::default(), bridge, log, [planner.clone(), planner]);
    c.begin(1);
    Rig {
        c,
        calls,
        native: requests,
        log_dir: dir,
    }
}

impl Rig {
    fn partial(&mut self, text: &str) {
        self.c
            .transcript(&json!({"event":"partial","text":text}), None);
    }
    fn speculative(&mut self, text: &str) {
        self.c.transcript(
            &json!({"event":"partial","text":text,"speculative":true}),
            None,
        );
    }
    fn confirm(&mut self, text: &str) {
        self.c.transcript(
            &json!({"event":"final","text":text,"voiceEndLagMs":400}),
            None,
        );
    }
    async fn until(&mut self, predicate: impl Fn(&Computer) -> bool) {
        timeout(Duration::from_secs(4), async {
            while !predicate(&self.c) {
                assert_eq!(self.c.step().await, None, "turn ended unexpectedly");
            }
        })
        .await
        .expect("actor did not reach checkpoint");
    }
    // Stop the synchronous mock before it runs on this current-thread
    // runtime, then inject deltas at explicitly selected race boundaries.
    async fn hold(&mut self, id: u64) -> Tag {
        self.until(|c| {
            c.current
                .as_ref()
                .unwrap()
                .jobs
                .get(&id)
                .is_some_and(|j| j.frame.is_some())
        })
        .await;
        let job = self.c.current.as_mut().unwrap().jobs.get_mut(&id).unwrap();
        job.task.take().unwrap().abort();
        job.tag
    }
    // Advance only a suspended planner. Frame preparation uses blocking
    // workers and should not race the runtime's automatic timer advancement.
    async fn pending_for(&mut self, seconds: u64) {
        assert!(self.c.deadline().is_none());
        tokio::time::pause();
        let step = timeout(Duration::from_secs(seconds), self.c.step()).await;
        tokio::time::resume();
        assert!(step.is_err(), "a pending planner was interrupted: {step:?}");
        assert!(self.c.active());
    }
    async fn elapse_quiet_window(&mut self) {
        self.until(|c| {
            c.current
                .as_ref()
                .is_some_and(|t| t.watch.is_some() && t.wake.is_some())
        })
        .await;
        // Advance the local wait, never the blocking image worker.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(6)).await;
        tokio::time::resume();
    }
    fn emit(&self, s: Signal) {
        self.c.tx.send(s).unwrap();
    }
    fn close_stream(&self, tag: Tag) {
        self.emit(Signal::End(tag, Ok(json!({"model":crate::planner::MODEL}))));
    }
    async fn finish(&mut self) -> String {
        self.response().await.text
    }
    async fn response(&mut self) -> ComputerReply {
        timeout(Duration::from_secs(7), async {
            loop {
                if let Some(message) = self.c.step().await {
                    assert!(!self.c.active());
                    break message;
                }
            }
        })
        .await
        .expect("turn did not finish")
    }
    fn actions(&self) -> Vec<Value> {
        self.native
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["op"] == "computer")
            .map(|v| v["action"].clone())
            .collect()
    }
    #[cfg(target_os = "macos")]
    fn focus_requests(&self) -> Vec<Value> {
        self.native
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["op"] == "computerFrame")
            .map(|v| v["focus"].clone())
            .collect()
    }
    #[cfg(target_os = "macos")]
    fn visibility_changes(&self) -> Vec<Value> {
        self.native
            .lock()
            .unwrap()
            .iter()
            .filter_map(|v| v.get("hideReply").cloned())
            .collect()
    }
    fn cancels(&self) -> usize {
        self.native
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["op"] == "cancelComputer")
            .count()
    }
    fn plans(&self) -> Vec<Value> {
        self.calls.lock().unwrap().clone()
    }
    async fn events(&self) -> Vec<Value> {
        self.c.log.flush().await;
        std::fs::read_to_string(self.log_dir.path().join("voice.jsonl"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
}

#[tokio::test]
async fn streamed_input_lands_before_final_and_model_completion_with_one_receipt() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.partial("把它挪过去");
    let tag = r.hold(1).await;
    r.emit(Signal::Piece(tag, drag()));
    r.until(|c| c.posting.is_none() && !c.current.as_ref().unwrap().activity.is_empty())
        .await;
    assert_eq!(r.actions(), vec![drag()]);
    assert!(r.c.current.as_ref().unwrap().jobs[&1].ended.is_none());
    r.confirm("把它挪过去");
    r.close_stream(tag);
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![drag()]);
    #[cfg(target_os = "macos")]
    assert!(r.visibility_changes().is_empty());
    let plans = r.plans();
    assert_eq!(plans.len(), 1);
    assert_eq!(plans[0]["partial"], false);
    assert_ne!(plans[0]["image"], frame(1)["jpeg"]);
    let receipt = &plans[0]["history"][0];
    assert_eq!(receipt["duringSpeech"], true);
    assert_eq!(receipt["samples"], 3);
    assert_eq!(receipt["from"], json!([5, 10]));
    assert!(receipt.get("points").is_none());
    assert_eq!(r.c.dialog.lines[0]["activity"][0]["op"], "drag");
    let events = r.events().await;
    assert!(
        events
            .iter()
            .any(|v| v["event"] == "live_executed" && v["beforeFinal"] == true)
    );
    let timing = events
        .iter()
        .find(|v| v["event"] == "speech_final")
        .unwrap();
    assert_eq!(timing["early"], 1);
    assert_eq!(
        timing["leadMs"].as_i64().unwrap() - timing["speechLeadMs"].as_i64().unwrap(),
        400
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn report_survives_chat_until_an_explicit_dismissal_or_committed_input() {
    let mut r = rig(
        |n, _| match n {
            0 => vec![
                json!({"op":"done","text":"今天天气\n晴朗","policy":"replace",
            "focus":[2,3,18,7],"origin":[30,4],"style":{"font":"rounded","size":18,
            "foreground":"#111111","background":"#FFFFFF","accent":"#005599"}}),
            ],
            1 => vec![json!({"op":"done","text":"不客气","policy":"keep"})],
            2 => vec![json!({"op":"done","text":"收起了","policy":"hide"})],
            3 => vec![json!({"op":"key","key":"enter","policy":"hide"}), drag()],
            5 => vec![json!({"op":"key","key":"enter","policy":"keep"}), drag()],
            _ => vec![done()],
        },
        ack,
    );
    r.confirm("总结天气");
    let report = r.response().await;
    assert_eq!(report.layout["policy"], "replace");
    assert_eq!(report.layout["origin"], json!([30, 4]));
    assert_eq!(report.layout["focus"], json!([2, 3, 18, 7]));
    assert_eq!(report.layout["style"]["accent"], "#005599");
    assert_eq!(report.layout["style"]["font"], "rounded");
    r.c.begin(2);
    r.confirm("谢谢");
    let chat = r.response().await;
    assert_eq!(chat.text, "不客气");
    assert_eq!(chat.layout["policy"], "keep");
    r.c.begin(3);
    r.confirm("收起报告");
    assert_eq!(r.response().await.layout["policy"], "hide");
    assert!(r.actions().is_empty());
    assert!(r.visibility_changes().is_empty());
    r.c.begin(4);
    r.confirm("打开并拖动");
    let legacy = r.response().await;
    assert_eq!(legacy.layout["policy"], "replace");
    assert!(legacy.layout["origin"].is_null() && legacy.layout["style"].is_null());
    assert_eq!(r.actions(), [key(), drag()]);
    assert_eq!(r.visibility_changes(), [json!(true)]);
    r.c.begin(5);
    r.confirm("保留报告再操作一次");
    r.response().await;
    assert_eq!(r.visibility_changes(), [json!(true), json!(false)]);
    assert_eq!(r.actions(), [key(), drag(), key(), drag()]);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn cancelled_hide_and_ocr_position_are_never_reused() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("收起并打开应用");
    let cancelled = r.hold(1).await;
    r.c.cancel("manual");
    r.c.begin(2);
    r.confirm("先保留");
    let current = r.hold(1).await;
    r.c.current.as_mut().unwrap().jobs.get_mut(&1).unwrap().meta["screenInput"] = json!("ocr");
    r.emit(Signal::Piece(
        cancelled,
        json!({"op":"key","key":"enter","policy":"hide"}),
    ));
    r.emit(Signal::Piece(
        cancelled,
        json!({"op":"done","text":"收起了","policy":"hide"}),
    ));
    r.close_stream(cancelled);
    r.emit(Signal::Piece(
        current,
        json!({"op":"done","text":"好的","policy":"keep","origin":[17,24]}),
    ));
    r.close_stream(current);
    let reply = r.response().await;
    assert_eq!(reply.layout["policy"], "keep");
    assert!(reply.layout["origin"].is_null());
    assert!(r.actions().is_empty() && r.visibility_changes().is_empty());
}

#[tokio::test]
async fn speculative_plans_require_primary_support_before_dispatch() {
    let mut r = rig(|n, _| if n == 0 { vec![drag()] } else { vec![done()] }, ack);
    r.speculative("移动图标");
    r.until(|c| {
        c.current
            .as_ref()
            .unwrap()
            .jobs
            .values()
            .any(|j| j.ended.is_some())
    })
    .await;
    assert_eq!(r.plans().len(), 1);
    assert!(r.actions().is_empty());
    assert!(r.c.deadline().is_none());
    r.partial("移动");
    assert!(r.c.deadline().is_none());
    r.partial("移动图标");
    r.until(|c| c.posting.is_some()).await;
    r.confirm("移动图标");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![drag()]);
}

#[tokio::test]
async fn amended_speech_drops_a_late_proposal_before_first_input() {
    let mut r = rig(
        |_, a| {
            if a["partial"] == true {
                vec![key()]
            } else {
                vec![done()]
            }
        },
        ack,
    );
    r.partial("拖到下一行");
    let old = r.hold(1).await;
    r.partial("跳到下一行");
    r.emit(Signal::Piece(old, drag()));
    r.close_stream(old);
    r.until(|c| c.posting.is_some()).await;
    r.confirm("跳到下一行");
    r.finish().await;
    assert_eq!(r.actions(), vec![key()]);
    assert_eq!(r.cancels(), 0);
}

#[tokio::test]
async fn correction_during_native_drag_cancels_suffix_and_keeps_failure_evidence() {
    let mut r = rig(
        |n, _| {
            if n == 0 {
                vec![drag(), key()]
            } else {
                vec![done()]
            }
        },
        |_| json!({"ok":false,"posted":true,"reason":"cancelled"}),
    );
    r.partial("拖到下方");
    r.until(|c| c.posting.is_some()).await;
    r.confirm("改到左边");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![drag()]);
    assert_eq!(r.cancels(), 1);
    let plans = r.plans();
    assert_eq!(plans[1]["initial"], plans[0]["image"]);
    assert_ne!(plans[1]["initial"], plans[1]["image"]);
    assert_eq!(plans[1]["supersededSpeech"], json!(["拖到下方"]));
    assert!(
        plans[1]["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["error"] == "cancelled" && a["posted"] == true)
    );
}

#[tokio::test]
async fn manual_takeover_disarms_pending_keys_but_keeps_next_context() {
    let mut r = rig(
        |n, _| {
            if n == 0 {
                vec![drag(), key()]
            } else {
                vec![done()]
            }
        },
        ack,
    );
    r.confirm("将它放右边");
    r.until(|c| c.posting.is_some()).await;
    let stale = r.c.posting.unwrap();
    r.c.cancel("manual");
    r.c.dialog.manual();
    r.emit(Signal::Piece(stale, drag()));
    r.c.begin(2);
    r.confirm("沿用新位置");
    r.finish().await;
    assert_eq!(r.actions(), vec![drag()]);
    assert_eq!(r.cancels(), 1);
    let plans = r.plans();
    assert_eq!(plans[1]["context"][0]["text"], "将它放右边");
    assert_eq!(plans[1]["context"][1]["kind"], "interrupted");
    assert_eq!(plans[1]["context"][1]["boundary"], "manual");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn desktop_uses_confirmed_dock_target_then_fresh_finder_observation() {
    let mut r = rig_with_frames(
        |_, _| vec![done()],
        ack,
        |seq| {
            if seq == 1 {
                merge(frame(seq), json!({"workspace":[{"pid":751,"app":"访达"}]}))
            } else {
                merge(
                    frame(seq),
                    json!({"pid":751,"app":"访达","bundle":"com.apple.finder"}),
                )
            }
        },
    );
    r.partial("查看桌面文件");
    let tag = r.hold(1).await;
    let dock = json!({"op":"dock","pid":751});
    r.emit(Signal::Piece(tag, dock.clone()));
    r.emit(Signal::Piece(tag, key()));
    r.until(|c| c.current.as_ref().unwrap().pending_focus.is_some())
        .await;
    assert_eq!(
        r.c.current.as_ref().unwrap().frame_options(),
        json!({"focus":{"kind":"dock","pid":751,"partial":true}})
    );
    r.confirm("查看桌面文件");
    r.close_stream(tag);
    let tag = r.hold(2).await;
    let open_desktop = json!({"op":"key","key":"shift+cmd+d"});
    r.emit(Signal::Piece(tag, open_desktop.clone()));
    r.emit(Signal::Piece(tag, key()));
    r.close_stream(tag);
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![dock, open_desktop]);
    assert_eq!(
        r.focus_requests(),
        vec![
            Value::Null,
            json!({"kind":"dock","pid":751}),
            json!({"kind":"desktop"}),
        ]
    );
    assert_eq!(r.plans()[0]["app"], "访达");
}

#[cfg(target_os = "macos")]
#[test]
fn only_workspace_shortcuts_end_a_keyboard_batch() {
    let change = |chord| workspace_change(&json!({"op":"key","key":chord}), &frame(1));
    for key in ["F11", "cmd+f3"] {
        assert_eq!(change(key), Some(json!({"kind":"desktop"})));
    }
    for key in ["cmd+tab", "ctrl+left"] {
        assert_eq!(change(key), Some(json!({"kind":"switch"})));
    }
    for key in ["q", "cmd+shift+q", "cmd+shift+d", "alt+f11"] {
        assert_eq!(change(key), None);
    }
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn quit_retries_only_observation_and_never_quits_the_next_app() {
    let quit = json!({"op":"key","key":"Command + Q"});
    let expected = quit.clone();
    let mut r = rig_with_frames(
        move |n, _| match n {
            0 => vec![quit.clone(), key()],
            1 => vec![json!({"op":"wait"})],
            2 => vec![quit.clone()],
            _ => vec![done()],
        },
        ack,
        |seq| match seq {
            1 => frame(seq),
            2 => json!({"error":"请先切到目标应用"}),
            3 => merge(frame(seq), json!({"quitTargetRunning":true})),
            4 => merge(
                frame(seq),
                json!({"pid":751,"app":"访达","quitTargetRunning":false}),
            ),
            _ => merge(frame(seq), json!({"pid":751,"app":"访达"})),
        },
    );
    r.confirm("退出 Demo");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![expected]);
    assert_eq!(
        r.focus_requests(),
        vec![
            json!({"kind":"resume"}),
            json!({"kind":"quit","pid":14}),
            json!({"kind":"quit","pid":14}),
            json!({"kind":"quit","pid":14}),
            json!({"kind":"resume"}),
        ]
    );
    let plans = r.plans();
    assert_eq!(plans[1]["app"], "Demo");
    assert_eq!(
        plans[1]["history"].as_array().unwrap().last().unwrap()["quitTargetRunning"],
        true
    );
    assert_eq!(plans[2]["app"], "访达");
    assert!(
        plans[2]["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["observed"] == true
                && e["quitPid"] == 14
                && e["quitTargetRunning"] == false)
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn failed_switch_receipt_does_not_authorize_reactivation() {
    let mut r = rig(
        |n, _| {
            if n == 0 {
                vec![json!({"op":"key","key":"cmd+q"})]
            } else {
                vec![done()]
            }
        },
        |_| json!({"ok":false,"posted":false,"reason":"前台应用已变化"}),
    );
    r.confirm("退出 Demo");
    r.finish().await;
    assert_eq!(r.focus_requests(), vec![json!({"kind":"resume"}); 2]);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn cancelling_an_observation_stops_focus_recovery_before_the_next_task() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("切到访达");
    r.until(|c| !c.current.as_ref().unwrap().jobs.is_empty())
        .await;
    r.c.cancel("manual");
    r.c.begin(2);
    r.confirm("继续");
    r.finish().await;
    let requests = r.native.lock().unwrap();
    assert_eq!(requests[0]["op"], "computerFrame");
    assert_eq!(requests[1]["op"], "cancelComputer");
    assert_eq!(requests[2]["op"], "computerFrame");
    assert_eq!(requests.len(), 3);
}

#[tokio::test]
async fn false_speech_alarm_resumes_old_goal_and_discards_late_batch() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("翻页");
    let stale = r.hold(1).await;
    r.c.begin(2);
    r.speculative("新指令");
    let discarded = r.hold(1).await;
    r.c.empty();
    r.emit(Signal::Piece(stale, drag()));
    r.emit(Signal::Piece(discarded, key()));
    r.emit(Signal::Summary(2, json!({"summary":"discard me"})));
    assert_eq!(r.finish().await, "已核对结果");
    assert!(r.actions().is_empty());
    assert_eq!(r.plans()[0]["goal"], "翻页");
    assert!(r.plans()[0]["audiovisual"].is_null());
    assert_eq!(r.c.dialog.turns, 1);
}

#[tokio::test]
async fn unknown_native_result_is_never_replayed() {
    let mut r = rig(
        |_, _| vec![drag(), key()],
        |_| json!({"error":"本机操作超时"}),
    );
    r.confirm("移动");
    assert!(r.finish().await.starts_with("已停下"));
    tokio::task::yield_now().await;
    assert_eq!(r.cancels(), 1);
    assert_eq!(r.actions(), vec![drag()]);
    assert_eq!(r.plans().len(), 1);
    assert_eq!(r.c.dialog.lines[0]["activity"][0]["kind"], "failed");
}

#[tokio::test]
async fn bounded_failures_leave_new_turn_usable() {
    let mut r = rig(|n, _| if n < 3 { vec![] } else { vec![done()] }, ack);
    r.confirm("翻到下一张");
    assert!(r.finish().await.starts_with("已停下"));
    assert_eq!(r.plans().len(), 3);
    assert_eq!(r.c.dialog.lines[1]["kind"], "failed");
    r.c.begin(2);
    r.confirm("继续");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.plans().len(), 4);
    assert!(r.actions().is_empty());
}

#[tokio::test]
async fn stream_failure_does_not_replay_an_accepted_prefix() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("修改");
    let tag = r.hold(1).await;
    r.emit(Signal::Piece(tag, drag()));
    r.emit(Signal::End(tag, Err("broken".into())));
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![drag()]);
    let plans = r.plans();
    let history = plans[0]["history"].as_array().unwrap();
    assert!(history.iter().any(|e| e["op"] == "drag"));
    assert!(
        history
            .iter()
            .any(|e| e["error"] == "broken" && e["dispatched"] == 1)
    );
}

#[tokio::test]
async fn a_more_specific_primary_prediction_outranks_the_ready_shorter_prefix() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.speculative("选中项");
    let older = r.hold(1).await;
    r.partial("选中");
    r.partial("选中项目二");
    let newer = r.hold(2).await;
    let jobs = &r.c.current.as_ref().unwrap().jobs;
    assert_ne!(jobs[&1].lane, jobs[&2].lane);
    assert!(Arc::ptr_eq(
        jobs[&1].frame.as_ref().unwrap(),
        jobs[&2].frame.as_ref().unwrap()
    ));
    r.emit(Signal::Piece(older, json!({"op":"click","x":20,"y":12})));
    r.until(|c| !c.current.as_ref().unwrap().jobs.contains_key(&1))
        .await;
    assert!(r.actions().is_empty());
    let chosen = json!({"op":"click","x":20,"y":50});
    r.emit(Signal::Piece(newer, chosen.clone()));
    r.close_stream(newer);
    r.until(|c| c.posting.is_some()).await;
    r.confirm("选中项目二");
    r.finish().await;
    assert_eq!(r.actions(), vec![chosen]);
    assert!(
        r.events()
            .await
            .iter()
            .any(|v| v["reason"] == "fresher_prefix")
    );
}

#[tokio::test]
async fn faster_peer_commits_once_even_if_slow_peer_finishes_late() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.partial("请找");
    let slow = r.hold(1).await;
    r.partial("请找今年的");
    let fast = r.hold(2).await;
    r.emit(Signal::Piece(fast, drag()));
    r.close_stream(fast);
    r.until(|c| c.posting == Some(fast)).await;
    r.emit(Signal::Piece(slow, key()));
    r.close_stream(slow);
    r.confirm("请找今年的订单");
    r.finish().await;
    assert_eq!(r.actions(), vec![drag()]);
    assert!(
        r.events()
            .await
            .iter()
            .any(|v| v["reason"] == "first_input")
    );
}

#[tokio::test]
async fn extending_a_partial_keeps_the_submitted_input_but_not_the_queued_suffix() {
    let mut r = rig(
        |n, _| {
            if n == 0 {
                vec![key(), drag()]
            } else {
                vec![done()]
            }
        },
        ack,
    );
    r.partial("确认");
    r.until(|c| c.posting.is_some()).await;
    r.confirm("确认当前选中项");
    r.finish().await;
    assert_eq!(r.actions(), vec![key()]);
    assert_eq!(r.cancels(), 0);
    assert!(r.plans()[1].get("supersededSpeech").is_none());
}

#[tokio::test]
async fn keyboard_and_text_use_the_same_serial_input_lane() {
    let batch = vec![
        json!({"op":"key","key":"cmd+l"}),
        json!({"op":"type","text":"https://example.org/"}),
        key(),
    ];
    let expected = batch.clone();
    let mut r = rig(
        move |n, _| if n == 0 { batch.clone() } else { vec![done()] },
        ack,
    );
    r.confirm("打开示例主页");
    r.finish().await;
    assert_eq!(r.actions(), expected);
    assert_eq!(r.plans().len(), 2);
    let events = r.events().await;
    let order = events
        .iter()
        .filter_map(|v| v["event"].as_str())
        .filter(|e| matches!(*e, "dispatch" | "native_return"))
        .collect::<Vec<_>>();
    assert_eq!(
        order,
        [
            "dispatch",
            "native_return",
            "dispatch",
            "native_return",
            "dispatch",
            "native_return"
        ]
    );
    assert_eq!(r.c.dialog.speech_lines()[0]["activity"][1]["op"], "type");
}

#[tokio::test]
async fn new_evidence_allows_more_than_old_gesture_and_round_counts() {
    let mut r = rig(
        |n, _| {
            if n < 15 {
                vec![drag(); 5]
            } else {
                vec![done()]
            }
        },
        ack,
    );
    r.confirm("继续补充线条");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![drag(); 75]);
    let plans = r.plans();
    assert_eq!(plans.len(), 16);
    for pair in plans.windows(2) {
        assert_ne!(pair[0]["image"], pair[1]["image"]);
        assert_eq!(pair[1]["visual"]["feedback"]["pathCount"], 5);
    }
    assert_eq!(
        r.c.dialog.lines[0]["activity"].as_array().unwrap().len(),
        75
    );
}

#[tokio::test]
async fn uncorrected_visual_error_requires_fresh_evidence_before_done() {
    let mut r = rig(
        |n, _| match n {
            0 => vec![drag()],
            1 => vec![
                json!({"assessment":{"alignment":"unintended","better":"reference","approach":"change","evidence":"偏移"}}),
                done(),
            ],
            _ => vec![json!({"op":"blocked","text":"位置仍有偏差"})],
        },
        ack,
    );
    r.confirm("拖动");
    assert_eq!(r.finish().await, "位置仍有偏差");
    assert_eq!(r.c.dialog.lines[1]["kind"], "blocked");
    let plans = r.plans();
    let history = plans[2]["history"].as_array().unwrap();
    assert!(history.iter().any(|e| e["alignment"] == "unintended"));
    assert!(history.iter().any(|e| e["error"].is_string()));
    assert_eq!(r.actions(), vec![drag()]);
}

#[tokio::test]
async fn ordinary_and_deep_planners_outlive_the_old_progress_deadlines() {
    for (effort, seconds) in [("medium", 36), ("high", 126)] {
        let mut r = rig(|_, _| vec![done()], ack);
        let profile = Arc::new(
            Profile::parse(json!({
                "provider":"openai","baseUrl":"https://fixture.invalid/v1",
                "model":"mock","apiKey":"fixture","effort":effort
            }))
            .unwrap(),
        );
        for planner in &mut r.c.planners {
            planner.profile = profile.clone();
        }
        r.confirm("继续编辑");
        let tag = r.hold(1).await;
        r.pending_for(seconds).await;
        r.emit(Signal::Piece(tag, key()));
        r.until(|c| c.posting.is_none() && !c.current.as_ref().unwrap().activity.is_empty())
            .await;
        // A native receipt can arrive before the planner finishes streaming.
        r.pending_for(seconds).await;
        r.close_stream(tag);
        assert_eq!(r.finish().await, "已核对结果");
        assert_eq!(r.actions(), vec![key()]);
        assert_eq!(r.plans().len(), 1);
    }
}

#[tokio::test]
async fn a_long_task_can_undo_a_change_and_complete_with_a_new_strategy() {
    let mut r = rig_with_frames(
        |_, _| vec![done()],
        ack,
        |seq| frame(if seq == 3 { 1 } else { seq }),
    );
    let undo = json!({"op":"key","key":"cmd+z"});
    let alternative = json!({"op":"click","x":18,"y":28});
    r.confirm("调整图形，不合适就撤销再换一种方法");
    let actions = [drag(), undo, alternative];
    for (index, action) in actions.iter().enumerate() {
        let tag = r.hold(index as u64 + 1).await;
        r.pending_for(2400).await;
        if index > 0 {
            r.emit(Signal::Piece(
                tag,
                json!({"assessment":{
                    "alignment":"consistent","better":"reference","evidence":"重新调整",
                    "approach":if index == 1 { "restore" } else { "change" }
                }}),
            ));
        }
        r.emit(Signal::Piece(tag, action.clone()));
        r.close_stream(tag);
    }
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), actions);
    let plans = r.plans();
    let history = plans.last().unwrap()["history"].as_array().unwrap();
    assert!(history.iter().any(|e| e["returnedTo"] == 1));
    assert!(history.iter().all(|e| e["recovery"].is_null()));
}

fn has_recovery(plan: &Value) -> bool {
    plan["history"].as_array().unwrap().iter().any(|e| {
        e["recovery"]
            .as_str()
            .is_some_and(|text| !text.trim().is_empty())
    })
}

#[tokio::test]
async fn repeated_static_input_gets_replanning_opportunities_without_more_input() {
    for decodable in [true, false] {
        let mut r = rig_with_frames(
            |n, _| if n < 6 { vec![key()] } else { vec![done()] },
            ack,
            move |seq| {
                let mut image = frame(1);
                image["seq"] = json!(seq);
                if !decodable {
                    image["jpeg"] = json!("invalid-jpeg");
                }
                image
            },
        );
        r.confirm("继续处理");
        let result = r.response().await;
        assert_eq!(result.kind, "failed", "decodable={decodable}");
        assert!(result.text.starts_with("已停下"));
        assert_eq!(r.actions(), vec![key(), key()]);
        let plans = r.plans();
        assert_eq!(plans.len(), 5);
        assert!(!has_recovery(&plans[1]));
        assert!(has_recovery(&plans[2]));
    }
}

#[tokio::test]
async fn a_different_batch_with_the_same_prefix_can_make_progress_after_recovery() {
    // The screen stays put through the first two key presses, including
    // any local settling checks. Only the new batch changes the fixture.
    use std::sync::atomic::{AtomicU64, Ordering};
    let inputs = Arc::new(AtomicU64::new(0));
    let screen = inputs.clone();
    let mut r = rig_with_frames(
        |n, _| match n {
            0 | 1 | 3 => vec![key()],
            2 => vec![
                json!({"assessment":{"approach":"change","better":"current",
                "alignment":"consistent","evidence":"改用鼠标"}}),
                key(),
                drag(),
            ],
            _ => vec![done()],
        },
        move |request| {
            inputs.fetch_add(1, Ordering::Relaxed);
            ack(request)
        },
        move |_| frame(screen.load(Ordering::Relaxed).saturating_sub(2) + 1),
    );
    r.confirm("继续处理");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![key(), key(), key(), drag(), key()]);
    assert!(has_recovery(&r.plans()[2]));
}

#[tokio::test]
async fn repeated_switches_between_two_apps_are_a_cycle_after_two_round_trips() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let other = Arc::new(AtomicBool::new(false));
    let foreground = other.clone();
    let mut r = rig_with_frames(
        |n, _| {
            if n < 8 {
                vec![json!({"op":"key","key":"cmd+tab"})]
            } else {
                vec![done()]
            }
        },
        move |request| {
            // Rejected proposals leave the foreground unchanged.
            other.fetch_xor(true, Ordering::Relaxed);
            ack(request)
        },
        move |_| {
            if foreground.load(Ordering::Relaxed) {
                merge(frame(2), json!({"pid":27,"token":"other","app":"Other"}))
            } else {
                frame(1)
            }
        },
    );
    r.confirm("切换到目标应用");
    assert_eq!(r.response().await.kind, "failed");
    assert_eq!(r.actions(), vec![json!({"op":"key","key":"cmd+tab"}); 4]);
    let plans = r.plans();
    assert_eq!(plans.len(), 7);
    assert!(!plans[..4].iter().any(has_recovery));
    assert!(has_recovery(&plans[4]));
}

#[tokio::test]
async fn unchanged_wait_and_same_recall_are_bounded_but_allow_replanning() {
    for op in [json!({"op":"wait"}), json!({"op":"recall","index":0})] {
        let waiting = op["op"] == "wait";
        let mut r = rig_with_frames(
            move |n, _| {
                if n < 7 {
                    vec![op.clone()]
                } else {
                    vec![done()]
                }
            },
            ack,
            |seq| {
                merge(
                    frame(1),
                    json!({"seq":seq,"at":seq*15,"cursor":{"x":seq,"y":9}}),
                )
            },
        );
        r.c.dialog
            .lines
            .push(json!({"role":"user","text":"之前的要求"}));
        r.confirm("继续处理");
        if waiting {
            r.elapse_quiet_window().await;
            r.until(|c| c.current.as_ref().is_some_and(|t| t.round >= 3))
                .await;
            r.elapse_quiet_window().await;
        }
        let result = r.response().await;
        assert_eq!(result.kind, "failed");
        assert!(r.actions().is_empty());
        let plans = r.plans();
        let events = r.events().await;
        let count = |name: &str| events.iter().filter(|e| e["event"] == name).count();
        assert_eq!(count("model_input"), plans.len());
        assert_eq!(count("stream_end"), plans.len());
        assert_eq!(count("screen_unchanged"), if waiting { 2 } else { 0 });
        assert_eq!(plans.len(), if waiting { 2 } else { 6 });
        assert!(has_recovery(&plans[if waiting { 1 } else { 3 }]));
        assert_eq!(count("strategy_change"), 1);
    }
}

#[tokio::test]
async fn local_wait_uses_the_last_sent_frame_and_wakes_on_change() {
    let mut r = rig_with_frames(
        |n, _| {
            if n == 0 {
                vec![json!({"op":"wait"})]
            } else {
                vec![done()]
            }
        },
        ack,
        |seq| frame(if seq < 7 { 1 } else { 2 }),
    );
    r.confirm("等页面刷新");
    assert_eq!(r.finish().await, "已核对结果");
    let plans = r.plans();
    assert_eq!(plans.len(), 2);
    assert_eq!(plans[1]["image"], frame(2)["jpeg"]);
    assert!(!has_recovery(&plans[1]));
    assert!(r.actions().is_empty());
    let events = r.events().await;
    assert_eq!(
        events
            .iter()
            .filter(|e| e["event"] == "screen_unchanged" && e["reason"] == "wait")
            .count(),
        5
    );
}

#[tokio::test]
async fn delayed_ui_gets_one_local_retry_without_replaying_the_action() {
    let mut r = rig_with_frames(
        |n, _| if n == 0 { vec![key()] } else { vec![done()] },
        ack,
        |seq| frame(if seq < 3 { 1 } else { 2 }),
    );
    r.confirm("回车查看结果");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![key()]);
    let plans = r.plans();
    assert_eq!(plans.len(), 2);
    assert_eq!(plans[1]["image"], frame(2)["jpeg"]);
    let history = plans[1]["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["dispatched"], true);
    assert_eq!(history[1]["changed"], true);
    let events = r.events().await;
    assert!(
        events
            .iter()
            .any(|e| e["event"] == "screen_unchanged" && e["reason"] == "settle")
    );
}

#[tokio::test]
async fn desktop_context_can_change_without_any_pixel_change() {
    for update in [
        json!({"workspace":[{"pid":42}]}),
        json!({"displays":[{"id":2}]}),
        json!({"quitTargetRunning":false}),
        json!({"pid":43,"token":"next-window"}),
    ] {
        let mut r = rig_with_frames(
            |n, _| {
                if n == 0 {
                    vec![json!({"op":"wait"})]
                } else {
                    vec![done()]
                }
            },
            ack,
            move |seq| {
                if seq == 1 {
                    frame(1)
                } else {
                    merge(frame(1), update.clone())
                }
            },
        );
        r.confirm("检查窗口");
        assert_eq!(r.finish().await, "已核对结果");
        assert_eq!(r.plans().len(), 2);
        assert!(
            !r.events()
                .await
                .iter()
                .any(|e| e["event"] == "screen_unchanged")
        );
    }
}

#[tokio::test]
async fn fresh_summary_and_new_instructions_bypass_static_waits() {
    let mut r = rig_with_frames(|_, _| vec![done()], ack, |_| frame(1));
    r.confirm("继续");
    let tag = r.hold(1).await;
    r.emit(Signal::Summary(1, json!({"summary":"新的语音信息"})));
    r.emit(Signal::Piece(tag, json!({"op":"wait"})));
    r.close_stream(tag);
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.plans()[0]["audiovisual"]["summary"], "新的语音信息");
    r.c.begin(2);
    r.confirm("继续");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.plans().len(), 2);
    assert!(
        !r.events()
            .await
            .iter()
            .any(|e| e["event"] == "screen_unchanged")
    );
}

#[tokio::test]
async fn takeover_during_local_wait_cancels_the_poll() {
    let mut r = rig_with_frames(
        |n, _| {
            if n == 0 {
                vec![json!({"op":"wait"})]
            } else {
                vec![done()]
            }
        },
        ack,
        |_| frame(1),
    );
    r.confirm("等待");
    r.until(|c| {
        c.current
            .as_ref()
            .is_some_and(|t| t.round == 2 && t.wake.is_some())
    })
    .await;
    r.c.cancel("manual");
    assert!(r.c.deadline().is_none());
    assert_eq!(r.plans().len(), 1);
    r.c.begin(2);
    r.confirm("看一下");
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.plans()[1]["goal"], "看一下");
    assert!(r.actions().is_empty());
}

#[tokio::test]
async fn changing_results_and_distinct_recalls_are_not_idle_loops() {
    for recall in [false, true] {
        let mut r = rig_with_frames(
            move |n, _| {
                if n >= 7 {
                    vec![done()]
                } else if recall {
                    vec![json!({"op":"recall","index":n})]
                } else {
                    vec![json!({"op":"wait"})]
                }
            },
            ack,
            move |seq| frame(if recall { 1 } else { seq }),
        );
        r.c.dialog.lines = (0..7)
            .map(|n| json!({"role":"user","text":format!("要求 {n}")}))
            .collect();
        r.confirm("汇总内容");
        assert_eq!(r.finish().await, "已核对结果");
        assert_eq!(r.plans().len(), 8);
        assert!(!r.plans().iter().any(has_recovery));
        assert!(r.actions().is_empty());
    }
}

#[tokio::test]
async fn planner_transport_errors_still_have_a_finite_retry_limit() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("继续");
    for id in 1..=3 {
        let tag = r.hold(id).await;
        r.emit(Signal::End(tag, Err("模型动作流超时".into())));
    }
    assert!(r.finish().await.contains("模型动作流超时"));
    assert!(r.plans().is_empty());
    assert!(r.actions().is_empty());
}

#[tokio::test]
async fn manual_takeover_while_waiting_for_the_planner_rejects_late_actions() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("继续");
    let tag = r.hold(1).await;
    r.pending_for(130).await;
    r.c.cancel("manual");
    assert!(!r.c.active());
    r.emit(Signal::Piece(tag, key()));
    r.close_stream(tag);
    r.c.begin(2);
    r.confirm("重新开始");
    assert_eq!(r.finish().await, "已核对结果");
    assert!(r.actions().is_empty());
}

#[tokio::test]
async fn follow_up_can_recall_context_without_feeding_protected_lines_back_to_asr() {
    let mut r = rig(
        |n, _| match n {
            0 => vec![json!({"op":"ask","text":"哪一项？"})],
            1 => vec![json!({"op":"recall","index":0})],
            _ => vec![done()],
        },
        ack,
    );
    r.c.transcript(
        &json!({"event":"final","text":"选中","allowHistory":false}),
        None,
    );
    assert_eq!(r.finish().await, "请补充 · 哪一项？");
    assert!(r.c.dialog.speech_lines().is_empty());
    r.c.begin(2);
    r.confirm("第二项");
    r.finish().await;
    let plans = r.plans();
    assert_eq!(plans[1]["context"][1]["text"], "哪一项？");
    assert_eq!(plans[2]["history"][0]["entry"]["text"], "选中");
    assert_eq!(r.c.dialog.turns, 2);
    assert_eq!(r.c.dialog.speech_lines().len(), 1);
    assert!(r.actions().is_empty());
}

#[tokio::test]
async fn reply_references_only_the_final_observation_and_degrades_to_text() {
    for (focus, valid) in [
        (json!([8, 12, 56, 23]), true),
        (json!([61, 12, 8, 2]), false),
        (json!([8, 12, 0, 23]), false),
        (json!([8, 12, 6, u64::MAX]), false),
        (json!(null), false),
    ] {
        let proposed = focus.clone();
        let mut r = rig(
            move |_, _| vec![json!({"op":"done","text":"第一行\n第二行","focus":proposed})],
            ack,
        );
        r.confirm("说明当前内容");
        let reply = r.response().await;
        assert_eq!(reply.text, "第一行\n第二行");
        assert_eq!(reply.layout["displayID"], 1);
        assert_eq!(reply.layout["width"], 64);
        assert_eq!(reply.layout["token"], "desktop");
        assert!(reply.layout.get("jpeg").is_none());
        assert_eq!(
            reply.layout["focus"],
            if valid { focus } else { Value::Null }
        );
        assert!(r.actions().is_empty());
    }
}

#[tokio::test]
async fn text_only_profile_sends_exact_screen_text_without_any_screen_pixels() {
    let bridge = Bridge::mock(|req| {
        assert_eq!(req["op"], "screenText");
        assert_eq!(req["jpeg"], "current-jpeg");
        json!({"items":[{"text":"Now","rect":[1,8,20,9]}]})
    });
    let mut args = json!({"image":"current-jpeg","initial":"initial-jpeg",
        "visual":{"reference":{"jpeg":"old-jpeg"},"detail":{"jpeg":"detail-jpeg"},"feedback":{"changed":true}}});
    prepare_screen_text(&bridge, &mut args).await.unwrap();
    assert_eq!(args["screenText"][0]["rect"], json!([1, 8, 20, 9]));
    assert_eq!(args["visual"]["feedback"]["changed"], true);
    assert!(!args.to_string().contains("jpeg"));
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn sol_reserves_preview_for_the_action_target_and_keeps_it_on_confirmation() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.speculative("打");
    for prefix in ["打开", "打开一个", "你帮我", "你帮我随便打开个"] {
        r.partial(prefix);
        assert!(r.c.deadline().is_none());
    }
    // New voice after the false starts. A matching final must not repost the request.
    r.partial("打开一个画画网站");
    let tag = r.hold(1).await;
    r.confirm("打开一个画画网站");
    assert!(r.c.current.as_ref().unwrap().jobs.contains_key(&tag.1));
    r.emit(Signal::Piece(tag, key()));
    r.close_stream(tag);
    r.finish().await;
    assert_eq!(r.actions(), vec![key()]);
    assert!(
        r.events()
            .await
            .iter()
            .any(|e| e["event"] == "decision" && e["firstDecisionMs"].is_u64())
    );
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn short_final_still_gets_a_plan() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.partial("打开");
    assert!(r.c.deadline().is_none());
    r.confirm("打开");
    r.finish().await;
    assert_eq!(r.plans().len(), 1);
    assert_eq!(r.plans()[0]["partial"], false);
}

#[tokio::test]
async fn text_and_voice_share_one_dialogue_and_planner() {
    let mut r = rig(|_, _| vec![done()], ack);
    r.confirm("打开待办清单");
    assert_eq!(r.finish().await, "已核对结果");
    r.c.begin(2);
    r.c.transcript(
        &json!({"event":"final","text":"总结里面的内容","provider":"text"}),
        None,
    );
    assert_eq!(r.finish().await, "已核对结果");
    r.c.begin(3);
    r.confirm("接着做第二条");
    assert_eq!(r.finish().await, "已核对结果");
    let plans = r.plans();
    assert_eq!(plans[1]["context"][0]["text"], "打开待办清单");
    assert_eq!(plans[1]["goal"], "总结里面的内容");
    assert_eq!(plans[2]["context"][2]["text"], "总结里面的内容");
    assert_eq!(r.c.dialog.turns, 3);
}

#[tokio::test]
async fn recovery_discards_a_truncated_alternative_before_posting() {
    let mut r = rig_with_frames(|_, _| vec![done()], ack, |_| frame(1));
    r.confirm("尝试修改");
    // Static post-input observations 2 and 4 stay local.
    for i in [1, 3] {
        let tag = r.hold(i).await;
        r.emit(Signal::Piece(tag, key()));
        r.close_stream(tag);
    }
    let tag = r.hold(5).await;
    r.emit(Signal::Piece(tag, drag()));
    r.emit(Signal::End(
        tag,
        Ok(json!({"incomplete":true,"reason":"模拟中断"})),
    ));
    assert_eq!(r.finish().await, "已核对结果");
    assert_eq!(r.actions(), vec![key(), key()]);
}

#[tokio::test]
async fn repeating_animation_cannot_keep_a_wait_loop_alive() {
    let mut r = rig_with_frames(
        |n, _| {
            if n < 10 {
                vec![json!({"op":"wait"})]
            } else {
                vec![done()]
            }
        },
        ack,
        |seq| frame(1 + seq % 2),
    );
    r.confirm("检查加载结果");
    assert_eq!(r.response().await.kind, "failed");
    assert!(r.actions().is_empty());
    assert!(r.plans().iter().any(has_recovery));
}
