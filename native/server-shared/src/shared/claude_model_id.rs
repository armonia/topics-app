//! `shared/claude-model-id.ts`: Claude ids read as family + version.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::shared::types::{js_trim, wire_enum, JS_SPACE};

wire_enum! {
    ClaudeFamily {
        Opus = "opus",
        Sonnet = "sonnet",
        Haiku = "haiku",
        Fable = "fable",
        Mythos = "mythos",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ClaudeModelId {
    pub family: ClaudeFamily,
    pub major: u32,
    pub minor: u32,
    /// Version as one comparable number: 5.6 is 506.
    pub rank: u32,
}

static ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\Aclaude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?\z").expect("a constant pattern")
});
pub(crate) static WINDOW_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"\[[^\]]*\]{JS_SPACE}*\z")).expect("a constant pattern"));

/// `claude-opus-5-6`, `…[1m]`, `…-20251001`; `None` for anything else.
pub fn parse_claude_model_id(id: &str) -> Option<ClaudeModelId> {
    let lower = js_trim(id).to_lowercase();
    let bare = WINDOW_SUFFIX.replace(&lower, "");
    let m = ID_RE.captures(&bare)?;
    let family = ClaudeFamily::parse(&m[1])?;
    let major: u32 = m[2].parse().ok()?;
    let minor: u32 = match m.get(3) {
        Some(minor) => minor.as_str().parse().ok()?,
        None => 0,
    };
    Some(ClaudeModelId { family, major, minor, rank: major * 100 + minor })
}

/// The key naming the newest version of `family`.
pub fn newest_key_of_family<'a>(family: ClaudeFamily, keys: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    let mut best: Option<(&str, u32)> = None;
    for key in keys {
        let Some(parsed) = parse_claude_model_id(key).filter(|p| p.family == family) else { continue };
        if best.is_none_or(|(_, rank)| parsed.rank > rank) {
            best = Some((key, parsed.rank));
        }
    }
    best.map(|(key, _)| key)
}

/// The row to use for a Claude id newer than every row of its family.
pub fn newer_than_table_key<'a>(id: &str, keys: &[&'a str]) -> Option<&'a str> {
    let parsed = parse_claude_model_id(id)?;
    let newest = newest_key_of_family(parsed.family, keys.iter().copied())?;
    (parsed.rank > parse_claude_model_id(newest)?.rank).then_some(newest)
}

static WARNED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// One line per id and process: a guessed row must be visible.
pub fn warn_guessed_row(what: &str, id: &str, row: &str) {
    let first = WARNED.lock().unwrap_or_else(|e| e.into_inner()).insert(format!("{what}:{id}"));
    if first {
        eprintln!("[models] {id}: no {what} row yet, using {row} (newest of the same family)");
    }
}

/// The newest tested id of each family.
pub struct ClaudeNewest {
    pub opus: &'static str,
    pub sonnet: &'static str,
    pub haiku: &'static str,
    pub fable: &'static str,
}

pub const CLAUDE_NEWEST: ClaudeNewest =
    ClaudeNewest { opus: "claude-opus-5-6", sonnet: "claude-sonnet-5-6", haiku: "claude-haiku-5-5", fable: "claude-fable-5-2" };
