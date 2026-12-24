//! `shared/agent-card-contract.ts`.

use super::js_text::{len, trim};

const MIN_CONTEXT_CHARS: usize = 20;
pub const INCOMPLETE_CARD_NOTICE_PREFIX: &str = "Incomplete card:";
pub const PERSON_SOURCE_PREFIXES: [&str; 2] = ["message:", "reminder:"];
pub const REMINDER_SYNC_SOURCE: &str = "task-sync";
pub const AUTOMATION_CARD_REFUSAL: &str = "No card without a reason. An automated card is born only if it blocks another card (`blocks`: the id), comes from a person's request (`source`: `message:<id>` or `reminder:<id>`), or is a defect users see (`kind: \"product\"`). A cure that blocks nothing is not a card: note it in your report, or comment on the card that causes it.";

/// The gaps (`context`, `directory`, `bar`, `source`) of a card an agent opens.
pub fn agent_card_gaps(description: Option<&str>, bar: Option<&str>, source: Option<&str>, has_directory: bool) -> Vec<&'static str> {
    let blank = |v: Option<&str>| trim(v.unwrap_or("")).is_empty();
    let mut gaps = Vec::new();
    if len(trim(description.unwrap_or(""))) < MIN_CONTEXT_CHARS {
        gaps.push("context");
    }
    if !has_directory {
        gaps.push("directory");
    }
    if blank(bar) {
        gaps.push("bar");
    }
    if blank(source) {
        gaps.push("source");
    }
    gaps
}

pub fn is_reminder_sync_source(source: Option<&str>) -> bool {
    let lower = trim(source.unwrap_or("")).to_lowercase();
    lower == REMINDER_SYNC_SOURCE || lower.starts_with("task-sync:")
}

/// Why an automated card may be born: `blocks`, `request`, `product`, or nothing.
pub fn automation_card_reason(blocks: Option<&str>, source: Option<&str>, kind: Option<&str>) -> Option<&'static str> {
    if !trim(blocks.unwrap_or("")).is_empty() {
        return Some("blocks");
    }
    let source = trim(source.unwrap_or("")).to_lowercase();
    if PERSON_SOURCE_PREFIXES.iter().any(|p| source.starts_with(p) && source.len() > p.len()) || is_reminder_sync_source(Some(&source)) {
        return Some("request");
    }
    (trim(kind.unwrap_or("")).to_lowercase() == "product").then_some("product")
}
