use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::sync::Mutex as StdMutex;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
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
fn multi_display_geometry_survives_preview_and_final_observations() {
    let mut input = args();
    input["workspace"] = json!([{"pid": 876, "app":"Notes","windows":[{"title":"Trips", "onScreen":false}]}]);
    input["displays"] = json!([
        {"id": 28, "image": [4, 0, 720, 900], "desktop": [-1440, -300, 1440, 1800], "focused": false},
        {"id": 15, "image": [730, 4, 700, 440], "desktop": [0, 0, 1400, 880], "focused": true}
    ]);
    input["cursor"] = json!({"x": 1120, "y": 246});
    for partial in [true, false] {
        input["partial"] = json!(partial);
        let body = protocol::request(&input, RequestShape::from_args(&input));
        let obs: Value = serde_json::from_str(
            body["input"][0]["content"][0]["text"].as_str().unwrap(),
        ).unwrap();
        assert_eq!(obs["workspace"], input["workspace"]);
        assert_eq!(obs["displays"], input["displays"]);
        assert_eq!(obs["cursor"], input["cursor"]);
    }
}

#[test]
fn previews_filter_auxiliary_audio_metadata_and_only_omit_unused_replies() {
    let mut a = args();
    a["audiovisual"] = json!({"summary":"页面可见","frames":3,"samples":1000,"pcm":"secret"});
    a["cursor"] = json!({"x":4,"y":7,"extra":true});
    a["supersededSpeech"] = json!(["earlier instruction"]);
    a["partial"] = json!(true);
    a["localHint"] = json!("hint");
    a["image"] = json!("current");
    let request = protocol::request(&a, RequestShape::from_args(&a));
    assert_eq!(request["model"], "gpt-6.2-sol");
    assert!(request.get("reasoning").is_none());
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
        if cfg!(target_os = "macos") {
            vec![
                "click", "double", "right", "move", "drag", "scroll", "wheel", "dock", "type", "key",
                "wait", "recall",
            ]
        } else {
            vec![
                "click", "double", "right", "move", "drag", "scroll", "type", "key", "wait",
                "done", "ask", "blocked", "recall",
            ]
        }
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
    let mut expected = final_body["text"]["format"]["schema"].clone();
    if cfg!(target_os = "macos") {
        let variants = expected["properties"]["actions"]["items"]["anyOf"]
            .as_array_mut()
            .unwrap();
        assert_eq!(variants.len(), 15);
        variants.retain(|v| {
            !matches!(
                v["properties"]["op"]["enum"][0].as_str(),
                Some("ask" | "done" | "blocked")
            )
        });
    }
    assert_eq!(schema, &expected);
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
                #[cfg(not(target_os = "macos"))]
                assert_eq!(variant["required"], json!(["op", "text", "focus"]));
                #[cfg(target_os = "macos")]
                {
                    assert_eq!(
                        variant["required"],
                        json!(["op", "text", "focus", "policy", "origin", "style"])
                    );
                    assert_eq!(fields["origin"]["anyOf"][0]["maxItems"], 2);
                    assert_eq!(fields["origin"]["anyOf"][1]["type"], "null");
                    assert_eq!(fields["style"]["additionalProperties"], false);
                    assert_eq!(
                        fields["style"]["required"],
                        json!(["background", "foreground", "accent", "font", "size"])
                    );
                    assert_eq!(
                        fields["style"]["properties"]["font"]["enum"],
                        json!(["system", "rounded", "serif", "mono"])
                    );
                    assert_eq!(
                        fields["style"]["properties"]["size"]["enum"],
                        json!((14..=24).collect::<Vec<_>>())
                    );
                }
                assert_eq!(
                    fields["focus"]["anyOf"],
                    json!([
                        {"type":"array","minItems":4,"maxItems":4,"items":{"type":"integer"}},
                        {"type":"null"}
                    ])
                );
            }
            op => {
                assert!(fields.get("focus").is_none());
                assert!(fields.get("style").is_none() && fields.get("origin").is_none());
                if cfg!(target_os = "macos") && !matches!(op, "wait" | "recall") {
                    assert_eq!(fields["policy"]["enum"], json!(["hide", "keep"]));
                } else {
                    assert!(fields.get("policy").is_none());
                }
            }
        }
    }
}

fn streamed_reply(action: &Value) -> Value {
    let wire = json!({"actions":[action]}).to_string();
    let seen = StdMutex::new(Vec::new());
    let emit = |v| seen.lock().unwrap().push(v);
    let mut stream = Stream::new(shape(), &emit);
    for ch in wire.chars() {
        stream.push(&ch.to_string(), None).unwrap();
    }
    assert!(seen.lock().unwrap().is_empty());
    stream.finish(&wire).unwrap();
    let mut replies = seen.into_inner().unwrap();
    assert_eq!(replies.len(), 1);
    replies.pop().unwrap()
}

#[cfg(target_os = "macos")]
#[test]
fn bubble_hints_are_validated_without_losing_the_answer_or_executing_nested_input() {
    let mut action = json!({"op":"done","text":"今天\n晴朗","focus":[12,22,140,120],
        "policy":"replace","origin":[1439,899],"style":{"background":"#08090a",
        "foreground":"#FFFFFE","accent":"#42D8Fe","font":"rounded","size":18}});
    assert_eq!(streamed_reply(&action), action);
    for origin in [
        json!([-1, 0]),
        json!([1440, 0]),
        json!([0, 900]),
        json!([0, 1, 2]),
        json!([0.5, 1]),
        click(),
    ] {
        action["origin"] = origin;
        assert_eq!(streamed_reply(&action)["origin"], Value::Null);
    }
    action["origin"] = json!([0, 0]);
    action["style"] = json!({"background":"#fff","foreground":"#FFFFFF00","accent":"#2b2c2d",
        "font":"unavailable","size":25,"injected":click()});
    action["op"] = json!("ask");
    action["policy"] = json!("hide");
    let fallback = streamed_reply(&action);
    assert_eq!(fallback["origin"], action["origin"]);
    assert_eq!(fallback["policy"], "keep");
    assert_eq!(fallback["style"], json!({"accent":"#2b2c2d"}));
    assert_eq!(fallback["text"], action["text"]);
    action["policy"] = json!("keep");
    action["style"] = Value::Null;
    assert_eq!(streamed_reply(&action), action);
    assert!(!shape().validate(&mut json!({"op":"wait","policy":"hide"})));
    assert!(!shape().validate(&mut json!({"op":"key","key":"enter","origin":[10, 5]})));
    let mut key = json!({"op":"key","key":"enter","policy":"replace"});
    assert!(shape().validate(&mut key));
    assert_eq!(key["policy"], "keep");
}

#[test]
fn replies_wait_for_completion_and_survive_unusable_focus() {
    for op in ["done", "ask", "blocked"] {
        let mut action = json!({"op":op,"text":"第二段\n\n包含 ] 和 } 的回复"});
        assert_eq!(streamed_reply(&action), action);
        action["focus"] = json!([1300, 780, 140, 120]);
        assert_eq!(streamed_reply(&action), action);
        action["focus"] = Value::Null;
        assert_eq!(streamed_reply(&action), action);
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
        assert_eq!(streamed_reply(&action), plain);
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
    #[cfg(target_os = "macos")]
    check_strict_schema(&body["text"]["format"]["schema"]);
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

#[cfg(target_os = "macos")]
#[test]
fn wheel_accepts_only_in_frame_bounded_whole_notches() {
    for ticks in [-24, -1, 1, 24] {
        assert!(shape().validate(&mut json!({"op":"wheel","x":12,"y":9,"ticks":ticks})));
    }
    for ticks in [json!(0), json!(25), json!(-25), json!(0.5), json!("1")] {
        assert!(!shape().validate(&mut json!({"op":"wheel","x":12,"y":9,"ticks":ticks})));
    }
    assert!(!shape().validate(&mut json!({"op":"wheel","x":1440,"y":9,"ticks":1})));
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

#[tokio::test(start_paused = true)]
async fn idle_clock_counts_only_new_content_across_transport_changes() {
    let mut stream = Stream::new(shape(), &|_| panic!("unexpected action"));
    let idle = stream.idle_timeout(Duration::from_secs(60));
    tokio::pin!(idle);
    let mut sse = Sse::default();
    let thinking = json!({"type":"response.reasoning_summary_text.delta","sequence_number":3,"delta":"thinking"});
    for item in [thinking, delta("{"), delta("\"actions\":[")] {
        tokio::time::advance(Duration::from_secs(50)).await;
        assert!(futures_util::poll!(&mut idle).is_pending());
        sse.push(format!("data: {item}\n\n").as_bytes(), &mut stream)
            .unwrap();
    }
    // 150 seconds of generation is fine. A retry and event noise cannot
    // keep an unresponsive connection alive beyond the last real output.
    tokio::time::advance(Duration::from_secs(35)).await;
    stream.restart();
    sse.push(b": keepalive\n\n", &mut stream).unwrap();
    stream.push(" ", None).unwrap();
    stream.push("", None).unwrap();
    tokio::time::advance(Duration::from_secs(26)).await;
    assert!(futures_util::poll!(&mut idle).is_ready());
}

#[tokio::test(start_paused = true)]
async fn repeated_sequence_numbers_do_not_renew_the_idle_clock() {
    let mut stream = Stream::new(shape(), &|_| panic!("unexpected action"));
    let idle = stream.idle_timeout(Duration::from_secs(120));
    tokio::pin!(idle);
    for _ in 0..2 {
        stream.reasoning_delta(&json!("more"), Some(4));
        stream.push("{", Some(&json!(5))).unwrap();
        tokio::time::advance(Duration::from_secs(61)).await;
    }
    assert!(futures_util::poll!(&mut idle).is_ready());
}

#[tokio::test]
async fn silence_after_one_action_discards_socket_without_replay() {
    let (planner, mut server) = pair().await;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let lane = planner.clone();
    let task = tokio::spawn(async move { lane.plan(args(), move |v| tx.send(v).unwrap()).await });
    let _request = server.next().await.unwrap().unwrap();
    let event = delta(&format!("{{\"actions\":[{}", key()));
    server.send(Message::text(event.to_string())).await.unwrap();
    assert_eq!(rx.recv().await, Some(key()));
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(61)).await;
    let receipt = task.await.unwrap().unwrap();
    assert_eq!(receipt["incomplete"], true);
    assert!(receipt["reason"].as_str().unwrap().contains("60 秒"));
    assert!(!planner.has_idle_socket() && planner.http.get().is_none());
    assert!(rx.recv().await.is_none());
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
            json!({"provider":provider,"baseUrl":"https://fixture.invalid/v1","model":model,"effort":effort,"sendEffort":effort!="auto","apiKey":"test-key"}),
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
        assert!(body.get("service_tier").is_none());
        assert_eq!(p.public()["screenInput"], "image");
        assert!(
            !body.to_string().contains("test-key") && !p.public().to_string().contains("test-key")
        );
    }
    for (provider, model, effort) in [
        ("unknown", MODEL, "low"),
        ("openai", "sk-key", "high"),
        ("anthropic", "claude-opus-4-8", "bad\nlevel"),
        ("deepseek", "deepseek-flash", "bad value"),
    ] {
        assert!(
            Profile::parse(
                json!({"provider":provider,"baseUrl":"https://fixture.invalid/v1","model":model,"effort":effort,"sendEffort":effort!="auto","apiKey":"fake"})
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
        planner.profile.model,
        planner.profile.effort.as_deref().unwrap_or("omitted")
    );
    Ok(())
}

#[test]
fn profiles_preserve_explicit_choices_and_exclude_private_fields() {
    let mut raw = json!({
        "provider":"openai", "baseUrl":"https://models.example.org/team/v1/",
        "model":"lab/voice-demo:8b@fast+v2", "apiKey":"planner-secret",
        "volcKey":"speech-secret", "effort":"auto", "sendEffort":true, "screenInput":"ocr"
    });
    let p = Profile::parse(raw.clone()).unwrap();
    assert!(!p.official_responses());
    assert_eq!(p.volc_key.as_deref(), Some("speech-secret"));
    assert_eq!(
        p.endpoint.url.as_str(),
        "https://models.example.org/team/v1/responses"
    );
    let a = json!({"image":"private", "initial":"private", "screenText":[{"text":"toolbar"}],
        "visual":{"detail":{"jpeg":"private"}, "reference":{"jpeg":"private"}}});
    let body = protocol::configured_request(&a, RequestShape::from_args(&a), &p);
    #[cfg(target_os = "macos")]
    assert!(
        body["instructions"]
            .as_str()
            .unwrap()
            .contains("Set origin to null with OCR")
    );
    assert_eq!(body["reasoning"]["effort"], "auto");
    assert_eq!(body["model"], raw["model"]);
    assert!(body.to_string().contains("toolbar"));
    for private in [
        "models.example.org",
        "planner-secret",
        "speech-secret",
        "private",
    ] {
        assert!(!body.to_string().contains(private));
        assert!(!p.public().to_string().contains(private));
    }
    raw["effort"] = json!("high");
    raw["sendEffort"] = json!(false);
    raw["model"] = json!(MODEL);
    raw["screenInput"] = json!("image");
    let p = Profile::parse(raw.clone()).unwrap();
    assert!(!p.deep_reasoning());
    let body = protocol::configured_request(&a, shape(), &p);
    assert!(body.get("reasoning").is_none() && body.get("service_tier").is_none());
    assert_eq!(body["input"][0]["content"][2]["detail"], "high");
    raw["baseUrl"] = json!("https://api.openai.com/v1/responses/");
    assert!(Profile::parse(raw.clone()).unwrap().official_responses());
    for (k, v) in [("model", ""), ("screenInput", "any")] {
        let mut bad = raw.clone();
        bad[k] = json!(v);
        assert!(Profile::parse(bad).is_err());
    }
}

#[test]
fn local_endpoints_are_key_optional_and_invalid_credentials_never_fall_back() {
    let mut missing =
        json!({"provider":"openai","apiKey":"fake","model":"test","sendEffort":false});
    assert!(Profile::parse(missing.clone()).is_err());
    missing["baseUrl"] = Value::Null;
    assert!(Profile::parse(missing).is_err());
    for raw in [
        "http://127.0.0.1:8081/api",
        "http://[::1]:9292/v1",
        "http://localhost/v1",
    ] {
        let p = Profile::parse(json!({"provider":"chat","baseUrl":raw,"model":"test:1"})).unwrap();
        assert!(p.endpoint.local && p.key.is_empty() && p.effort.is_none());
    }
    for raw in [
        "",
        "http://127.0.0.1:0/v1",
        "nonsense",
        "http://localhost.example/v1",
        "http://127.0.0.1.example/v1",
        "https://name:password@models.example/v1",
        "https://@models.example",
        "https://models.example/v1?secret=abc",
        "https://models.example/v1#fragment",
        "https:///wrong",
        "file:///tmp/config",
        "https://models.example/v1/messages",
    ] {
        let p = Profile::parse(
            json!({"provider":"openai","baseUrl":raw,"apiKey":"fake","model":"test"}),
        );
        assert!(p.is_err(), "unexpected endpoint {raw}");
    }
    assert!(
        Profile::parse(json!({"provider":"chat","baseUrl":"https://example.com","model":"test"}))
            .is_err()
    );
}

async fn serve_once(listener: &TcpListener, reply: &str) -> (String, Value) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let (connection, _) = listener.accept().await.unwrap();
    let mut reader = BufReader::new(connection);
    let mut header = String::new();
    while !header.ends_with("\r\n\r\n") {
        assert!(reader.read_line(&mut header).await.unwrap() > 0);
    }
    let len = header
        .lines()
        .find_map(|s| {
            let (k, v) = s.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().unwrap())
        })
        .unwrap();
    let mut bytes = vec![0; len];
    reader.read_exact(&mut bytes).await.unwrap();
    reader.get_mut().write_all(reply.as_bytes()).await.unwrap();
    (header, serde_json::from_slice(&bytes).unwrap())
}

// Non-fine-tuned Responses models require an object root and closed, fully
// required objects in every branch, including the nested bubble styles.
#[cfg(target_os = "macos")]
fn check_strict_schema(schema: &Value) {
    assert_eq!(schema["type"], "object");
    assert!(schema.get("anyOf").is_none());
    assert!(schema.to_string().len() < 120_000);
    let (mut properties, mut enums) = (0, 0);
    let mut nodes = vec![(schema, 1)];
    while let Some((node, depth)) = nodes.pop() {
        assert!(depth <= 10);
        if let Some(props) = node["properties"].as_object() {
            assert_eq!(node["additionalProperties"], false);
            assert_eq!(node["required"], json!(props.keys().collect::<Vec<_>>()));
            properties += props.len();
            nodes.extend(props.values().map(|v| (v, depth + 1)));
        }
        if let Some(items) = node.get("items") {
            nodes.push((items, depth + 1));
        }
        if let Some(options) = node["anyOf"].as_array() {
            nodes.extend(options.iter().map(|v| (v, depth + 1)));
        }
        if let Some(values) = node["enum"].as_array() {
            assert!(values.len() <= 250 || node["enum"].to_string().len() <= 15_000);
            enums += values.len();
        }
    }
    assert!(properties <= 5_000 && enums <= 1_000);
}

// Exercise real HTTP, SSE, schema validation and the computer actor. The
// desktop boundary only supplies a synthetic JPEG and never accepts input.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn mac_bubbles_from_loopback_responses() {
    use crate::{Bridge, archive::Log, computer::Computer};
    use base64::{Engine, engine::general_purpose::STANDARD};
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let profile =
        Profile::parse(json!({"provider":"openai","baseUrl":base,"model":MODEL})).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let log = Log::new(
        tmp.path().into(),
        vec![],
        tokio::sync::mpsc::unbounded_channel().0,
    )
    .unwrap();
    let mut data = Vec::new();
    jpeg_encoder::Encoder::new(&mut data, 80)
        .encode(
            &[34, 36, 42].repeat(1440 * 900),
            1440,
            900,
            jpeg_encoder::ColorType::Rgb,
        )
        .unwrap();
    let frame = json!({"token":"desktop","displayID":1,"pid":14,"app":"Demo","width":1440,
        "height":900,"jpeg":STANDARD.encode(data)});
    let bridge = Bridge::mock(move |request| {
        assert_eq!(request["op"], "computerFrame");
        frame.clone()
    });
    let mut computer = Computer::idle(bridge, log);
    computer.configure(profile);
    let light = json!({"background":"#FFFFFF","foreground":"#000000","accent":"#000000","font":"system","size":18});
    let dark = json!({"background":"#000000","foreground":"#FFFFFF","accent":"#45D8FF","font":"rounded","size":18});
    let cases = [
        (
            "今天天气怎么样",
            "城东区 · 今天\n晴朗 · 1～5°C\n降水概率 10% · 湿度 44% · 风速 3 米/秒",
            "replace",
            json!([840, 320]),
            &light,
        ),
        ("谢谢", "不客气。", "keep", json!([840, 500]), &light),
        ("把报告收起来", "已收起。", "hide", Value::Null, &light),
        (
            "总结一下公告",
            "今日简报\n• 图书馆周末延长开放时间\n• 新展览周六开放预约\n• 滨河步道恢复通行",
            "replace",
            json!([215, 480]),
            &dark,
        ),
    ];
    for (n, (goal, text, policy, origin, style)) in cases.into_iter().enumerate() {
        let focus = (n == 0).then_some([220, 300, 500, 266]);
        let wire = json!({"actions":[{"op":"done","text":text,"focus":focus,"policy":policy,
            "origin":origin,"style":style}]})
        .to_string();
        let (start, end) = wire.split_at(wire.find("\"style\"").unwrap());
        let completed = json!({"type":"response.completed","response":response(&wire)});
        let sse = format!(
            "data: {}\n\ndata: {}\n\ndata: {completed}\n\ndata: [DONE]\n\n",
            delta(start),
            delta(end)
        );
        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
            sse.len()
        );
        let turn = n as u64 + 1;
        computer.begin(turn);
        computer.transcript(&json!({"event":"final","text":goal}), None);
        let ((header, body), reply) = timeout(Duration::from_secs(5), async {
            tokio::join!(serve_once(&listener, &http), async {
                loop {
                    if let Some(answer) = computer.step().await {
                        break answer;
                    }
                }
            })
        })
        .await
        .unwrap();
        assert!(header.starts_with("POST /v1/responses HTTP/"));
        assert!(!header.to_ascii_lowercase().contains("authorization:"));
        assert_eq!(body["stream"], true);
        assert_eq!(body["text"]["format"]["strict"], true);
        check_strict_schema(&body["text"]["format"]["schema"]);
        let content = &body["input"][0]["content"];
        let observation: Value =
            serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(observation["goal"], goal);
        assert_eq!(observation["width"], 1440);
        assert_eq!(observation["height"], 900);
        assert_eq!(content[1]["type"], "input_image");
        assert_eq!(reply.text, text);
        assert_eq!(
            reply.layout,
            json!({"token":"desktop","displayID":1,"width":1440,"height":900,
            "focus":focus,"policy":policy,"origin":origin,"style":style})
        );
        // --nocapture provides a replayable status stream for the Swift preview.
        let status = json!({"op":"status","phase":"result","listening":true,"recording":false,
            "caption":"","turns":turn,"text":reply.text,"layout":reply.layout});
        println!("TERRA_REPLY {status}");
    }
}

#[tokio::test]
async fn custom_streams_contact_only_the_selected_endpoint_with_the_selected_effort() {
    for (provider, suffix, level, send, key) in [
        ("openai", "responses", "auto", true, "fake"),
        ("chat", "chat/completions", "none", true, "fake"),
        ("chat", "chat/completions", "", false, ""),
        ("anthropic", "messages", "turbo-2", true, "fake"),
        ("deepseek", "chat/completions", "new.high", true, "fake"),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut base = format!("http://{}/gateway/v1", listener.local_addr().unwrap());
        if provider == "chat" {
            base.push_str("/chat/completions/");
        }
        let profile = Profile::parse(json!({
            "provider":provider,"baseUrl":base,"model":"alias:2","apiKey":key,
            "effort":level,"sendEffort":send,"screenInput":"image","volcKey":"speech-secret"
        }))
        .unwrap();
        assert!(!profile.official_responses());
        let planner = Planner::configured(Arc::new(profile));
        planner.warm().await;
        let text = json!({"actions":[{"op":"done","text":"ok","focus":null}]}).to_string();
        let mut data = String::new();
        let events = match provider {
            "openai" => vec![
                delta(&text),
                json!({"type":"response.completed","response":response(&text)}),
            ],
            "anthropic" => vec![
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":text}}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
                json!({"type":"message_stop"}),
            ],
            _ => vec![
                json!({"choices":[{"index":0,"delta":{"content":text},"finish_reason":"stop"}]}),
            ],
        };
        for event in events {
            data.push_str(&format!("data: {event}\n\n"));
        }
        data.push_str("data: [DONE]\n\n");
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
            data.len(),
            data
        );
        let mut a = args();
        a["image"] = json!("img");
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let request = planner.plan(a, move |piece| tx.send(piece).unwrap());
        let ((header, body), result) = timeout(Duration::from_secs(5), async {
            tokio::join!(serve_once(&listener, &reply), request)
        })
        .await
        .unwrap();
        assert_eq!(result.unwrap()["incomplete"], false);
        assert_eq!(rx.recv().await.unwrap()["text"], "ok");
        assert!(rx.recv().await.is_none());
        assert!(header.starts_with(&format!("POST /gateway/v1/{suffix} HTTP/")));
        assert!(!header.contains("speech-secret"));
        let header = header.to_ascii_lowercase();
        if key.is_empty() {
            assert!(!header.contains("authorization:") && !header.contains("x-api-key:"));
        } else if provider == "anthropic" {
            assert!(header.contains("x-api-key: fake"));
        } else {
            assert!(header.contains("authorization: bearer fake"));
        }
        assert_eq!(body["model"], "alias:2");
        let effort = match provider {
            "openai" => &body["reasoning"]["effort"],
            "anthropic" => &body["output_config"]["effort"],
            _ => &body["reasoning_effort"],
        };
        assert_eq!(effort.as_str(), send.then_some(level));
        if provider == "chat" {
            assert!(body.get("thinking").is_none());
            assert!(
                body["messages"][1]["content"][1]["image_url"]
                    .get("detail")
                    .is_none()
            );
        }
        assert!(!body.to_string().contains("speech-secret"));
    }
}

#[tokio::test]
async fn redirects_never_resend_secrets_or_report_private_urls() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/private", listener.local_addr().unwrap());
    let p = Profile::parse(
        json!({"provider":"chat","baseUrl":endpoint,"model":"lab","apiKey":"fixture"}),
    )
    .unwrap();
    let planner = Planner::configured(Arc::new(p));
    let response = format!(
        "HTTP/1.1 307 Temporary Redirect\r\nLocation: {endpoint}/other\r\nContent-Length: 0\r\n\r\n"
    );
    let (_, result) = timeout(Duration::from_secs(5), async {
        tokio::join!(
            serve_once(&listener, &response),
            planner.plan(args(), |_| panic!("unexpected action"))
        )
    })
    .await
    .unwrap();
    let error = result.unwrap_err().to_string();
    assert!(error.contains("307") && !error.contains("private") && !error.contains("fixture"));
    assert!(
        timeout(Duration::from_millis(40), listener.accept())
            .await
            .is_err()
    );
}

#[test]
fn first_text_timing_skips_empty_chunks_and_uncommitted_retries() {
    let mut stream = Stream::new(shape(), &|_| {});
    stream.push("", None).unwrap();
    assert!(stream.first_text_ms.is_none());
    stream.push("{", None).unwrap();
    let first = stream.first_text_ms.unwrap();
    stream.push("\"actions\":[", None).unwrap();
    assert_eq!(stream.first_text_ms, Some(first));
    stream.restart();
    assert!(stream.first_text_ms.is_none());
    stream.push("{", None).unwrap();
    assert!(stream.first_text_ms.unwrap() >= first);
}

#[test]
fn tokrouter_header_is_scoped_to_the_exact_gateway_and_model_namespace() {
    let client = reqwest::Client::new();
    let model = "tokrouter.gpt-6.2-sol-m17";
    let base = "https://aigc.sankuai.com/v1";
    for (url, id, routed) in [
        (base, model, true),
        (
            "https://AIGC.SANKUAI.COM:443/v1/responses/",
            "tokrouter.another",
            true,
        ),
        (base, "tokrouter.", false),
        (base, "other.tokrouter.gpt-6.2-sol-m17", false),
        (base, "gpt-6.2-sol", false),
        ("https://api.openai.com/v1", model, false),
        ("https://aigc.sankuai.com.invalid/v1", model, false),
        ("https://aigc.sankuai.com:8443/v1", model, false),
        ("https://aigc.sankuai.com/custom/v1", model, false),
        ("http://127.0.0.1:1234/v1", model, false),
    ] {
        let p = Profile::parse(json!({
            "provider":"openai","baseUrl":url,"model":id,"apiKey":"fixture-token"
        }))
        .unwrap();
        let req = transport::responses_request(&client, &p, json!({"model":id,"input":"你好"}))
            .build()
            .unwrap();
        assert_eq!(
            req.headers()
                .get("x-context-provider")
                .map(|v| v.to_str().unwrap()),
            routed.then_some("tokrouter"),
            "{url} {id}"
        );
        if routed {
            assert!(!p.official_responses());
            assert_eq!(req.url().as_str(), "https://aigc.sankuai.com/v1/responses");
            assert_eq!(req.headers()["authorization"], "Bearer fixture-token");
            assert_eq!(req.headers()["content-type"], "application/json");
            let body: Value =
                serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            assert_eq!(body, json!({"model":id,"input":"你好","stream":true}));
        }
    }
}

#[tokio::test]
async fn tokrouter_stream_keeps_planner_images_and_structured_actions() {
    let p = Profile::parse(json!({
        "provider":"openai", "baseUrl":"https://aigc.sankuai.com/v1/responses",
        "model":"tokrouter.gpt-6.2-sol-m17", "apiKey":"fixture-only", "volcKey":"speech-only",
        "screenInput":"image"
    }))
    .unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut a = args();
    a["image"] = json!("fixtureJPEG");
    let shape = RequestShape::from_args(&a);
    let body = protocol::configured_request(&a, shape, &p);
    let mut req = transport::responses_request(&client, &p, body)
        .build()
        .unwrap();
    // Substitute only the destination of the already built HTTPS request.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = format!(
        "http://{}{}",
        listener.local_addr().unwrap(),
        req.url().path()
    );
    *req.url_mut() = local.parse().unwrap();
    let text = r#"{"actions":[{"op":"done","text":"你好","focus":null}]}"#;
    let data = format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        delta(text),
        json!({"type":"response.completed","response":response(text)})
    );
    let reply = format!(
        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{}",
        data.len(),
        data
    );
    let ((headers, body), result) = timeout(Duration::from_secs(5), async {
        tokio::join!(serve_once(&listener, &reply), client.execute(req))
    })
    .await
    .unwrap();
    assert!(headers.starts_with("POST /v1/responses HTTP/"));
    let headers = headers.to_ascii_lowercase();
    assert!(headers.contains("authorization: bearer fixture-only"));
    assert!(headers.contains("x-context-provider: tokrouter"));
    assert!(!headers.contains("speech-only"));
    assert_eq!(body["model"], p.model);
    assert_eq!(body["stream"], true);
    assert_eq!(body["text"]["format"]["type"], "json_schema");
    assert!(body.get("reasoning").is_none());
    assert!(body["input"].to_string().contains("fixtureJPEG"));
    let events = StdMutex::new(Vec::new());
    let emit = |v| events.lock().unwrap().push(v);
    let mut stream = Stream::new(shape, &emit);
    let bytes = result.unwrap().bytes().await.unwrap();
    let done = Sse::default().push(&bytes, &mut stream).unwrap().unwrap();
    completed(Ok(done), &mut stream).unwrap();
    assert_eq!(events.lock().unwrap().last().unwrap()["text"], "你好");
}
