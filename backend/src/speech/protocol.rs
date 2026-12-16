//! Doubao Speech streaming protocol. No provider text or transport errors
//! escape except validated transcripts and numeric service codes.
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde_json::{Value, json};
use std::io::{Read, Write};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    handshake::client::Request,
    http::{HeaderValue, Uri},
};
use uuid::Uuid;

pub(super) const LIMIT: usize = 512 * 1024;
const URL: &str = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";

pub(super) fn key(config: &Value) -> Option<String> {
    let speech = &config["speech"];
    let endpoint = speech["model"]["endpoint"].as_str()?.parse::<Uri>().ok()?;
    if endpoint.scheme_str() != Some("https")
        || !matches!(
            endpoint.authority()?.as_str().to_ascii_lowercase().as_str(),
            "openspeech.bytedance.com" | "openspeech.bytedance.com:443"
        )
    {
        return None;
    }
    let key = speech["apiKey"].as_str()?.trim();
    (!key.is_empty()).then(|| key.to_string())
}

pub(super) fn request(key: &str) -> Option<Request> {
    let mut req = URL.into_client_request().ok()?;
    let headers = req.headers_mut();
    let mut auth = HeaderValue::from_str(key).ok()?;
    auth.set_sensitive(true);
    headers.insert("X-Api-Key", auth);
    headers.insert(
        "X-Api-Resource-Id",
        HeaderValue::from_static("volc.seedasr.sauc.duration"),
    );
    let id = HeaderValue::from_str(&Uuid::new_v4().to_string()).ok()?;
    headers.insert("X-Api-Connect-Id", id.clone());
    headers.insert("X-Api-Request-Id", id);
    headers.insert("X-Api-Sequence", HeaderValue::from_static("-1"));
    Some(req)
}

// Only pass the filtered, byte-limited output of context::select as corpus.
pub(super) fn config(corpus: Value) -> std::io::Result<Vec<u8>> {
    let mut value = json!({
        "user":{"uid":Uuid::new_v4().to_string()},
        "audio":{"format":"pcm","codec":"raw","rate":16000,"bits":16,"channel":1},
        "request":{"model_name":"bigmodel","enable_nonstream":true,"enable_punc":false,
           "enable_itn":true,"enable_ddc":false,"show_utterances":true,"result_type":"full"}
    });
    if corpus.as_object().is_some_and(|m| !m.is_empty()) {
        value["request"]["corpus"] = json!({"context":corpus.to_string()});
    }
    encode(0x10, value.to_string().as_bytes())
}

pub(super) fn audio(pcm: &[u8], last: bool) -> std::io::Result<Vec<u8>> {
    encode(if last { 0x22 } else { 0x20 }, pcm)
}
fn encode(kind: u8, data: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut gz = GzEncoder::new(
        vec![
            0x11,
            kind,
            if kind == 0x10 { 0x11 } else { 1 },
            0,
            0,
            0,
            0,
            0,
        ],
        Compression::fast(),
    );
    gz.write_all(data)?;
    let mut buf = gz.finish()?;
    let len = (buf.len() - 8) as u32;
    buf[4..8].copy_from_slice(&len.to_be_bytes());
    Ok(buf)
}

pub(super) fn decode(data: &[u8], key: &str) -> Result<(String, bool), String> {
    let invalid = "invalid_response";
    if !(8..=LIMIT).contains(&data.len()) || data[0] >> 4 != 1 {
        return Err(invalid.into());
    }
    let uint = |offset: usize| -> Result<u32, &str> {
        Ok(u32::from_be_bytes(
            data.get(offset..offset + 4)
                .ok_or(invalid)?
                .try_into()
                .map_err(|_| invalid)?,
        ))
    };
    let mut header = usize::from(data[0] & 15) * 4;
    if header < 4 {
        return Err(invalid.into());
    }
    if data[1] >> 4 == 15 {
        return Err(format!("service_{}", uint(header)?));
    }
    if !(0x90..=0x93).contains(&data[1]) || !matches!(data[2], 0x10 | 0x11) {
        return Err(invalid.into());
    }
    if data[1] & 1 != 0 {
        header += 4;
    }
    if uint(header)? as usize != data.len() - header - 4 {
        return Err(invalid.into());
    }
    let raw = &data[header + 4..];
    let mut decoded = vec![];
    let body = if data[2] == 0x11 {
        GzDecoder::new(raw)
            .take((LIMIT + 1) as u64)
            .read_to_end(&mut decoded)
            .map_err(|_| invalid)?;
        if decoded.len() > LIMIT {
            return Err(invalid.into());
        }
        decoded.as_slice()
    } else {
        raw
    };
    let v: Value = serde_json::from_slice(body).map_err(|_| invalid)?;
    if !v.is_object() {
        return Err(invalid.into());
    }
    if let Some(code) = v.get("code") {
        let code = code
            .as_i64()
            .filter(|c| c.unsigned_abs() < 1 << 53)
            .ok_or(invalid)?;
        if !matches!(code, 0 | 1000 | 20_000_000) {
            return Err(format!("service_{code}"));
        }
    }
    let result = &v["result"];
    let item = if result.is_array() {
        &result[0]
    } else {
        result
    };
    let text = match &item["text"] {
        Value::String(text) => text.trim(),
        Value::Null => "",
        _ => return Err(invalid.into()),
    };
    if text.contains(key) {
        return Err(invalid.into());
    }
    Ok((text.to_owned(), data[1] & 2 != 0))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn unpack(data: &[u8]) -> Vec<u8> {
        assert_eq!(
            u32::from_be_bytes(data[4..8].try_into().unwrap()) as usize,
            data.len() - 8
        );
        let mut out = vec![];
        GzDecoder::new(&data[8..]).read_to_end(&mut out).unwrap();
        out
    }
    #[test]
    fn fixed_auth_origin() {
        let fixture = |url: &str| json!({"speech":{"model":{"endpoint":url},"apiKey":"  demo \t"}});
        assert_eq!(
            key(&fixture("https://openspeech.bytedance.com/api/v3/tts")),
            Some("demo".into())
        );
        for bad in [
            "http://openspeech.bytedance.com",
            "https://abc@openspeech.bytedance.com",
            "https://openspeech.bytedance.com:444",
            "https://openspeech.bytedance.com.example.org",
        ] {
            assert!(key(&fixture(bad)).is_none());
        }
        let req = request("fixture-only").unwrap();
        assert_eq!(req.uri(), URL);
        assert_eq!(
            req.headers()["x-api-connect-id"],
            req.headers()["x-api-request-id"]
        );
        assert!(!format!("{req:?}").contains("fixture-only"));
    }
    #[test]
    fn pcm_and_configuration() {
        for (last, bytes) in [
            (true, &[][..]),
            (true, &[0, 128, 255, 127]),
            (false, &[0, 255]),
        ] {
            let packet = audio(bytes, last).unwrap();
            assert_eq!(packet[1], if last { 0x22 } else { 0x20 });
            assert_eq!(unpack(&packet), bytes);
        }
        let c: Value = serde_json::from_slice(&unpack(&config(json!({})).unwrap())).unwrap();
        assert_eq!(c["audio"]["rate"], 16000);
        assert!(c["request"].get("corpus").is_none());
    }
    #[test]
    fn response_validation() {
        let packet = |v: Value| encode(0x10, v.to_string().as_bytes()).unwrap();
        let mut data = packet(json!({"code":1000,"result":[{"text":"  缩小窗口  "}]}));
        data[1] = 0x93;
        data.splice(4..4, (-1i32).to_be_bytes());
        assert_eq!(decode(&data, "fixture"), Ok(("缩小窗口".into(), true)));
        assert!(decode(&data, "窗口").is_err());
        for n in 0..data.len() {
            assert!(decode(&data[..n], "fixture").is_err());
        }
        data[0] = 0x12;
        data[1] = 0x92;
        assert_eq!(decode(&data, "fixture"), Ok(("缩小窗口".into(), true)));
        for value in [
            json!({"result":{"text":true}}),
            json!({"result":{"text":"x".repeat(LIMIT)}}),
            json!({"code":null}),
            json!([]),
        ] {
            let mut data = packet(value);
            data[1] = 0x92;
            assert_eq!(decode(&data, "fixture").unwrap_err(), "invalid_response");
        }
        let mut data = packet(json!({"code":45000009,"message":"hidden"}));
        data[1] = 0x90;
        assert_eq!(decode(&data, "fixture").unwrap_err(), "service_45000009");
    }
}
