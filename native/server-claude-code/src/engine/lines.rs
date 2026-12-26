//! Bytes into NDJSON lines in linear time (`lib/ndjson-lines.ts`), and the text
//! of a `tool_result` (`shared/tool-result-text.ts`).

use serde_json::Value;
use topics_server_core::js;

/// Cuts arbitrary byte chunks into lines, keeping the absolute byte offset of
/// each. A chunk may end inside a line or inside a UTF-8 sequence.
#[derive(Debug, Default)]
pub struct LineFolder {
    carry: Vec<u8>,
    /// Offset of the first byte of `carry`.
    cursor: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Line {
    pub text: String,
    /// Just past its newline.
    pub end: u64,
    pub start: u64,
}

impl LineFolder {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Line> {
        self.carry.extend_from_slice(chunk);
        let mut lines = Vec::new();
        let mut from = 0;
        while let Some(at) = self.carry.get(from..).and_then(|rest| rest.iter().position(|b| *b == b'\n')) {
            let text = String::from_utf8_lossy(&self.carry[from..from + at]).into_owned();
            let start = self.cursor;
            // Counted on the decoded text, as Bun does.
            self.cursor += text.len() as u64 + 1;
            lines.push(Line { text, end: self.cursor, start });
            from += at + 1;
        }
        self.carry.drain(..from);
        lines
    }

    /// Delivery restarts somewhere else: what is held belongs to another region.
    pub fn reset(&mut self, offset: u64) {
        self.carry.clear();
        self.cursor = offset;
    }
}

/// `toolResultText`: the content of a `tool_result` is a string or blocks.
pub fn tool_result_text(content: &Value) -> String {
    let text_of = |b: &Value| b.get("text").and_then(Value::as_str).map(str::to_owned);
    let is = |b: &Value, kind: &str| b.get("type").and_then(Value::as_str) == Some(kind);
    match content {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Array(blocks) => {
            let mut parts: Vec<String> = Vec::new();
            let mut unknown = 0;
            for block in blocks {
                if let Value::String(s) = block {
                    if !s.is_empty() {
                        parts.push(s.clone());
                    }
                } else if !block.is_object() && !block.is_array() {
                    unknown += 1;
                } else if let Some(text) = text_of(block).filter(|_| is(block, "text")) {
                    if !text.is_empty() {
                        parts.push(text);
                    }
                } else if let Some(name) = block.get("tool_name").and_then(Value::as_str).filter(|_| is(block, "tool_reference")) {
                    parts.push(name.to_owned());
                } else if is(block, "image") {
                    parts.push("[immagine]".into());
                } else if let Some(text) = text_of(block).filter(|t| !t.is_empty()) {
                    parts.push(text);
                } else {
                    unknown += 1;
                }
            }
            if parts.is_empty() {
                return if unknown > 0 { js::stringify(content) } else { String::new() };
            }
            parts.join("\n")
        }
        Value::Object(_) => match text_of(content).filter(|_| is(content, "text")) {
            Some(text) => text,
            None => js::stringify(content),
        },
        other => js::stringify(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lines_keep_their_offsets_across_cuts_inside_a_character() {
        let mut f = LineFolder::default();
        let bytes = "à\nsecond\nthi".as_bytes();
        assert!(f.push(&bytes[..1]).is_empty());
        let lines = f.push(&bytes[1..]);
        assert_eq!(lines[0], Line { text: "à".into(), end: 3, start: 0 });
        assert_eq!(lines[1], Line { text: "second".into(), end: 10, start: 3 });
        f.reset(100);
        assert_eq!(f.push(b"x\n")[0], Line { text: "x".into(), end: 102, start: 100 });
    }

    #[test]
    fn a_result_of_blocks_reads_as_text() {
        let blocks = json!([{"type":"text","text":"a"},{"type":"tool_reference","tool_name":"b"},{"type":"image"}]);
        assert_eq!(tool_result_text(&blocks), "a\nb\n[immagine]");
        assert_eq!(tool_result_text(&json!([{"type":"x"}])), r#"[{"type":"x"}]"#);
    }
}
