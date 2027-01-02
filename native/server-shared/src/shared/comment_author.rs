//! `shared/comment-author.ts`: who spoke, as something a person can read.

use serde::Serialize;

use crate::shared::types::{is_js_space, js_head, js_len, js_trim, wire_enum};

pub const AGENT_AUTHOR_PREFIX: &str = "agent:";
pub const GUEST_AUTHOR_PREFIX: &str = "guest:";
/// The generic agent: no id known, or the stored author was not a name.
pub const AGENT_AUTHOR: &str = "agent";
pub const UNKNOWN_AGENT_ID: &str = "unknown";
pub const UNIDENTIFIED_AGENT_ID: &str = "unidentified";
pub const AGENT_ID_SHORT_CHARS: usize = 8;
pub const AUTHOR_NAME_MAX_CHARS: usize = 24;
pub const AUTHOR_NAME_MAX_WORDS: usize = 3;
pub const RESERVED_AUTHORS: [&str; 4] = ["user", "system", "dispatcher", "verifier"];

wire_enum! {
    CommentAuthorKind {
        User = "user",
        System = "system",
        Dispatcher = "dispatcher",
        Verifier = "verifier",
        Agent = "agent",
        Guest = "guest",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAuthorLabel {
    pub kind: CommentAuthorKind,
    /// Never empty, never a sentence, never cut mid-word.
    pub label: String,
    pub agent_id: Option<String>,
    pub guest_device_id: Option<String>,
    /// True when `label` is not the stored author verbatim.
    pub derived: bool,
}

/// The actor a write is recorded under.
pub fn recorded_actor<'a>(actor: &'a str, by: Option<&str>) -> &'a str {
    let signer = js_trim(by.unwrap_or(""));
    if signer == AGENT_AUTHOR || signer.starts_with(AGENT_AUTHOR_PREFIX) {
        "agent"
    } else {
        actor
    }
}

/// The one shape of an agent signature: `agent:<id>`, no white space.
pub fn agent_author(id: Option<&str>) -> String {
    let clean: String = id.unwrap_or("").chars().filter(|&c| !is_js_space(c)).collect();
    format!("{AGENT_AUTHOR_PREFIX}{}", if clean.is_empty() { UNKNOWN_AGENT_ID } else { &clean })
}

/// The canonical form of an agent signature (`/^\s*agent\s*:(.*)$/is`).
pub fn canonical_agent_author(author: Option<&str>) -> Option<String> {
    let rest = author.unwrap_or("").trim_start_matches(is_js_space);
    let word = rest.get(..5).filter(|w| w.eq_ignore_ascii_case("agent"))?;
    let id = rest[word.len()..].trim_start_matches(is_js_space).strip_prefix(':')?;
    Some(agent_author(Some(id)))
}

/// Did the agent write this comment?
pub fn is_agent_author(author: Option<&str>) -> bool {
    comment_author_label(author).kind == CommentAuthorKind::Agent
}

/// The same predicate for SQL. `column` is a trusted identifier, never input.
pub fn agent_author_sql(column: Option<&str>) -> String {
    let column = column.unwrap_or("author");
    let roles = RESERVED_AUTHORS.map(|r| format!("'{r}'")).join(", ");
    let normalized = format!("LOWER(TRIM(COALESCE({column}, ''), ' ' || char(9) || char(10) || char(13)))");
    format!("({normalized} NOT IN ({roles}) AND {normalized} NOT LIKE '{GUEST_AUTHOR_PREFIX}%')")
}

/// One line, few words, short.
fn looks_like_name(trimmed: &str) -> bool {
    if trimmed.is_empty() || js_len(trimmed) > AUTHOR_NAME_MAX_CHARS || trimmed.contains(['\n', '\r']) {
        return false;
    }
    trimmed.split(is_js_space).filter(|w| !w.is_empty()).count() <= AUTHOR_NAME_MAX_WORDS
}

/// The display record for a stored `task_comments.author`.
pub fn comment_author_label(author: Option<&str>) -> CommentAuthorLabel {
    let trimmed = js_trim(author.unwrap_or(""));
    let lower = trimmed.to_lowercase();
    let record = |kind, label: &str, derived| CommentAuthorLabel {
        kind,
        label: label.to_string(),
        agent_id: None,
        guest_device_id: None,
        derived,
    };

    if RESERVED_AUTHORS.contains(&lower.as_str()) {
        if let Some(role) = CommentAuthorKind::parse(&lower) {
            return record(role, &lower, Some(lower.as_str()) != author);
        }
    }
    // Both prefixes are ASCII and six bytes long: a match of the lower-cased
    // text is a match of the text itself.
    if lower.starts_with(GUEST_AUTHOR_PREFIX) {
        let id = trimmed.get(GUEST_AUTHOR_PREFIX.len()..).map_or("", js_trim);
        let mut label = record(CommentAuthorKind::Guest, "guest", true);
        label.guest_device_id = (!id.is_empty()).then(|| id.to_string());
        return label;
    }
    if lower.starts_with(AGENT_AUTHOR_PREFIX) {
        let id = trimmed.get(AGENT_AUTHOR_PREFIX.len()..).map_or("", js_trim);
        if id.is_empty() {
            return record(CommentAuthorKind::Agent, AGENT_AUTHOR, true);
        }
        let short = js_head(id, AGENT_ID_SHORT_CHARS);
        let mut label = record(CommentAuthorKind::Agent, &format!("{AGENT_AUTHOR} {short}"), true);
        label.agent_id = Some(id.to_string());
        return label;
    }
    if looks_like_name(trimmed) {
        return record(CommentAuthorKind::Agent, trimmed, Some(trimmed) != author);
    }
    record(CommentAuthorKind::Agent, AGENT_AUTHOR, true)
}
