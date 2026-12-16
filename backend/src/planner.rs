//! Streaming desktop planner for one desktop planning lane.
//! Each in-flight request owns its socket. Dropping the future also drops
//! that socket, isolating the next prediction from every cancelled answer.
mod protocol;
mod providers;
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

// No Debug/Serialize: a profile exists only on the local control channel and
// inside one listening session. Receipts use explicit public fields below.
#[derive(Clone, serde::Deserialize)]
pub(crate) struct Profile {
    pub provider: String,
    pub model: String,
    pub effort: String,
    #[serde(rename = "apiKey")]
    pub key: String,
}

impl Profile {
    pub(crate) fn parse(raw: Value) -> Result<Self> {
        let profile: Self =
            serde_json::from_value(raw).context("请在模型设置中选择服务商和模型")?;
        ensure!(
            !profile.key.is_empty()
                && profile.key.len() <= 4096
                && profile.key.bytes().all(|b| b.is_ascii_graphic()),
            "请检查模型密钥"
        );
        ensure!(
            !profile.model.is_empty()
                && profile.model.len() <= 128
                && !profile.model.starts_with("sk-")
                && profile
                    .model
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)),
            "模型 ID 无效"
        );
        let levels: &[&str] = match profile.provider.as_str() {
            "openai" => &[
                "auto", "none", "minimal", "low", "medium", "high", "xhigh", "max",
            ],
            "deepseek" => &["auto", "none", "low", "high", "max"],
            "anthropic" => &["auto", "low", "medium", "high", "xhigh", "max"],
            _ => bail!("不支持的模型服务"),
        };
        ensure!(levels.contains(&profile.effort.as_str()), "请检查推理档位");
        Ok(profile)
    }
    pub(crate) fn deep_reasoning(&self) -> bool {
        matches!(self.effort.as_str(), "high" | "xhigh" | "max")
    }
    pub(crate) fn text_only(&self) -> bool {
        self.provider == "deepseek" && self.model == "deepseek-v4-pro"
    }
    pub(crate) fn public(&self) -> Value {
        json!({"provider":self.provider,"model":self.model,"effort":self.effort,
            "screenInput":if self.text_only() {"ocr"} else {"image"}})
    }
}

#[derive(Clone)]
pub struct Planner {
    pub(crate) profile: Arc<Profile>,
    socket: Arc<Mutex<Option<Socket>>>,
    http: Arc<tokio::sync::OnceCell<reqwest::Client>>,
    #[cfg(test)]
    mock: Option<Arc<dyn Fn(Value) -> Vec<Value> + Send + Sync>>,
}

impl Planner {
    pub fn new(key: String) -> Self {
        Self::configured(Arc::new(Profile {
            provider: "openai".into(),
            model: MODEL.into(),
            effort: "low".into(),
            key,
        }))
    }
    pub(crate) fn configured(profile: Arc<Profile>) -> Self {
        Self {
            profile,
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
        if self.profile.provider != "openai" || self.profile.key.is_empty() {
            return;
        }
        let mut idle = self.socket.lock().await;
        if idle.is_none() {
            *idle = transport::connect(&self.profile.key).await;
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
        ensure!(!self.profile.key.is_empty(), "未选择模型");
        let body = protocol::configured_request(&args, shape, &self.profile);
        drop(args);
        let mut stream = Stream::new(shape, &emit);
        let budget = if self.profile.deep_reasoning() {
            120
        } else {
            60
        };
        let result = timeout(
            Duration::from_secs(budget),
            self.exchange(body, &mut stream),
        )
        .await;
        let response = match result {
            Ok(response) => response,
            Err(_) => Err(anyhow::anyhow!("模型动作流超时")),
        };
        completed(response, &mut stream)
    }

    async fn exchange(&self, mut body: Value, stream: &mut Stream<'_>) -> Result<Value> {
        if self.profile.provider != "openai" {
            let client = self.client().await?;
            return providers::exchange(
                client,
                &self.profile.provider,
                &self.profile.key,
                body,
                stream,
            )
            .await;
        }
        let socket = {
            let mut idle = self.socket.lock().await;
            match idle.take() {
                Some(socket) => Some(socket),
                None => transport::connect(&self.profile.key).await,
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
        transport::http(self.client().await?, &self.profile.key, body, stream).await
    }
    async fn client(&self) -> Result<&reqwest::Client> {
        self.http
            .get_or_try_init(|| async {
                reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
            })
            .await
            .context("无法建立模型连接")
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
        bail!("模型响应不完整");
    }
    ensure!(response["status"] == "completed", "动作流未完成");
    stream.finish(text.context("模型未返回动作")?)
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
