//! `lib/codex-transcript-title.ts`: the label of a session, from the prompts
//! in its rollout.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::ports::CodexHost;
use super::util::{head_utf16, trim};
use crate::core::stop_reason::pattern;

const MAX_TITLE_LEN: usize = 80;

#[derive(Debug, Clone, Default)]
pub struct TitleState {
    /// Tracks the current turn.
    pub last_clean: Option<String>,
    /// The fallback of a one-prompt session.
    pub first_user: Option<String>,
}

/// Plumbing the harness injects, not something the person typed.
fn is_harness_markup(text: &str) -> bool {
    text.starts_with('<') || text.starts_with('#') || text.starts_with("The following is the Codex agent history")
}

pub fn scan_lines(state: &mut TitleState, lines: &[&str]) {
    for line in lines {
        let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
        if event["type"] != "event_msg" || event["payload"]["type"] != "user_message" {
            continue;
        }
        let message = trim(event["payload"]["message"].as_str().unwrap_or(""));
        if !message.is_empty() && !is_harness_markup(message) {
            state.first_user.get_or_insert_with(|| message.to_string());
            state.last_clean = Some(message.to_string());
        }
    }
}

static SPACES: LazyLock<Regex> = LazyLock::new(|| pattern(r"[\s\x{FEFF}]+"));

pub fn choose(state: &TitleState) -> Option<String> {
    let chosen = state.last_clean.as_ref().or(state.first_user.as_ref())?;
    Some(head_utf16(trim(&SPACES.replace_all(chosen, " ")), MAX_TITLE_LEN))
}

pub fn derive_session_title(host: &dyn CodexHost, path: &str) -> Option<String> {
    choose(&host.scan_title(path, &scan_lines)?)
}
