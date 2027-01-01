//! The voice routes of Bun (`server/routes/voice.ts`) and the bridge's door.

use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};
use topics_server_voice_call::config::VOICE_BRIDGE_PATH;
use topics_server_voice_call::js::{slice_units, trim};
use topics_server_voice_call::socket::{self, WebSocketUpgrade, WebSocketUpgradeRejection};

use super::http::HttpRequest;
use super::stt::{self, Audio, MAX_STT_BYTES};
use super::{bridge, VoiceCalls};
use crate::App;

/// `maxRequestBodySize` of Bun's front door.
const MAX_BODY: usize = 256 * 1024 * 1024;
const MAX_TTS_UNITS: usize = 5000;
const MAX_INTENT_UNITS: usize = 2000;
const DEFAULT_TTS_VOICE: &str = "iP95p4xoKVk53GoZ742B";

pub(super) fn router(app: Arc<App>) -> Router<Ctx> {
    let state = app.services.get::<VoiceCalls>();
    let with = |state: &Arc<VoiceCalls>| state.clone();
    let (a, b, c, d, e) = (with(&state), with(&state), with(&state), with(&state), with(&state));
    Router::new()
        .route("/api/stt/capabilities", get(move || capabilities(a.clone())))
        .route("/api/stt/realtime-token", post(move || realtime_token(b.clone())))
        .route("/api/stt", post(move |request: Request| transcribe(c.clone(), request)))
        .route("/api/tts", post(move |request: Request| speak(d.clone(), request)))
        .route("/api/voice/intent", post(move |request: Request| intent(e.clone(), request)))
        .route(VOICE_BRIDGE_PATH, get(move |ctx: Ctx, ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>| call(app.clone(), ctx, ws)))
}

/// `WS /ws/voice/bridge`. A phone call is the owner's: a guest or a delegated
/// node never opens one. The call itself is in `bridge.rs`.
async fn call(app: Arc<App>, ctx: Ctx, ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>) -> Response {
    if !ctx.caller.is_owner() {
        return Reply::json_status(403, json!({ "error": "voice bridge: owner only", "code": "forbidden" }));
    }
    let ws = match ws {
        Ok(ws) => ws,
        Err(refused) => return refused.into_response(),
    };
    let state = app.services.get::<VoiceCalls>();
    let brain = super::brain_of(&app);
    let (db, device) = (ctx.db, ctx.caller.device);
    socket::upgrade(ws, move |inbound, out| bridge::serve(state, db, brain, device, inbound, out))
}

/// Bun's `json({ error }, status)`: never stored, like every answer of the API.
fn refuse(status: u16, message: &str) -> Response {
    Reply::json_status(status, json!({ "error": message }))
}

async fn capabilities(state: Arc<VoiceCalls>) -> Response {
    Reply::json(stt::capabilities(&(state.env)(), &state.keys, &state.http).await)
}

async fn realtime_token(state: Arc<VoiceCalls>) -> Response {
    match stt::realtime_token(&(state.env)(), &state.keys, &state.http).await {
        Ok(token) => Reply::json(token),
        Err((status, message)) => refuse(status, &message),
    }
}

async fn read_body(request: Request) -> Result<Vec<u8>, Response> {
    match to_bytes(request.into_body(), MAX_BODY).await {
        Ok(bytes) => Ok(bytes.to_vec()),
        Err(_) => Err(refuse(413, "Payload Too Large")),
    }
}

/// `readJSON`: `None` for a body that is not JSON.
async fn read_json(request: Request) -> Result<Option<Value>, Response> {
    Ok(serde_json::from_slice(&read_body(request).await?).ok())
}

struct Part {
    name: String,
    /// `None`: a plain field, not a file
    filename: Option<String>,
    mime: String,
    bytes: Vec<u8>,
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len().max(1)).position(|w| w == needle)
}

/// A quoted parameter of `Content-Disposition`, unescaped as `FormData` wrote it.
fn parameter(line: &str, name: &str) -> Option<String> {
    let lower = line.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find(&format!("{name}=")).map(|at| at + from) {
        from = at + name.len() + 1;
        // `name=` must not be the tail of `filename=`
        if at > 0 && !matches!(lower.as_bytes()[at - 1], b' ' | b';' | b'\t') {
            continue;
        }
        let rest = &line[from..];
        let value = match rest.strip_prefix('"') {
            Some(quoted) => quoted.split('"').next().unwrap_or_default(),
            None => rest.split(';').next().unwrap_or_default().trim(),
        };
        return Some(value.replace("%22", "\"").replace("%0D", "\r").replace("%0A", "\n"));
    }
    None
}

fn parse_multipart(content_type: &str, body: &[u8]) -> Option<Vec<Part>> {
    let boundary = content_type.split(';').find_map(|p| p.trim().strip_prefix("boundary="))?.trim_matches('"');
    if boundary.is_empty() {
        return None;
    }
    let first = format!("--{boundary}");
    let next = format!("\r\n--{boundary}");
    let mut rest = &body[find(body, first.as_bytes())? + first.len()..];
    let mut parts = Vec::new();
    while !rest.starts_with(b"--") {
        rest = rest.strip_prefix(b"\r\n")?;
        let end_of_head = find(rest, b"\r\n\r\n")?;
        let head = String::from_utf8_lossy(&rest[..end_of_head]).into_owned();
        rest = &rest[end_of_head + 4..];
        let end = find(rest, next.as_bytes())?;
        let (mut name, mut filename, mut mime) = (None, None, String::new());
        for line in head.lines() {
            let Some((header, value)) = line.split_once(':') else { continue };
            if header.eq_ignore_ascii_case("content-disposition") {
                name = parameter(value, "name");
                filename = parameter(value, "filename");
            } else if header.eq_ignore_ascii_case("content-type") {
                mime = value.trim().to_string();
            }
        }
        parts.push(Part { name: name?, filename, mime, bytes: rest[..end].to_vec() });
        rest = &rest[end + next.len()..];
    }
    Some(parts)
}

async fn transcribe(state: Arc<VoiceCalls>, request: Request) -> Response {
    let content_type = request.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let body = match read_body(request).await {
        Ok(body) => body,
        Err(refused) => return refused,
    };
    let kind = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let parts = match kind.as_str() {
        // a urlencoded form holds no file
        "application/x-www-form-urlencoded" => Some(Vec::new()),
        "multipart/form-data" => parse_multipart(&content_type, &body),
        _ => None,
    };
    let Some(mut parts) = parts else { return refuse(500, "the body is not form data") };
    let language = parts.iter().find(|p| p.name == "language" && p.filename.is_none()).map(|p| trim(&String::from_utf8_lossy(&p.bytes)).to_lowercase());
    let audio = parts.iter().position(|p| p.name == "audio").filter(|at| parts[*at].filename.is_some());
    let Some(at) = audio else { return refuse(400, "audio file required") };
    let file = parts.swap_remove(at);
    if file.bytes.len() > MAX_STT_BYTES {
        return refuse(413, &format!("audio troppo grande (max {} MB)", MAX_STT_BYTES / 1024 / 1024));
    }
    let mut env = (state.env)();
    if let Some(language) = language.filter(|l| (2..=3).contains(&l.len()) && l.bytes().all(|b| b.is_ascii_lowercase())) {
        env.insert("STT_LANGUAGE".into(), language);
    }
    let audio = Audio {
        bytes: file.bytes,
        filename: file.filename.filter(|n| !n.is_empty()).unwrap_or_else(|| "audio.webm".into()),
        mime: if file.mime.is_empty() { "audio/webm".into() } else { file.mime },
    };
    match stt::transcribe(audio, &env, &state.keys, &state.http).await {
        Ok(result) => Reply::json(result),
        Err(error) => {
            eprintln!("STT error: {}", error.message);
            refuse(if error.tried == 0 { 503 } else { 500 }, &error.message)
        }
    }
}

async fn speak(state: Arc<VoiceCalls>, request: Request) -> Response {
    let body = match read_json(request).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return refused,
    };
    let Some(text) = body["text"].as_str().filter(|t| !t.is_empty()) else { return refuse(400, "text required") };
    if text.encode_utf16().count() > MAX_TTS_UNITS {
        return refuse(400, &format!("text too long (max {MAX_TTS_UNITS} chars)"));
    }
    let env = (state.env)();
    let Some(key) = env.get("ELEVENLABS_API_KEY").filter(|k| !k.is_empty()) else { return refuse(500, "ELEVENLABS_API_KEY not configured") };
    let voice = body["voiceId"].as_str().filter(|v| !v.is_empty()).unwrap_or(DEFAULT_TTS_VOICE);
    // checked before it goes into the address: a crafted id could redirect the request
    if !(16..=32).contains(&voice.len()) || !voice.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return refuse(400, "invalid voiceId");
    }
    let payload = json!({
        "text": text,
        "model_id": "eleven_multilingual_v2",
        "voice_settings": { "stability": 0.4, "similarity_boost": 0.8, "style": 0.3, "use_speaker_boost": true },
    });
    let call = HttpRequest::post(format!("https://api.elevenlabs.io/v1/text-to-speech/{voice}"), payload.to_string().into_bytes(), 300_000)
        .header("content-type", "application/json")
        .header("xi-api-key", key);
    match state.http.send(call).await {
        Ok(answer) if answer.ok() => {
            let length = answer.body.len();
            let mut response = Response::new(Body::from(answer.body));
            *response.status_mut() = StatusCode::OK;
            response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/mpeg"));
            response.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(length));
            response
        }
        Ok(answer) => refuse(502, &format!("TTS failed: {}", String::from_utf8_lossy(&answer.body))),
        Err(error) => refuse(500, &format!("TTS error: {error}")),
    }
}

/// `classifyByKeyword`. The word boundary is the ASCII one of JavaScript, so a
/// reply that is just "sì" counts as feedback: a defect of Bun, kept.
fn by_keyword(text: &str) -> Value {
    let text = trim(text);
    let close = regex_is_match(text, &["chiudi", "basta", "stop", "fermati", "esci", "grazie", "close", "that's all", "stop it"]);
    if close {
        return json!({ "intent": "close", "source": "keyword" });
    }
    let approve = regex_is_match(text, &["approvo", "approva", "ok", "va bene", "si", "sì", "sí", "perfetto", "approve", "yes", "yep", "sounds good", "looks good"]);
    if approve {
        return json!({ "intent": "approve", "source": "keyword" });
    }
    json!({ "intent": "feedback", "text": text, "source": "keyword" })
}

/// `^(a|b|...)\b`, ignoring case.
fn regex_is_match(text: &str, words: &[&str]) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    words.iter().any(|w| {
        let mut chars = text.chars();
        let matched = w.chars().all(|want| chars.next().is_some_and(|c| c.to_lowercase().eq(want.to_lowercase())));
        matched && word(w.chars().last()) != word(chars.next())
    })
}

/// The `intent` Groq wrote, in JSON or bare.
fn groq_intent(raw: &str) -> Option<&'static str> {
    const INTENTS: [&str; 3] = ["approve", "feedback", "close"];
    let lower = raw.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find("intent").map(|at| at + from) {
        from = at + "intent".len();
        let rest = lower[from..].strip_prefix('"').unwrap_or(&lower[from..]).trim_start();
        let Some(rest) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('=')) else { continue };
        let rest = rest.trim_start();
        let rest = rest.strip_prefix('"').unwrap_or(rest);
        if let Some(found) = INTENTS.iter().find(|i| rest.starts_with(**i)) {
            return Some(found);
        }
    }
    INTENTS.iter().find(|i| trim(&lower) == **i).copied()
}

async fn by_groq(state: &VoiceCalls, text: &str, key: &str) -> Option<Value> {
    let payload = json!({
        "model": "llama-3.1-8b-instant",
        "temperature": 0,
        "max_tokens": 20,
        "messages": [
            { "role": "system", "content": "Classify a spoken reply to a task ready for review. Answer ONLY with JSON {\"intent\":\"approve\"|\"feedback\"|\"close\"}. \"approve\" = the person approves the delivery as it is. \"close\" = the person just wants to stop talking, without judging the delivery. \"feedback\" = anything else, including corrections or requests." },
            { "role": "user", "content": text },
        ],
    });
    let call = HttpRequest::post("https://api.groq.com/openai/v1/chat/completions", payload.to_string().into_bytes(), 8_000)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {key}"));
    let answer = state.http.send(call).await.ok().filter(|a| a.ok())?.json()?;
    let intent = groq_intent(answer["choices"][0]["message"]["content"].as_str()?)?;
    Some(match intent {
        "feedback" => json!({ "intent": intent, "text": trim(text), "source": "groq" }),
        _ => json!({ "intent": intent, "source": "groq" }),
    })
}

async fn intent(state: Arc<VoiceCalls>, request: Request) -> Response {
    let body = match read_json(request).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return refused,
    };
    let Some(text) = body["text"].as_str().filter(|t| !trim(t).is_empty()) else { return refuse(400, "text required") };
    let text = slice_units(text, MAX_INTENT_UNITS);
    if let Some(key) = (state.env)().get("GROQ_API_KEY").filter(|k| !k.is_empty()) {
        if let Some(found) = by_groq(&state, text, key).await {
            return Reply::json(found);
        }
    }
    Reply::json(by_keyword(text))
}

#[cfg(test)]
mod pure {
    use super::*;

    /// @covers VOICE-03
    #[test]
    fn the_keyword_fallback_reads_the_opening_as_bun_does() {
        let intent = |t: &str| by_keyword(t)["intent"].as_str().unwrap().to_string();
        assert_eq!(intent("ok, looks good"), "approve");
        assert_eq!(intent("Stop"), "close");
        assert_eq!(intent("that's all"), "close");
        assert_eq!(intent("okay then"), "feedback");
        // Bun's boundary is ASCII: a lone "sì" is not an approval there either
        assert_eq!(intent("sì"), "feedback");
        assert_eq!(groq_intent("{\"intent\": \"close\"}"), Some("close"));
        assert_eq!(groq_intent("Approve"), Some("approve"));
        assert_eq!(groq_intent("maybe"), None);
    }

    #[test]
    fn a_form_is_read_and_a_broken_one_refused() {
        let (content_type, body) = super::super::http::multipart(
            &[("language", "it")],
            super::super::http::FilePart { name: "audio", filename: "a\"b.webm", mime: "audio/webm", bytes: b"\r\n--x" },
            &[],
        );
        let parts = parse_multipart(&content_type, &body).unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[1].filename.as_deref(), Some("a\"b.webm"));
        assert_eq!(parts[1].bytes, b"\r\n--x");
        assert!(parse_multipart(&content_type, b"nothing").is_none());
    }
}
