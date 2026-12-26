//! `shared/comment-author.ts`: who signed a comment.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::js_text::{head, is_space, len, pattern, trim};

pub const AGENT_AUTHOR_PREFIX: &str = "agent:";
pub const GUEST_AUTHOR_PREFIX: &str = "guest:";
pub const AGENT_AUTHOR: &str = "agent";
pub const UNKNOWN_AGENT_ID: &str = "unknown";
pub const UNIDENTIFIED_AGENT_ID: &str = "unidentified";
pub const AGENT_ID_SHORT_CHARS: usize = 8;
pub const AUTHOR_NAME_MAX_CHARS: usize = 24;
pub const AUTHOR_NAME_MAX_WORDS: usize = 3;
pub const RESERVED_AUTHORS: [&str; 4] = ["user", "system", "dispatcher", "verifier"];

/// `agent` when the signer is an agent, else the actor as it came.
pub fn recorded_actor<'a>(actor: &'a str, by: Option<&str>) -> &'a str {
    let signer = trim(by.unwrap_or(""));
    if signer == AGENT_AUTHOR || signer.starts_with(AGENT_AUTHOR_PREFIX) {
        AGENT_AUTHOR
    } else {
        actor
    }
}

pub fn agent_author(id: Option<&str>) -> String {
    let clean: String = id.unwrap_or("").chars().filter(|c| !is_space(*c)).collect();
    format!("{AGENT_AUTHOR_PREFIX}{}", if clean.is_empty() { UNKNOWN_AGENT_ID } else { &clean })
}

pub fn canonical_agent_author(author: Option<&str>) -> Option<String> {
    static SIGNED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?s)^[{S}]*[aA][gG][eE][nN][tT][{S}]*:(.*)$"));
    SIGNED.captures(author.unwrap_or("")).and_then(|m| m.get(1)).map(|id| agent_author(Some(id.as_str())))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentAuthorLabel {
    /// A reserved role, `agent` or `guest`.
    pub kind: &'static str,
    pub label: String,
    pub agent_id: Option<String>,
    pub guest_device_id: Option<String>,
    pub derived: bool,
}

pub fn comment_author_label(author: Option<&str>) -> CommentAuthorLabel {
    let trimmed = trim(author.unwrap_or(""));
    let lower = trimmed.to_lowercase();
    let made = |kind, label: String, derived| CommentAuthorLabel { kind, label, agent_id: None, guest_device_id: None, derived };
    let after = |n: usize| {
        let units: Vec<u16> = trimmed.encode_utf16().skip(n).collect();
        let rest = String::from_utf16_lossy(&units);
        Some(trim(&rest).to_string()).filter(|r| !r.is_empty())
    };
    if let Some(role) = RESERVED_AUTHORS.iter().find(|r| **r == lower) {
        return made(role, role.to_string(), Some(*role) != author);
    }
    if lower.starts_with(GUEST_AUTHOR_PREFIX) {
        return CommentAuthorLabel { guest_device_id: after(GUEST_AUTHOR_PREFIX.len()), ..made("guest", "guest".into(), true) };
    }
    if lower.starts_with(AGENT_AUTHOR_PREFIX) {
        return match after(AGENT_AUTHOR_PREFIX.len()) {
            None => made("agent", AGENT_AUTHOR.into(), true),
            Some(id) => CommentAuthorLabel {
                label: format!("{AGENT_AUTHOR} {}", head(&id, AGENT_ID_SHORT_CHARS)),
                agent_id: Some(id),
                ..made("agent", String::new(), true)
            },
        };
    }
    let name = !trimmed.is_empty()
        && len(trimmed) <= AUTHOR_NAME_MAX_CHARS
        && !trimmed.contains(['\n', '\r'])
        && trimmed.split(is_space).filter(|w| !w.is_empty()).count() <= AUTHOR_NAME_MAX_WORDS;
    if name {
        made("agent", trimmed.into(), Some(trimmed) != author)
    } else {
        made("agent", AGENT_AUTHOR.into(), true)
    }
}

pub fn is_agent_author(author: Option<&str>) -> bool {
    comment_author_label(author).kind == "agent"
}

/// The same rule inside a query.
pub fn agent_author_sql(column: &str) -> String {
    let roles = RESERVED_AUTHORS.map(|r| format!("'{r}'")).join(", ");
    let normalized = format!("LOWER(TRIM(COALESCE({column}, ''), ' ' || char(9) || char(10) || char(13)))");
    format!("({normalized} NOT IN ({roles}) AND {normalized} NOT LIKE '{GUEST_AUTHOR_PREFIX}%')")
}
