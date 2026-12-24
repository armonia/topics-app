//! `shared/agent-wait-cap.ts`: the window of an agent's repeated waits.

pub const AGENT_WAIT_WINDOW_MINUTES: [u32; 4] = [15, 60, 360, 1440];

/// Waits on the same reason that sleep; the next one parks.
pub const AGENT_WAIT_STREAK_CAP: u32 = AGENT_WAIT_WINDOW_MINUTES.len() as u32 + 1;

/// The window for the Nth consecutive wait (1-based). `None` is Bun's
/// `undefined`: a streak that is not a whole number indexes nothing.
pub fn agent_wait_window_minutes(streak: f64) -> Option<u32> {
    let i = streak.max(1.0).min(AGENT_WAIT_WINDOW_MINUTES.len() as f64) - 1.0;
    // `f64::max` drops a NaN where `Math.max` keeps it.
    if streak.is_nan() || i.fract() != 0.0 {
        return None;
    }
    AGENT_WAIT_WINDOW_MINUTES.get(i as usize).copied()
}
