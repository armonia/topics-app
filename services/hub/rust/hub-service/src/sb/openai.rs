//! The OpenAI-compatible route (openaiToMessages, messagesToOpenai, createOpenaiSseTranslator of dashboard.mjs).
//! `/chat/completions` cannot carry the Claude Code identity as a separate first system block (measured 08/17: 429),
//! so the request is translated onto `/v1/messages` and the answer translated back, JSON or SSE.
use super::proxy::CLAUDE_CODE_SYSTEM_PROMPT;
use serde_json::{Map, Value, json};

const TOOL_ALIAS_PREFIX: &str = "sbt_";
const LEGACY_TOOL_ALIAS_PREFIX: &str = "vdmt_"; // legacy-alias

pub fn is_openai_route(url: &str) -> bool {
    url.contains("/chat/completions")
}

/// `^mcp_(?!_)[A-Za-z]`: reserved upstream, a declaration of one 400s the whole request.
fn is_reserved(n: &str) -> bool {
    n.strip_prefix("mcp_").and_then(|r| r.chars().next()).is_some_and(|c| c.is_ascii_alphabetic())
}

pub fn alias_tool(n: &str) -> String {
    if is_reserved(n) { format!("{TOOL_ALIAS_PREFIX}{n}") } else { n.to_string() }
}

pub fn unalias_tool(n: &str) -> String {
    for p in [TOOL_ALIAS_PREFIX, LEGACY_TOOL_ALIAS_PREFIX] {
        if let Some(r) = n.strip_prefix(p) {
            return r.to_string();
        }
    }
    n.to_string()
}

fn text_of(c: Option<&Value>) -> String {
    match c {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|b| b.as_str().map(String::from).unwrap_or_else(|| b.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string())).collect(),
        _ => String::new(),
    }
}

/// OpenAI chat body -> Messages body; None when it should not be touched.
pub fn openai_to_messages(p: &Value) -> Option<Value> {
    let msgs = p.get("messages")?.as_array()?;
    let mut system = vec![json!({"type": "text", "text": CLAUDE_CODE_SYSTEM_PROMPT})];
    let mut out: Vec<Value> = Vec::new();
    for m in msgs {
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
        let content = text_of(m.get("content"));
        match role {
            "system" => {
                if !content.is_empty() && content != CLAUDE_CODE_SYSTEM_PROMPT {
                    system.push(json!({"type": "text", "text": content}));
                }
            }
            "tool" => {
                let block = json!({"type": "tool_result", "tool_use_id": m.get("tool_call_id").cloned().unwrap_or(Value::Null), "content": content});
                let merge = out.last().is_some_and(|prev| prev["role"] == "user" && prev["content"].get(0).and_then(|b| b.get("type")) == Some(&json!("tool_result")));
                if merge {
                    if let Some(Value::Array(a)) = out.last_mut().and_then(|x| x.get_mut("content")) {
                        a.push(block);
                    }
                } else {
                    out.push(json!({"role": "user", "content": [block]}));
                }
            }
            "assistant" if m.get("tool_calls").and_then(|t| t.as_array()).is_some_and(|t| !t.is_empty()) => {
                let mut blocks = Vec::new();
                if !content.is_empty() {
                    blocks.push(json!({"type": "text", "text": content}));
                }
                for tc in m["tool_calls"].as_array().into_iter().flatten() {
                    let args = tc.pointer("/function/arguments").and_then(|a| a.as_str()).unwrap_or("{}");
                    let input: Value = serde_json::from_str(args).unwrap_or(json!({}));
                    let name = tc.pointer("/function/name").and_then(|n| n.as_str()).unwrap_or("");
                    blocks.push(json!({"type": "tool_use", "id": tc.get("id").cloned().unwrap_or(Value::Null), "name": alias_tool(name), "input": input}));
                }
                out.push(json!({"role": "assistant", "content": blocks}));
            }
            "assistant" | "user" => {
                let c = if m.get("content").is_some_and(|c| c.is_array()) { m["content"].clone() } else { json!(content) };
                out.push(json!({"role": role, "content": c}));
            }
            _ => {}
        }
    }
    if out.is_empty() {
        return None;
    }
    // Two cache breakpoints: the last system block (the stable prefix) and the last-but-one turn.
    if let Some(last) = system.last_mut() {
        if last.get("text").and_then(|t| t.as_str()).is_some_and(|t| t.chars().count() > 200) {
            last["cache_control"] = json!({"type": "ephemeral"});
        }
    }
    if out.len() >= 3 {
        let n = out.len() - 2;
        let anchor = &mut out[n];
        if let Some(s) = anchor.get("content").and_then(|c| c.as_str()).map(String::from) {
            anchor["content"] = json!([{"type": "text", "text": s, "cache_control": {"type": "ephemeral"}}]);
        } else if let Some(Value::Array(a)) = anchor.get_mut("content") {
            if let Some(b) = a.last_mut().filter(|b| b.is_object()) {
                b["cache_control"] = json!({"type": "ephemeral"});
            }
        }
    }
    let mut o = Map::new();
    o.insert("model".into(), p.get("model").cloned().unwrap_or(Value::Null));
    o.insert("max_tokens".into(), p.get("max_tokens").filter(|v| !v.is_null()).or_else(|| p.get("max_completion_tokens").filter(|v| !v.is_null())).cloned().unwrap_or(json!(8192)));
    o.insert("system".into(), Value::Array(system));
    o.insert("messages".into(), Value::Array(out));
    if p.get("stream").is_some_and(truthy) {
        o.insert("stream".into(), json!(true));
    }
    for k in ["temperature", "top_p"] {
        if let Some(v) = p.get(k).filter(|v| v.is_number()) {
            o.insert(k.into(), v.clone());
        }
    }
    if let Some(stop) = p.get("stop").filter(|s| truthy(s)) {
        o.insert("stop_sequences".into(), if stop.is_array() { stop.clone() } else { json!([stop]) });
    }
    if let Some(tools) = p.get("tools").and_then(|t| t.as_array()).filter(|t| !t.is_empty()) {
        let t: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let f = t.get("function")?;
                let name = f.get("name")?.as_str().filter(|n| !n.is_empty())?;
                Some(json!({"name": alias_tool(name), "description": f.get("description").and_then(|d| d.as_str()).unwrap_or(""), "input_schema": f.get("parameters").filter(|x| !x.is_null()).cloned().unwrap_or(json!({"type": "object", "properties": {}}))}))
            })
            .collect();
        o.insert("tools".into(), Value::Array(t));
    }
    if let Some(tc) = p.get("tool_choice").filter(|t| truthy(t)) {
        match tc.as_str() {
            Some("auto") => {
                o.insert("tool_choice".into(), json!({"type": "auto"}));
            }
            Some("required") => {
                o.insert("tool_choice".into(), json!({"type": "any"}));
            }
            Some("none") => {
                o.remove("tools");
            }
            _ => {
                if let Some(n) = tc.pointer("/function/name").and_then(|n| n.as_str()) {
                    o.insert("tool_choice".into(), json!({"type": "tool", "name": alias_tool(n)}));
                }
            }
        }
    }
    Some(Value::Object(o))
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn finish(stop: Option<&str>) -> &'static str {
    match stop {
        Some("max_tokens") => "length",
        Some("tool_use") => "tool_calls",
        _ => "stop",
    }
}

fn now_sec() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Messages response -> OpenAI chat completion; usage reports the true prompt total, cache included.
pub fn messages_to_openai(msg: &Value) -> Value {
    let blocks = msg.get("content").and_then(|c| c.as_array()).cloned().unwrap_or_default();
    let text: String = blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
    let calls: Vec<Value> = blocks
        .iter()
        .filter(|b| b["type"] == "tool_use")
        .enumerate()
        .map(|(i, b)| json!({"index": i, "id": b["id"], "type": "function", "function": {"name": unalias_tool(b["name"].as_str().unwrap_or("")), "arguments": serde_json::to_string(b.get("input").filter(|x| !x.is_null()).unwrap_or(&json!({}))).unwrap_or_default()}}))
        .collect();
    let u = msg.get("usage").cloned().unwrap_or(json!({}));
    let g = |k: &str| u.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let (inp, out, cr, cw) = (g("input_tokens"), g("output_tokens"), g("cache_read_input_tokens"), g("cache_creation_input_tokens"));
    let mut message = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) }});
    if !calls.is_empty() {
        message["tool_calls"] = Value::Array(calls);
    }
    let n = super::acct::num;
    json!({
        "id": msg.get("id").cloned().unwrap_or(Value::Null), "object": "chat.completion", "created": now_sec(), "model": msg.get("model").cloned().unwrap_or(Value::Null),
        "choices": [{"index": 0, "message": message, "finish_reason": finish(msg.get("stop_reason").and_then(|s| s.as_str()))}],
        "usage": {"prompt_tokens": n(inp + cr + cw), "completion_tokens": n(out), "total_tokens": n(inp + cr + cw + out), "prompt_tokens_details": {"cached_tokens": n(cr)}, "cache_creation_input_tokens": n(cw), "cache_read_input_tokens": n(cr)},
    })
}

/// Anthropic SSE -> OpenAI SSE. Only text_delta becomes content: a thinking_delta forwarded as content would be the
/// "200 with empty content" symptom.
pub struct SseTranslator {
    id: String,
    created: u64,
    model: Value,
    buf: String,
    sent_role: bool,
    tool_index: std::collections::HashMap<i64, usize>,
    next_tool: usize,
}

impl SseTranslator {
    pub fn new(model: Value) -> SseTranslator {
        let id = format!("chatcmpl-{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        SseTranslator { id, created: now_sec(), model, buf: String::new(), sent_role: false, tool_index: Default::default(), next_tool: 0 }
    }

    fn frame(&self, delta: Value, finish: Option<&str>) -> String {
        format!("data: {}\n\n", json!({"id": self.id, "object": "chat.completion.chunk", "created": self.created, "model": self.model, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}))
    }

    fn role(&mut self, out: &mut String) {
        if !self.sent_role {
            self.sent_role = true;
            out.push_str(&self.frame(json!({"role": "assistant"}), None));
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> String {
        self.buf.push_str(&String::from_utf8_lossy(chunk));
        let mut out = String::new();
        while let Some(i) = self.buf.find("\n\n") {
            let ev = self.buf[..i].to_string();
            self.buf.drain(..i + 2);
            let Some(data) = ev.lines().find(|l| l.starts_with("data:")) else { continue };
            let Ok(e) = serde_json::from_str::<Value>(data[5..].trim()) else { continue };
            match e["type"].as_str() {
                Some("content_block_start") => {
                    let bt = e.pointer("/content_block/type").and_then(|t| t.as_str());
                    if bt == Some("text") {
                        self.role(&mut out);
                    }
                    if bt == Some("tool_use") {
                        let idx = self.next_tool;
                        self.next_tool += 1;
                        self.tool_index.insert(e["index"].as_i64().unwrap_or(-1), idx);
                        self.role(&mut out);
                        let name = unalias_tool(e.pointer("/content_block/name").and_then(|n| n.as_str()).unwrap_or(""));
                        out.push_str(&self.frame(json!({"tool_calls": [{"index": idx, "id": e.pointer("/content_block/id"), "type": "function", "function": {"name": name, "arguments": ""}}]}), None));
                    }
                }
                Some("content_block_delta") if e.pointer("/delta/type") == Some(&json!("text_delta")) => {
                    self.role(&mut out);
                    out.push_str(&self.frame(json!({"content": e.pointer("/delta/text")}), None));
                }
                Some("content_block_delta") if e.pointer("/delta/type") == Some(&json!("input_json_delta")) => {
                    if let Some(idx) = self.tool_index.get(&e["index"].as_i64().unwrap_or(-1)).copied() {
                        out.push_str(&self.frame(json!({"tool_calls": [{"index": idx, "function": {"arguments": e.pointer("/delta/partial_json").and_then(|p| p.as_str()).unwrap_or("")}}]}), None));
                    }
                }
                Some("message_delta") if e.pointer("/delta/stop_reason").is_some_and(|s| !s.is_null()) => {
                    out.push_str(&self.frame(json!({}), Some(finish(e.pointer("/delta/stop_reason").and_then(|s| s.as_str())))));
                }
                Some("message_stop") => out.push_str("data: [DONE]\n\n"),
                Some("error") => out.push_str(&format!("data: {}\n\n", json!({"error": e["error"]}))),
                _ => {}
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_translation() {
        let p = json!({"model": "claude-sonnet-4-5", "stream": true, "messages": [
            {"role": "system", "content": "be brief"},
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "function": {"name": "mcp_call", "arguments": "{\"a\":1}"}}]},
            {"role": "tool", "tool_call_id": "c1", "content": "ok"},
            {"role": "tool", "tool_call_id": "c2", "content": "ok2"},
        ], "tools": [{"function": {"name": "mcp_call", "parameters": {"type": "object"}}}], "tool_choice": "required"});
        let m = openai_to_messages(&p).unwrap();
        assert_eq!(m["system"][0]["text"], CLAUDE_CODE_SYSTEM_PROMPT);
        assert_eq!(m["system"][1]["text"], "be brief");
        assert_eq!(m["max_tokens"], 8192);
        assert_eq!(m["stream"], true);
        assert_eq!(m["messages"][1]["content"][0]["name"], "sbt_mcp_call");
        assert_eq!(m["messages"][2]["content"].as_array().unwrap().len(), 2);
        assert_eq!(m["messages"][1]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(m["tools"][0]["name"], "sbt_mcp_call");
        assert_eq!(m["tool_choice"]["type"], "any");
        assert!(openai_to_messages(&json!({"messages": [{"role": "system", "content": "x"}]})).is_none());
    }

    #[test]
    fn response_translation() {
        let r = messages_to_openai(&json!({"id": "m", "model": "x", "stop_reason": "tool_use", "content": [{"type": "text", "text": "a"}, {"type": "tool_use", "id": "t", "name": "sbt_mcp_x", "input": {"k": 1}}], "usage": {"input_tokens": 3, "output_tokens": 2, "cache_read_input_tokens": 10}}));
        assert_eq!(r["choices"][0]["finish_reason"], "tool_calls");
        assert_eq!(r["choices"][0]["message"]["tool_calls"][0]["function"]["name"], "mcp_x");
        assert_eq!(r["usage"]["prompt_tokens"], 13);
        assert_eq!(r["usage"]["total_tokens"], 15);
    }

    #[test]
    fn sse_translation() {
        let mut t = SseTranslator::new(json!("m"));
        let s = t.feed(b"data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ci\"}}\n\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"x\"}}\n\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\ndata: {\"type\":\"message_st");
        assert!(s.contains("\"role\":\"assistant\""));
        assert!(s.contains("\"content\":\"ci\""));
        assert!(s.contains("\"finish_reason\":\"stop\""));
        assert!(!s.contains("[DONE]"));
        assert_eq!(s.matches("data:").count(), 3);
        assert_eq!(t.feed(b"op\"}\n\n"), "data: [DONE]\n\n");
    }
}
