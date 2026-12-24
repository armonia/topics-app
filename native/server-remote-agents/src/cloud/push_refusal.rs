//! Did GitHub refuse the session's push? Read only in the output of the
//! `git push` calls themselves: a summary may cite a 403 for any reason.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use super::events::{blocks, text};

static PUSH_DENIED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)requested URL returned error: 403|remote: Permission to \S+ denied|Write access to repository not granted").ok()
});
static GIT_PUSH: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?-u:\b)git(?-u:\b)[^\n;&|]*(?-u:\b)push(?-u:\b)").ok());

fn matches(re: &LazyLock<Option<Regex>>, s: &str) -> bool {
    re.as_ref().is_some_and(|re| re.is_match(s))
}

/// Ids of the session's `git push` calls, and whether GitHub refused one of them.
#[derive(Clone, Debug, Default)]
pub struct PushWatch {
    pub push_calls: HashSet<String>,
    pub push_denied: bool,
}

pub fn watch_push(run: &mut PushWatch, ev: &Value) {
    if !matches!(text(ev, "type"), Some("assistant" | "user")) {
        return;
    }
    for b in blocks(ev) {
        match text(b, "type") {
            Some("tool_use") if text(b, "id").is_some() => {
                let command = b.get("input").and_then(|i| text(i, "command"));
                if let (Some(id), true) = (text(b, "id"), command.is_some_and(|c| matches(&GIT_PUSH, c))) {
                    run.push_calls.insert(id.into());
                }
            }
            Some("tool_result") => {
                let ours = text(b, "tool_use_id").is_some_and(|id| run.push_calls.contains(id));
                // No `is_error` check: `git push 2>&1 | tail` exits 0 on a refusal.
                if ours && b.get("content").is_some_and(|c| matches(&PUSH_DENIED, &c.to_string())) {
                    run.push_denied = true;
                }
            }
            _ => {}
        }
    }
}
