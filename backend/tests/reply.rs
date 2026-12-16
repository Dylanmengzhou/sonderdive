//! Opt-in model check. Only generated shapes and questions leave this process.
//! There is no native bridge, so the planner cannot operate the real desktop.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use terra_backend::planner;

#[tokio::test]
#[ignore = "calls Sol on a synthetic display using the configured API key"]
async fn localized_and_general_answers() -> anyhow::Result<()> {
    let brain = planner::Planner::new(planner::read_key()?);
    let (width, height) = (960_u16, 640_u16);
    let mut rgb = vec![];
    for y in 0..height {
        for x in 0..width {
            let in_circle = (i32::from(x) - 760).pow(2) + (i32::from(y) - 415).pow(2) < 90 * 90;
            rgb.extend_from_slice(if in_circle {
                &[30, 110, 215]
            } else if (90..338).contains(&x) && (140..310).contains(&y) {
                &[236, 130, 35]
            } else {
                &[236, 240, 239]
            });
        }
    }
    let mut bytes = vec![];
    jpeg_encoder::Encoder::new(&mut bytes, 95).encode(
        &rgb,
        width,
        height,
        jpeg_encoder::ColorType::Rgb,
    )?;
    let image = STANDARD.encode(bytes);
    for (question, expected) in [
        ("画面里的圆是什么颜色的？", Some((760., 415.))),
        ("画面里橙色的是个什么形状？", Some((214., 225.))),
        ("用两句话解释一下什么是互补色。", None),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        brain
            .plan(
                json!({"goal":question,"image":image,"width":width,"height":height,
          "app":"Test","history":[],"context":[],"partial":false}),
                move |piece| {
                    let _ = tx.send(piece);
                },
            )
            .await?;
        let answer = rx.try_recv()?;
        println!("{question} {answer}");
        assert_eq!(answer["op"], "done");
        assert!(
            answer["text"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        );
        match expected {
            Some((cx, cy)) => {
                let [x, y, w, h] = serde_json::from_value::<[f64; 4]>(answer["focus"].clone())?;
                assert!(x <= cx && cx <= x + w && y <= cy && cy <= y + h);
                assert!(w * h < f64::from(width) * f64::from(height) * 0.4);
            }
            None => assert_eq!(answer["focus"], Value::Null),
        }
    }
    Ok(())
}
