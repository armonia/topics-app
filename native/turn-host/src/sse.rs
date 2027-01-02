//! Server-sent events of the Messages API, folded into the round's blocks.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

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
            if let Ok(v) = crate::json_text::parse(&data.join("\n")) {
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
    /// A tool call announced while the model is still writing it.
    ToolStart { id: String, name: String },
    /// A piece of a call's arguments arrived: the turn is alive.
    ToolActivity(String),
    /// The call's arguments are whole (or unreadable: `input` is `{}`).
    ToolArgs { id: String, input: Value },
    /// The API put an `error` event in the stream.
    Error { error_type: String, message: String },
}

#[derive(Default)]
pub struct Round {
    pub usage: Usage,
    pub stop_reason: Option<String>,
    pub stop_details: Option<Value>,
    /// The round's blocks by stream index, as the API wants them back (after `for_api`).
    blocks: Vec<Option<Value>>,
    partial_json: HashMap<usize, String>,
    open_thinking: HashSet<usize>,
    /// Characters of each text block already handed out.
    delivered: HashMap<usize, usize>,
    /// Has any block started: a retry after that would replay what was seen.
    pub emitted: bool,
    /// The connection dropped before the model ended the answer: why.
    pub dropped: Option<String>,
}

fn text_of(block: &Value) -> &str {
    block["text"].as_str().unwrap_or("")
}

impl Round {
    pub fn blocks(&self) -> Vec<&Value> {
        self.blocks.iter().flatten().collect()
    }

    /// The prose of the round: every text block, joined.
    pub fn text(&self) -> String {
        self.blocks().into_iter().filter(|b| b["type"] == "text").map(text_of).collect()
    }

    /// The round's `tool_use` blocks.
    pub fn tool_uses(&self) -> Vec<&Value> {
        self.blocks().into_iter().filter(|b| b["type"] == "tool_use").collect()
    }

    /// The input of the call at `index` as far as the model has written it.
    pub fn input_so_far(&self, index: &Value) -> &str {
        index.as_u64().and_then(|i| self.partial_json.get(&(i as usize))).map_or("", String::as_str)
    }

    /// The tool whose input that is.
    pub fn name_at(&self, index: &Value) -> &str {
        index.as_u64().and_then(|i| self.blocks.get(i as usize)?.as_ref()?["name"].as_str()).unwrap_or("")
    }

    /// `forApi`: the blocks without the scaffolding built while streaming.
    pub fn for_api(&self) -> Vec<Value> {
        self.blocks()
            .into_iter()
            .map(|b| match b["type"].as_str() {
                Some("text") => json!({"type":"text","text":text_of(b)}),
                Some("tool_use") => json!({"type":"tool_use","id":b["id"],"name":b["name"],"input":if b["input"].is_null() { json!({}) } else { b["input"].clone() }}),
                Some("thinking") => {
                    let mut o = json!({"type":"thinking","thinking":b["thinking"].as_str().unwrap_or("")});
                    if let Some(sig) = b["signature"].as_str().filter(|s| !s.is_empty()) {
                        o["signature"] = json!(sig);
                    }
                    o
                }
                Some("redacted_thinking") => json!({"type":"redacted_thinking","data":b["data"]}),
                _ => b.clone(),
            })
            .collect()
    }

    /// Whatever text a block still owes (`deliverText`): its whole text minus what went out.
    fn deliver(&mut self, index: usize) -> Option<String> {
        let block = self.blocks.get(index)?.as_ref()?;
        if block["type"] != "text" {
            return None;
        }
        let text = text_of(block);
        let sent = self.delivered.get(&index).copied().unwrap_or(0);
        let total = text.chars().count();
        if total <= sent {
            return None;
        }
        let piece: String = text.chars().skip(sent).collect();
        self.delivered.insert(index, total);
        Some(piece)
    }

    /// Was a reasoning block still open when the stream ended.
    pub fn cut_open_thinking(&mut self) -> bool {
        !std::mem::take(&mut self.open_thinking).is_empty()
    }

    /// Text a stream that ended without closing its blocks still owes.
    pub fn pending_text(&mut self) -> String {
        (0..self.blocks.len()).filter_map(|i| self.deliver(i)).collect()
    }

    fn slot(&mut self, index: usize) -> &mut Option<Value> {
        if self.blocks.len() <= index {
            self.blocks.resize(index + 1, None);
        }
        &mut self.blocks[index]
    }

    pub fn fold(&mut self, ev: &Value) -> Vec<Step> {
        let kind = ev.get("type").and_then(Value::as_str).unwrap_or("");
        let index = ev["index"].as_u64().unwrap_or(0) as usize;
        match kind {
            "message_start" => {
                let u = &ev["message"]["usage"];
                self.usage.input += u["input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_read += u["cache_read_input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_write += u["cache_creation_input_tokens"].as_u64().unwrap_or(0);
                self.usage.cache_write_1h += u["cache_creation"]["ephemeral_1h_input_tokens"].as_u64().unwrap_or(0);
                vec![]
            }
            "content_block_start" => {
                self.emitted = true;
                let mut b = ev["content_block"].clone();
                let mut steps = Vec::new();
                match b["type"].as_str() {
                    Some("text") => b["text"] = json!(b["text"].as_str().unwrap_or("")),
                    Some("tool_use") => {
                        if b["input"].is_null() {
                            b["input"] = json!({});
                        }
                        self.partial_json.insert(index, String::new());
                        steps.push(Step::ToolStart { id: b["id"].as_str().unwrap_or("").into(), name: b["name"].as_str().unwrap_or("").into() });
                    }
                    _ => {}
                }
                *self.slot(index) = Some(b);
                steps.extend(self.deliver(index).map(Step::Text));
                steps
            }
            "content_block_delta" => {
                let d = &ev["delta"];
                match d["type"].as_str() {
                    Some("text_delta") => {
                        let t = d["text"].as_str().unwrap_or("");
                        match self.slot(index).as_mut() {
                            Some(b) => {
                                b["text"] = json!(format!("{}{t}", text_of(b)));
                                self.deliver(index).map(Step::Text).into_iter().collect()
                            }
                            None => vec![Step::Text(t.to_string())],
                        }
                    }
                    Some("thinking_delta") => {
                        let t = d["thinking"].as_str().unwrap_or("");
                        if let Some(b) = self.slot(index).as_mut() {
                            b["thinking"] = json!(format!("{}{t}", b["thinking"].as_str().unwrap_or("")));
                        }
                        let mut steps = Vec::new();
                        if !t.is_empty() && self.open_thinking.insert(index) {
                            steps.push(Step::ThinkingStart);
                        }
                        steps.push(Step::Thinking(t.to_string()));
                        steps
                    }
                    Some("signature_delta") => {
                        if let Some(b) = self.slot(index).as_mut() {
                            b["signature"] = json!(format!("{}{}", b["signature"].as_str().unwrap_or(""), d["signature"].as_str().unwrap_or("")));
                        }
                        vec![]
                    }
                    Some("input_json_delta") => {
                        self.partial_json.entry(index).or_default().push_str(d["partial_json"].as_str().unwrap_or(""));
                        match self.blocks.get(index).and_then(Option::as_ref).and_then(|b| b["id"].as_str()) {
                            Some(id) => vec![Step::ToolActivity(id.to_string())],
                            None => vec![],
                        }
                    }
                    _ => vec![],
                }
            }
            "content_block_stop" => {
                let mut steps = Vec::new();
                if self.open_thinking.remove(&index) {
                    steps.push(Step::ThinkingEnd);
                }
                steps.extend(self.deliver(index).map(Step::Text));
                if let Some(raw) = self.partial_json.remove(&index) {
                    if let Some(b) = self.slot(index).as_mut() {
                        let parsed = if raw.is_empty() { Some(json!({})) } else { crate::json_text::parse(&raw).ok() };
                        // Truncated arguments are reported as an empty call, never faked into a real one.
                        b["input"] = parsed.clone().unwrap_or_else(|| json!({}));
                        if parsed.is_none() {
                            b["inputTruncated"] = json!(true);
                        }
                        steps.push(Step::ToolArgs { id: b["id"].as_str().unwrap_or("").into(), input: b["input"].clone() });
                    }
                }
                steps
            }
            "message_delta" => {
                if let Some(s) = ev["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(s.to_string());
                }
                if ev["delta"]["stop_details"].is_object() {
                    self.stop_details = Some(ev["delta"]["stop_details"].clone());
                }
                self.usage.output += ev["usage"]["output_tokens"].as_u64().unwrap_or(0);
                vec![]
            }
            "error" => vec![Step::Error {
                error_type: ev["error"]["type"].as_str().unwrap_or("unknown").to_string(),
                message: format!("stream error: {}", ev["error"].to_string().chars().take(200).collect::<String>()),
            }],
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        r.fold(&json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}));
        assert_eq!(r.fold(&json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}})), vec![Step::Text("hi".into())]);
        r.fold(&json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}));
        assert_eq!(r.text(), "hi");
        assert_eq!(r.usage, Usage { input: 10, output: 20, cache_read: 5, cache_write: 0, cache_write_1h: 0 });
        assert_eq!(r.stop_reason.as_deref(), Some("end_turn"));
    }

    #[test]
    fn a_text_block_that_starts_with_text_delivers_it_once() {
        let mut r = Round::default();
        assert_eq!(r.fold(&json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":"abc"}})), vec![Step::Text("abc".into())]);
        assert_eq!(r.fold(&json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"d"}})), vec![Step::Text("d".into())]);
        assert!(r.fold(&json!({"type":"content_block_stop","index":0})).is_empty());
        assert_eq!(r.text(), "abcd");
    }

    #[test]
    fn a_tool_call_is_announced_then_its_fragments_join_into_the_args() {
        let mut r = Round::default();
        let s = r.fold(&json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}));
        assert_eq!(s, vec![Step::ToolStart { id: "t1".into(), name: "read_file".into() }]);
        assert_eq!(r.fold(&json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}})), vec![Step::ToolActivity("t1".into())]);
        r.fold(&json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"a\"}"}}));
        let s = r.fold(&json!({"type":"content_block_stop","index":1}));
        assert_eq!(s, vec![Step::ToolArgs { id: "t1".into(), input: json!({"path":"a"}) }]);
        assert_eq!(r.for_api(), vec![json!({"type":"tool_use","id":"t1","name":"read_file","input":{"path":"a"}})]);
    }

    #[test]
    fn truncated_arguments_become_an_empty_call_and_say_so() {
        let mut r = Round::default();
        r.fold(&json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"write_file"}}));
        r.fold(&json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a"}}));
        assert_eq!(r.fold(&json!({"type":"content_block_stop","index":0})), vec![Step::ToolArgs { id: "t".into(), input: json!({}) }]);
        assert_eq!(r.blocks()[0]["inputTruncated"], true);
        assert!(r.for_api()[0].get("inputTruncated").is_none());
    }

    /// @covers THINK-01, THINK-03
    #[test]
    fn thinking_comes_back_whole_with_its_signature_and_no_scaffolding() {
        let mut r = Round::default();
        r.fold(&json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}));
        assert_eq!(r.fold(&json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}})), vec![Step::ThinkingStart, Step::Thinking("hm".into())]);
        r.fold(&json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}));
        assert_eq!(r.fold(&json!({"type":"content_block_stop","index":0})), vec![Step::ThinkingEnd]);
        assert_eq!(r.for_api(), vec![json!({"type":"thinking","thinking":"hm","signature":"sig"})]);
    }

    #[test]
    fn an_error_event_names_its_type() {
        let mut r = Round::default();
        let s = r.fold(&json!({"type":"error","error":{"type":"overloaded_error","message":"x"}}));
        assert!(matches!(&s[0], Step::Error { error_type, .. } if error_type == "overloaded_error"));
        assert!(!r.emitted);
    }
}
