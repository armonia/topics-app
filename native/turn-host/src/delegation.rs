//! The session's delegation counter (port of `createDelegationTracker`,
//! `server/lib/delegation-policy.ts`). The server sends it in the spec as
//! `delegation: { inline, next }`; the loop observes every tool round, a due
//! nudge rides in the next user message after the results and before the
//! reminder, and `end` hands the state back as `delegation`. A spec without it
//! gets no counter, no nudge and no `delegation` in `end`, as on Bun.
//!
//! Thresholds, tool names and wording are copies of the TypeScript ones: the
//! contract (`turn-host-contract.test.ts`) asserts the exact nudge text from
//! `delegationNudgeText`, so a change on one side shows up as a red run.

use serde_json::{json, Value};

/// `DELEGATION_NUDGE.everyInlineCalls`.
const EVERY_INLINE_CALLS: u64 = 25;
/// `DELEGATION_NUDGE.minContextTokens`.
const MIN_CONTEXT_TOKENS: u64 = 120_000;
/// Below the minimum context the counter looks again this many calls later.
const RECHECK_AFTER: u64 = 5;

/// The tool names `INLINE_WORK_TOOL` matches without the optional prefix.
const PREFIXABLE_INLINE: &[&str] = &["run_command", "read_process_output", "wait_for_process", "browser_eval"];
const PLAIN_INLINE: &[&str] = &["Bash", "Read", "Grep", "Glob", "bash", "read_file", "grep", "glob"];

/// `INLINE_WORK_TOOL`: a call that does work in the caller's context.
fn is_inline_work(name: &str) -> bool {
    PLAIN_INLINE.contains(&name) || PREFIXABLE_INLINE.contains(&name.strip_prefix("mcp__topics__").unwrap_or(name))
}

/// `DELEGATION_TOOL`: a call that hands work to another session.
fn is_delegation(name: &str) -> bool {
    name == "Agent" || name == "Task" || name.strip_prefix("mcp__topics__").unwrap_or(name) == "spawn_agent"
}

/// `delegationNudgeText`.
pub fn nudge_text(inline_calls: u64, context_k: u64) -> String {
    format!(
        "Topics: {inline_calls} tool calls in a row in this context (now ~{context_k}k tokens) without a sub-agent. \
If what follows is more exploring, reading or running, hand it to `mcp__topics__spawn_agent` with a self-contained mandate and ask for paths, line ranges and exit codes back. \
Waiting on CI and driving the browser are work too, not a last step: hand them over as well. Carry on here only for the one edit that needs the whole picture."
    )
}

pub struct Tracker {
    inline: u64,
    next: u64,
}

impl Tracker {
    /// The counter the spec carries; none when the spec has no `delegation` (a falsy one included).
    pub fn from_spec(spec: &Value) -> Option<Tracker> {
        let d = &spec["delegation"];
        let truthy = match d {
            Value::Null | Value::Bool(false) => false,
            Value::Number(n) => n.as_f64() != Some(0.0),
            Value::String(s) => !s.is_empty(),
            _ => true,
        };
        truthy.then(|| Tracker {
            inline: d["inline"].as_u64().unwrap_or(0),
            next: d["next"].as_u64().unwrap_or(EVERY_INLINE_CALLS),
        })
    }

    /// `state()`: what `end` hands back.
    pub fn state(&self) -> Value {
        json!({"inline": self.inline, "next": self.next})
    }

    /// `observe`: one tool round; the nudge text when it is due.
    pub fn observe(&mut self, names: &[&str], context_tokens: u64) -> Option<String> {
        if names.iter().any(|n| is_delegation(n)) {
            self.inline = 0;
            self.next = EVERY_INLINE_CALLS;
            return None;
        }
        self.inline += names.iter().filter(|n| is_inline_work(n)).count() as u64;
        if self.inline < self.next {
            return None;
        }
        if context_tokens < MIN_CONTEXT_TOKENS {
            self.next = self.inline + RECHECK_AFTER;
            return None;
        }
        self.next = self.inline + EVERY_INLINE_CALLS;
        // `Math.round(tokens / 1000)`: half rounds up, as for any positive number in JS.
        Some(nudge_text(self.inline, (context_tokens as f64 / 1000.0).round() as u64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_names_match_the_typescript_patterns() {
        for n in ["Bash", "read_file", "glob", "run_command", "mcp__topics__wait_for_process", "browser_eval"] {
            assert!(is_inline_work(n), "{n}");
        }
        for n in ["write_file", "mcp__topics__read_file", "mcp__other__run_command", "web_fetch"] {
            assert!(!is_inline_work(n), "{n}");
        }
        for n in ["spawn_agent", "mcp__topics__spawn_agent", "Agent", "Task"] {
            assert!(is_delegation(n), "{n}");
        }
        assert!(!is_delegation("mcp__x__spawn_agent"));
    }

    #[test]
    fn it_nudges_past_the_threshold_with_a_large_context_and_rechecks_below_it() {
        let mut t = Tracker::from_spec(&json!({"delegation":{"inline":24,"next":25}})).unwrap();
        assert_eq!(t.observe(&["read_file"], 10), None);
        assert_eq!(t.state(), json!({"inline":25,"next":30}));
        let mut t = Tracker::from_spec(&json!({"delegation":{"inline":24,"next":25}})).unwrap();
        assert_eq!(t.observe(&["read_file"], 150_500), Some(nudge_text(25, 151)));
        assert_eq!(t.state(), json!({"inline":25,"next":50}));
        assert_eq!(t.observe(&["read_file", "spawn_agent"], 200_000), None);
        assert_eq!(t.state(), json!({"inline":0,"next":25}));
    }

    #[test]
    fn a_spec_without_a_counter_has_none() {
        assert!(Tracker::from_spec(&json!({})).is_none());
        assert!(Tracker::from_spec(&json!({"delegation":null})).is_none());
        assert_eq!(Tracker::from_spec(&json!({"delegation":{}})).unwrap().state(), json!({"inline":0,"next":25}));
    }
}
