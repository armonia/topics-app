//! A chat turn past five minutes says what it started and how long it takes.
//! The rule was written in the agents' instructions and ignored, so the loop
//! checks it: at the end of a tool round past the threshold, with no
//! «parto: what, estimate» line in the turn's prose, a note asks for it, once.
//! Only turns of a chat (`spec.topics`): a sub-agent or a one-shot call has no
//! person waiting on it.

use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const AFTER: Duration = Duration::from_secs(5 * 60);

const NOTE: &str = "<system-reminder>This turn has run for more than 5 minutes and you have not said what you started and how long it takes. Say it now, in one line, in the person's language: «parto: <what>, <estimate>» (for example «parto: i test del server, 10 min»), then carry on.</system-reminder>";

/// `parto:` followed, on the same line, by a duration.
fn states_estimate(text: &str) -> bool {
    static LINE: OnceLock<Option<Regex>> = OnceLock::new();
    LINE.get_or_init(|| {
        Regex::new(r"(?i)\bparto:[^\n]*?(\d+\s*(s|sec|secondi|m|min|minuti|h|ore|ora)\b|(un|mezz)['’]ora\b)").ok() // allow-italian: what the agent writes
    })
    .as_ref()
    .is_some_and(|r| r.is_match(text))
}

pub struct Check {
    started: Instant,
    after: Duration,
    settled: bool,
}

impl Check {
    /// `spec.estimateAfterMs` moves the threshold: the contract test cannot wait five minutes.
    pub fn from_spec(spec: &Value) -> Option<Check> {
        spec["topics"].is_object().then(|| Check {
            started: Instant::now(),
            after: spec["estimateAfterMs"].as_u64().map_or(AFTER, Duration::from_millis),
            settled: false,
        })
    }

    /// The prose of one round: an estimate said at any point of the turn settles it.
    pub fn heard(&mut self, prose: &str) {
        self.settled |= states_estimate(prose);
    }

    /// The note for this round's results, when it is due.
    pub fn due(&mut self) -> Option<&'static str> {
        self.due_at(self.started.elapsed())
    }

    fn due_at(&mut self, elapsed: Duration) -> Option<&'static str> {
        if self.settled || elapsed < self.after {
            return None;
        }
        self.settled = true;
        Some(NOTE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chat() -> Check {
        Check::from_spec(&json!({"topics":{"sessionKey":"topic:a"}})).expect("a chat turn is checked")
    }

    const SIX_MINUTES: Duration = Duration::from_secs(6 * 60);

    #[test]
    fn a_long_turn_without_an_estimate_is_asked_once() {
        let mut check = chat();
        check.heard("Guardo i file."); // allow-italian: agent prose
        assert_eq!(check.due_at(Duration::from_secs(299)), None);
        assert!(check.due_at(SIX_MINUTES).is_some_and(|n| n.contains("parto:")));
        assert_eq!(check.due_at(SIX_MINUTES * 2), None);
    }

    #[test]
    fn a_turn_that_said_it_is_left_alone() {
        for said in ["parto: i test del server, 10 min", "Ok.\nParto: la migrazione, circa un'ora.", "parto: build, 90s"] { // allow-italian: agent prose
            let mut check = chat();
            check.heard(said);
            assert_eq!(check.due_at(SIX_MINUTES), None, "{said}");
        }
    }

    #[test]
    fn a_start_line_without_a_duration_is_not_an_estimate() {
        let mut check = chat();
        check.heard("parto: i test del server\n10 min fa erano verdi"); // allow-italian: agent prose
        assert!(check.due_at(SIX_MINUTES).is_some());
    }

    #[test]
    fn a_turn_with_no_chat_is_not_checked() {
        assert!(Check::from_spec(&json!({"topics":null})).is_none());
    }
}
