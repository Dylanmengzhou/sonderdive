use super::*;

fn fixture() -> (
    Engine,
    mpsc::UnboundedReceiver<Value>,
    mpsc::Receiver<Packet>,
) {
    let (events, rx) = mpsc::unbounded_channel();
    let (_, hints) = watch::channel(Arc::new((vec![], None)));
    // No key, no connection. Install an in-memory standby to capture packets.
    let mut e = Engine::new(None, events, Arc::new(|_| {}), hints);
    let (tx, pcm) = mpsc::channel(128);
    let (_, replies) = mpsc::channel(1);
    e.standby = Some(Cloud {
        tx,
        rx: replies,
        task: tokio::spawn(std::future::pending()),
    });
    let samples: Vec<u8> = (0..32768u16).flat_map(u16::to_le_bytes).collect();
    e.audio.write(&samples, Instant::now());
    e.local(json!({"event":"onset","startSample":100,"endSample":6244}));
    e.cloud(Reply::Connected(json!({})));
    (e, rx, pcm)
}

fn drain(rx: &mut mpsc::UnboundedReceiver<Value>) -> Vec<Value> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}
fn boundary(kind: &str, end: u64) -> Value {
    json!({"event":kind,"startSample":100,"endSample":end,"flushing":true,
        "text":"本机","voiceEndSample":8000})
}

#[tokio::test]
async fn one_vad_range_one_final_even_if_local_flush_is_late() {
    let (mut e, mut events, mut packets) = fixture();
    e.local(json!({"event":"position","startSample":100,"endSample":7268}));
    e.local(boundary("position", 9450));
    assert!(matches!(packets.try_recv(), Ok(Packet::Begin(..))));
    let mut pcm = vec![];
    let mut count = 0;
    while let Ok(Packet::Pcm(block, last)) = packets.try_recv() {
        pcm.extend(block);
        count += usize::from(last);
    }
    assert_eq!(count, 1);
    assert_eq!(
        pcm,
        (100u16..9450)
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>()
    );
    e.cloud(Reply::Text("纠正".into(), true));
    assert_eq!(
        drain(&mut events)
            .iter()
            .filter(|event| event["event"] == "final")
            .count(),
        0
    );
    e.local(boundary("final", 9450));
    e.cloud(Reply::Text("迟到".into(), true));
    let output = drain(&mut events);
    assert_eq!(output.len(), 1);
    assert_eq!(output[0]["provider"], "volcengine");
    assert_eq!(output[0]["text"], "纠正");
    assert_eq!(output[0]["allowHistory"], true);
    assert!(output[0]["voiceEndLagMs"].as_u64().unwrap() > 1500);
}
#[tokio::test]
async fn exact_packet_boundary_sends_empty_eof() {
    let (mut e, _, mut packets) = fixture();
    e.local(boundary("final", 6244));
    let packets = std::iter::from_fn(|| packets.try_recv().ok()).collect::<Vec<_>>();
    assert_eq!(packets.len(), 8);
    assert!(matches!(packets.last(),Some(Packet::Pcm(b,true)) if b.is_empty()));
}

#[tokio::test]
async fn speculative_never_supersedes_primary_and_duplicates_are_suppressed() {
    let (mut e, mut events, _packets) = fixture();
    e.local(json!({"event":"partial","text":"早期提示"}));
    e.cloud(Reply::Text("翻到".into(), false));
    e.cloud(Reply::Text("翻到".into(), false));
    for s in ["翻到", "翻倒", "翻到最后"] {
        e.local(json!({"event":"partial","text":s}));
    }
    let out = drain(&mut events);
    assert_eq!(out.len(), 4);
    assert_eq!(out[1]["speculative"], true);
    assert_eq!(out[2]["localHint"], "早期提示");
    assert_eq!(out[2]["speculative"], false);
    assert_eq!(out[3]["text"], "翻到最后");
    assert_eq!(out[3]["speculative"], true);
}

#[tokio::test]
async fn manual_cancel_or_wrong_boundary_never_adopts_cloud_text() {
    for manual in [true, false] {
        let (mut e, mut events, mut packets) = fixture();
        if manual {
            e.fail("manual");
        } else {
            e.local(boundary("position", 9400));
            e.cloud(Reply::Text("云端".into(), true));
        }
        assert!(packets.is_closed());
        e.local(boundary("final", 9450));
        e.cloud(Reply::Text("过时".into(), true));
        let out = drain(&mut events);
        assert_eq!(out.last().unwrap()["provider"], "local");
        assert_eq!(out.last().unwrap()["text"], "本机");
        assert_eq!(out.iter().filter(|v| v["event"] == "final").count(), 1);
        if manual {
            assert_eq!(std::iter::from_fn(|| packets.try_recv().ok()).count(), 7);
        }
    }
}

#[tokio::test]
async fn next_onset_flushes_old_result_and_disarms_pending_requests() {
    let (mut e, mut events, _packets) = fixture();
    e.local(boundary("final", 9450));
    e.local(json!({"event":"onset","startSample":10000,"endSample":16144}));
    e.local(json!({"event":"final","startSample":10000,"endSample":21000,"text":"新的一句"}));
    let out = drain(&mut events);
    assert_eq!(
        out.iter()
            .map(|v| v["event"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["onset", "partial", "final", "onset", "final"]
    );
    assert_eq!(out[2]["text"], "本机");
    assert_eq!(out[4]["text"], "新的一句");
    assert_eq!(out[4]["allowHistory"], false);
}

#[tokio::test]
async fn timeout_while_local_decoder_is_still_flushing() {
    let (mut e, mut events, _packets) = fixture();
    let (tx, rx) = mpsc::channel(1);
    e.local(boundary("position", 9450));
    let turn = e.turn.as_mut().unwrap();
    turn.cloud.as_mut().unwrap().rx = rx;
    turn.sealed = Some(Instant::now() - Duration::from_millis(1600));
    let reply = tokio::time::timeout(Duration::from_millis(100), e.next_reply())
        .await
        .unwrap();
    assert!(matches!(&reply,Reply::Failure(s) if s=="final_timeout"));
    e.cloud(reply);
    assert!(tx.is_closed());
    e.local(boundary("final", 9450));
    assert_eq!(drain(&mut events).last().unwrap()["provider"], "local");
}
#[test]
fn ring_wrap_preserves_audio_and_rejects_old_or_future_samples() {
    let mut ring = Ring::new();
    let start = RING_BYTES - 6000;
    ring.write(&vec![0; start], Instant::now());
    let pcm: Vec<u8> = (0..20000u16).flat_map(u16::to_le_bytes).collect();
    ring.write(&pcm, Instant::now());
    let sample = start as u64 / 2;
    assert_eq!(ring.range(sample, sample + 20000).unwrap(), pcm);
    assert!(ring.range(0, 1024).is_none());
    assert!(ring.range(sample, sample + 20001).is_none());
}

// Invoke the test binary from the repo root with a synthetic PCM16 mono
// fixture. This path does not read settings, open a socket, or touch the mic.
#[tokio::test]
#[ignore = "requires the local Python models and TERRA_TEST_PCM"]
async fn local_decoder_fixture() {
    let pcm = std::fs::read(std::env::var_os("TERRA_TEST_PCM").unwrap()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let speech = start(None, tx, Arc::new(|_| {}));
    let mut phases = vec![];
    tokio::time::timeout(Duration::from_secs(20), async {
        let ready = rx.recv().await.unwrap();
        assert_eq!(ready["event"], "ready");
        assert_eq!(ready["provider"], "local");
        speech.audio(&[0; 8192]);
        for bytes in pcm.chunks(8192) {
            speech.audio(bytes);
        }
        speech.audio(&[0; 32000]);
        while let Some(v) = rx.recv().await {
            let name = v["event"].as_str().unwrap();
            phases.push(name.to_owned());
            if name == "error" {
                panic!("local decoder interrupted");
            }
            if name == "final" {
                assert_eq!(v["provider"], "local");
                assert!(!v["text"].as_str().unwrap().is_empty());
                assert!(v["voiceEndSample"].is_number());
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(phases[0], "onset");
    assert!(phases.iter().any(|s| s == "partial"));
    assert_eq!(phases.last().unwrap(), "final");
}

#[tokio::test]
async fn local_is_a_first_class_choice_and_cooldown_is_reported() {
    for cloud in [false, true] {
        let (events, mut output) = mpsc::unbounded_channel();
        let (_, hints) = watch::channel(Arc::new((vec![], None)));
        let (trace, mut logs) = mpsc::unbounded_channel();
        let mut engine = Engine::new(
            cloud.then(|| "offline-fixture".into()),
            events,
            Arc::new(move |v| trace.send(v).unwrap()),
            hints,
        );
        engine.cooldown = Instant::now() + Duration::from_secs(30);
        engine.audio.write(&[0; 8192], Instant::now());
        engine.local(json!({"event":"onset","startSample":0,"endSample":1024}));
        assert_eq!(output.try_recv().unwrap()["event"], "onset");
        if cloud {
            let event = logs.try_recv().unwrap();
            assert_eq!(event["event"], "asr_fallback");
            assert_eq!(event["reason"], "cooldown");
        }
        assert!(logs.try_recv().is_err());
    }
}

#[tokio::test]
async fn dropping_an_unclaimed_worker_cancels_its_task() {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let warm = WarmDecoder(tokio::spawn(async move {
        let _guard = tx;
        std::future::pending().await
    }));
    drop(warm);
    assert!(
        tokio::time::timeout(Duration::from_secs(1), rx)
            .await
            .unwrap()
            .is_err()
    );
}

#[tokio::test]
#[ignore = "needs local model files and synthetic TERRA_TEST_PCM"]
async fn warm_handoff_and_failed_warmup_use_fresh_decoders() {
    let pcm = std::fs::read(std::env::var_os("TERRA_TEST_PCM").unwrap()).unwrap();
    let start_load = Instant::now();
    let warm = prewarm();
    let failed = WarmDecoder(tokio::spawn(async { anyhow::bail!("fixture") }));
    for (worker, reused) in [(warm, true), (failed, false)] {
        tokio::time::timeout(Duration::from_secs(32), async {
            while !worker.0.is_finished() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let start = Instant::now();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let speech = start_warm(None, tx, Arc::new(|_| {}), Some(worker));
        let ready = tokio::time::timeout(Duration::from_secs(30), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ready["event"], "ready");
        assert_eq!(ready["provider"], "local");
        assert_eq!(ready["prewarmed"] == true, reused);
        println!(
            "load {:?}, reused {reused}, handoff to ready {:?}",
            start - start_load,
            start.elapsed()
        );
        assert!(rx.try_recv().is_err());
        let stamp = Instant::now() - Duration::from_secs(1);
        for chunk in pcm.chunks(8192) {
            speech.audio_at(chunk, stamp);
        }
        speech.audio_at(&[0; 32000], stamp);
        let result = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(event) = rx.recv().await {
                assert_ne!(event["event"], "error");
                if event["event"] == "final" {
                    return event;
                }
            }
            panic!("decoder closed");
        })
        .await
        .unwrap();
        assert!(result["voiceEndLagMs"].as_u64().unwrap() >= 1000);
        assert_eq!(result["provider"], "local");
        assert!(!result["text"].as_str().unwrap().is_empty());
    }
}
