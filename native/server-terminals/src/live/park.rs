//! Which idle pane may be parked (`server/lib/terminal-idle-park.ts`) and what a
//! restart does with a row whose PTY is gone (`server/lib/terminal-restart-policy.ts`).
//! With missing data nothing is parked and nothing is deleted.

/// What the caller gathered about one session.
#[derive(Debug, Clone, Default)]
pub struct ParkCandidate<'a> {
    pub kind: &'a str,
    pub claude_session_id: Option<&'a str>,
    pub busy: bool,
    pub idle_ms: Option<i64>,
    pub attached_clients: usize,
    pub has_open_tab: bool,
    pub has_transcript: bool,
    pub phase: Option<&'a str>,
    pub has_frozen_tree: bool,
    pub awaiting_human: bool,
}

const ACTIVE_PHASES: [&str; 5] = ["starting", "running", "tool-running", "awaiting-approval", "watching"];

pub fn is_claude(kind: &str) -> bool {
    kind == "claude-code" || kind == "claude-code-team"
}

/// `Err` carries the log label of the refusal (`refusalLabel`).
pub fn decide_park(c: &ParkCandidate, threshold_ms: i64) -> Result<(), &'static str> {
    if !is_claude(c.kind) {
        return Err("type not resumable");
    }
    if c.claude_session_id.is_none_or(str::is_empty) {
        return Err("no claude_session_id");
    }
    if !c.has_transcript {
        return Err("transcript missing on disk");
    }
    if c.busy {
        return Err("PTY busy now");
    }
    if c.attached_clients > 0 {
        return Err("someone is watching it");
    }
    if c.has_open_tab {
        return Err("has an open tab in Topics");
    }
    if c.phase.is_some_and(|p| ACTIVE_PHASES.contains(&p)) {
        return Err("turn in progress");
    }
    if c.awaiting_human {
        return Err("a question is waiting for its person");
    }
    let Some(idle) = c.idle_ms else { return Err("idle time not measured") };
    if c.has_frozen_tree {
        return Err("has a frozen command");
    }
    if idle < threshold_ms {
        return Err("idle for too short");
    }
    Ok(())
}

/// `idleParkThresholdMs`: unset is off, which is the default.
pub fn idle_park_threshold_ms(raw: Option<&str>) -> Option<i64> {
    let raw = raw.map(str::trim).filter(|r| !r.is_empty())?;
    match raw.parse::<f64>() {
        Ok(n) if n.is_finite() && n > 0.0 => Some(n.max(60_000.0) as i64),
        _ => {
            eprintln!("[Terminal] TOPICS_TERMINAL_IDLE_PARK_MS=\"{raw}\" is not a number of milliseconds > 0: parking is off.");
            None
        }
    }
}

/// `thresholdUnderPressure`: a quarter at the ceiling, never under a minute.
pub fn threshold_under_pressure(normal_ms: i64, at_ceiling: bool) -> i64 {
    if at_ceiling {
        ((normal_ms as f64 * 0.25).round() as i64).max(60_000)
    } else {
        normal_ms
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RestartAction {
    Park,
    Drop,
    Recreate,
}

/// `decideOnRestart`.
pub fn decide_on_restart(kind: &str, claude_session_id: Option<&str>, has_transcript: bool) -> RestartAction {
    if kind == "codex" {
        return RestartAction::Recreate;
    }
    if is_claude(kind) && claude_session_id.is_some_and(|c| !c.is_empty()) {
        return if has_transcript { RestartAction::Park } else { RestartAction::Drop };
    }
    RestartAction::Park
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_unwatched_idle_claude_is_parked() {
        let ok = ParkCandidate { kind: "claude-code", claude_session_id: Some("c"), idle_ms: Some(100), has_transcript: true, ..Default::default() };
        assert_eq!(decide_park(&ok, 100), Ok(()));
        for refused in [
            ParkCandidate { kind: "shell", ..ok.clone() },
            ParkCandidate { idle_ms: None, ..ok.clone() },
            ParkCandidate { busy: true, ..ok.clone() },
            ParkCandidate { attached_clients: 1, ..ok.clone() },
            ParkCandidate { phase: Some("running"), ..ok.clone() },
            ParkCandidate { awaiting_human: true, ..ok.clone() },
        ] {
            assert!(decide_park(&refused, 100).is_err());
        }
        assert_eq!(idle_park_threshold_ms(None), None);
        assert_eq!(idle_park_threshold_ms(Some("5")), Some(60_000));
        assert_eq!(idle_park_threshold_ms(Some("x")), None);
        assert_eq!(threshold_under_pressure(400_000, true), 100_000);
    }

    #[test]
    fn a_restart_drops_only_a_claude_without_its_transcript() {
        assert_eq!(decide_on_restart("codex", None, false), RestartAction::Recreate);
        assert_eq!(decide_on_restart("claude-code", Some("c"), false), RestartAction::Drop);
        assert_eq!(decide_on_restart("claude-code", Some("c"), true), RestartAction::Park);
        assert_eq!(decide_on_restart("claude-code", None, false), RestartAction::Park);
        assert_eq!(decide_on_restart("shell", None, false), RestartAction::Park);
    }
}
