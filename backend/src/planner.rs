//! Streaming Sol planner for one desktop planning lane.
//! Each in-flight request owns its socket. Dropping the future also drops
//! that socket, isolating the next prediction from every cancelled answer.
mod protocol;
mod stream;
#[cfg(test)]
mod tests;
mod transport;

use anyhow::{Context, Result, bail, ensure};
use protocol::RequestShape;
pub(crate) use protocol::reply_focus;
use serde_json::{Value, json};
use std::{collections::HashSet, fs, sync::Arc, time::Duration};
use stream::Stream;
use tokio::{sync::Mutex, time::timeout};
use transport::Socket;

pub const MODEL: &str = "gpt-6.2-sol";

fn official_key(settings: &Value) -> Result<String> {
    let keys: HashSet<_> = settings["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| {
            p["type"] == "openai"
                && (p["baseUrl"].is_null()
                    || p["baseUrl"] == ""
                    || p["baseUrl"] == "https://api.openai.com/v1")
        })
        .filter_map(|p| p["apiKey"].as_str())
        .filter(|key| !key.trim().is_empty())
        .collect();
    ensure!(
        keys.len() == 1,
        "需要在 Sonder 配置中找到唯一的官方 OpenAI 密钥"
    );
    Ok(keys.into_iter().next().unwrap().to_owned())
}

pub fn read_key() -> Result<String> {
    let file = std::env::home_dir()
        .context("用户主目录不可用")?
        .join(".sonder/settings.json");
    let raw = fs::read(file).context("无法读取 Sonder 设置")?;
    let settings = serde_json::from_slice(&raw).context("Sonder 设置无效")?;
    official_key(&settings)
}

#[derive(Clone)]
pub struct Planner {
    key: Arc<str>,
    socket: Arc<Mutex<Option<Socket>>>,
    http: Arc<tokio::sync::OnceCell<reqwest::Client>>,
    #[cfg(test)]
    mock: Option<Arc<dyn Fn(Value) -> Vec<Value> + Send + Sync>>,
}

impl Planner {
    pub fn new(key: String) -> Self {
        Self {
            key: key.into(),
            socket: Arc::new(Mutex::new(None)),
            http: Arc::new(tokio::sync::OnceCell::new()),
            #[cfg(test)]
            mock: None,
        }
    }
    #[cfg(test)]
    pub fn mock(f: impl Fn(Value) -> Vec<Value> + Send + Sync + 'static) -> Self {
        Self {
            mock: Some(Arc::new(f)),
            ..Self::new(String::new())
        }
    }

    pub async fn warm(&self) {
        #[cfg(test)]
        if self.mock.is_some() {
            return;
        }
        let mut idle = self.socket.lock().await;
        if idle.is_none() {
            *idle = transport::connect(&self.key).await;
        }
    }

    pub async fn plan(
        &self,
        args: Value,
        emit: impl Fn(Value) + Send + Sync + 'static,
    ) -> Result<Value> {
        #[cfg(test)]
        if let Some(mock) = &self.mock {
            for event in mock(args) {
                emit(event);
            }
            return Ok(json!({"model":MODEL,"incomplete":false}));
        }
        let shape = RequestShape::from_args(&args);
        let body = protocol::request(&args, shape);
        drop(args);
        let mut stream = Stream::new(shape, &emit);
        let result = timeout(Duration::from_secs(60), self.exchange(body, &mut stream)).await;
        let response = match result {
            Ok(response) => response,
            Err(_) => Err(anyhow::anyhow!("OpenAI 动作流超时")),
        };
        completed(response, &mut stream)
    }

    async fn exchange(&self, mut body: Value, stream: &mut Stream<'_>) -> Result<Value> {
        let socket = {
            let mut idle = self.socket.lock().await;
            match idle.take() {
                Some(socket) => Some(socket),
                None => transport::connect(&self.key).await,
            }
        };
        if let Some(mut socket) = socket {
            if let Some(response) = transport::websocket(&mut socket, &mut body, stream).await? {
                // Only a response with a terminal event releases a reusable
                // connection. Parse errors or task cancellation discard it.
                *self.socket.lock().await = Some(socket);
                return Ok(response);
            }
            // Retry the transport once and only before any action or visual
            // assessment has been given to the caller.
            ensure!(!stream.committed(), "OpenAI WebSocket 已断开");
            stream.restart();
        }
        let client = self
            .http
            .get_or_try_init(|| async {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
            })
            .await
            .context("无法建立 OpenAI HTTP 客户端")?;
        transport::http(client, &self.key, body, stream).await
    }
}

fn finalize(response: &Value, stream: &mut Stream<'_>) -> Result<()> {
    let text = response["output"]
        .as_array()
        .and_then(|list| list.iter().find(|o| o["type"] == "message"))
        .and_then(|message| message["content"].as_array())
        .and_then(|parts| parts.iter().find(|c| c["type"] == "output_text"))
        .and_then(|part| part["text"].as_str());
    if response["status"] == "incomplete" {
        if !stream.committed()
            && response["incomplete_details"]["reason"] == "max_output_tokens"
            && let Some(text) = text
        {
            // A truncated HTTP body can still contain whole gestures.
            // Preserve those only. Never submit truncated paths or statuses.
            stream.restart();
            stream.push(text, None)?;
        }
        bail!("OpenAI 响应不完整");
    }
    ensure!(response["status"] == "completed", "动作流未完成");
    stream.finish(text.context("OpenAI 未返回动作")?)
}

fn completed(response: Result<Value>, stream: &mut Stream<'_>) -> Result<Value> {
    let mut meta = json!({"incomplete":false});
    let finished = response.and_then(|response| {
        for key in ["model", "usage", "service_tier"] {
            if !response[key].is_null() {
                meta[key] = response[key].clone();
            }
        }
        finalize(&response, stream)
    });
    if let Err(error) = finished {
        if !stream.has_action() {
            return Err(error);
        }
        // Any emitted action belongs to the dispatch lane. Return an
        // incomplete receipt instead of retrying the original input.
        meta["incomplete"] = Value::Bool(true);
        meta["reason"] = Value::String(error.to_string());
    }
    Ok(meta)
}
