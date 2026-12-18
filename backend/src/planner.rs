//! Streaming desktop planner for one desktop planning lane.
//! Each in-flight request owns its socket. Dropping the future also drops
//! that socket, isolating the next prediction from every cancelled answer.
#[cfg(target_os = "macos")]
mod bubbles;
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
use std::{sync::Arc, time::Duration};
use stream::Stream;
use tokio::{sync::Mutex, time::timeout};
use transport::Socket;

pub const MODEL: &str = "gpt-6.2-sol";

/// Explicit opt-in for integration fixtures. The desktop never consults the
/// environment for a planner key: the native profile owns that choice.
pub fn read_key() -> Result<String> {
    std::env::var("TERRA_OPENAI_API_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .context("测试需要设置 TERRA_OPENAI_API_KEY")
}

// No Debug/Serialize: profiles exist only on the local control channel and
// inside one listening session. Receipts use explicit public fields below.
#[derive(Clone)]
pub(crate) struct Profile {
    provider: String,
    model: String,
    effort: Option<String>,
    pub key: String,
    pub volc_key: Option<String>,
    endpoint: transport::Endpoint,
    ocr: bool,
}

impl Profile {
    pub(crate) fn parse(raw: Value) -> Result<Self> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            provider: String,
            model: String,
            #[serde(default)]
            effort: String,
            send_effort: Option<bool>,
            #[serde(default)]
            api_key: String,
            volc_key: Option<String>,
            base_url: String,
            screen_input: Option<String>,
        }
        let p: Wire = serde_json::from_value(raw)
            .map_err(|_| anyhow::anyhow!("请在模型设置中检查提供方和模型"))?;
        let endpoint = transport::Endpoint::new(&p.provider, &p.base_url)?;
        ensure!(
            (!p.api_key.is_empty() || endpoint.local)
                && p.api_key.len() <= 4096
                && p.api_key.bytes().all(|b| b.is_ascii_graphic()),
            "请检查模型密钥"
        );
        ensure!(
            !p.model.is_empty()
                && p.model.len() <= 256
                && !p.model.starts_with("sk-")
                && !p.model.contains("://")
                && p.model
                    .chars()
                    .all(|c| c.is_alphanumeric() || ".-_/+:@".contains(c)),
            "模型 ID 无效"
        );
        if let Some(key) = &p.volc_key {
            ensure!(
                key.len() <= 4096 && key.bytes().all(|b| b.is_ascii_graphic()),
                "请检查语音识别密钥"
            );
        }
        let send = p.send_effort.unwrap_or(!p.effort.is_empty());
        if send {
            ensure!(
                !p.effort.is_empty()
                    && p.effort.len() <= 64
                    && !p.effort.starts_with("sk-")
                    && p.effort
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)),
                "请检查推理档位"
            );
        }
        let ocr = match p.screen_input.as_deref() {
            Some("ocr") => true,
            Some("image") => false,
            None => false,
            _ => bail!("请检查屏幕输入方式"),
        };
        Ok(Self {
            provider: p.provider,
            model: p.model,
            effort: send.then_some(p.effort),
            key: p.api_key,
            volc_key: p.volc_key.filter(|s| !s.is_empty()),
            endpoint,
            ocr,
        })
    }
    fn official_responses(&self) -> bool {
        self.provider == "openai" && self.endpoint.url.as_str() == transport::OPENAI_RESPONSES
    }
    pub(crate) fn mac_sol(&self) -> bool {
        cfg!(target_os = "macos") && self.official_responses() && self.model == MODEL
    }
    pub(crate) fn deep_reasoning(&self) -> bool {
        matches!(self.effort.as_deref(), Some("high" | "xhigh" | "max"))
    }
    pub(crate) fn text_only(&self) -> bool {
        self.ocr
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
            effort: None,
            key,
            volc_key: None,
            endpoint: transport::Endpoint::new("openai", transport::OPENAI_RESPONSES)
                .expect("valid built-in Responses URL"),
            ocr: false,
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

    pub(crate) fn has_idle_socket(&self) -> bool {
        self.socket.try_lock().is_ok_and(|idle| idle.is_some())
    }

    pub async fn warm(&self) {
        #[cfg(test)]
        if self.mock.is_some() {
            return;
        }
        if !self.profile.official_responses() || self.profile.key.is_empty() {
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
        ensure!(
            !self.profile.key.is_empty() || self.profile.endpoint.local,
            "未选择模型"
        );
        ensure!(
            !self.profile.text_only() || args["screenText"].is_array(),
            "未收到本机识别的屏幕文字"
        );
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
        let mut result = completed(response, &mut stream)?;
        result["firstTextMs"] = json!(stream.first_text_ms);
        Ok(result)
    }

    async fn exchange(&self, mut body: Value, stream: &mut Stream<'_>) -> Result<Value> {
        if self.profile.provider != "openai" {
            let client = self.client().await?;
            return providers::exchange(client, &self.profile, body, stream).await;
        }
        let socket = if !self.profile.official_responses() {
            None
        } else {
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
        transport::http(self.client().await?, &self.profile, body, stream).await
    }
    async fn client(&self) -> Result<&reqwest::Client> {
        self.http
            .get_or_try_init(|| async {
                let mut client = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never());
                if self.profile.endpoint.local {
                    client = client.no_proxy();
                }
                client.build()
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
