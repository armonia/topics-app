//! Whisper on one phrase of the call (`audio/whisper.ts`): the request to send
//! and how to read the reply. The host does the HTTP.

use crate::js;
use crate::natural::{wav16k, whisper_noise};
use serde_json::Value;

pub const WHISPER_URL: &str = "https://api.groq.com/openai/v1/audio/transcriptions";
pub const WHISPER_MODEL: &str = "whisper-large-v3-turbo";
pub const WHISPER_TIMEOUT_MS: u64 = 4000;

/// A `multipart/form-data` POST with a bearer key.
pub struct WhisperRequest {
    pub url: &'static str,
    pub authorization: String,
    pub fields: [(&'static str, String); 3],
    /// the `file` part: `phrase.wav`, `audio/wav`
    pub wav: Vec<u8>,
    pub timeout_ms: u64,
}

pub fn whisper_request(key: &str, language: Option<&str>, pcm: &[i16]) -> WhisperRequest {
    WhisperRequest {
        url: WHISPER_URL,
        authorization: format!("Bearer {key}"),
        fields: [
            ("model", WHISPER_MODEL.into()),
            ("language", language.unwrap_or("it").into()),
            ("response_format", "verbose_json".into()),
        ],
        wav: wav16k(pcm),
        timeout_ms: WHISPER_TIMEOUT_MS,
    }
}

/// `Failed` is "whisper did not answer"; `Words(None)` is "no words in it".
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WhisperResult {
    Words(Option<String>),
    Failed,
}

/// JavaScript's coercion of a value compared with a number.
fn coerce(v: Option<&Value>) -> f64 {
    match v {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::String(s)) => js::parse_number(s),
        Some(_) => f64::NAN,
    }
}

/// The body of the reply, or `None` when the request failed or timed out.
pub fn whisper_response(body: Option<&[u8]>) -> WhisperResult {
    let parsed: Option<Value> = body.and_then(|b| serde_json::from_str(&String::from_utf8_lossy(b)).ok());
    let Some(segments) = parsed.as_ref().and_then(|v| v.get("segments")).and_then(Value::as_array) else {
        return WhisperResult::Failed;
    };
    if segments.iter().any(Value::is_null) {
        return WhisperResult::Failed;
    }
    let sure: Vec<&str> = segments
        .iter()
        .filter(|s| coerce(s.get("no_speech_prob")) < 0.5 && coerce(s.get("avg_logprob")) > -1.0)
        .filter_map(|s| s.get("text").and_then(Value::as_str))
        .collect();
    let joined = sure.join(" ");
    let text = js::trim(&joined);
    WhisperResult::Words((!text.is_empty() && !whisper_noise(text)).then(|| text.to_string()))
}
