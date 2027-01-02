//! `server/services/context-ceiling.ts`: the context ceiling of card agents.

use topics_server_core::rusqlite::Connection;

use crate::jsx;
use crate::ports::CeilingPorts;

pub const DEFAULT_CONTEXT_CEILING_TOKENS: f64 = 300_000.0;
/// How long a CLI `/compact` turn may take before we give up and nudge instead.
pub const CLI_COMPACT_TIMEOUT_MS: u64 = 180_000;

/// `Number(text)` of JavaScript.
pub(crate) fn js_number(text: &str) -> f64 {
    let t = jsx::trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = t.strip_prefix(prefix).or_else(|| t.strip_prefix(&prefix.to_ascii_uppercase())) {
            let mut n = 0.0;
            for c in digits.chars() {
                let Some(d) = c.to_digit(radix) else { return f64::NAN };
                n = n * f64::from(radix) + f64::from(d);
            }
            return if digits.is_empty() { f64::NAN } else { n };
        }
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust also reads "inf" and "nan", which JavaScript does not.
        _ if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) => t.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `TOPICS_CONTEXT_CEILING_TOKENS` (pass its value): tokens, `0` switches the guard off.
pub fn context_ceiling_tokens(raw: Option<&str>) -> f64 {
    match raw.filter(|r| !jsx::trim(r).is_empty()) {
        Some(raw) => {
            let n = js_number(raw);
            if n.is_finite() && n >= 0.0 {
                n.floor()
            } else {
                DEFAULT_CONTEXT_CEILING_TOKENS
            }
        }
        None => DEFAULT_CONTEXT_CEILING_TOKENS,
    }
}

/// True when the topic is the assigned workspace of a live board card.
pub fn is_card_topic(conn: &Connection, topic_id: Option<&str>) -> bool {
    let Some(topic_id) = topic_id.filter(|t| !t.is_empty()) else { return false };
    conn.query_row(
        "SELECT 1 AS hit FROM tasks WHERE assigned_topic_id = ? AND archived = 0 AND status IN ('todo','in_progress','review') LIMIT 1",
        [topic_id],
        |_| Ok(()),
    )
    .is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CeilingOutcome {
    None,
    Compacted { before: f64, after: Option<f64> },
    Nudge { used: f64 },
}

/// The line a turn carries when the context is over the ceiling and could not be compacted.
pub fn delegation_nudge(used: f64) -> String {
    let k = jsx::number(jsx::round(used / 1000.0));
    format!("<context-ceiling>This session's context is {k}k tokens and every call re-reads all of it. Hand long reads (large files, logs, searches, test output) to a sub-agent and keep only its conclusion here.</context-ceiling>")
}

/// Decide and act before a card turn. A failed compaction degrades to the nudge.
/// `card_topic` is [`is_card_topic`], read before so that no connection is held
/// across the compaction.
pub async fn enforce_context_ceiling(
    ports: &impl CeilingPorts,
    card_topic: bool,
    session_key: &str,
    topic_id: Option<&str>,
    ceiling: f64,
    cli_timeout_ms: u64,
) -> Result<CeilingOutcome, String> {
    if ceiling <= 0.0 || !card_topic {
        return Ok(CeilingOutcome::None);
    }
    let used = ports.used_tokens(session_key)?.unwrap_or(0.0);
    if used <= ceiling {
        return Ok(CeilingOutcome::None);
    }
    let mut before = used;
    let mut after = None;
    let compacted = match ports.compact_now(session_key) {
        Some(Ok(r)) if r.compacted => {
            before = r.before;
            after = r.after;
            true
        }
        Some(_) => false,
        // The size after a CLI compaction is measured by the next turn.
        None if ports.provider_name() == "claude-code" => ports.compact_cli(session_key, cli_timeout_ms).await,
        None => false,
    };
    if !compacted {
        return Ok(CeilingOutcome::Nudge { used });
    }
    // The divider is cosmetic.
    let _ = ports.insert_compaction_marker(session_key, topic_id, before, after);
    Ok(CeilingOutcome::Compacted { before, after })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::ports::NativeCompact;

    struct Fake {
        used: f64,
        native: Option<bool>,
        cli: bool,
        markers: Mutex<usize>,
    }

    impl CeilingPorts for Fake {
        fn used_tokens(&self, _: &str) -> Result<Option<f64>, String> {
            Ok(Some(self.used))
        }
        fn insert_compaction_marker(&self, _: &str, _: Option<&str>, _: f64, _: Option<f64>) -> Result<(), String> {
            *self.markers.lock().unwrap() += 1;
            Err("cosmetic".into())
        }
        fn provider_name(&self) -> String {
            "claude-code".into()
        }
        fn compact_now(&self, _: &str) -> Option<Result<NativeCompact, String>> {
            self.native.map(|compacted| Ok(NativeCompact { compacted, before: 500_000.0, after: Some(10.0) }))
        }
        async fn compact_cli(&self, _: &str, _: u64) -> bool {
            self.cli
        }
    }

    async fn run(used: f64, native: Option<bool>, cli: bool) -> CeilingOutcome {
        let fake = Fake { used, native, cli, markers: Mutex::new(0) };
        enforce_context_ceiling(&fake, true, "s", Some("t"), 300_000.0, 1).await.unwrap()
    }

    /// @covers KANBAN-CTX-CEILING-01
    #[tokio::test]
    async fn compacts_or_nudges_above_the_ceiling() {
        assert_eq!(run(300_000.0, None, true).await, CeilingOutcome::None);
        assert_eq!(run(400_000.0, Some(true), false).await, CeilingOutcome::Compacted { before: 500_000.0, after: Some(10.0) });
        assert_eq!(run(400_000.0, Some(false), true).await, CeilingOutcome::Nudge { used: 400_000.0 });
        assert_eq!(run(400_000.0, None, true).await, CeilingOutcome::Compacted { before: 400_000.0, after: None });
        assert_eq!(run(400_000.0, None, false).await, CeilingOutcome::Nudge { used: 400_000.0 });
    }
}
