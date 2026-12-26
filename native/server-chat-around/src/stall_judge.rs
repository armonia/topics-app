//! Turns silence into a verdict instead of a cut (`server/lib/stall-judge.ts`).

use std::future::Future;
use std::sync::LazyLock;

use regex::Regex;

use crate::pty_activity::js_trim;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StallVerdict {
    Alive,
    Stuck,
}

impl StallVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            StallVerdict::Alive => "alive",
            StallVerdict::Stuck => "stuck",
        }
    }
}

// ASCII case folding and word boundaries, as a JavaScript `/i` without `u`.
static ALIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u:\balive\b)").expect("constant pattern"));
static STUCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u:\bstuck\b)").expect("constant pattern"));

/// `None` when the answer names both words or neither.
pub fn parse_stall_verdict(raw: Option<&str>) -> Option<StallVerdict> {
    let text = js_trim(raw.unwrap_or_default());
    if text.is_empty() {
        return None;
    }
    match (ALIVE.is_match(text), STUCK.is_match(text)) {
        (true, false) => Some(StallVerdict::Alive),
        (false, true) => Some(StallVerdict::Stuck),
        _ => None,
    }
}

pub fn build_stall_judge_prompt(transcript_tail: &str) -> String {
    [
        "You are watching one coding-agent session that has gone silent for a while.",
        "Below is the TAIL of its transcript (most recent activity last).",
        "Decide: is the agent still doing real work (thinking, running a long tool, waiting on a human question shown on screen), or is it stuck (repeating the same error, looping with no progress, or waiting on nothing at all)?",
        "",
        "--- transcript tail ---",
        transcript_tail,
        "--- end transcript tail ---",
        "",
        "Answer with EXACTLY ONE WORD, no punctuation, no explanation: \"alive\" if it is still working, \"stuck\" if it is stuck.",
    ]
    .join("\n")
}

/// Never fails: a judge that could not answer is not evidence of anything.
pub async fn judge_stall<F, Fut, E>(complete: F, transcript_tail: &str) -> StallVerdict
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<String, E>>,
{
    match complete(build_stall_judge_prompt(transcript_tail)).await {
        Ok(raw) => parse_stall_verdict(Some(&raw)).unwrap_or(StallVerdict::Alive),
        Err(_) => StallVerdict::Alive,
    }
}
