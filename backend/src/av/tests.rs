use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{fs, path::Path};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream},
    time::timeout,
};

fn span(start: u64, end: u64) -> Value {
    json!({"startSample":start,"endSample":end})
}
fn frame() -> Value {
    let mut bytes = Vec::new();
    jpeg_encoder::Encoder::new(&mut bytes, 80)
        .encode(&[64; 16 * 16 * 3], 16, 16, jpeg_encoder::ColorType::Rgb)
        .unwrap();
    json!({"pid":1,"seq":42,"token":"a","width":16,"height":16,"jpeg":STANDARD.encode(bytes)})
}
struct Worker(BufReader<DuplexStream>);
impl Worker {
    async fn next(&mut self, id: u64, op: &str) -> Value {
        let mut wire = String::new();
        timeout(Duration::from_secs(2), self.0.read_line(&mut wire))
            .await
            .unwrap()
            .unwrap();
        let msg: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(msg["turnId"], id);
        assert_eq!(msg["op"], op);
        msg
    }
    async fn reply(&mut self, id: u64, kind: &str, mut data: Value) {
        data["turnId"] = json!(id);
        data["event"] = json!(kind);
        self.0
            .write_all(format!("{data}\n").as_bytes())
            .await
            .unwrap();
    }
    async fn started(&mut self, id: u64) {
        self.next(id, "start").await;
        self.reply(id, "started", json!({})).await
    }
    async fn encoded(&mut self, id: u64, index: u64, visual: bool) {
        self.reply(
            id,
            "encoded",
            json!({"index":index,"visual":visual,"added":108}),
        )
        .await
    }
    async fn done(&mut self, id: u64) {
        self.next(id, "end").await;
        self.reply(id, "text", json!({"text":"本轮"})).await;
        self.reply(id, "text", json!({"text":"摘要"})).await;
        self.reply(id, "done", json!({})).await;
    }
}
type Events = Arc<Mutex<Vec<Value>>>;
fn setup(source: impl Fn() -> Value + Send + 'static) -> (Av, Worker, Events) {
    let bridge = Bridge::mock(move |req| {
        assert_eq!(req["op"], "computerFrame");
        assert_eq!(req["preview"], true);
        source()
    });
    let events = Events::default();
    let log = events.clone();
    let av = Av::new(bridge, Arc::new(move |e| log.lock().unwrap().push(e)));
    let (omni, worker) = omni::mock();
    av.state.lock().unwrap().worker = Some(omni);
    (av, Worker(BufReader::new(worker)), events)
}
fn audio(msg: &Value) -> Vec<u8> {
    let path = Path::new(msg["units"][0]["audio"].as_str().unwrap());
    #[cfg(unix)]
    assert_eq!(
        fs::metadata(path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let wav = fs::read(path).unwrap();
    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(&wav[24..28], &16000u32.to_le_bytes());
    assert_eq!(&wav[40..44], &((wav.len() - 44) as u32).to_le_bytes());
    wav[44..].to_vec()
}
async fn observed(log: &Events, event: &str) {
    timeout(Duration::from_secs(2), async {
        while !log.lock().unwrap().iter().any(|e| e["event"] == event) {
            tokio::task::yield_now().await
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn preroll_wrap_exact_vad_span_early_encoding_and_tail_frame() {
    let count = std::sync::atomic::AtomicUsize::new(0);
    let (av, mut worker, log) = setup(move || {
        let mut value = frame();
        value["token"] = json!(count.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        value
    });
    av.warm().await.unwrap();
    let offset = (RING / 2 - 41) as u64;
    av.audio(&vec![0; offset as usize * 2]);
    let spoken: Vec<u8> = (0..73000).map(|i| (i % 191) as u8).collect();
    av.audio(&spoken);
    av.audio(&[255; 1000]);
    av.begin(11, &span(offset, offset + 6144));
    av.advance(&span(offset, offset + 26000));
    worker.started(11).await;
    let initial = worker.next(11, "push").await;
    let jpeg = Path::new(initial["units"][0]["frame"].as_str().unwrap());
    assert!(jpeg.exists());
    let mut actual = audio(&initial);
    assert_eq!(actual.len(), 4544 * 2);
    worker.encoded(11, 1, true).await;
    let middle = worker.next(11, "push").await;
    assert_eq!(middle["units"][0]["frame"], "");
    assert!(!jpeg.exists());
    actual.extend(audio(&middle));
    worker.encoded(11, 2, false).await;
    let mut result = av.finish_live(&span(offset, offset + 36500));
    let tail = worker.next(11, "push").await;
    actual.extend(audio(&tail));
    assert_eq!(spoken, actual);
    assert!(result.try_recv().is_err());
    worker.encoded(11, 3, true).await;
    worker.done(11).await;
    assert_eq!(
        result.await.unwrap(),
        json!({"frames":2,"samples":36500,"summary":"本轮摘要"})
    );
    av.close();
    assert!(av.state.lock().unwrap().audio.data.iter().all(|x| *x == 0));
    let events = log.lock().unwrap();
    assert!(
        events
            .iter()
            .any(|e| e["event"] == "av_encoded" && e["beforeFinal"] == true)
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e["event"] == "av_submitted")
            .count(),
        1
    );
    assert!(events.iter().all(|e| e["request"] == 11));
}
#[tokio::test]
async fn cancelled_jobs_drain_only_inflight_and_ignore_stale_text() {
    let (av, mut worker, log) = setup(frame);
    av.audio(&vec![0; 64000]);
    av.begin(1, &span(0, 6144));
    let previous = av.finish_live(&span(0, 12000));
    worker.started(1).await;
    let input = worker.next(1, "push").await;
    let file = Path::new(input["units"][0]["audio"].as_str().unwrap());
    observed(&log, "av_submitted").await;
    for id in 2..6 {
        av.begin(id, &span(12000, 13000));
        let _unused = av.finish_live(&span(12000, 14500));
        tokio::task::yield_now().await;
    }
    av.begin(6, &span(16000, 18000));
    let current = av.finish_live(&span(16000, 27000));
    assert!(previous.await.is_err());
    assert!(file.exists());
    worker.encoded(1, 1, true).await;
    worker.started(6).await;
    assert!(!file.exists());
    worker.next(6, "push").await;
    worker.encoded(6, 1, true).await;
    worker.reply(1, "text", json!({"text":"stale"})).await;
    worker.done(6).await;
    assert_eq!(current.await.unwrap()["summary"], "本轮摘要");
}
#[tokio::test]
async fn missing_frames_and_invalid_vad_do_not_poison_next_turn() {
    let ok = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let source = ok.clone();
    let (av, mut worker, log) = setup(move || {
        if source.load(std::sync::atomic::Ordering::Relaxed) {
            frame()
        } else {
            json!({"seq":0})
        }
    });
    av.audio(&vec![0; 16000]);
    av.begin(1, &span(0, 512));
    let failed = av.finish_live(&span(0, 3000));
    worker.started(1).await;
    assert!(failed.await.is_err());
    observed(&log, "av_failed").await;
    av.begin(2, &span(3000, 3512));
    assert!(av.finish_live(&span(3001, 4000)).await.is_err());
    ok.store(true, std::sync::atomic::Ordering::Relaxed);
    av.begin(3, &span(4000, 4512));
    let current = av.finish_live(&span(4000, 7600));
    worker.started(3).await;
    worker.next(3, "push").await;
    worker.encoded(3, 1, true).await;
    worker.done(3).await;
    assert_eq!(current.await.unwrap()["samples"], 3600);
}
#[tokio::test]
async fn wrong_encoder_ack_cannot_complete_a_summary() {
    let (av, mut worker, log) = setup(frame);
    av.audio(&vec![0; 16000]);
    av.begin(1, &span(0, 512));
    let result = av.finish_live(&span(0, 3000));
    worker.started(1).await;
    worker.next(1, "push").await;
    worker.encoded(1, 5, true).await;
    assert!(result.await.is_err());
    observed(&log, "av_failed").await;
    assert!(
        !log.lock()
            .unwrap()
            .iter()
            .any(|e| e["event"] == "av_result")
    );
}
#[test]
fn ring_rejects_out_of_range_or_expired_samples() {
    let mut audio = Audio::default();
    audio.put(&vec![7; RING + 5]);
    assert!(audio.read(1, 10).is_err());
    assert!(audio.read(3, 4).is_ok());
    assert!(audio.read(3, u64::MAX).is_err());
    assert!(audio.read(4, 4).is_err());
}

// Opt in with cargo test --lib av::tests::local_worker -- --ignored
// This uses bundled sample files only, without a live microphone or desktop.
#[tokio::test]
#[ignore = "requires the local C++ MiniCPM worker, model and sample files"]
async fn local_worker() {
    let samples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../minicpm/.local/samples");
    let wav = fs::read(samples.join("a.wav")).unwrap();
    let mut chunk = &wav[12..];
    let pcm = loop {
        let size = u32::from_le_bytes(chunk[4..8].try_into().unwrap()) as usize;
        if &chunk[..4] == b"data" {
            break &chunk[8..8 + size];
        }
        chunk = &chunk[8 + size + (size & 1)..];
    };
    let jpeg = STANDARD.encode(fs::read(samples.join("a.jpg")).unwrap());
    let bridge = Bridge::mock(move |_| json!({"pid":1,"seq":42,"jpeg":jpeg,"token":"sample"}));
    let av = Av::new(
        bridge,
        Arc::new(|e| {
            if e["event"] == "av_failed" || e["event"] == "av_frame_missed" {
                eprintln!("AV error {}", e["reason"])
            }
            if e["event"] == "av_encoded" {
                eprintln!(
                    "ack {} video {} tokens {}",
                    e["index"], e["visual"], e["tokens"]
                )
            }
        }),
    );
    av.warm().await.unwrap();
    av.audio(pcm);
    av.begin(1, &span(0, 6144));
    let n = pcm.len() as u64 / 2;
    av.advance(&span(0, n));
    let result = av.finish_live(&span(0, n)).await.unwrap();
    assert_eq!(result["frames"], 1);
    assert_eq!(result["samples"], n);
    let text = result["summary"].as_str().unwrap();
    assert!(!text.trim().is_empty());
    eprintln!(
        "{} samples, 1 frame, {} characters in summary",
        n,
        text.chars().count()
    );
    av.close();
}
