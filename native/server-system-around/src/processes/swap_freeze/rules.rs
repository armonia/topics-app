//! The pure choices of the freezer: which tree to stop, when to let it go, and
//! how a command reads in a log line.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::super::jsish;
use super::{FreezeCandidate, FREEZES_PER_TREE, FREEZE_MAX_MS, FREEZE_MIN_CORES, FREEZE_MIN_GB, LOG_COMMAND_MAX};
use super::{NO_EFFECT_FROM_MS, NO_EFFECT_RATIO, NO_EFFECT_TO_MS, SWAP_EPISODE_CALM_MS};

/// The newest heavy tree; `Err` is why none (`belowFloor`, `onlyTurn`, `exhausted`).
pub fn pick_victim<'a>(candidates: &[&'a FreezeCandidate], in_flight: Option<usize>) -> Result<&'a FreezeCandidate, &'static str> {
    let heavy: Vec<&FreezeCandidate> =
        candidates.iter().copied().filter(|c| c.footprint_gb >= FREEZE_MIN_GB && c.cpu_cores >= FREEZE_MIN_CORES).collect();
    if heavy.is_empty() {
        return Err("belowFloor");
    }
    if in_flight.is_some_and(|n| n.max(candidates.len()) <= 1) {
        return Err("onlyTurn");
    }
    let starts_later = |a: &FreezeCandidate, b: &FreezeCandidate| {
        if b.started_at != a.started_at {
            b.started_at > a.started_at
        } else if b.footprint_gb != a.footprint_gb {
            b.footprint_gb > a.footprint_gb
        } else {
            b.cpu_cores > a.cpu_cores
        }
    };
    heavy
        .into_iter()
        .filter(|c| c.frozen_count < FREEZES_PER_TREE)
        .reduce(|a, b| if starts_later(a, b) { b } else { a })
        .ok_or("exhausted")
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThawInput {
    pub now: i64,
    pub frozen_at: i64,
    pub owner_gone: bool,
    pub sustained: bool,
    pub calm_for_ms: i64,
    #[serde(rename = "heldGB")]
    pub held_gb: Option<f64>,
    #[serde(rename = "heldGBAtFreeze")]
    pub held_gb_at_freeze: Option<f64>,
    #[serde(rename = "residentGBAtFreeze")]
    pub resident_gb_at_freeze: f64,
    pub pages_read_back_per_s: Option<f64>,
    pub pages_read_back_at_freeze: Option<f64>,
    pub effect_already_read: bool,
}

/// What a frozen tree is asked on every beat. The first answer that holds wins.
pub fn thaw_reason(i: &ThawInput) -> Option<&'static str> {
    if i.owner_gone {
        return Some("owner gone");
    }
    let age = i.now - i.frozen_at;
    if !i.sustained {
        if i.calm_for_ms >= SWAP_EPISODE_CALM_MS {
            return Some("room");
        }
        let back = i.resident_gb_at_freeze.max(FREEZE_MIN_GB);
        if matches!((i.held_gb, i.held_gb_at_freeze), (Some(held), Some(then)) if held - then >= back) {
            return Some("room");
        }
    }
    if !i.effect_already_read && (NO_EFFECT_FROM_MS..NO_EFFECT_TO_MS).contains(&age) {
        if let (Some(now), Some(then)) = (i.pages_read_back_per_s, i.pages_read_back_at_freeze) {
            if then > 0.0 && now >= NO_EFFECT_RATIO * then {
                return Some("no effect");
            }
        }
    }
    (age >= FREEZE_MAX_MS).then_some("max")
}

/// A command as a log line shows it: one line, cut with an ellipsis.
pub fn one_line(command: &str, max: usize) -> String {
    let flat = jsish::trim(&jsish::collapse_spaces(command)).to_string();
    if jsish::len16(&flat) <= max {
        return flat;
    }
    format!("{}…", jsish::head16_whole(&flat, max - 1))
}

pub(super) fn line(command: &str) -> String {
    one_line(command, LOG_COMMAND_MAX)
}

pub(super) fn gb(n: Option<f64>) -> String {
    n.filter(|n| n.is_finite()).map_or_else(|| "?".into(), |n| jsish::to_fixed(n, 1))
}

/// How many times the state of who was signalled is read again, a moment apart.
const LOOKS: usize = 10;

/// What `ps` says after a SIGSTOP, as soon as somebody reads `T`. A busy process takes a few
/// milliseconds to stop: read too soon it still runs, and the freezer gave up on it for as
/// long as the swap lasted. After half a second the last answer stands.
pub(super) fn stats_once_stopped<W: ?Sized>(
    world: &mut W,
    read: impl Fn(&mut W) -> Option<BTreeMap<i64, String>>,
    wait: impl Fn(&mut W) -> bool,
) -> Option<BTreeMap<i64, String>> {
    let mut stats = read(world)?;
    for _ in 0..LOOKS {
        if stats.values().any(|stat| stat.starts_with('T')) || !wait(world) {
            break;
        }
        stats = read(world)?;
    }
    Some(stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The state read at each look, and how many looks were taken.
    fn looks(readings: &[&str]) -> (Option<String>, usize) {
        let mut taken = 0;
        let read = |taken: &mut usize| {
            let stat = readings[(*taken).min(readings.len() - 1)];
            *taken += 1;
            (stat != "silence").then(|| BTreeMap::from([(7, stat.to_string())]))
        };
        let last = stats_once_stopped(&mut taken, read, |_| true);
        (last.map(|stats| stats[&7].clone()), taken)
    }

    /// @covers SWAPSTOP-01
    #[test]
    fn a_busy_process_is_given_a_moment_to_stop() {
        assert_eq!(looks(&["T"]), (Some("T".into()), 1), "nothing to wait for");
        assert_eq!(looks(&["R", "R", "T"]), (Some("T".into()), 3));
        assert_eq!(looks(&["R"]), (Some("R".into()), 1 + LOOKS), "it does not stop: that is said after half a second");
        assert_eq!(looks(&["R", "silence"]), (None, 2));
    }
}
