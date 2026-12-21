//! Server-sent events of the Messages API, folded into the round's blocks.

use serde_json::Value;

/// Splits a byte stream into `data:` payloads (events end at a blank line).
#[derive(Default)]
pub struct Frames {
    pending: Vec<u8>,
}

impl Frames {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Value> {
        self.pending.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(end) = find_blank_line(&self.pending) {
            let raw: Vec<u8> = self.pending.drain(..end.0 + end.1).collect();
            let text = String::from_utf8_lossy(&raw[..end.0]);
            let data: Vec<&str> = text.lines().filter_map(|l| l.strip_prefix("data:")).map(str::trim_start).collect();
            if let Ok(v) = serde_json::from_str::<Value>(&data.join("\n")) {
                out.push(v);
            }
        }
        out
    }
}

/// (offset of the separator, its length)
fn find_blank_line(buf: &[u8]) -> Option<(usize, usize)> {
    (0..buf.len()).find_map(|i| {
        if buf[i..].starts_with(b"\n\n") {
            Some((i, 2))
        } else if buf[i..].starts_with(b"\r\n\r\n") {
            Some((i, 4))
        } else {
            None
        }
    })
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cache_write_1h: u64,
}

/// What a folded event means to the turn.
#[derive(Debug, PartialEq)]
pub enum Step {
    Text(String),
    Thinking(String),
    ThinkingStart,
    ThinkingEnd,
    /// A block the Rust host cannot run yet (a tool call).
    Unsupported(String),
    Error(String),
    Nothing,
}

#[derive(Default)]
pub struct Round {
    pub usage: Usage,
    pub stop_reason: Option<String>,
    pub text: String,
    thinking_open: bool,
}

impl Round {
    pub fn fold(&mut self, ev: &Value) -> Step {
        let kind = ev.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "message_start" => {
                let u = &ev["message"]["usage"];
                self.usage.input += u["input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_read += u["cache_read_input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_write += u["cache_creation_input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_write_1h += u["cache_creation"]["ephemeral_1h_input_tokens"].as_u64().unwrap_or(0);
                Step::Nothing
            }
            "content_block_start" => match ev["content_block"]["type"].as_str() {
                Some("thinking") => {
                    self.thinking_open = true;
                    Step::ThinkingStart
                }
                Some("tool_use") | Some("server_tool_use") => Step::Unsupported("tool_use".into()),
                _ => Step::Nothing,
            },
            "content_block_delta" => {
                let d = &ev["delta"];
                match d["type"].as_str() {
                    Some("text_delta") => {
                        let t = d["text"].as_str().unwrap_or("");
                        self.text.push_str(t);
                        Step::Text(t.to_string())
                    }
                    Some("thinking_delta") => Step::Thinking(d["thinking"].as_str().unwrap_or("").to_string()),
                    _ => Step::Nothing,
                }
            }
            "content_block_stop" if self.thinking_open => {
                self.thinking_open = false;
                Step::ThinkingEnd
            }
            "message_delta" => {
                if let Some(s) = ev["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(s.to_string());
                }
                self.usage.output = ev["usage"]["output_tokens"].as_u64().unwrap_or(self.usage.output);
                Step::Nothing
            }
            "error" => Step::Error(ev["error"]["message"].as_str().unwrap_or("API stream error").to_string()),
            _ => Step::Nothing,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn frames_survive_arbitrary_chunking() {
        let wire = "event: a\ndata: {\"type\":\"x\"}\n\nevent: b\ndata: {\"type\":\"y\"}\n\n";
        let mut f = Frames::default();
        let mut got = Vec::new();
        for byte in wire.as_bytes().chunks(3) {
            got.extend(f.push(byte));
        }
        assert_eq!(got.len(), 2);
        assert_eq!(got[1]["type"], "y");
    }

    #[test]
    fn a_round_folds_text_and_usage() {
        let mut r = Round::default();
        r.fold(&json!({"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":5}}}));
        assert_eq!(r.fold(&json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}})), Step::Text("hi".into()));
        r.fold(&json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}));
        assert_eq!(r.text, "hi");
        assert_eq!(r.usage, Usage { input: 10, output: 20, cache_read: 5, cache_write: 0, cache_write_1h: 0 });
        assert_eq!(r.stop_reason.as_deref(), Some("end_turn"));
    }

    #[test]
    fn a_tool_call_is_flagged_unsupported() {
        let mut r = Round::default();
        assert!(matches!(r.fold(&json!({"type":"content_block_start","content_block":{"type":"tool_use"}})), Step::Unsupported(_)));
    }
}
