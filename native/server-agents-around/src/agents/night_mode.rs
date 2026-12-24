//! The board's night mode: dispatch only on an idle machine, stop at a time
//! (`server/services/night-mode.ts`). The user's wall clock is `ports::WallClock`.

use super::js;
use crate::ports::WallClock;

const DEFAULT_MAX_LOAD_PER_CORE: f64 = 1.5;

/// `HH:MM` to minutes since midnight, strictly.
pub fn parse_hhmm(v: Option<&str>) -> Option<u32> {
    let (h, m) = js::trim(v?).split_once(':')?;
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if !(1..=2).contains(&h.len()) || m.len() != 2 || !digits(h) || !digits(m) {
        return None;
    }
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h <= 23 && m <= 59).then_some(h * 60 + m)
}

/// The first `HH:MM` strictly after the start, on the user's clock (ms).
pub fn deadline_from(clock: &dyn WallClock, started_at_ms: f64, until: &str) -> Option<f64> {
    parse_hhmm(Some(until)).map(|mins| clock.next_wall_clock_after(started_at_ms, mins))
}

pub struct NightModeState<'a> {
    pub enabled: bool,
    pub until_hhmm: Option<&'a str>,
    pub now_ms: f64,
    pub load1: f64,
    pub cores: f64,
    /// Live sessions that are not agents of this board: the person at work.
    pub busy_sessions: f64,
    pub max_load_per_core: Option<f64>,
    pub started_at_ms: Option<f64>,
}

#[derive(Debug, PartialEq)]
pub enum NightDecision {
    Off,
    Dispatch,
    Wait(String),
    Expire(String),
}

pub fn decide_night(clock: &dyn WallClock, input: &NightModeState) -> NightDecision {
    if !input.enabled {
        return NightDecision::Off;
    }
    // Expiry first: an expired mode must not even look at the load.
    if let Some(until) = input.until_hhmm.filter(|u| !u.is_empty()) {
        let start = input.started_at_ms.unwrap_or(input.now_ms);
        if deadline_from(clock, start, until).is_some_and(|dl| input.now_ms >= dl) {
            return NightDecision::Expire(format!("orario di fine ({until}) raggiunto"));
        }
    }
    if input.busy_sessions > 0.0 {
        let noun = if input.busy_sessions == 1.0 { "sessione attiva" } else { "sessioni attive" };
        return NightDecision::Wait(format!("{} {noun}", js::number(input.busy_sessions)));
    }
    let threshold = input.cores.max(1.0) * input.max_load_per_core.unwrap_or(DEFAULT_MAX_LOAD_PER_CORE);
    if input.load1 >= threshold {
        return NightDecision::Wait(format!("carico {} (soglia {})", js::fixed1(input.load1), js::fixed1(threshold)));
    }
    NightDecision::Dispatch
}
