//! Gemini Live (BidiGenerateContent): 16 kHz audio in, 24 kHz audio out, the
//! transcripts and the tool calls (`gemini.ts`). Here the messages, built and
//! read; the connection that hooks back onto a session is in `session.rs`.

use crate::js;
use crate::pcm::{i16_from_le, i16_to_le};
use base64::Engine;
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub enum GeminiEvent {
    /// the session is ready (also after a reconnect)
    Ready { resumed: bool },
    /// the assistant's voice, PCM at 24 kHz
    Audio(Vec<i16>),
    Interrupted,
    /// the model has finished generating; `TurnComplete` comes once the audio would have played out
    GenerationDone,
    TurnComplete,
    ToolCall { id: String, name: String, args: Map<String, Value> },
    Heard(String),
    Said(String),
    Usage(Usage),
    /// the connection dropped and will not come back
    Gone { why: String },
}

impl GeminiEvent {
    /// The event as the Bun server holds it, for the debug log.
    pub fn to_json(&self) -> Value {
        match self {
            Self::Ready { resumed } => json!({ "type": "ready", "resumed": resumed }),
            Self::Audio(pcm) => json!({ "type": "audio", "samples": pcm.len() }),
            Self::Interrupted => json!({ "type": "interrupted" }),
            Self::GenerationDone => json!({ "type": "generationDone" }),
            Self::TurnComplete => json!({ "type": "turnComplete" }),
            Self::ToolCall { id, name, args } => json!({ "type": "toolCall", "id": id, "name": name, "args": args }),
            Self::Heard(text) => json!({ "type": "heard", "text": text }),
            Self::Said(text) => json!({ "type": "said", "text": text }),
            Self::Usage(u) => json!({ "type": "usage", "usage": u.to_json() }),
            Self::Gone { why } => json!({ "type": "gone", "why": why }),
        }
    }
}

/// Tokens of a turn as Google counts them.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Usage {
    pub in_audio: f64,
    pub in_text: f64,
    pub out_audio: f64,
    pub out_text: f64,
}

impl Usage {
    pub fn add(&mut self, o: &Usage) {
        self.in_audio += o.in_audio;
        self.in_text += o.in_text;
        self.out_audio += o.out_audio;
        self.out_text += o.out_text;
    }

    pub fn to_json(&self) -> Value {
        json!({ "inAudio": js::num(self.in_audio), "inText": js::num(self.in_text), "outAudio": js::num(self.out_audio), "outText": js::num(self.out_text) })
    }

    /// Dollars on the paid plan ($ per million: audio in 3, text in 0.75, audio out 12, text out 4.5).
    pub fn usd(&self) -> f64 {
        (self.in_audio * 3.0 + self.in_text * 0.75 + self.out_audio * 12.0 + self.out_text * 4.5) / 1e6
    }
}

/// Silence after which Gemini considers the phrase over and answers.
pub const SILENCE_MS: u32 = 700;

/// What the setup needs besides the model and the prompt.
#[derive(Debug, Clone, Default)]
pub struct VoiceOptions {
    pub voice: String,
    /// words the input transcription should expect
    pub vocabulary: Vec<String>,
    /// thinking level of a `...thinking` model
    pub thinking_level: String,
}

/// The first message. With `handle` it resumes the session from before.
pub fn setup(model: &str, system: &str, tools: &Value, handle: Option<&str>, o: &VoiceOptions) -> Value {
    let mut generation = json!({
        "responseModalities": ["AUDIO"],
        "speechConfig": { "languageCode": "it-IT", "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": o.voice } } },
    });
    if model.contains("thinking") {
        let level = if o.thinking_level.is_empty() { "low" } else { &o.thinking_level };
        generation["thinkingConfig"] = json!({ "thinkingLevel": level });
    }
    let resumption = match handle {
        Some(h) if !h.is_empty() => json!({ "handle": h }),
        _ => json!({}),
    };
    json!({ "setup": {
        "model": format!("models/{model}"),
        "generationConfig": generation,
        "systemInstruction": { "parts": [{ "text": system }] },
        "tools": tools,
        "inputAudioTranscription": { "languageCodes": ["it-IT"], "customVocabulary": o.vocabulary },
        "outputAudioTranscription": {},
        "realtimeInputConfig": { "automaticActivityDetection": { "silenceDurationMs": SILENCE_MS } },
        "contextWindowCompression": { "slidingWindow": {}, "triggerTokens": 32000 },
        "sessionResumption": resumption,
    } })
}

pub fn audio(samples16k: &[i16]) -> Value {
    let data = base64::engine::general_purpose::STANDARD.encode(i16_to_le(samples16k));
    json!({ "realtimeInput": { "audio": { "data": data, "mimeType": "audio/pcm;rate=16000" } } })
}

/// The microphone is quiet: Gemini closes the turn at once.
pub fn stream_end() -> Value {
    json!({ "realtimeInput": { "audioStreamEnd": true } })
}

fn client_content(t: &str, turn_complete: bool) -> Value {
    json!({ "clientContent": { "turns": [{ "role": "user", "parts": [{ "text": t }] }], "turnComplete": turn_complete } })
}

/// A text message that asks for an answer.
pub fn text(t: &str) -> Value {
    client_content(t, true)
}

/// Context that asks for no answer.
pub fn note(t: &str) -> Value {
    client_content(t, false)
}

/// The name of the tool through which the voice asks the brain.
pub const ASK_TOOL: &str = "chiedi_a_jarvis";

pub fn tool_response(id: &str, name: &str, result: &str, speaks_while_thinking: bool) -> Value {
    let mut response = json!({ "result": result });
    if name == ASK_TOOL && speaks_while_thinking {
        response["scheduling"] = "WHEN_IDLE".into();
    }
    json!({ "toolResponse": { "functionResponses": [{ "id": id, "name": name, "response": response }] } })
}

/// What goes to the session.
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    Audio(Vec<i16>),
    StreamEnd,
    Text(String),
    Note(String),
    ToolResponse { id: String, name: String, result: String },
}

impl Cmd {
    /// Waits while the session reconnects; audio of those moments is dropped.
    pub fn is_queued(&self) -> bool {
        !matches!(self, Self::Audio(_) | Self::StreamEnd)
    }

    pub fn to_wire(&self, speaks_while_thinking: bool) -> Value {
        match self {
            Self::Audio(pcm) => audio(pcm),
            Self::StreamEnd => stream_end(),
            Self::Text(t) => text(t),
            Self::Note(t) => note(t),
            Self::ToolResponse { id, name, result } => tool_response(id, name, result, speaks_while_thinking),
        }
    }
}

/// What a server message holds.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Parsed {
    pub events: Vec<GeminiEvent>,
    pub setup_complete: bool,
    pub handle: Option<String>,
    pub go_away: bool,
}

/// Base64 as `Buffer.from(s, "base64")` reads it: strays are skipped, either
/// alphabet is accepted, `=` ends the data.
pub fn decode_base64_lenient(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for b in s.bytes() {
        let value = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    out
}

fn record(v: Option<&Value>) -> Option<&Map<String, Value>> {
    v.and_then(Value::as_object)
}

fn count(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0).map_or(0.0, f64::floor)
}

fn list(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// A message of the server; anything unreadable is an empty result.
pub fn parse(raw: &str) -> Parsed {
    let mut p = Parsed::default();
    let Ok(Value::Object(m)) = serde_json::from_str::<Value>(raw) else { return p };
    p.setup_complete = m.contains_key("setupComplete");
    p.go_away = m.contains_key("goAway");
    if let Some(u) = record(m.get("sessionResumptionUpdate")) {
        if u.get("resumable") != Some(&Value::Bool(false)) {
            p.handle = u.get("newHandle").and_then(Value::as_str).filter(|h| !h.is_empty()).map(str::to_string);
        }
    }
    if let Some(sc) = record(m.get("serverContent")) {
        let transcript = |key: &str| {
            record(sc.get(key)).and_then(|t| t.get("text")).and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string)
        };
        p.events.extend(transcript("inputTranscription").map(GeminiEvent::Heard));
        p.events.extend(transcript("outputTranscription").map(GeminiEvent::Said));
        for part in list(record(sc.get("modelTurn")).and_then(|t| t.get("parts"))) {
            if let Some(d) = record(record(Some(part)).and_then(|p| p.get("inlineData"))).and_then(|d| d.get("data")).and_then(Value::as_str) {
                p.events.push(GeminiEvent::Audio(i16_from_le(&decode_base64_lenient(d))));
            }
        }
        for (key, event) in [
            ("interrupted", GeminiEvent::Interrupted),
            ("generationComplete", GeminiEvent::GenerationDone),
            ("turnComplete", GeminiEvent::TurnComplete),
        ] {
            if sc.get(key) == Some(&Value::Bool(true)) {
                p.events.push(event);
            }
        }
    }
    for fc in list(record(m.get("toolCall")).and_then(|t| t.get("functionCalls"))) {
        let text = |key: &str| fc.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
        p.events.push(GeminiEvent::ToolCall { id: text("id"), name: text("name"), args: record(fc.get("args")).cloned().unwrap_or_default() });
    }
    if let Some(um) = record(m.get("usageMetadata")) {
        let mut usage = Usage::default();
        let is_audio = |d: &Value| d.get("modality").and_then(Value::as_str) == Some("AUDIO");
        for d in list(um.get("promptTokensDetails")) {
            let n = count(d.get("tokenCount"));
            if is_audio(d) { usage.in_audio += n } else { usage.in_text += n }
        }
        for d in list(um.get("responseTokensDetails")) {
            let n = count(d.get("tokenCount"));
            if is_audio(d) { usage.out_audio += n } else { usage.out_text += n }
        }
        usage.out_text += count(um.get("thoughtsTokenCount"));
        p.events.push(GeminiEvent::Usage(usage));
    }
    p
}
