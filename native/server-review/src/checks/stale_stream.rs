//! `server/lib/stale-stream-verdict.ts`: what to do about a turn that went silent.

#[derive(Debug, Clone, Default)]
pub struct StaleStream {
    pub silent_ms: i64,
    pub timeout_ms: i64,
    /// `None`: the provider cannot answer, which counts as gone.
    pub child_alive: Option<bool>,
    pub already_resynced: bool,
    pub tool_running: bool,
    /// The silence from when it began: `silent_ms` restarts at every extension.
    pub true_silence_ms: Option<i64>,
    pub frozen_ms: Option<i64>,
    /// `None` is unknown, and doubt never closes a turn.
    pub tool_running_ms: Option<i64>,
    pub tool_stuck_ms: Option<i64>,
    /// The running tool is a delivery waiting for our own checks.
    pub waiting_on_our_checks: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StaleStreamVerdict {
    Ok,
    Rescue,
    Extend,
    Finalize,
    Frozen,
    Hung,
}

impl StaleStreamVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Rescue => "rescue",
            Self::Extend => "extend",
            Self::Finalize => "finalize",
            Self::Frozen => "frozen",
            Self::Hung => "hung",
        }
    }
}

const TOOL_STUCK_MS: i64 = 30 * 60 * 1000;
const FROZEN_MS: i64 = 10 * 60 * 1000;

pub fn stale_stream_verdict(o: &StaleStream) -> StaleStreamVerdict {
    use StaleStreamVerdict as V;
    if o.silent_ms <= o.timeout_ms {
        return V::Ok;
    }
    if o.child_alive != Some(true) {
        return V::Finalize;
    }
    let wait = if o.already_resynced { V::Extend } else { V::Rescue };
    if o.tool_running {
        // Our checks carry their own cap, which the clock of the tool cannot see.
        if o.waiting_on_our_checks || o.tool_running_ms.unwrap_or(0) < o.tool_stuck_ms.unwrap_or(TOOL_STUCK_MS) {
            return wait;
        }
        return V::Hung;
    }
    if o.true_silence_ms.unwrap_or(o.silent_ms) >= o.frozen_ms.unwrap_or(FROZEN_MS) {
        return V::Frozen;
    }
    wait
}
