//! The text the CLI injects in a `user` event after a `Skill` call
//! (`providers/claude/user-event-text.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use super::js::trim;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillBody {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_dir: Option<String>,
    pub body: String,
}

static BASE_DIR: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^Base directory for this skill:[ \t]*([^\n]*)\r?\n\r?\n((?s:.*))$").ok());

/// The skill's body without the technical header; `None` when nothing is left.
pub fn skill_body_from_injected_text(text: &str) -> Option<SkillBody> {
    let found = BASE_DIR.as_ref().and_then(|re| re.captures(text));
    let group = |i| found.as_ref().and_then(|c| c.get(i)).map(|m| m.as_str());
    let body = trim(group(2).unwrap_or(text));
    if body.is_empty() {
        return None;
    }
    let base_dir = group(1).map(trim).filter(|d| !d.is_empty()).map(str::to_owned);
    Some(SkillBody { base_dir, body: body.to_owned() })
}
