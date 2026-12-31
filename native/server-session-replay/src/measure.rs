//! The weight of a request, and what the prompt cache would have kept of it.
//!
//! Tokens are characters / 3.5, as in `scripts/bench/first-request.ts`: good to
//! compare a request with another one, not to read a bill.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

use serde_json::Value;

const CHARS_PER_TOKEN: f64 = 3.5;
/// How many blocks before a mark the API looks at for something already written.
const LOOKBACK: usize = 20;

pub fn tokens(chars: usize) -> usize {
    (chars as f64 / CHARS_PER_TOKEN).ceil() as usize
}

/// One piece of a request, in the order the cache reads it: tools, system, messages.
struct Piece {
    place: String,
    part: Part,
    chars: usize,
    /// Of this piece and of all that comes before it.
    prefix: u64,
    marked: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Part {
    Tools,
    System,
    Messages,
}

fn blocks(content: &Value) -> Vec<Value> {
    match content {
        Value::String(text) => vec![serde_json::json!({ "type": "text", "text": text })],
        Value::Array(list) => list.clone(),
        _ => Vec::new(),
    }
}

fn pieces(body: &Value) -> Vec<Piece> {
    let mut raw: Vec<(String, Part, Value)> = Vec::new();
    // A deferred tool is out of the prompt until it is searched for.
    for tool in body["tools"].as_array().into_iter().flatten().filter(|t| t["defer_loading"] != true) {
        raw.push((format!("tool {}", tool["name"].as_str().unwrap_or("?")), Part::Tools, tool.clone()));
    }
    for (n, block) in blocks(&body["system"]).into_iter().enumerate() {
        raw.push((format!("system block {n}"), Part::System, block));
    }
    for (n, message) in body["messages"].as_array().into_iter().flatten().enumerate() {
        for (m, block) in blocks(&message["content"]).into_iter().enumerate() {
            raw.push((format!("message {n} ({}) block {m}", message["role"].as_str().unwrap_or("?")), Part::Messages, block));
        }
    }
    let mut hasher = DefaultHasher::new();
    body["model"].as_str().hash(&mut hasher);
    raw.into_iter()
        .map(|(place, part, mut block)| {
            let marked = block.as_object_mut().is_some_and(|o| o.shift_remove("cache_control").is_some());
            let written = block.to_string();
            (&written, part as u8).hash(&mut hasher);
            let chars = if block["type"] == "text" { block["text"].as_str().map_or(0, |t| t.chars().count()) } else { written.chars().count() };
            Piece { place, part, chars, prefix: hasher.finish(), marked }
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Weight {
    pub tools: usize,
    pub system: usize,
    pub messages: usize,
    /// Read from the cache, written to it, and neither.
    pub read: usize,
    pub written: usize,
    pub fresh: usize,
    /// Where the request stopped being the one before it, when that was inside
    /// what the one before it had left in the cache.
    pub broken_at: Option<String>,
}

impl Weight {
    pub fn total(&self) -> usize {
        self.read + self.written + self.fresh
    }
}

/// The prompt cache of one conversation.
#[derive(Default)]
pub struct Cache {
    written: HashSet<u64>,
    /// The prefixes of the last request, up to its last mark.
    last: Vec<u64>,
}

impl Cache {
    pub fn ask(&mut self, body: &Value) -> Weight {
        let pieces = pieces(body);
        let marks: Vec<usize> = (0..pieces.len()).filter(|n| pieces[*n].marked).collect();
        let kept = marks.iter().rev().find_map(|mark| (mark.saturating_sub(LOOKBACK - 1)..=*mark).rev().find(|n| self.written.contains(&pieces[*n].prefix)));
        let end = marks.last().map_or(0, |mark| mark + 1);
        let kept_end = kept.map_or(0, |n| n + 1);
        let sum = |range: &[Piece]| tokens(range.iter().map(|p| p.chars).sum());
        let of = |part: Part| tokens(pieces.iter().filter(|p| p.part == part).map(|p| p.chars).sum());

        let same = self.last.iter().zip(&pieces).take_while(|(before, now)| **before == now.prefix).count();
        let broken_at = (same < self.last.len()).then(|| pieces.get(same).map_or_else(|| "the end: the request is shorter than the one before".to_string(), |p| p.place.clone()));

        self.written.extend(marks.iter().map(|mark| pieces[*mark].prefix));
        self.last = pieces[..end].iter().map(|p| p.prefix).collect();
        Weight {
            tools: of(Part::Tools),
            system: of(Part::System),
            messages: of(Part::Messages),
            read: sum(&pieces[..kept_end]),
            written: sum(&pieces[kept_end..end.max(kept_end)]),
            fresh: sum(&pieces[end.max(kept_end)..]),
            broken_at,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn body(system: &str, messages: &[&str]) -> Value {
        let last = messages.len() - 1;
        let messages: Vec<Value> = messages
            .iter()
            .enumerate()
            .map(|(n, text)| if n == last { json!({ "role": "user", "content": [{ "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }] }) } else { json!({ "role": "user", "content": text }) })
            .collect();
        json!({ "model": "m", "tools": [{ "name": "bash" }, { "name": "far", "defer_loading": true }], "system": [{ "type": "text", "text": system, "cache_control": { "type": "ephemeral" } }], "messages": messages })
    }

    #[test]
    fn a_request_that_only_grows_reads_what_the_one_before_wrote() {
        let mut cache = Cache::default();
        let long = "x".repeat(3_500);
        let first = cache.ask(&body(&long, &[&long]));
        assert_eq!((first.read, first.fresh, first.broken_at.clone()), (0, 0, None));
        // The mark has moved on and the string is a string again: the same request all the same.
        let second = cache.ask(&body(&long, &[&long, "more"]));
        assert_eq!((second.read, second.broken_at), (first.total(), None));
        assert!(second.written < 5);
    }

    #[test]
    fn a_system_prompt_that_moves_costs_the_whole_request_and_is_named() {
        let mut cache = Cache::default();
        let long = "x".repeat(3_500);
        cache.ask(&body(&long, &[&long]));
        let moved = cache.ask(&body(&format!("12:01 {long}"), &[&long, "more"]));
        assert_eq!((moved.read, moved.broken_at.as_deref()), (0, Some("system block 0")));
    }

    #[test]
    fn a_change_in_an_old_message_keeps_the_system_prompt_only() {
        let mut cache = Cache::default();
        let long = "x".repeat(3_500);
        cache.ask(&body(&long, &[&long]));
        let moved = cache.ask(&body(&long, &["other", "more"]));
        assert_eq!(moved.broken_at.as_deref(), Some("message 0 (user) block 0"));
        assert!(moved.read >= tokens(3_500) && moved.read < tokens(7_000));
    }

    #[test]
    fn nothing_marked_is_nothing_kept() {
        let mut cache = Cache::default();
        let plain = json!({ "model": "m", "messages": [{ "role": "user", "content": "x".repeat(350) }] });
        cache.ask(&plain);
        let again = cache.ask(&plain);
        assert_eq!((again.read, again.written, again.fresh), (0, 0, 100));
    }

    #[test]
    fn a_deferred_tool_weighs_nothing() {
        let with = Cache::default().ask(&json!({ "tools": [{ "name": "a" }, { "name": "b", "defer_loading": true }] }));
        let without = Cache::default().ask(&json!({ "tools": [{ "name": "a" }] }));
        assert_eq!(with.tools, without.tools);
    }
}
