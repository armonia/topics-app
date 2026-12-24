//! `lib/turn-deadline.ts`: a turn's inactivity cap. It fires on silence, not
//! on duration, and not while a person is the one being waited for. The timer
//! belongs to the caller, which sleeps what [`TurnDeadline::arm`] and
//! [`Tick::Sleep`] say.

pub const PROVIDER_TURN_TIMEOUT_MS: i64 = 30 * 60 * 1000;
pub const DEFAULT_REARM_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tick {
    /// Call [`TurnDeadline::tick`] again after this long.
    Sleep(i64),
    Expired,
    Cleared,
}

#[derive(Debug, Clone)]
pub struct TurnDeadline {
    ms: i64,
    rearm_ms: i64,
    /// The provider flavour: a person's hold counts as activity.
    hold_is_activity: bool,
    last_activity_ms: i64,
    cleared: bool,
}

impl TurnDeadline {
    /// Returns the deadline and how long to sleep before the first tick.
    pub fn arm(ms: i64, rearm_ms: Option<i64>, now_ms: i64) -> (Self, i64) {
        let deadline = Self { ms, rearm_ms: rearm_ms.unwrap_or(DEFAULT_REARM_MS), hold_is_activity: false, last_activity_ms: now_ms, cleared: false };
        (deadline, ms)
    }

    /// `armProviderTurnTimeout`: the cap of a command line provider.
    pub fn arm_provider(ms: Option<i64>, now_ms: i64) -> (Self, i64) {
        let (mut deadline, sleep) = Self::arm(ms.unwrap_or(PROVIDER_TURN_TIMEOUT_MS), None, now_ms);
        deadline.hold_is_activity = true;
        (deadline, sleep)
    }

    /// The turn showed a sign of life.
    pub fn note_activity(&mut self, now_ms: i64) {
        self.last_activity_ms = now_ms;
    }

    pub fn clear(&mut self) {
        self.cleared = true;
    }

    pub fn tick(&mut self, now_ms: i64, waiting_for_human: bool) -> Tick {
        if self.cleared {
            return Tick::Cleared;
        }
        if waiting_for_human {
            if self.hold_is_activity {
                self.note_activity(now_ms);
            }
            return Tick::Sleep(self.rearm_ms);
        }
        let silence = now_ms - self.last_activity_ms;
        if silence < self.ms {
            return Tick::Sleep(self.ms - silence);
        }
        Tick::Expired
    }
}
