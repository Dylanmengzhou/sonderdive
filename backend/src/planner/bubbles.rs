//! macOS-only presentation hints. They can place a reply, never an input event.
use super::protocol::object;
use serde_json::{Map, Value, json};

const FONTS: [&str; 4] = ["system", "rounded", "serif", "mono"];
const SIZES: std::ops::RangeInclusive<u64> = 14..=24;

fn policies(op: &str) -> &'static [&'static str] {
    match op {
        "wait" | "recall" => &[],
        "done" => &["replace", "keep", "hide"],
        "ask" | "blocked" => &["replace", "keep"],
        _ => &["hide", "keep"],
    }
}

pub(super) fn properties(op: &str, props: &mut Map<String, Value>) {
    let choices = policies(op);
    if choices.is_empty() {
        return;
    }
    props.insert("policy".into(), json!({"type":"string","enum":choices}));
    if matches!(op, "done" | "ask" | "blocked") {
        props.insert(
            "origin".into(),
            json!({"anyOf":[
                {"type":"array","minItems":2,"maxItems":2,"items":{"type":"integer"}},
                {"type":"null"}
            ]}),
        );
        let mut style = Map::new();
        for key in ["background", "foreground", "accent"] {
            style.insert(
                key.into(),
                json!({"type":"string","description":"Opaque #RRGGBB"}),
            );
        }
        style.insert("font".into(), json!({"type":"string","enum":FONTS}));
        style.insert(
            "size".into(),
            json!({"type":"integer","enum":SIZES.collect::<Vec<_>>()}),
        );
        props.insert("style".into(), object(style));
    }
}

fn valid_style(key: &str, value: &Value) -> bool {
    match key {
        "background" | "foreground" | "accent" => value.as_str().is_some_and(|s| {
            s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
        }),
        "font" => value.as_str().is_some_and(|s| FONTS.contains(&s)),
        "size" => value.as_u64().is_some_and(|n| SIZES.contains(&n)),
        _ => false,
    }
}

// Legacy compatible endpoints may omit hints or format one incorrectly.
// Count only recognized fields so the strict action validator still rejects
// extra keys. Keep the text even if all formatting must fall back locally.
pub(super) fn normalize(op: &str, action: &mut Value, width: u64, height: u64) -> usize {
    let choices = policies(op);
    if choices.is_empty() {
        return 0;
    }
    let mut count = 0;
    if let Some(policy) = action.get_mut("policy") {
        count += 1;
        if !policy.as_str().is_some_and(|s| choices.contains(&s)) {
            // An invalid hint must never dismiss an existing report.
            *policy = json!("keep");
        }
    }
    if !matches!(op, "done" | "ask" | "blocked") {
        return count;
    }
    if let Some(origin) = action.get_mut("origin") {
        count += 1;
        if !matches!(origin.as_array().map(Vec::as_slice), Some([x, y])
            if x.as_u64().is_some_and(|n| n < width)
                && y.as_u64().is_some_and(|n| n < height))
        {
            *origin = Value::Null;
        }
    }
    if let Some(style) = action.get_mut("style") {
        count += 1;
        if let Some(fields) = style.as_object_mut() {
            fields.retain(|key, value| valid_style(key, value));
        } else {
            *style = Value::Null;
        }
    }
    count
}

pub(super) fn instruct(guide: &mut String, partial: bool, ocr: bool) {
    guide.push_str(
        "\nThe reply overlay is managed separately and may be absent from the image. Never click it. \
         A keyboard or pointer action starts a new task. Set its policy to hide unless the user asks \
         to keep the report visible during the task, in which case use keep throughout. \
         Do not send input for small talk, acknowledgments or requests to dismiss the report.",
    );
    if partial {
        guide.push_str(" Use wait for conversation or an uncertain task while speech is partial.");
        return;
    }
    guide.push_str(
        "\nOn done/ask/blocked choose policy from the user's intent. Use keep for casual conversation, \
         thanks, acknowledgments or no new task. Leave the report in place and answer briefly. \
         Use replace for a substantive new question, an updated report or a new result, unless \
         the user asked to keep the previous report. \
         Use done with hide only for an explicit request to dismiss the report or show no reply. \
         Include a short nonempty text for the conversation even then. \
         Write plain text without Markdown or blank lines. Use short lines separated by newlines, \
         one fact per line. \
         For multiple lines make the first a compact title. Preserve every requested detail. \
         Choose style.background, foreground and accent as high-contrast opaque #RRGGBB colors. \
         Accent is only for a multiline title. Single lines use foreground. \
         Choose the clearest font and size in points for this content (usually 18).",
    );
    if ocr {
        guide.push_str(" Set origin to null with OCR. The Mac will find free space locally.");
    } else {
        guide.push_str(
            " Set origin to [x,y] in current full-screen pixels for the top left of the reply group. \
             Pick free space near the user's visual focus, easy to notice, leaving room right and below \
             for all lines. Avoid covering content, controls, cursor or focus. Prefer a visible empty \
             margin over remote corners. Use null only when uncertain. Choose a background that stands \
             out against that area, e.g. white bubbles on dark pages or black on light pages.",
        );
    }
}
