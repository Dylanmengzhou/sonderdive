//! Explicit opt-in only. Sends generated speech and a synthetic desktop to the
//! configured services. The only bridge here is an in-memory event sink.
use super::*;
use anyhow::{Context, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::atomic::{AtomicU64, Ordering};

fn synthetic_frame() -> Result<String> {
    let mut rgb = vec![245u8; 640 * 480 * 3];
    for y in 150..330 {
        for x in 230..410 {
            let i = (y * 640 + x) * 3;
            rgb[i..i + 3].copy_from_slice(&[20, 76, 237]);
        }
    }
    let mut bytes = vec![];
    jpeg_encoder::Encoder::new(&mut bytes, 92).encode(
        &rgb,
        640,
        480,
        jpeg_encoder::ColorType::Rgb,
    )?;
    Ok(STANDARD.encode(bytes))
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "Uses Volcengine and Sol API credits, local MiniCPM, macOS say and FFmpeg"]
async fn synthetic_session() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let file = tmp.path().join("sample.aiff");
    let say = Command::new("/usr/bin/say")
        .args(["-v", "Tingting", "-o"])
        .arg(&file)
        .arg("请告诉我画面中间的正方形是什么颜色")
        .status()
        .await?;
    ensure!(say.success(), "无法生成合成语音");
    let pcm = Command::new("ffmpeg")
        .arg("-v")
        .arg("error")
        .arg("-i")
        .arg(file)
        .args(["-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"])
        .output()
        .await?;
    ensure!(
        pcm.status.success() && !pcm.stdout.is_empty(),
        "音频转换失败"
    );
    let image = synthetic_frame()?;
    let (statuses, mut ui) = mpsc::unbounded_channel();
    let seq = AtomicU64::new(1);
    let key = crate::planner::read_key()?;
    let volc = std::env::var("TERRA_VOLC_API_KEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
        .context("测试需要设置 TERRA_VOLC_API_KEY")?;
    let bridge = Bridge::mock(move |request| match request["op"].as_str().unwrap_or("") {
        "status" => {
            let _ = statuses.send(request);
            json!({})
        }
        "modelProfile" => {
            json!({"provider":"openai","baseUrl":"https://api.openai.com/v1","model":crate::planner::MODEL,"effort":"low","apiKey":key,"volcKey":volc})
        }
        "permissions" => json!({"ax":true,"screen":true}),
        "front" => json!({"app":"Fixture"}),
        "computerFrame" => {
            json!({"app":"Fixture","pid":42,"displayID":1,"seq":seq.fetch_add(1,Ordering::Relaxed),"jpeg":image,"width":640,"height":480})
        }
        "computer" => json!({"ok":false,"posted":false,"reason":"隔离测试不允许真实输入"}),
        _ => json!({}),
    });
    let (tx, rx) = mpsc::channel(64);
    let log_dir = tmp.path().join("debug");
    let task = tokio::spawn(run(bridge, rx, log_dir.clone()));
    let scenario = async {
        let mut result = None;
        while let Some(s) = ui.recv().await {
            match s["phase"].as_str().unwrap_or("") {
                "ready" => tx.send(Native::Event(json!({"event":"toggle"}))).await?,
                "listening" => {
                    let mut bytes = vec![0; 8192];
                    bytes.extend_from_slice(&pcm.stdout);
                    bytes.extend_from_slice(&[0; 48000]);
                    let mut ticks = tokio::time::interval(Duration::from_millis(20));
                    for chunk in bytes.chunks(640) {
                        ticks.tick().await;
                        tx.send(Native::Audio(chunk.to_vec())).await?;
                    }
                }
                "result" => {
                    result = Some(s["text"].clone());
                    break;
                }
                "notice" if s["listening"] != true => anyhow::bail!("会话未启动: {}", s["text"]),
                _ => {}
            }
        }
        Ok::<_, anyhow::Error>(result)
    };
    let result = timeout(Duration::from_secs(65), scenario).await;
    let _ = tx.send(Native::Event(json!({"event":"quit"}))).await;
    timeout(Duration::from_secs(12), task).await???;
    let text = std::fs::read_to_string(log_dir.join("voice.jsonl"))?;
    let events: Vec<Value> = text
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    for e in &events {
        println!(
            "{} {} {} {}",
            e["event"],
            e["reason"].as_str().unwrap_or(""),
            e["text"].as_str().unwrap_or(""),
            e["actualModel"].as_str().unwrap_or("")
        );
    }
    println!("结果 {:?}", result??);
    for name in [
        "ready",
        "asr_cloud_final",
        "speech_final",
        "model_input",
        "stream_end",
        "end",
        "recording_end",
        "quit",
    ] {
        ensure!(events.iter().any(|e| e["event"] == name), "没有收到 {name}");
    }
    Ok(())
}
