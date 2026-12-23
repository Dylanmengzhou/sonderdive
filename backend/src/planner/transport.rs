use super::{Profile, stream::Stream};
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, client_async_tls,
    tungstenite::{Message, client::IntoClientRequest},
};

pub(super) const OPENAI_RESPONSES: &str = "https://api.openai.com/v1/responses";

const TOKROUTER_RESPONSES: &str = "https://aigc.sankuai.com/v1/responses";

#[derive(Clone)]
pub(super) struct Endpoint {
    pub url: reqwest::Url,
    pub local: bool,
}

impl Endpoint {
    pub fn new(provider: &str, raw: &str) -> Result<Self> {
        let suffix = match provider {
            "openai" => "/responses",
            "deepseek" | "chat" => "/chat/completions",
            "anthropic" => "/messages",
            _ => bail!("不支持的模型接口"),
        };
        let invalid = "请检查模型接口地址";
        ensure!(
            raw.len() <= 2048
                && !raw.contains('\\')
                && !raw.chars().any(|c| c.is_control() || c.is_whitespace()),
            invalid
        );
        let authority = raw
            .split_once("://")
            .map(|(_, s)| s.split('/').next().unwrap_or_default())
            .context(invalid)?;
        ensure!(!authority.is_empty() && !authority.contains('@'), invalid);
        let mut url = reqwest::Url::parse(raw).map_err(|_| anyhow::anyhow!(invalid))?;
        ensure!(
            url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && url.host().is_some()
                && url.port() != Some(0),
            invalid
        );
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        ensure!(
            url.scheme() == "https" || (url.scheme() == "http" && local),
            "远程模型接口必须使用 HTTPS"
        );
        let path = url.path().trim_end_matches('/');
        let target = if path.ends_with(suffix) {
            path.to_owned()
        } else {
            ensure!(
                !["/chat/completions", "/messages", "/responses"]
                    .iter()
                    .any(|s| path.ends_with(s)),
                "接口地址与所选协议不匹配"
            );
            format!("{path}{suffix}")
        };
        url.set_path(&target);
        Ok(Self { url, local })
    }
}

const WS: &str = "wss://api.openai.com/v1/responses";
pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(super) async fn connect(key: &str) -> Option<Socket> {
    // Handshake on the fixed host directly, without following redirects
    // or reading a provider-specified base URL.
    timeout(Duration::from_millis(3500), async {
        let mut request = WS.into_client_request().ok()?;
        request
            .headers_mut()
            .insert("Authorization", format!("Bearer {key}").parse().ok()?);
        let tcp = TcpStream::connect(("api.openai.com", 443)).await.ok()?;
        tcp.set_nodelay(true).ok()?;
        client_async_tls(request, tcp)
            .await
            .ok()
            .map(|(socket, _)| socket)
    })
    .await
    .ok()
    .flatten()
}

enum Update {
    Continue,
    Response(Value),
    TransportLost,
}

fn update(mut event: Value, stream: &mut Stream<'_>) -> Result<Update> {
    match event["type"].as_str() {
        Some("response.output_text.delta") => {
            let delta = event["delta"].as_str().context("OpenAI 动作流无效")?;
            stream.push(delta, event.get("sequence_number"))?;
            Ok(Update::Continue)
        }
        Some("response.reasoning_text.delta" | "response.reasoning_summary_text.delta") => {
            stream.reasoning_delta(&event["delta"], event["sequence_number"].as_u64());
            Ok(Update::Continue)
        }
        Some("response.completed" | "response.incomplete") => {
            ensure!(event["response"].is_object(), "OpenAI 响应为空");
            Ok(Update::Response(event["response"].take()))
        }
        Some("response.failed" | "response.cancelled" | "error") => {
            let code = event["error"]["code"]
                .as_str()
                .or(event["response"]["error"]["code"].as_str())
                .or(event["code"].as_str());
            match code {
                Some("server_error" | "websocket_connection_limit_reached") => {
                    Ok(Update::TransportLost)
                }
                Some("invalid_api_key") => bail!("OpenAI 密钥无效"),
                Some("rate_limit_exceeded") => bail!("OpenAI 请求频率超限"),
                Some("insufficient_quota") => bail!("OpenAI 可用额度不足"),
                Some("model_not_found") => bail!("OpenAI 模型不可用"),
                _ => bail!("OpenAI 动作流失败"),
            }
        }
        _ => Ok(Update::Continue),
    }
}

pub(super) async fn websocket(
    socket: &mut Socket,
    body: &mut Value,
    stream: &mut Stream<'_>,
) -> Result<Option<Value>> {
    body["type"] = Value::String("response.create".into());
    let request = Message::text(body.to_string());
    body.as_object_mut().unwrap().remove("type");
    if socket.send(request).await.is_err() {
        return Ok(None);
    }
    while let Some(Ok(message)) = socket.next().await {
        let data = match &message {
            Message::Text(text) => text.as_bytes(),
            Message::Binary(bytes) => bytes.as_ref(),
            Message::Close(_) => break,
            _ => continue,
        };
        let Ok(event) = serde_json::from_slice(data) else {
            return Ok(None);
        };
        match update(event, stream)? {
            Update::Continue => {}
            Update::Response(response) => return Ok(Some(response)),
            Update::TransportLost => break,
        }
    }
    Ok(None)
}

#[derive(Default)]
pub(super) struct Sse {
    line: Vec<u8>,
    data: Vec<u8>,
}

impl Sse {
    pub fn push(&mut self, bytes: &[u8], stream: &mut Stream<'_>) -> Result<Option<Value>> {
        self.decode(bytes, |data| {
            ensure!(data != b"[DONE]", "OpenAI 动作流提前结束");
            let event =
                serde_json::from_slice(data).map_err(|_| anyhow::anyhow!("OpenAI 事件格式错误"))?;
            match update(event, stream)? {
                Update::Continue => Ok(None),
                Update::Response(response) => Ok(Some(response)),
                Update::TransportLost => bail!("OpenAI HTTP 动作流失败"),
            }
        })
    }

    pub(super) fn decode(
        &mut self,
        bytes: &[u8],
        mut on_data: impl FnMut(&[u8]) -> Result<Option<Value>>,
    ) -> Result<Option<Value>> {
        // Split on ASCII LF in raw bytes; a Unicode scalar may straddle
        // any network boundary, even inside a single delta.
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            ensure!(
                self.line.len() + self.data.len() + part.len() <= 8 * 1024 * 1024,
                "响应事件过长"
            );
            self.line.extend_from_slice(part);
            if !self.line.ends_with(b"\n") {
                continue;
            }
            self.line.pop();
            if self.line.last() == Some(&b'\r') {
                self.line.pop();
            }
            if let Some(data) = self.line.strip_prefix(b"data:") {
                if !self.data.is_empty() {
                    self.data.push(b'\n');
                }
                self.data.extend_from_slice(data.trim_ascii_start());
            } else if self.line.is_empty() && !self.data.is_empty() {
                let response = on_data(&self.data)?;
                self.data.clear();
                if response.is_some() {
                    return Ok(response);
                }
            }
            self.line.clear();
        }
        Ok(None)
    }
}

pub(super) fn responses_request(
    client: &reqwest::Client,
    profile: &Profile,
    mut body: Value,
) -> reqwest::RequestBuilder {
    body["stream"] = Value::Bool(true);
    let mut request = client.post(profile.endpoint.url.clone());
    if !profile.key.is_empty() {
        request = request.bearer_auth(&profile.key);
    }
    // Route only this gateway's namespaced models. A model ID alone must
    // never redirect a request or add headers to another provider.
    if profile.provider == "openai"
        && profile.endpoint.url.as_str() == TOKROUTER_RESPONSES
        && profile
            .model
            .strip_prefix("tokrouter.")
            .is_some_and(|id| !id.is_empty())
    {
        request = request.header("x-context-provider", "tokrouter");
    }
    request.json(&body)
}

pub(super) async fn http(
    client: &reqwest::Client,
    profile: &Profile,
    body: Value,
    stream: &mut Stream<'_>,
) -> Result<Value> {
    let mut response = responses_request(client, profile, body)
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法连接 OpenAI HTTP 服务"))?;
    ensure!(
        response.status().is_success(),
        "OpenAI HTTP {}",
        response.status().as_u16()
    );
    let sse = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .is_some_and(|s| s.contains("text/event-stream"));
    if !sse {
        return response
            .json()
            .await
            .map_err(|_| anyhow::anyhow!("OpenAI HTTP 响应格式错误"));
    }
    let mut decoder = Sse::default();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("OpenAI HTTP 流中断"))?
    {
        if let Some(value) = decoder.push(&chunk, stream)? {
            return Ok(value);
        }
    }
    bail!("OpenAI HTTP 流中断")
}
