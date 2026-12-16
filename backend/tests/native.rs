//! Offline process boundary tests. The macOS check needs a built Swift binary
//! (bash mac/build.sh). No input, microphone, screen capture or API calls.
use anyhow::{Context, Result, bail};
use serde_json::json;
use std::{fs, os::unix::fs::PermissionsExt, time::Duration};
use terra_backend::{Bridge, bridge::Native};
use tokio::{sync::mpsc::Receiver, time::timeout};

#[cfg(target_os = "macos")]
#[tokio::test]
async fn swift_headless_permissions_status_cancel_and_exit() -> Result<()> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../mac/bin/terra");
    let (native, mut events, wait) =
        Bridge::spawn(&path, true).context("Build the native helper with bash mac/build.sh")?;
    native.send(json!({
        "op":"status","phase":"ready","text":"离线检查",
        "turns":0,"listening":false,"recording":false
    }));
    // Read status only. The separate "request" op which prompts the user
    // must never be sent from this test.
    let permissions = native.ask("permissions", json!({})).await?;
    assert!(permissions["ax"].is_boolean());
    assert!(permissions["screen"].is_boolean());
    assert!(permissions["mic"].is_i64());
    let cancel = native.ask("cancelComputer", json!({})).await?;
    assert_ne!(permissions["id"], cancel["id"]);
    native.send(json!({"op":"exit"}));
    assert!(timeout(Duration::from_secs(5), wait).await???.success());
    assert!(matches!(
        timeout(Duration::from_secs(2), events.recv()).await?,
        Some(Native::Closed)
    ));
    Ok(())
}

// Audio and events arrive on independent descriptors. Their relative order
// can vary, but all bytes, complete 16-bit samples and event order must survive.
async fn receive(rx: &mut Receiver<Native>, seq: u64, expected: &[u8]) -> Result<()> {
    let mut audio = Vec::new();
    let mut received = false;
    while audio.len() < expected.len() || !received {
        match rx.recv().await {
            Some(Native::Event(event)) => {
                assert_eq!(event, json!({"event":"fixture","seq":seq}));
                assert!(!received);
                received = true;
            }
            Some(Native::Audio(chunk)) => {
                assert_eq!(chunk.len() % 2, 0);
                audio.extend(chunk);
            }
            _ => bail!("fixture closed early"),
        }
    }
    assert_eq!(audio, expected);
    Ok(())
}

#[tokio::test]
async fn concurrent_requests_interleave_events_and_split_pcm_frames() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let fixture = dir.path().join("mock-native");
    fs::write(
        &fixture,
        r#"#!/bin/sh
set -eu
test "$1" = '--quiet'
IFS= read -r first
IFS= read -r second
printf '\001\000\002' >&3
printf '%s\n' '{"event":"fixture","seq":1}' "$second"
IFS= read -r ack
test "$ack" = '{"op":"ack"}'
printf '\000\377\177\000\200' >&3
printf '%s\n' "$first" '{"event":"fixture","seq":2}'
IFS= read -r last
test "$last" = '{"op":"exit"}'
"#,
    )?;
    fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700))?;
    let (native, mut events, wait) = Bridge::spawn(&fixture, true)?;
    timeout(Duration::from_secs(5), async {
        // Deliberately answer in reverse order. The fixture waits for our
        // acknowledgement before writing the second half of sample 2.
        let first = native.request("alpha", json!({"payload":"含换行\n😀"}));
        let second = native.request("beta", json!({"payload":"second"}));
        let beta = second.await?;
        assert_eq!(beta["payload"], "second");
        receive(&mut events, 1, &[1, 0]).await?;
        native.send(json!({"op":"ack"}));
        let alpha = first.await?;
        assert_eq!(alpha["payload"], "含换行\n😀");
        assert_ne!(alpha["id"], beta["id"]);
        receive(&mut events, 2, &[2, 0, 255, 127, 0, 128]).await?;
        native.send(json!({"op":"exit"}));
        assert!(wait.await??.success());
        Ok(())
    })
    .await?
}
