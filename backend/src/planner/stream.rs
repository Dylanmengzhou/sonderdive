//! Incremental JSON envelope reader. Only a complete, schema-valid physical
//! action may leave the reader before the canonical final response arrives.
use super::protocol::{RequestShape, valid_header};
use anyhow::{Result, bail, ensure};
use serde::{
    Deserialize, Deserializer,
    de::{self, MapAccess, Visitor},
};
use serde_json::{Map, Value, json};
use std::{collections::HashMap, fmt, time::Duration};
use tokio::{sync::watch, time::Instant};

const MAX_BYTES: usize = 1024 * 1024;

struct Unique(Map<String, Value>);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Fields;
        impl<'de> Visitor<'de> for Fields {
            type Value = Unique;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a unique field map")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut m: M) -> Result<Unique, M::Error> {
                let mut fields = Map::new();
                while let Some((k, v)) = m.next_entry::<String, Value>()? {
                    if fields.insert(k, v).is_some() {
                        return Err(de::Error::custom("duplicate field"));
                    }
                }
                Ok(Unique(fields))
            }
        }
        deserializer.deserialize_map(Fields)
    }
}
fn fields(raw: &str) -> Result<Map<String, Value>> {
    serde_json::from_str::<Unique>(raw)
        .map(|v| v.0)
        .map_err(|_| anyhow::anyhow!("动作字段不完整或重复"))
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Header,
    StartAction,
    Action,
    Separator,
    End,
    Complete,
}

struct Decoder {
    shape: RequestShape,
    stage: Stage,
    token: String,
    size: usize,
    quoted: bool,
    escaped: bool,
    nested_objects: usize,
    terminal: bool,
    actions: usize,
}

impl Decoder {
    fn new(shape: RequestShape) -> Self {
        Self {
            shape,
            stage: Stage::Header,
            token: String::new(),
            size: 0,
            quoted: false,
            escaped: false,
            nested_objects: 0,
            terminal: false,
            actions: 0,
        }
    }

    fn push(&mut self, delta: &str, mut accept: impl FnMut(Value, bool)) -> Result<()> {
        self.size += delta.len();
        ensure!(self.size <= MAX_BYTES, "动作流过长");
        for c in delta.chars() {
            if self.quoted {
                self.token.push(c);
                if self.escaped {
                    self.escaped = false;
                } else if c == '\\' {
                    self.escaped = true;
                } else if c == '"' {
                    self.quoted = false;
                }
                continue;
            }
            if matches!(self.stage, Stage::Action | Stage::Header) {
                self.token.push(c);
                if c == '"' {
                    self.quoted = true;
                    continue;
                }
            } else if matches!(c, ' ' | '\t' | '\n' | '\r') {
                continue;
            }
            match self.stage {
                Stage::Header if c == '[' => {
                    // Complete just the envelope with a synthetic empty array
                    // so serde checks every separator, field name and escape.
                    self.token.push_str("]}");
                    let mut header = fields(&self.token)?;
                    self.token.clear();
                    ensure!(
                        header.keys().next_back().is_some_and(|k| k == "actions")
                            && header.shift_remove("actions") == Some(json!([])),
                        "动作数组无效"
                    );
                    ensure!(
                        valid_header(&header, self.shape.compare),
                        "视觉评估字段无效"
                    );
                    if self.shape.compare {
                        accept(json!({"assessment":header}), false);
                    }
                    self.stage = Stage::StartAction;
                }
                Stage::Header => {}
                Stage::StartAction => {
                    ensure!(c == '{' && !self.terminal, "动作顺序无效");
                    self.token.push(c);
                    self.stage = Stage::Action;
                }
                // Frame the whole action before validating its fields. An
                // ill-shaped focus object must not split or erase a reply.
                Stage::Action if c == '{' => self.nested_objects += 1,
                Stage::Action if c == '}' && self.nested_objects > 0 => self.nested_objects -= 1,
                Stage::Action if c == '}' => {
                    let mut action = Value::Object(fields(&self.token)?);
                    self.token.clear();
                    ensure!(self.shape.validate(&mut action), "动作参数无效");
                    let op = action["op"].as_str().unwrap_or_default();
                    let alone = matches!(op, "ask" | "blocked" | "done" | "recall");
                    ensure!(!alone || self.actions == 0, "对话状态必须单独返回");
                    self.terminal = alone || op == "wait";
                    self.actions += 1;
                    accept(action, self.terminal);
                    self.stage = Stage::Separator;
                }
                Stage::Action => {}
                Stage::Separator if c == ',' => self.stage = Stage::StartAction,
                Stage::Separator if c == ']' => self.stage = Stage::End,
                Stage::End if c == '}' => self.stage = Stage::Complete,
                _ => bail!("动作流格式无效"),
            }
        }
        Ok(())
    }
}

type Emit<'a> = dyn Fn(Value) + Send + Sync + 'a;

pub(super) struct Stream<'a> {
    emit: &'a Emit<'a>,
    started: std::time::Instant,
    last_output: watch::Sender<Instant>,
    reasoning_sequence: Option<u64>,
    pub(super) first_text_ms: Option<u128>,
    decoder: Decoder,
    sequences: HashMap<u64, String>,
    sent: Vec<Value>,
    held: Option<Value>,
}

impl<'a> Stream<'a> {
    pub fn new(shape: RequestShape, emit: &'a Emit<'a>) -> Self {
        Self {
            emit,
            decoder: Decoder::new(shape),
            started: std::time::Instant::now(),
            last_output: watch::Sender::new(Instant::now()),
            reasoning_sequence: None,
            first_text_ms: None,
            sequences: HashMap::new(),
            sent: Vec::new(),
            held: None,
        }
    }
    pub fn restart(&mut self) {
        // A transport retry discards uncommitted output but preserves both clocks.
        *self = Self {
            started: self.started,
            last_output: self.last_output.clone(),
            ..Self::new(self.decoder.shape, self.emit)
        };
    }

    // One timer per request. Read the latest timestamp when it wakes instead
    // of allocating a timer for every token. Pings and SSE comments don't count.
    pub fn idle_timeout(&self, budget: Duration) -> impl Future<Output = ()> + use<> {
        let last = self.last_output.subscribe();
        async move {
            loop {
                let deadline = *last.borrow() + budget;
                if Instant::now() >= deadline {
                    return;
                }
                tokio::time::sleep_until(deadline).await;
            }
        }
    }

    // Track liveness without retaining, emitting or interpreting reasoning.
    pub fn reasoning_delta(&mut self, text: &Value, sequence: Option<u64>) {
        if text.as_str().is_none_or(|s| s.trim().is_empty()) {
            return;
        }
        if let Some(seq) = sequence {
            if self.reasoning_sequence.is_some_and(|last| seq <= last) {
                return;
            }
            self.reasoning_sequence = Some(seq);
        }
        self.last_output.send_replace(Instant::now());
    }

    pub fn committed(&self) -> bool {
        !self.sent.is_empty()
    }
    pub fn has_action(&self) -> bool {
        self.sent.len() > usize::from(self.decoder.shape.compare)
    }
    pub fn push(&mut self, delta: &str, sequence: Option<&Value>) -> Result<()> {
        if let Some(seq) = sequence {
            let number = seq
                .as_u64()
                .ok_or_else(|| anyhow::anyhow!("无效的动作流序号"))?;
            if let Some(prev) = self.sequences.get(&number) {
                ensure!(prev == delta, "动作流序号冲突");
                return Ok(());
            }
            if !delta.is_empty() {
                self.sequences.insert(number, delta.into());
            }
        }
        if self.first_text_ms.is_none() && !delta.is_empty() {
            self.first_text_ms = Some(self.started.elapsed().as_millis());
        }
        if !delta.trim().is_empty() {
            self.last_output.send_replace(Instant::now());
        }
        self.decoder.push(delta, |item, terminal| {
            if terminal {
                self.held = Some(item);
            } else {
                self.sent.push(item.clone());
                (self.emit)(item);
            }
        })
    }
    pub fn finish(&mut self, text: &str) -> Result<()> {
        // Non-streaming HTTP results and missing deltas must pass the entire
        // grammar and prefix check before releasing any unseen suffix.
        let mut full = Decoder::new(self.decoder.shape);
        let mut canonical = Vec::new();
        full.push(text, |item, _| canonical.push(item))?;
        ensure!(full.stage == Stage::Complete, "动作流未完成");
        ensure!(
            canonical.starts_with(&self.sent),
            "最终动作与已接收的动作不一致"
        );
        if let Some(held) = &self.held {
            ensure!(
                canonical.len() == self.sent.len() + 1 && canonical.last() == Some(held),
                "结束状态不一致"
            );
        }
        for item in canonical.into_iter().skip(self.sent.len()) {
            self.sent.push(item.clone());
            (self.emit)(item);
        }
        Ok(())
    }
}
