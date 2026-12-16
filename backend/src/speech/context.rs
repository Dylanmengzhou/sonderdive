//! Only actual, non-sensitive user speech and observed application names may
//! influence recognition. The full history stays local.
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;
use unicode_segmentation::UnicodeSegmentation;

fn key(s: &str) -> String {
    s.trim().nfkc().collect::<String>().to_lowercase()
}
fn plain(s: &str, limit: usize) -> Option<String> {
    if s.encode_utf16().count() > limit {
        return None;
    }
    let text = s.trim().nfc().collect::<String>();
    if text.is_empty() {
        return None;
    }
    let (mut digits, mut run) = (0, 0);
    let mut compact = String::new();
    for c in key(&text).chars() {
        if c.is_control()
            || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            || "@/:\\=<>{}[]|\x60_".contains(c)
        {
            return None;
        }
        if c.is_ascii_digit() {
            digits += 1;
        }
        run = if c.is_ascii_alphanumeric() {
            run + 1
        } else {
            0
        };
        if digits >= 6 || run >= 24 {
            return None;
        }
        if !c.is_whitespace() && !matches!(c, '-' | '\u{200b}') {
            compact.push(c);
        }
    }
    let labels = [
        "密码",
        "口令",
        "验证码",
        "密钥",
        "私钥",
        "令牌",
        "凭证",
        "助记词",
        "身份证",
        "银行卡",
        "信用卡",
        "手机号",
        "电话号码",
        "邮箱",
        "家庭住址",
        "收货地址",
        "password",
        "passcode",
        "passphrase",
        "secret",
        "apikey",
        "privatekey",
        "token",
        "bearer",
        "otp",
    ];
    (!labels.iter().any(|l| compact.contains(l))).then_some(text)
}

fn app_name(raw: &str) -> Option<String> {
    plain(raw, 64).filter(|s| s.len() <= 56)
}

fn terms(text: &str) -> BTreeSet<String> {
    // Adjacent Han characters form bigrams even across word boundaries.
    let mut out = BTreeSet::new();
    let mut previous = None;
    for word in text.split_word_bounds() {
        if !word.chars().any(char::is_alphanumeric) {
            previous = None;
            continue;
        }
        if word.chars().nth(1).is_some() {
            out.insert(word.to_owned());
        }
        for ch in word.chars() {
            if let Some(p) = previous {
                out.insert(format!("{p}{ch}"));
            }
            previous = Some(ch);
        }
    }
    out
}

struct Row {
    text: String,
    terms: BTreeSet<String>,
    matching: bool,
    score: f64,
}

fn private(v: &Value) -> bool {
    v["private"] == true || v["sensitive"] == true
}

pub(super) fn select(lines: &[Value], app: Option<&str>) -> (Value, Value) {
    let mut words = vec![];
    let mut seen_names = HashSet::new();
    let mut word_bytes = 2;
    let mut hotword = |name: String| {
        if !seen_names.insert(key(&name)) {
            return;
        }
        let entry = json!({"word":name});
        let size = entry.to_string().len() + usize::from(!words.is_empty());
        if word_bytes + size <= 100 {
            words.push(entry);
            word_bytes += size;
        }
    };
    let active = app.and_then(app_name);
    if let Some(name) = &active {
        hotword(name.clone());
    }
    let active = active.as_deref().map(key);
    let mut rows = vec![];
    let mut seen = HashSet::new();
    for line in lines.iter().rev() {
        if line["role"] != "user"
            || line["kind"] == "review"
            || private(line)
            || line["review"] == true
            || !line["reviewId"].is_null()
        {
            continue;
        }
        let activity = line["activity"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if activity
            .iter()
            .any(|a| private(a) || a["op"] == "type" || a["key"] == "cmd+v")
        {
            continue;
        }
        let Some(text) = line["text"].as_str().and_then(|s| plain(s, 2048)) else {
            continue;
        };
        let mut matching = false;
        for a in activity.iter().rev() {
            if !matches!(
                a["kind"].as_str(),
                Some("observed" | "foreground" | "dispatched")
            ) {
                continue;
            }
            if let Some(name) = a["app"].as_str().and_then(app_name) {
                matching |= active.as_ref().is_some_and(|k| *k == key(&name));
                hotword(name);
            }
        }
        let normalized = key(&text);
        if seen.insert(normalized.clone()) {
            rows.push(Row {
                text,
                terms: terms(&normalized),
                matching,
                score: 0.,
            });
        }
    }

    // Prefer rare terms shared with recent turns. Preserve recency on ties.
    let mut query = HashMap::new();
    for (rank, row) in rows.iter().take(3).enumerate() {
        for term in &row.terms {
            query.entry(term.clone()).or_insert((rank, 0usize));
        }
    }
    if let Some(active) = &active {
        for t in terms(active) {
            query.insert(t, (0, 0));
        }
    }
    for row in &rows {
        for term in &row.terms {
            if let Some((_, count)) = query.get_mut(term) {
                *count += 1;
            }
        }
    }
    let n = rows.len();
    for row in &mut rows {
        let sum = row
            .terms
            .iter()
            .filter_map(|term| query.get(term))
            .map(|(rank, count)| (((n + 1) as f64) / (*count as f64)).ln() / (rank + 1) as f64)
            .sum::<f64>();
        row.score =
            sum / ((1 + row.terms.len()) as f64).sqrt() + if row.matching { 3. } else { 0. };
    }
    let mut earlier = (4..n).collect::<Vec<_>>();
    earlier.sort_by(|&a, &b| rows[b].score.total_cmp(&rows[a].score));
    let candidates = (0..n.min(4))
        .map(|i| (i, 96))
        .chain(earlier.iter().take(2).map(|&i| (i, 128)))
        .chain(rows.iter().rposition(|r| r.matching).map(|i| (i, 96)))
        .chain(earlier.iter().map(|&i| (i, 96)));
    let mut selected = Vec::new();
    let mut context_bytes = 2usize;
    for (i, budget) in candidates {
        if selected.len() == 20 {
            break;
        }
        if selected.iter().any(|(idx, _)| *idx == i) {
            continue;
        }
        let comma = usize::from(!selected.is_empty());
        let room = 800usize.saturating_sub(context_bytes + 11 + comma);
        let text = &rows[i].text;
        if room < 16 && text.len() > room {
            continue;
        }
        let mut end = 0;
        for grapheme in text.graphemes(true) {
            if end + grapheme.len() > room.min(budget) {
                break;
            }
            end += grapheme.len();
        }
        let excerpt = text[..end].trim_end();
        if excerpt.is_empty() {
            continue;
        }
        let entry = json!({"text":excerpt});
        let size = entry.to_string().len() + comma;
        if context_bytes + size <= 800 {
            selected.push((i, entry));
            context_bytes += size;
        }
    }
    selected.sort_by_key(|(i, _)| *i);
    let stats = json!({"lines":lines.len(),"eligible":n,"retrieved":selected.iter().filter(|(i,_)|*i>=4).count(),
        "contexts":selected.len(),"hotwords":words.len(),"contextBytes":context_bytes,"hotwordBytes":word_bytes});
    let mut corpus = json!({});
    if !selected.is_empty() {
        corpus["context_type"] = json!("dialog_ctx");
        corpus["context_data"] =
            Value::Array(selected.into_iter().map(|(_, entry)| entry).collect());
    }
    if !words.is_empty() {
        corpus["hotwords"] = Value::Array(words);
    }
    (corpus, stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_context_is_excluded() {
        let mut lines = vec![
            json!({"role":"assistant","text":"unverified"}),
            json!({"role":"user","text":"typing","activity":[{"op":"type"}]}),
            json!({"role":"user","text":"paste","activity":[{"key":"cmd+v"}]}),
            json!({"role":"user","text":"rejected","reviewId":0}),
            json!({"role":"user","text":"私人","private":true}),
        ];
        for s in [
            "ＡＰＩ ＫＥＹ demo",
            "a＠b.com",
            "123 456",
            "密码测试",
            "测试\u{202e}文字",
            "/tmp/private",
        ] {
            lines.push(json!({"role":"user","text":s}));
        }
        assert_eq!(select(&lines, None).0, json!({}));
        lines.push(json!({"role":"user","text":"下一页","activity":[{"kind":"observed","app":"文稿","text":"irrelevant"}]}));
        assert_eq!(
            select(&lines, Some("文稿")).0,
            json!({"context_type":"dialog_ctx","context_data":[{"text":"下一页"}],"hotwords":[{"word":"文稿"}]})
        );
    }
    #[test]
    fn rare_names_survive_long_history_with_byte_budgets() {
        let line = |s: String| json!({"role":"user","text":s});
        let mut lines = (0..3200)
            .map(|i| line(format!("检查第{i}段")))
            .collect::<Vec<_>>();
        lines[11] = line("松风译本的插画师叫洛青".into());
        lines.push(line("松风译本的封面".into()));
        let (c, stats) = select(&lines, Some("文稿"));
        assert!(c["context_data"].to_string().contains("洛青"));
        assert_eq!(stats["eligible"], 3201);
        assert_eq!(stats["contextBytes"], c["context_data"].to_string().len());
        assert!(c["context_data"].to_string().len() <= 800);
        assert!(c["hotwords"].to_string().len() <= 100);
        assert!(c["context_data"].as_array().unwrap().len() <= 20);
    }
}
