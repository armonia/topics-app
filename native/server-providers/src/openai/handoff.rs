//! `handoff.ts`: what a CLI session that starts from scratch is told about the
//! chat so far. The work travels with the words, within a budget, and what
//! does not fit is named.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::js;

use super::ports::HandoffSource;
use super::text;
use crate::api::{ChatMessage, ChatRole};
use crate::core::stop_reason::pattern;

/// How much of the new session's window the handoff may take, in estimated tokens.
pub const HANDOFF_BUDGET_TOKENS: f64 = 60_000.0;
const MAX_FIT_ROUNDS: usize = 4;
/// The cap of the text fallback, used when the store has nothing.
const LEGACY_TURN_CAP: usize = 20;
const TOOL_INPUT_CHARS: usize = 400;
const TOOL_RESULT_HEAD_CHARS: usize = 1_500;
const TOOL_RESULT_TAIL_CHARS: usize = 500;
const READ_MORE: &str = "the Topics tool `read_chat_messages` reads the full chat";

/// The notice `compact` appends to the opening request when it cuts turns.
static DROPPED_NOTICE: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(r"{}*\[([0-9]+) earlier messages of this conversation were removed[^\]]*\]", text::SPACE))
});

/// With `tail` 0 the whole text follows the head again, as `slice(-0)` does in Bun.
fn clip(value: &str, head: usize, tail: usize) -> String {
    let len = text::len(value);
    if len <= head + tail {
        return value.to_string();
    }
    let ending = if tail == 0 { value.to_string() } else { text::slice(value, len - tail, len) };
    format!("{}\n[... {} chars omitted ...]\n{ending}", text::slice(value, 0, head), len - head - tail)
}

fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn result_text(content: Option<&Value>) -> String {
    match content {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|b| match str_of(b, "type") {
                Some("text") => str_of(b, "text").unwrap_or("").to_string(),
                Some("image") => "[image]".to_string(),
                _ => String::new(),
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Some(other) => js::stringify(other),
    }
}

/// `text.replace(/^/gm, "  ")`.
fn indent(value: &str) -> String {
    let mut out = String::from("  ");
    for c in value.chars() {
        out.push(c);
        if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            out.push_str("  ");
        }
    }
    out
}

/// One turn written out. Thinking blocks stay out.
fn render_turn(turn: &Value, names: &mut HashMap<String, String>, dropped_marker: &str) -> String {
    if let Some(content) = str_of(turn, "content") {
        return text::trim_end(&DROPPED_NOTICE.replacen(content, 1, "")).to_string();
    }
    let mut out: Vec<String> = Vec::new();
    for block in turn["content"].as_array().into_iter().flatten() {
        match str_of(block, "type") {
            Some("text") => out.extend(str_of(block, "text").filter(|t| !t.is_empty()).map(String::from)),
            Some("tool_use") => {
                let name = str_of(block, "name");
                if let (Some(id), Some(name)) = (str_of(block, "id").filter(|s| !s.is_empty()), name.filter(|s| !s.is_empty())) {
                    names.insert(id.to_string(), name.to_string());
                }
                let input = block.get("input").filter(|i| !i.is_null()).map(js::stringify).unwrap_or_else(|| "{}".into());
                out.push(format!("- tool `{}` {}", name.unwrap_or("?"), clip(&input, TOOL_INPUT_CHARS, 0)));
            }
            Some("tool_result") => {
                let result = result_text(block.get("content"));
                // An emptied result is not written: the heading already says so.
                if result == dropped_marker {
                    continue;
                }
                let name = str_of(block, "tool_use_id").and_then(|id| names.get(id)).map(String::as_str).unwrap_or("tool");
                let failed = match block.get("is_error") {
                    None | Some(Value::Null | Value::Bool(false)) => "",
                    _ => " (error)",
                };
                let body = indent(&clip(&result, TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_TAIL_CHARS));
                out.push(format!("- result of `{name}`{failed}:\n{body}"));
            }
            _ => {}
        }
    }
    out.join("\n")
}

/// The handoff as text, from a rebuilt history already cut to the budget.
pub fn render_handoff(turns: &[Value], dropped_turns: u64, shortened: bool, dropped_marker: &str) -> String {
    let mut names = HashMap::new();
    let mut lines = vec!["# Conversation so far".to_string()];
    if dropped_turns > 0 {
        lines.push(String::new());
        lines.push(format!("> _({dropped_turns} earlier messages are not shown and older tool results are shortened to fit the context; {READ_MORE}.)_"));
    } else if shortened {
        lines.push(String::new());
        lines.push(format!("> _(Older tool results are shortened to fit the context; {READ_MORE}.)_"));
    }
    for turn in turns {
        // A `user` row made only of tool results is not the person speaking.
        let only_results = turn["content"]
            .as_array()
            .is_some_and(|c| !c.is_empty() && c.iter().all(|b| str_of(b, "type") == Some("tool_result")));
        let body = render_turn(turn, &mut names, dropped_marker);
        if text::trim(&body).is_empty() {
            continue;
        }
        lines.push(String::new());
        if !only_results {
            lines.push(if str_of(turn, "role") == Some("user") { "## User" } else { "## Assistant" }.to_string());
            lines.push(String::new());
        }
        lines.push(body);
    }
    lines.join("\n")
}

/// How many rows `compact` cut, from the notice it leaves on the first one.
fn dropped_from(turns: &[Value]) -> u64 {
    let head = turns.first().and_then(|t| str_of(t, "content")).unwrap_or("");
    DROPPED_NOTICE.captures(head).and_then(|c| c[1].parse().ok()).unwrap_or(0)
}

/// The handoff of this session from the store, `None` when it has no prior turns.
pub fn handoff_from_store(source: &dyn HandoffSource, session_key: &str, budget_tokens: Option<f64>, message_rows: Option<u64>) -> Option<String> {
    let turns = source.rehydrate(session_key, message_rows.unwrap_or(1));
    if turns.is_empty() {
        return None;
    }
    let target = budget_tokens.unwrap_or(HANDOFF_BUDGET_TOKENS);
    let marker = source.dropped_marker();
    // The budget is checked on the text: write, measure, compact tighter.
    let mut budget = target;
    let mut written = String::new();
    for _ in 0..MAX_FIT_ROUNDS {
        let cut = source.compact_to_budget(session_key, &turns, budget);
        let shortened = cut.messages.iter().any(|m| {
            m["content"].as_array().is_some_and(|c| c.iter().any(|b| str_of(b, "type") == Some("tool_result") && result_text(b.get("content")) == marker))
        });
        let dropped = match dropped_from(&cut.messages) {
            0 => cut.dropped_messages,
            noticed => noticed,
        };
        written = render_handoff(&cut.messages, dropped, shortened, &marker);
        let used = source.estimate_tokens(&[json!({ "role": "user", "content": written })]);
        if used <= target {
            break;
        }
        budget = (budget * (target / used) * 0.9).floor();
    }
    Some(written)
}

/// The last turns of the history the route handed over.
fn legacy_transcript(conversational: &[&ChatMessage]) -> String {
    let kept = &conversational[conversational.len().saturating_sub(LEGACY_TURN_CAP)..];
    let mut lines = vec!["# Conversation so far".to_string()];
    if kept.len() < conversational.len() {
        lines.push(String::new());
        lines.push(format!("> _(Earlier {} turns omitted; only the most recent {} are shown.)_", conversational.len() - kept.len(), kept.len()));
    }
    for message in kept {
        let heading = if message.role == ChatRole::User { "## User" } else { "## Assistant" };
        lines.extend([String::new(), heading.to_string(), String::new(), message.content.clone()]);
    }
    lines.join("\n")
}

/// The preamble of a fresh CLI turn: pinned context first, always whole, then
/// the conversation from the store or from `history`. Empty when there is
/// nothing to hand over.
pub fn fresh_session_preamble(source: &dyn HandoffSource, session_key: &str, history: &[ChatMessage]) -> String {
    let system: Vec<&ChatMessage> = history.iter().filter(|m| m.role == ChatRole::System).collect();
    let conversational: Vec<&ChatMessage> = history.iter().filter(|m| m.role != ChatRole::System).collect();
    let stored = handoff_from_store(source, session_key, None, None);
    if stored.is_none() && conversational.is_empty() && system.is_empty() {
        return String::new();
    }
    let conversation = stored.unwrap_or_else(|| legacy_transcript(&conversational));
    if system.is_empty() {
        return conversation;
    }
    // The heading stays first: context blocks go right under it.
    let mut rest = conversation.split('\n');
    let mut lines = vec![rest.next().unwrap_or("").to_string(), String::new()];
    for message in system {
        lines.extend([format!("## Context\n\n{}", message.content), String::new()]);
    }
    lines.extend(rest.map(String::from));
    collapse_blank_lines(&lines.join("\n"))
}

/// `.replace(/\n{3,}/g, "\n\n")`.
fn collapse_blank_lines(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut run = 0;
    for c in value.chars() {
        run = if c == '\n' { run + 1 } else { 0 };
        if run <= 2 {
            out.push(c);
        }
    }
    out
}
