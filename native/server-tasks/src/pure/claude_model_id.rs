//! `shared/claude-model-id.ts`, the parsing only: what the routing rules read.

use std::sync::LazyLock;

use regex::Regex;

use super::js_text::{pattern, trim};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaudeModelId {
    pub family: String,
    pub major: u32,
    pub minor: u32,
    pub rank: u32,
}

pub fn parse_claude_model_id(id: &str) -> Option<ClaudeModelId> {
    static SUFFIX: LazyLock<Regex> = LazyLock::new(|| pattern(r"\[[^\]]*\][{S}]*$"));
    static ID: LazyLock<Regex> = LazyLock::new(|| pattern(r"^claude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?$"));
    let lower = trim(id).to_lowercase();
    let bare = SUFFIX.replace(&lower, "");
    let m = ID.captures(&bare)?;
    let number = |i: usize| m.get(i).map_or(Some(0), |g| g.as_str().parse::<u32>().ok());
    let (major, minor) = (number(2)?, number(3)?);
    Some(ClaudeModelId { family: m.get(1)?.as_str().into(), major, minor, rank: major * 100 + minor })
}
