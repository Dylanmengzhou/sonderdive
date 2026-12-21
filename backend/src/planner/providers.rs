//! Wire adapters only. All providers share the same ordered action schema,
//! incremental validator, cancellation boundary and final prefix check.
use super::{Profile, stream::Stream, transport::Sse};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq)]
enum Api {
    Claude,
    Chat,
    DeepSeek,
}

impl Api {
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Chat => "Chat Completions",
            Self::DeepSeek => "DeepSeek",
        }
    }

    fn request(self, mut body: Value) -> Result<Value> {
        let model = body["model"].as_str().context("未指定模型")?;
        let effort = body["reasoning"]["effort"].as_str();
        let instructions = body["instructions"].as_str().context("缺少动作说明")?;
        let schema = &body["text"]["format"]["schema"];
        ensure!(schema.is_object(), "缺少动作格式");
        let mut request = json!({
            "model":model,"stream":true,"max_tokens":body["max_output_tokens"]
        });
        let mut messages = Vec::new();
        match self {
            Self::Claude => {
                let mut format = schema.clone();
                claude_arrays(&mut format);
                request["system"] = json!(instructions);
                request["output_config"] = json!({"format":{"type":"json_schema","schema":format}});
                if let Some(level) = effort {
                    request["thinking"] = json!({"type":"adaptive"});
                    request["output_config"]["effort"] = json!(level);
                }
            }
            Self::Chat | Self::DeepSeek => {
                // Compatible endpoints don't uniformly support strict schemas.
                // Describe the very same contract that Stream validates locally.
                let system = format!(
                    "{instructions}\nReturn only a JSON object matching the following JSON Schema. Emit every required key in schema order, with actions last. No Markdown.\n{schema}"
                );
                messages.push(json!({"role":"system","content":system}));
                if self == Self::DeepSeek {
                    request["response_format"] = json!({"type":"json_object"});
                }
                if let Some(level) = effort {
                    if self == Self::DeepSeek && level == "none" {
                        request["thinking"] = json!({"type":"disabled"});
                    } else {
                        if self == Self::DeepSeek {
                            request["thinking"] = json!({"type":"enabled"});
                        }
                        request["reasoning_effort"] = json!(level);
                    }
                }
            }
        }
        let mut content = body
            .pointer_mut("/input/0/content")
            .context("缺少桌面信息")?
            .take();
        let parts = content.as_array_mut().context("缺少桌面信息")?;
        ensure!(!parts.is_empty(), "缺少桌面信息");
        for part in parts.iter_mut() {
            match part["type"].as_str() {
                Some("input_text") => part["type"] = json!("text"),
                Some("input_image") => {
                    let Value::String(mut data) = part["image_url"].take() else {
                        bail!("缺少画面")
                    };
                    const PREFIX: &str = "data:image/jpeg;base64,";
                    ensure!(
                        data.starts_with(PREFIX) && data.len() > PREFIX.len(),
                        "画面格式无效"
                    );
                    match self {
                        Self::Claude => {
                            data.drain(..PREFIX.len());
                            *part = json!({"type":"image","source":{"type":"base64","media_type":"image/jpeg"}});
                            part["source"]["data"] = Value::String(data);
                        }
                        Self::Chat | Self::DeepSeek => {
                            *part = json!({"type":"image_url","image_url":{}});
                            if self == Self::DeepSeek {
                                part["image_url"]["detail"] = json!("original");
                            }
                            part["image_url"]["url"] = Value::String(data);
                        }
                    }
                }
                _ => bail!("不支持的桌面信息"),
            }
        }
        if self != Self::Claude && parts.iter().all(|p| p["type"] == "text") {
            let lines = parts
                .iter()
                .map(|p| p["text"].as_str().context("缺少桌面文字"))
                .collect::<Result<Vec<_>>>()?;
            content = Value::String(lines.join("\n"));
        }
        let mut user = json!({"role":"user"});
        user["content"] = content;
        messages.push(user);
        request["messages"] = Value::Array(messages);
        Ok(request)
    }
}

// Claude supports minItems 0/1 and no maxItems. Retain stronger arities as
// descriptions for generation. The local RequestShape still enforces them.
fn claude_arrays(schema: &mut Value) {
    match schema {
        Value::Object(fields) => {
            if let Some(min) = fields
                .get("minItems")
                .and_then(Value::as_u64)
                .filter(|n| *n > 1)
            {
                let qualifier = if fields.remove("maxItems").is_some() {
                    "exactly"
                } else {
                    "at least"
                };
                fields.insert(
                    "description".into(),
                    json!(format!("Use {qualifier} {min} items.")),
                );
                fields.insert("minItems".into(), json!(1));
            }
            fields.values_mut().for_each(claude_arrays);
        }
        Value::Array(items) => items.iter_mut().for_each(claude_arrays),
        _ => {}
    }
}

struct Message {
    api: Api,
    model: String,
    text: String,
    stopped: bool,
    usage: Value,
}

impl Message {
    fn new(api: Api, model: &str) -> Self {
        Self {
            api,
            model: model.to_owned(),
            text: String::new(),
            stopped: false,
            usage: json!({}),
        }
    }

    fn metadata(&mut self, chunk: &Value) {
        if let Some(model) = chunk["model"].as_str()
            && model != self.model
        {
            model.clone_into(&mut self.model);
        }
        for (source, target) in [
            ("prompt_tokens", "input_tokens"),
            ("completion_tokens", "output_tokens"),
            ("input_tokens", "input_tokens"),
            ("output_tokens", "output_tokens"),
            ("total_tokens", "total_tokens"),
        ] {
            if let Some(n) = chunk["usage"][source].as_u64() {
                self.usage[target] = json!(n);
            }
        }
    }

    fn complete(&mut self) -> Result<Option<Value>> {
        ensure!(self.stopped, "{} 动作流提前结束", self.api.name());
        ensure!(
            !self.text.trim().is_empty(),
            "{} 未返回动作",
            self.api.name()
        );
        if self.usage["total_tokens"].is_null()
            && let (Some(input), Some(output)) = (
                self.usage["input_tokens"].as_u64(),
                self.usage["output_tokens"].as_u64(),
            )
        {
            self.usage["total_tokens"] = json!(input.saturating_add(output));
        }
        Ok(Some(json!({
            "status":"completed","model":self.model,"usage":self.usage,
            "output":[{"type":"message","content":[{"type":"output_text","text":self.text}]}]
        })))
    }

    fn event(&mut self, data: &[u8], stream: &mut Stream<'_>) -> Result<Option<Value>> {
        if self.api != Api::Claude && data == b"[DONE]" {
            return self.complete();
        }
        let chunk: Value = serde_json::from_slice(data)
            .map_err(|_| anyhow::anyhow!("{} 事件格式错误", self.api.name()))?;
        ensure!(
            chunk["error"].is_null() && chunk["type"] != "error",
            "{} 动作流失败",
            self.api.name()
        );
        // Only textual assistant output can enter the action decoder.
        let delta = match self.api {
            Api::Claude => match chunk["type"].as_str() {
                Some("message_start") => {
                    self.metadata(&chunk["message"]);
                    return Ok(None);
                }
                Some("content_block_delta") if chunk["delta"]["type"] == "text_delta" => {
                    ensure!(!self.stopped, "Claude 响应顺序无效");
                    &chunk["delta"]["text"]
                }
                Some("content_block_delta") if chunk["delta"]["type"] == "thinking_delta" => {
                    if !self.stopped {
                        stream.reasoning_delta(&chunk["delta"]["thinking"], None);
                    }
                    return Ok(None);
                }
                Some("message_delta") => {
                    self.metadata(&chunk);
                    if let Some(reason) = chunk["delta"]["stop_reason"].as_str() {
                        ensure!(reason == "end_turn", "Claude 未正常结束本轮动作");
                        self.stopped = true;
                    }
                    return Ok(None);
                }
                Some("message_stop") => return self.complete(),
                _ => return Ok(None),
            },
            Api::Chat | Api::DeepSeek => {
                self.metadata(&chunk);
                let choices = chunk["choices"].as_array().context("缺少模型响应内容")?;
                if choices.is_empty() && chunk["usage"].is_object() {
                    return Ok(None);
                }
                ensure!(
                    choices.len() == 1 && choices[0]["index"] == 0 && !self.stopped,
                    "{} 响应顺序无效",
                    self.api.name()
                );
                let first = &choices[0];
                stream.reasoning_delta(&first["delta"]["reasoning_content"], None);
                if !first["finish_reason"].is_null() {
                    ensure!(
                        first["finish_reason"] == "stop",
                        "{} 未正常结束本轮动作",
                        self.api.name()
                    );
                    self.stopped = true;
                }
                if first["delta"]["content"].is_null() {
                    return Ok(None);
                }
                &first["delta"]["content"]
            }
        };
        let text = delta.as_str().context("动作流文本无效")?;
        stream.push(text, None)?;
        self.text.push_str(text);
        Ok(None)
    }
}

pub(super) async fn exchange(
    client: &reqwest::Client,
    profile: &Profile,
    body: Value,
    stream: &mut Stream<'_>,
) -> Result<Value> {
    let api = match profile.provider.as_str() {
        "chat" => Api::Chat,
        "anthropic" => Api::Claude,
        "deepseek" => Api::DeepSeek,
        _ => bail!("未知模型提供方"),
    };
    let name = api.name();
    let body = api.request(body)?;
    let mut message = Message::new(api, body["model"].as_str().context("未指定模型")?);
    let mut request = client.post(profile.endpoint.url.clone());
    if api == Api::Claude {
        request = request.header("anthropic-version", "2026-10-21");
    }
    if !profile.key.is_empty() {
        request = match api {
            Api::Claude => request.header("x-api-key", &profile.key),
            Api::DeepSeek | Api::Chat => request.bearer_auth(&profile.key),
        };
    }
    let request = request.json(&body);
    drop(body);
    // Use the planner's no-redirect client and never forward arbitrary errors
    // or remote response bodies to the archive, panel or model.
    let mut response = request
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法连接 {name}"))?;
    match response.status().as_u16() {
        200..=299 => {}
        400 | 422 => bail!("{name} 不接受当前请求，请检查模型和推理档位"),
        401 | 403 => bail!("{name} 密钥无效或没有模型权限"),
        402 => bail!("{name} 可用额度不足"),
        404 => bail!("{name} 模型不可用"),
        429 => bail!("{name} 请求频率超限"),
        code => bail!("{name} HTTP {code}"),
    }
    let mut sse = Sse::default();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("{name} 动作流中断"))?
    {
        if let Some(done) = sse.decode(&chunk, |data| message.event(data, stream))? {
            return Ok(done);
        }
    }
    bail!("{name} 动作流中断")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planner::{
        Profile, completed,
        protocol::{self, RequestShape},
    };
    use std::sync::Mutex;

    fn body(provider: &str, model: &str, effort: &str) -> Value {
        let args = json!({"width":800,"height":600,"image":"jpg","goal":"窗口在哪里？"});
        let profile = Profile::parse(json!({
            "provider":provider,"baseUrl":"https://fixture.invalid/v1","model":model,"effort":effort,"sendEffort":effort!="auto","apiKey":"local-fixture","screenInput":if model == "deepseek-v4-pro" {"ocr"} else {"image"}
        }))
        .unwrap();
        protocol::configured_request(&args, RequestShape::from_args(&args), &profile)
    }

    #[test]
    fn claude_preserves_images_and_ordered_schema() {
        let native = Api::Claude
            .request(body("anthropic", "claude-sonnet-5-5", "medium"))
            .unwrap();
        assert_eq!(native["thinking"]["type"], "adaptive");
        assert_eq!(native["output_config"]["effort"], "medium");
        assert_eq!(
            native["messages"][0]["content"][1],
            json!({"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"jpg"}})
        );
        let format = &native["output_config"]["format"];
        assert_eq!(format["type"], "json_schema");
        assert_eq!(format["schema"]["required"], json!(["actions"]));
        let wire = format.to_string();
        assert!(!wire.contains("maxItems"));
        assert!(wire.contains("exactly 4 items"));
        assert!(wire.contains("at least 2 items"));
        let auto = Api::Claude
            .request(body("anthropic", "claude-opus-4-8", "auto"))
            .unwrap();
        assert!(auto.get("thinking").is_none() && auto["output_config"].get("effort").is_none());
        assert!(!auto.to_string().contains("local-fixture"));
    }

    #[test]
    fn deepseek_maps_effort_and_preserves_image_boundary() {
        for level in ["low", "high", "max"] {
            let native = Api::DeepSeek
                .request(body("deepseek", "deepseek-flash", level))
                .unwrap();
            assert_eq!(native["thinking"]["type"], "enabled");
            assert_eq!(native["reasoning_effort"], level);
            assert_eq!(native["response_format"]["type"], "json_object");
            assert!(
                native["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .contains("JSON Schema")
            );
            assert_eq!(
                native["messages"][1]["content"][1]["image_url"]["url"],
                "data:image/jpeg;base64,jpg"
            );
        }
        let pro = body("deepseek", "deepseek-v4-pro", "none");
        assert!(!pro.to_string().contains("data:image/"));
        let native = Api::DeepSeek.request(pro).unwrap();
        assert_eq!(native["thinking"]["type"], "disabled");
        assert!(native.get("reasoning_effort").is_none());
        assert!(
            native["messages"][1]["content"]
                .as_str()
                .unwrap()
                .contains("窗口在哪里")
        );
        let auto = Api::DeepSeek
            .request(body("deepseek", "deepseek-flash", "auto"))
            .unwrap();
        assert!(auto.get("thinking").is_none() && auto.get("reasoning_effort").is_none());
        assert!(!auto.to_string().contains("local-fixture"));
    }

    #[test]
    fn both_streams_validate_compare_and_emit_each_action_once() {
        let shape = RequestShape {
            width: 800,
            height: 600,
            compare: true,
        };
        let head = json!({"alignment":"consistent","better":"current","approach":"advance","evidence":"保存按钮可见"});
        let action = json!({"op":"click","x":525,"y":91});
        let mut prefix = head.to_string();
        prefix.pop();
        prefix.push_str(&format!(",\"actions\":[{action}"));
        let suffix = r#",{"op":"wait"}]}"#;
        for api in [Api::Claude, Api::DeepSeek, Api::Chat] {
            let seen = Mutex::new(Vec::new());
            let emit = |v| seen.lock().unwrap().push(v);
            let mut stream = Stream::new(shape, &emit);
            let mut message = Message::new(api, "requested");
            let mut sse = Sse::default();
            let mut send = |data: String| {
                let raw = format!(": keepalive\r\ndata: {data}\r\n\r\n");
                let mut value = None;
                for byte in raw.as_bytes() {
                    value = sse
                        .decode(&[*byte], |data| message.event(data, &mut stream))
                        .unwrap();
                }
                value
            };
            let delta = |text: &str| match api {
                Api::Claude => {
                    json!({"type":"content_block_delta","delta":{"type":"text_delta","text":text}})
                }
                Api::Chat | Api::DeepSeek => {
                    json!({"model":"actual","choices":[{"index":0,"delta":{"content":text}}]})
                }
            };
            let start = match api {
                Api::Claude => {
                    send(json!({"type":"message_start","message":{"model":"actual","usage":{"input_tokens":3}}}).to_string());
                    json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"PRIVATE"}})
                }
                Api::Chat | Api::DeepSeek => {
                    json!({"choices":[{"index":0,"delta":{"reasoning_content":"PRIVATE"}}]})
                }
            };
            send(start.to_string());
            send(delta(&prefix).to_string());
            assert_eq!(
                *seen.lock().unwrap(),
                [json!({"assessment":head}), action.clone()]
            );
            send(delta(suffix).to_string());
            let (last, stop) = match api {
                Api::Claude => (
                    json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}),
                    json!({"type":"message_stop"}).to_string(),
                ),
                Api::Chat | Api::DeepSeek => (
                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":8}}),
                    "[DONE]".to_owned(),
                ),
            };
            send(last.to_string());
            assert_eq!(seen.lock().unwrap().len(), 2);
            let response = send(stop).unwrap();
            assert!(!response.to_string().contains("PRIVATE"));
            let meta = completed(Ok(response), &mut stream).unwrap();
            assert_eq!(meta["model"], "actual");
            assert_eq!(meta["usage"]["total_tokens"], 8);
            assert_eq!(
                *seen.lock().unwrap(),
                [
                    json!({"assessment":head}),
                    action.clone(),
                    json!({"op":"wait"})
                ]
            );
        }
    }

    #[test]
    fn failures_never_release_pending_replies_or_echo_remote_errors() {
        let emit = |_| panic!("unexpected emission");
        let mut stream = Stream::new(
            RequestShape {
                width: 1,
                height: 1,
                compare: false,
            },
            &emit,
        );
        let mut claude = Message::new(Api::Claude, "claude");
        let done = r#"{"actions":[{"op":"done","text":"ok","focus":null}]}"#;
        let delta = json!({"type":"content_block_delta","delta":{"type":"text_delta","text":done}});
        claude
            .event(delta.to_string().as_bytes(), &mut stream)
            .unwrap();
        for event in [
            r#"{"type":"message_stop"}"#,
            r#"{"type":"error","error":{"message":"PRIVATE"}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"refusal"}}"#,
            "bad JSON PRIVATE",
        ] {
            let error = claude.event(event.as_bytes(), &mut stream).unwrap_err();
            assert!(!error.to_string().contains("PRIVATE"));
        }
        let mut deepseek = Message::new(Api::DeepSeek, "deepseek");
        assert!(deepseek.event(b"[DONE]", &mut stream).is_err());
        let truncated = br#"{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}"#;
        assert!(deepseek.event(truncated, &mut stream).is_err());
    }
}
