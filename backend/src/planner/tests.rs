use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::sync::Mutex as StdMutex;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, accept_async, client_async, tungstenite::Message,
};
use transport::Sse;

fn args() -> Value {
    json!({"width":1440,"height":900,"goal":"调整文字","context":[],"history":[]})
}
fn shape() -> RequestShape {
    RequestShape::from_args(&args())
}
fn key() -> Value {
    json!({"op":"key","key":"cmd+shift+]"})
}
fn click() -> Value {
    json!({"op":"click","x":824,"y":573})
}
fn response(text: &str) -> Value {
    json!({"status":"completed","model":MODEL,"usage":{"total_tokens":42},
        "output":[{"type":"message","content":[{"type":"output_text","text":text}]}]})
}
fn delta(text: &str) -> Value {
    json!({"type":"response.output_text.delta","delta":text})
}

#[test]
fn settings_select_only_one_official_key() {
    let mut settings = json!({"providers":[
        {"type":"openai","baseUrl":"https://example.com/v1","apiKey":"wrong"},
        {"type":"custom","apiKey":"wrong"},
        {"type":"openai","apiKey":"one"},
        {"type":"openai","apiKey":"one","baseUrl":"https://api.openai.com/v1"}
    ]});
    assert_eq!(official_key(&settings).unwrap(), "one");
    settings["providers"][2]["apiKey"] = json!("two");
    assert!(official_key(&settings).is_err());
    assert!(official_key(&json!({"providers":[]})).is_err());
}

#[test]
fn requests_keep_the_schema_and_filter_auxiliary_audio_metadata() {
    let mut a = args();
    a["audiovisual"] = json!({"summary":"页面可见","frames":3,"samples":1000,"pcm":"secret"});
    a["cursor"] = json!({"x":4,"y":7,"extra":true});
    a["supersededSpeech"] = json!(["earlier instruction"]);
    a["partial"] = json!(true);
    a["localHint"] = json!("hint");
    a["image"] = json!("current");
    let request = protocol::request(&a, RequestShape::from_args(&a));
    assert_eq!(request["model"], "gpt-6.2-sol");
    assert_eq!(request["reasoning"]["effort"], "low");
    assert_eq!(request["store"], false);
    let schema = &request["text"]["format"]["schema"];
    let ops = &schema["properties"]["actions"];
    assert!(ops.get("maxItems").is_none());
    let names = ops["items"]["anyOf"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["properties"]["op"]["enum"][0].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            "click", "double", "right", "move", "drag", "scroll", "type", "key", "wait", "done",
            "ask", "blocked", "recall"
        ]
    );
    let obs: Value =
        serde_json::from_str(request["input"][0]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(
        obs["audiovisual"],
        json!({"summary":"页面可见","frames":3,"samples":1000})
    );
    assert_eq!(obs["cursor"], json!({"x":4,"y":7}));
    assert_eq!(obs["partial"], true);
    assert_eq!(obs["localHint"], "hint");
    a["partial"] = json!(false);
    let final_body = protocol::request(&a, RequestShape::from_args(&a));
    assert_eq!(schema, &final_body["text"]["format"]["schema"]);
    assert!(
        !final_body["input"][0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("hint")
    );
}

#[test]
fn only_reply_variants_request_a_nullable_focus_after_the_text() {
    let body = protocol::request(&args(), shape());
    let format = &body["text"]["format"];
    assert_eq!(format["strict"], true);
    let variants = &format["schema"]["properties"]["actions"]["items"]["anyOf"];
    for variant in variants.as_array().unwrap() {
        let fields = &variant["properties"];
        match fields["op"]["enum"][0].as_str().unwrap() {
            "done" | "ask" | "blocked" => {
                assert_eq!(variant["required"], json!(["op", "text", "focus"]));
                assert_eq!(
                    fields["focus"]["anyOf"],
                    json!([
                        {"type":"array","minItems":4,"maxItems":4,"items":{"type":"integer"}},
                        {"type":"null"}
                    ])
                );
            }
            _ => assert!(fields.get("focus").is_none()),
        }
    }
}

#[test]
fn replies_wait_for_completion_and_survive_unusable_focus() {
    let check = |action: Value, expected: &Value| {
        let wire = json!({"actions":[action]}).to_string();
        let seen = StdMutex::new(Vec::new());
        let emit = |v| seen.lock().unwrap().push(v);
        let mut stream = Stream::new(shape(), &emit);
        for ch in wire.chars() {
            stream.push(&ch.to_string(), None).unwrap();
        }
        assert!(seen.lock().unwrap().is_empty());
        stream.finish(&wire).unwrap();
        assert_eq!(
            seen.lock().unwrap().as_slice(),
            std::slice::from_ref(expected)
        );
    };
    for op in ["done", "ask", "blocked"] {
        let mut action = json!({"op":op,"text":"第二段\n\n包含 ] 和 } 的回复"});
        check(action.clone(), &action);
        action["focus"] = json!([1300, 780, 140, 120]);
        check(action.clone(), &action);
        action["focus"] = Value::Null;
        check(action.clone(), &action);
    }
    let plain = json!({"op":"done","text":"内容完整","focus":null});
    for focus in [
        json!([-1, 0, 6, 7]),
        json!([0, 1, 1, 0]),
        json!([2, 2, u64::MAX, 6]),
        json!([1340, 10, 101, 8]),
        json!([40, 899, 1, 2]),
        json!([4, 3.5, 10, 14]),
        json!([2, 3]),
        json!({"nested":click()}),
    ] {
        let mut action = plain.clone();
        action["focus"] = focus;
        check(action, &plain);
    }
}

#[test]
fn large_context_preserves_task_origin_and_indices() {
    let mut a = args();
    a["context"] = json!(
        (0..128)
            .map(|i| json!({"role":"user","text":format!("{i}{}","🧊".repeat(512))}))
            .collect::<Vec<_>>()
    );
    let wire = protocol::request(&a, shape());
    let obs: Value =
        serde_json::from_str(wire["input"][0]["content"][0]["text"].as_str().unwrap()).unwrap();
    let count = obs["earlier"]["count"].as_u64().unwrap() as usize;
    assert_eq!(obs["earlier"]["first"], a["context"][0]);
    assert_eq!(obs["earlier"]["previews"][0]["index"], count - 64);
    assert_eq!(obs["context"][0], a["context"][count]);
}

#[test]
fn visual_order_and_assessment_precede_actions() {
    let mut a = args();
    a["visual"] = json!({"reference":{"jpeg":"best"},"alternative":{"jpeg":"alt"},"detail":{"jpeg":"detail"},"feedback":{"returnedTo":3}});
    a["image"] = json!("current");
    a["initial"] = json!("first");
    let compare = RequestShape::from_args(&a);
    let body = protocol::request(&a, compare);
    let order = body["input"][0]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|obj| {
            obj["image_url"]
                .as_str()
                .and_then(|s| s.split_once(','))
                .map(|(_, id)| id)
        })
        .collect::<Vec<_>>();
    assert_eq!(order, ["first", "best", "alt", "detail", "current"]);
    assert_eq!(
        body["text"]["format"]["schema"]["required"],
        json!(["alignment", "better", "approach", "evidence", "actions"])
    );
    let report = json!({"alignment":"consistent","better":"current","approach":"change","evidence":"已修改 [ ]"});
    let mut answer = report.clone();
    answer["actions"] = json!([key()]);
    let seen = StdMutex::new(Vec::<Value>::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut s = Stream::new(compare, &emit);
    let text = answer.to_string();
    for ch in text.chars() {
        s.push(&ch.to_string(), None).unwrap();
    }
    s.finish(&text).unwrap();
    assert_eq!(
        *seen.lock().unwrap(),
        vec![json!({"assessment":report}), key()]
    );
    answer["better"] = json!("invalid");
    assert!(
        Stream::new(compare, &|_| panic!("invalid assessment"))
            .push(&answer.to_string(), None)
            .is_err()
    );
}

#[test]
fn streamed_paths_and_unicode_are_atomic_and_not_repeated() {
    let points = (0..180)
        .map(|i| json!([i * 3, (i * i) % 900]))
        .collect::<Vec<_>>();
    let drag = json!({"op":"drag","points":points});
    let typed = json!({"op":"type","text":"🌱 原样保留 “\ni” ]}\\ \"op\": \"done\""});
    let batch = json!({"actions":[drag,typed,key(),click(),{"op":"wait"}]});
    let text = batch.to_string();
    let seen = StdMutex::new(Vec::<Value>::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut s = Stream::new(shape(), &emit);
    let cut = text.find('}').unwrap();
    for (i, ch) in text.chars().enumerate() {
        let one = ch.to_string();
        s.push(&one, Some(&json!(i))).unwrap();
        if i < cut {
            assert!(seen.lock().unwrap().is_empty());
        }
        if i == cut {
            s.push(&one, Some(&json!(i))).unwrap();
            assert_eq!(*seen.lock().unwrap(), vec![drag.clone()]);
        }
    }
    assert_eq!(seen.lock().unwrap().len(), 4);
    s.finish(&text).unwrap();
    assert_eq!(json!(*seen.lock().unwrap()), batch["actions"]);
}

#[test]
fn malformed_actions_and_invalid_order_cannot_commit() {
    let mut malformed = vec![
        r#"{"actions":[{"op":"type","text":"x","text":"y"}]}"#.to_owned(),
        r#"{"actions":[{"op":"type","text":"\ud800"}]}"#.to_owned(),
        r#"{"actions":[{"op":"wait"},{"op":"click","x":12,"y":3}]}"#.to_owned(),
    ];
    for value in [
        json!({"op":"click","x":1440,"y":0}),
        json!({"op":"click","x":3,"y":4,"focus":null}),
        json!({"op":"done","text":"ok","unexpected":true}),
        json!({"op":"ask","focus":[1,2,3,4]}),
        json!({"op":"drag","points":[[1,2]]}),
        json!({"op":"drag","points":[[1,2],[2,3,4]]}),
        json!({"op":"drag","points":[[1,2],[3,900]]}),
        json!({"op":"drag","points":[[1,2],{"x":2,"y":2}]}),
        json!({"op":"drag","points":[[1,2],[1.5,4]]}),
        json!({"op":"key","key":" "}),
        json!({"op":"type","text":""}),
        json!({"op":"open","name":"app"}),
        json!({"op":"wait","text":"x"}),
        json!({"op":"scroll","x":0,"y":3,"dx":0,"dy":0}),
        json!({"op":"recall","index":-1}),
    ] {
        malformed.push(json!({"actions":[value]}).to_string());
    }
    for text in malformed {
        assert!(
            Stream::new(shape(), &|_| panic!("unexpected action"))
                .push(&text, None)
                .is_err(),
            "{text}"
        );
    }
    let text = json!({"actions":[click(),{"op":"done","text":"ok"}]}).to_string();
    assert!(
        Stream::new(shape(), &|_| panic!("invalid suffix"))
            .finish(&text)
            .is_err()
    );
}

#[test]
fn http_fallback_dispatches_across_utf8_byte_boundaries() {
    let typed = json!({"op":"type","text":"한국어🍎"});
    let first = format!("{{\"actions\":[{}", typed);
    let text = json!({"actions":[typed,key()]}).to_string();
    let seen = StdMutex::new(Vec::<Value>::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut stream = Stream::new(shape(), &emit);
    let mut sse = Sse::default();
    let packet = format!("event: delta\r\ndata: {}\r\n\r\n", delta(&first));
    for b in packet.as_bytes() {
        assert!(sse.push(&[*b], &mut stream).unwrap().is_none());
    }
    assert_eq!(*seen.lock().unwrap(), vec![typed.clone()]);
    let terminal = json!({"type":"response.completed","response":response(&text)});
    let packet = format!("data: {terminal}\n\n");
    let end = sse.push(packet.as_bytes(), &mut stream).unwrap().unwrap();
    let meta = completed(Ok(end), &mut stream).unwrap();
    assert_eq!(meta["usage"]["total_tokens"], 42);
    assert_eq!(*seen.lock().unwrap(), vec![typed, key()]);
}

#[test]
fn broken_suffix_or_missing_end_preserves_only_sent_actions() {
    let first = format!("{{\"actions\":[{}", click());
    let seen = StdMutex::new(Vec::<Value>::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut stream = Stream::new(shape(), &emit);
    stream.push(&first, Some(&json!(10))).unwrap();
    let conflict = response(&json!({"actions":[key(),click()]}).to_string());
    assert_eq!(
        completed(Ok(conflict), &mut stream).unwrap()["incomplete"],
        true
    );
    assert_eq!(*seen.lock().unwrap(), vec![click()]);
    let mut stream = Stream::new(shape(), &emit);
    let mut truncated = response(&(first + ",{\"op\":\"drag\",\"points\":[[1,2]"));
    truncated["status"] = json!("incomplete");
    truncated["incomplete_details"] = json!({"reason":"max_output_tokens"});
    assert_eq!(
        completed(Ok(truncated), &mut stream).unwrap()["incomplete"],
        true
    );
    assert_eq!(*seen.lock().unwrap(), vec![click(), click()]);
}

// Exercise the production WebSocket exchange with no network service or API key.
async fn pair() -> (Planner, WebSocketStream<TcpStream>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (client, server) = tokio::join!(
        async {
            let conn = TcpStream::connect(addr).await.unwrap();
            client_async("ws://localhost", MaybeTlsStream::Plain(conn))
                .await
                .unwrap()
                .0
        },
        async {
            accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap()
        }
    );
    let planner = Planner::new("local-fixture".into());
    *planner.socket.lock().await = Some(client);
    (planner, server)
}

#[tokio::test]
async fn cancelling_discards_connection_and_unseen_suffix() {
    let (planner, mut server) = pair().await;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let lane = planner.clone();
    let task = tokio::spawn(async move {
        lane.plan(args(), move |v| {
            tx.send(v).unwrap();
        })
        .await
    });
    let request = server.next().await.unwrap().unwrap().into_data();
    let body: Value = serde_json::from_slice(&request).unwrap();
    assert_eq!(body["type"], "response.create");
    let event = delta(&format!("{{\"actions\":[{}", click()));
    server.send(Message::text(event.to_string())).await.unwrap();
    assert_eq!(rx.recv().await, Some(click()));
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(planner.socket.lock().await.is_none());
    assert!(rx.recv().await.is_none());
    let closed = timeout(Duration::from_secs(1), server.next())
        .await
        .unwrap();
    assert!(!matches!(closed, Some(Ok(Message::Text(_)))));
}

#[tokio::test]
async fn server_disconnect_after_commit_never_reposts_over_http() {
    let (planner, mut server) = pair().await;
    let server = tokio::spawn(async move {
        let _request = server.next().await.unwrap().unwrap();
        let event = delta(&format!("{{\"actions\":[{}", key()));
        server.send(Message::text(event.to_string())).await.unwrap();
        server.close(None).await.unwrap();
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let meta = planner
        .plan(args(), move |v| {
            tx.send(v).unwrap();
        })
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(meta["incomplete"], true);
    assert!(planner.http.get().is_none());
    assert_eq!(rx.recv().await, Some(key()));
    assert!(rx.recv().await.is_none());
}

#[test]
fn duplicate_sequence_cannot_replace_supplied_text_or_a_terminal() {
    let mut stream = Stream::new(shape(), &|_| panic!("premature terminal"));
    let wait = json!({"actions":[{"op":"wait"}]}).to_string();
    stream.push(&wait, Some(&json!(1))).unwrap();
    assert!(stream.push("{}", Some(&json!(1))).is_err());
    assert!(
        stream
            .finish(&json!({"actions":[key()]}).to_string())
            .is_err()
    );
}

#[test]
fn repeated_paths_have_no_gesture_budget() {
    let actions = (0..60)
        .map(|i| json!({"op":"drag","points":[[7,i],[53,i]]}))
        .collect::<Vec<_>>();
    let text = json!({"actions":actions}).to_string();
    let seen = StdMutex::new(Vec::<Value>::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut stream = Stream::new(shape(), &emit);
    stream.push(&text, None).unwrap();
    stream.finish(&text).unwrap();
    assert_eq!(*seen.lock().unwrap(), actions);
}

#[tokio::test]
async fn completed_socket_is_reused_without_replaying_prefix() {
    let (planner, mut server) = pair().await;
    let responder = tokio::spawn(async move {
        for action in [key(), click()] {
            let wire = server.next().await.unwrap().unwrap().into_data();
            let body: Value = serde_json::from_slice(&wire).unwrap();
            assert_eq!(body["model"], MODEL);
            let text = json!({"actions":[action]}).to_string();
            server
                .send(Message::text(delta(&text).to_string()))
                .await
                .unwrap();
            let event = json!({"type":"response.completed","response":response(&text)});
            server.send(Message::text(event.to_string())).await.unwrap();
        }
    });
    for expected in [key(), click()] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let meta = planner
            .plan(args(), move |v| {
                tx.send(v).unwrap();
            })
            .await
            .unwrap();
        assert_eq!(meta["incomplete"], false);
        assert_eq!(rx.recv().await, Some(expected));
        assert_eq!(rx.recv().await, None);
        assert!(planner.socket.lock().await.is_some());
    }
    responder.await.unwrap();
    assert!(planner.http.get().is_none());
}

#[test]
fn selection_routes_the_model_effort_vision_and_never_the_key() {
    for (provider, model, effort) in [
        ("openai", MODEL, "low"),
        ("openai", "gpt-5.5", "none"),
        ("openai", "gpt-6.3-astra", "max"),
        ("deepseek", "deepseek-flash", "auto"),
        ("anthropic", "claude-sonnet-5-5", "xhigh"),
    ] {
        let p = Profile::parse(
            json!({"provider":provider,"model":model,"effort":effort,"apiKey":"test-key"}),
        )
        .unwrap();
        let mut input = args();
        input["image"] = json!("data");
        let body = protocol::configured_request(&input, shape(), &p);
        assert_eq!(body["model"], model);
        assert_eq!(
            body["reasoning"]["effort"].as_str(),
            (effort != "auto").then_some(effort)
        );
        assert_eq!(body["service_tier"].is_string(), model == MODEL);
        assert_eq!(p.public()["screenInput"], "image");
        assert!(
            !body.to_string().contains("test-key") && !p.public().to_string().contains("test-key")
        );
    }
    for (provider, model, effort) in [
        ("unknown", MODEL, "low"),
        ("openai", "sk-key", "high"),
        ("anthropic", "claude-opus-4-8", "none"),
        ("deepseek", "deepseek-flash", "xhigh"),
    ] {
        assert!(
            Profile::parse(
                json!({"provider":provider,"model":model,"effort":effort,"apiKey":"fake"})
            )
            .is_err()
        );
    }
}

#[tokio::test]
#[ignore = "Requires an explicit model profile on stdin. Uses the provider on synthetic data only."]
async fn synthetic_model_request() -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let raw: Value = serde_json::from_reader(std::io::stdin()).context("缺少测试设置")?;
    let p = Profile::parse(raw)?;
    let mut input = json!({"width":480,"height":320,"goal":"请读出画面中的文字。只回答，不进行操作。","context":[],"history":[]});
    if p.text_only() {
        input["screenText"] = json!([{"text":"Local preview","rect":[10,20,90,34]}]);
    } else {
        input["goal"] = json!("画面是什么颜色？只回答，不操作。");
        let mut jpeg = Vec::new();
        let pixels = [32_u8, 190, 65].repeat(480 * 320);
        jpeg_encoder::Encoder::new(&mut jpeg, 90).encode(
            &pixels,
            480,
            320,
            jpeg_encoder::ColorType::Rgb,
        )?;
        input["image"] = json!(STANDARD.encode(jpeg));
    }
    let planner = Planner::configured(Arc::new(p));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let receipt = planner
        .plan(input, move |v| {
            let _ = tx.send(v);
        })
        .await?;
    ensure!(receipt["incomplete"] == false, "响应未完成");
    let reply = rx.recv().await.context("未收到回复")?;
    ensure!(
        reply["op"] == "done" && reply["text"].is_string(),
        "未收到回答"
    );
    println!(
        "Planner {:?} / {} returned a validated answer",
        planner.profile.model, planner.profile.effort
    );
    Ok(())
}
