//! A socket belongs to one turn. Preheating performs the handshake only.
//! Dropping a turn aborts its socket task and detaches every pending reply.
use super::{context, protocol};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
    time::{Duration, Instant, timeout, timeout_at},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

pub(super) type Context = Arc<(Vec<Value>, Option<String>)>;
pub(super) enum Packet {
    Begin(watch::Receiver<Context>, Instant),
    Pcm(Vec<u8>, bool),
}
pub(super) enum Reply {
    Connected(Value),
    Text(String, bool),
    Failure(String),
}

pub(super) struct Cloud {
    pub tx: mpsc::Sender<Packet>,
    pub rx: mpsc::Receiver<Reply>,
    pub task: JoinHandle<()>,
}

impl Drop for Cloud {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Cloud {
    pub fn open(key: Arc<str>) -> Self {
        // 128 x 64 ms PCM blocks bound backpressure to 256 KiB.
        let (tx, packets) = mpsc::channel(128);
        let (answers, rx) = mpsc::channel(16);
        let task = tokio::spawn(async move {
            if let Err(reason) = session(&key, packets, &answers).await {
                let _ = answers.send(Reply::Failure(reason)).await;
            }
        });
        Self { tx, rx, task }
    }
}
async fn session(
    key: &str,
    packets: mpsc::Receiver<Packet>,
    answers: &mpsc::Sender<Reply>,
) -> Result<(), String> {
    let request = protocol::request(key).ok_or("handshake")?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(protocol::LIMIT))
        .max_frame_size(Some(protocol::LIMIT));
    let (socket, _) = timeout(
        Duration::from_millis(2500),
        connect_async_with_config(request, Some(config), true),
    )
    .await
    .map_err(|_| "handshake")?
    .map_err(|_| "handshake")?;
    stream(key, socket, packets, answers).await
}

async fn configuration(
    mut hints: watch::Receiver<Context>,
    when: Instant,
) -> Result<(Vec<u8>, Value), String> {
    // Wait for this onset's foreground snapshot concurrently with connection
    // setup. Do not reuse an earlier turn's potentially stale privacy flags.
    let cutoff = when + Duration::from_millis(100);
    let (corpus, stats) = if matches!(timeout_at(cutoff, hints.changed()).await, Ok(Ok(()))) {
        let input = hints.borrow().clone();
        tokio::task::spawn_blocking(move || context::select(&input.0, input.1.as_deref()))
            .await
            .map_err(|_| "context")?
    } else {
        context::select(&[], None)
    };
    Ok((protocol::config(corpus).map_err(|_| "context")?, stats))
}

async fn stream<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    key: &str,
    mut socket: tokio_tungstenite::WebSocketStream<S>,
    mut packets: mpsc::Receiver<Packet>,
    answers: &mpsc::Sender<Reply>,
) -> Result<(), String> {
    let mut sealed = false;
    let mut started = false;
    loop {
        tokio::select! {
            packet = packets.recv(), if !sealed => {
                let Some(packet) = packet else { return Ok(()) };
                let (data,context) = match packet {
                    Packet::Begin(hints,when) if !started => {
                        let (config,stats) = configuration(hints,when).await?;
                        started = true;
                        (config,Some(stats))
                    }
                    Packet::Pcm(pcm,last) if started => {
                        sealed = last;
                        (protocol::audio(&pcm,last).map_err(|_| "audio_stream")?,None)
                    }
                    _ => return Err("audio_stream".into()),
                };
                socket.send(Message::Binary(data.into())).await.map_err(|_| "transport")?;
                if let Some(stats) = context {
                    answers.send(Reply::Connected(stats)).await.map_err(|_| "closed")?;
                }
            }
            msg = socket.next() => match msg {
                Some(Ok(Message::Binary(data))) if started => {
                    let (text,last) = protocol::decode(&data,key)?;
                    if last && !sealed { return Err("early_final".into()); }
                    if last && text.is_empty() { return Err("empty_result".into()); }
                    answers.send(Reply::Text(text,last)).await.map_err(|_| "closed")?;
                    if last { return Ok(()); }
                }
                Some(Ok(Message::Ping(_))) => socket.flush().await.map_err(|_| "transport")?,
                Some(Ok(Message::Pong(_))) => {},
                None | Some(Ok(Message::Close(_))) => return Err("closed".into()),
                Some(Err(_)) => return Err("transport".into()),
                _ => return Err("invalid_response".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio_tungstenite::{WebSocketStream, tungstenite::protocol::Role};

    #[tokio::test]
    async fn full_duplex_cloud_stream_without_network() {
        let (client, server) = tokio::io::duplex(8192);
        let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
        let (tx, packets) = mpsc::channel(6);
        let (answers, mut rx) = mpsc::channel(3);
        let task = tokio::spawn(async move { stream("fixture", client, packets, &answers).await });
        let (updates, hints) = watch::channel(Arc::new((vec![], None)));
        updates.send_replace(Arc::new((
            vec![json!({"role":"user","text":"之前的要求"})],
            Some("便笺".into()),
        )));
        tx.send(Packet::Begin(hints, Instant::now())).await.unwrap();
        tx.send(Packet::Pcm(vec![42; 2048], false)).await.unwrap();
        timeout(Duration::from_secs(2),async{
            for kind in [0x10,0x20]{
                let packet=server.next().await.unwrap().unwrap().into_data();
                assert_eq!(packet[1],kind);
            }
            assert!(matches!(rx.recv().await, Some(Reply::Connected(stats)) if stats["contexts"]==1&&stats["hotwords"]==1));
            let response=|kind:u8,text:&str|{
                let body=json!({"result":{"text":text}}).to_string();
                let mut frame=vec![0x11,kind,0x10,0];
                frame.extend((body.len() as u32).to_be_bytes());
                frame.extend(body.as_bytes());
                Message::Binary(frame.into())
            };
            server.send(response(0x90,"打开")).await.unwrap();
            assert!(matches!(rx.recv().await,Some(Reply::Text(text,false)) if text=="打开"));
            tx.send(Packet::Pcm(vec![],true)).await.unwrap();
            assert_eq!(server.next().await.unwrap().unwrap().into_data()[1],0x22);
            server.send(response(0x92,"打开窗口")).await.unwrap();
            assert!(matches!(rx.recv().await,Some(Reply::Text(text,true)) if text=="打开窗口"));
            task.await.unwrap().unwrap();
        }).await.unwrap();
    }

    #[tokio::test]
    async fn missed_snapshot_does_not_leak_previous_context() {
        let (_updates, hints) = watch::channel(Arc::new((
            vec![json!({"role":"user","text":"之前的要求"})],
            Some("便笺".into()),
        )));
        let (_, stats) = configuration(hints, Instant::now() - Duration::from_millis(200))
            .await
            .unwrap();
        assert_eq!(stats["contexts"], 0);
        assert_eq!(stats["hotwords"], 0);
    }
}
