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

fn sample_pcm(path: &Path) -> Vec<u8> {
    let wav = fs::read(path).unwrap();
    let mut chunk = &wav[12..];
    let pcm = loop {
        let size = u32::from_le_bytes(chunk[4..8].try_into().unwrap()) as usize;
        if &chunk[..4] == b"data" {
            break &chunk[8..8 + size];
        }
        chunk = &chunk[8 + size + (size & 1)..];
    };
    pcm.to_vec()
}

// Opt in with cargo test --lib av::tests::local_worker -- --ignored
// This uses bundled sample files only, without a live microphone or desktop.
#[tokio::test]
#[ignore = "requires the local C++ MiniCPM worker, model and sample files"]
async fn local_worker() {
    let samples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../minicpm/.local/samples");
    let pcm = sample_pcm(&samples.join("a.wav"));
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
    av.audio(&pcm);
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

#[cfg(target_os = "macos")]
fn motion_frame(index: usize, width: u16, height: u16) -> String {
    let mut rgb = vec![255; width as usize * height as usize * 3];
    let x = 40 + index * 10;
    for y in 310..550 {
        let row = y * width as usize;
        for pixel in rgb[(row + x) * 3..(row + x + 160) * 3].chunks_exact_mut(3) {
            pixel.copy_from_slice(&[15, 86, 229]);
        }
    }
    let mut bytes = vec![];
    jpeg_encoder::Encoder::new(&mut bytes, 78)
        .encode(&rgb, width, height, jpeg_encoder::ColorType::Rgb)
        .unwrap();
    STANDARD.encode(bytes)
}

#[cfg(target_os = "macos")]
#[test]
fn model_jpeg_limits() {
    let dir = tempfile::tempdir().unwrap();
    for (width, height, ok) in [
        (1440, 931, true),
        (931, 1440, true),
        (1441, 931, false),
        (931, 1441, false),
    ] {
        let image = motion_frame(0, width, height);
        assert_eq!(omni::unit(dir.path(), &[0; 3200], Some(&image)).is_ok(), ok);
    }
}

// No desktop, microphone or API calls. Measure actual worker acknowledgements,
// not the rate at which test images are created or queued.
#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "requires local MiniCPM and macOS Tingting, runs a sustained Metal benchmark"]
async fn model_fps() {
    let frames: Vec<_> = (0..120).map(|n| motion_frame(n, 1440, 931)).collect();
    let temp = tempfile::tempdir().unwrap();
    let voice = temp.path().join("question.wav");
    let status = std::process::Command::new("/usr/bin/say")
        .args([
            "-v",
            "Tingting",
            "-r",
            "165",
            "--file-format=WAVE",
            "--data-format=LEI16@16000",
            "-o",
        ])
        .arg(&voice)
        .arg("请仔细观察屏幕，告诉我蓝色方块往哪个方向移动。")
        .status()
        .unwrap();
    assert!(status.success());
    let pcm = sample_pcm(&voice);
    let count = pcm.len() as u64 / 2;
    assert!(count > RATE);
    let worker = Omni::new();
    let mut times = vec![];
    // Bound context size by resetting every quarter second of source video.
    for (batch, group) in frames.chunks(30).enumerate() {
        let client = worker.client(batch as u64 + 1);
        client.start().await.unwrap();
        for (i, image) in group.iter().enumerate() {
            let n = batch * 30 + i;
            let audio = pcm[n * 16000 / 120 * 2..(n + 1) * 16000 / 120 * 2].to_vec();
            let t = Instant::now();
            let ack = client
                .push(audio, Some(image.clone()), || {})
                .await
                .unwrap();
            times.push(t.elapsed().as_secs_f64());
            assert_eq!(ack["visual"], true);
            assert_eq!(ack["index"], i + 1);
        }
        assert!(!client.end().await.unwrap().is_empty());
    }
    drop(worker);
    times.sort_by(f64::total_cmp);
    let elapsed = times.iter().sum::<f64>();
    eprintln!(
        "120 frames @ 1440x931: {elapsed:.2}s prefill, {:.2} FPS, p95 {:.1} ms",
        120. / elapsed,
        times[113] * 1000.
    );

    // Replay a real-time PCM clock. A read takes only the newest frame from a
    // synthetic 120 Hz source, just like the single-buffer Mac capture stream.
    let clock = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let source = clock.clone();
    let bridge = Bridge::mock(move |_| {
        let n = source.load(Ordering::Relaxed);
        // Stretch the motion over the question instead of looping every second.
        let index = (n * RATE as usize / count as usize).min(frames.len() - 1);
        json!({"pid":1,"token":"demo","seq":n+1,"width":1440,"height":931,"jpeg":frames[index]})
    });
    let av = Av::new(
        bridge,
        Arc::new(|e| {
            if e["event"] == "av_result" || e["event"] == "av_failed" {
                eprintln!("{e}");
            }
        }),
    );
    av.warm().await.unwrap();
    let origin = Instant::now();
    for (i, block) in pcm.chunks(2048).enumerate() {
        let end = count.min((i as u64 + 1) * 1024);
        tokio::time::sleep_until(origin + Duration::from_secs_f64(end as f64 / RATE as f64)).await;
        clock.store((end * 120 / RATE) as usize, Ordering::Relaxed);
        av.audio(block);
        if end == 6144 {
            av.begin(1, &span(0, end));
        } else if end > 6144 && end < count {
            av.advance(&span(0, end));
        }
    }
    let summary = av.finish_live(&span(0, count)).await.unwrap();
    assert_eq!(summary["samples"], count);
    assert!(summary["frames"].as_u64().unwrap() >= 2);
    assert!(!summary["summary"].as_str().unwrap().is_empty());
    av.close();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn mac_fast_sampling_waits_for_worker_and_fits_full_turn() {
    let (av, mut worker, log) = setup(frame);
    av.audio(&vec![0; 32 * RATE as usize * 2]);
    av.begin(1, &span(0, 6144));
    worker.started(1).await;
    let initial = worker.next(1, "push").await;
    let mut end = audio(&initial).len() as u64 / 2;
    av.advance(&span(0, end + RATE / 2 + TAIL));
    // An outstanding encoding must not cause a second half-second submission.
    assert_eq!(av.state.lock().unwrap().turn.as_ref().unwrap().next, end);
    for index in 1..=40 {
        worker.encoded(1, index, index == 1).await;
        observed(&log, "av_encoded").await;
        log.lock().unwrap().clear();
        let step = if end < RATE * 6 { RATE / 2 } else { RATE };
        if end + step + TAIL > 32 * RATE {
            let result = av.finish_live(&span(0, 32 * RATE));
            let tail = worker.next(1, "push").await;
            assert_eq!(end + audio(&tail).len() as u64 / 2, 32 * RATE);
            assert!(index + 1 <= 40);
            worker.encoded(1, index + 1, false).await;
            worker.done(1).await;
            assert_eq!(result.await.unwrap()["samples"], 32 * RATE);
            return;
        }
        av.advance(&span(0, end + step + TAIL));
        let segment = worker.next(1, "push").await;
        assert_eq!(audio(&segment).len() as u64, 2 * step);
        end += step;
    }
    panic!("exceeded the Mac worker's input budget");
}
