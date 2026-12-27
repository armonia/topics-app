//! A land that keeps waiting on something it cannot fix is retried, but not
//! forever: past the cap the card goes to a person, with the reason.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard};

use chrono::{Local, TimeZone};
use serde::Serialize;

use super::text::{filled, head};
use crate::ports::{Card, Cards, LandIntent};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum StallAnswer {
    Retry,
    /// Rounds in a row, and when the first one was (ms).
    GiveUp {
        rounds: u32,
        since: i64,
    },
}

/// A streak per card, cleared by any land that got past the wait.
#[derive(Default)]
pub struct LandStall {
    max_rounds: Option<u32>,
    max_ms: Option<i64>,
    streak: Mutex<HashMap<String, (u32, i64)>>,
}

impl LandStall {
    pub fn new(max_rounds: Option<u32>, max_ms: Option<i64>) -> Self {
        Self {
            max_rounds,
            max_ms,
            streak: Mutex::default(),
        }
    }

    fn streak(&self) -> MutexGuard<'_, HashMap<String, (u32, i64)>> {
        self.streak.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Records one land: `stalled: false` clears the streak, `true` adds a round.
    pub fn round(&self, task_id: &str, stalled: bool, now: i64) -> StallAnswer {
        let mut streak = self.streak();
        let last = streak.remove(task_id);
        if !stalled {
            return StallAnswer::Retry;
        }
        let (rounds, since) = last.map_or((1, now), |(rounds, since)| {
            (rounds.saturating_add(1), since)
        });
        if self.max_rounds.is_some_and(|max| rounds >= max)
            || self.max_ms.is_some_and(|max| now - since >= max)
        {
            return StallAnswer::GiveUp { rounds, since };
        }
        streak.insert(task_id.into(), (rounds, since));
        StallAnswer::Retry
    }

    /// Cards no longer in review start clean.
    pub fn keep_only(&self, ids: &HashSet<String>) {
        self.streak().retain(|id, _| ids.contains(id));
    }
}

/// The hour a person reads in the reason, in this machine's time zone.
pub fn clock(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).earliest() {
        Some(time) => time.format("%H:%M").to_string(),
        None => "Invalid Date".into(),
    }
}

/// The land stops retrying: the decision goes back to a person, with the reason in front.
pub fn land_hand_to_person(
    intent: &dyn LandIntent,
    cards: &dyn Cards,
    project_id: &str,
    task_id: &str,
    why: &str,
) {
    let ask = format!("Land fermo: {}", head(why, 220)); // allow-italian: question shown on the card
    match intent
        .clear_land_intent(task_id)
        .and_then(|()| intent.ask_person(project_id, task_id, &ask))
    {
        Ok(card) => cards.publish(project_id, &card),
        Err(error) => eprintln!(
            "[land] {} not handed to a person: {error}",
            head(task_id, 8)
        ),
    }
}

/// Why a never-measured card gets no bar queued.
pub fn bar_not_queued_why(card: &Card) -> &'static str {
    if filled(card.text("humanAsk")).is_some() {
        "la card ha già una domanda per una persona, la barra non si accoda" // allow-italian: reason shown on the card
    } else if !card.truthy("deliveryBranch") {
        "la card non ha un ramo consegnato da misurare" // allow-italian: reason shown on the card
    } else {
        "la barra non si accoda su questa card" // allow-italian: reason shown on the card
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stalled_land_gives_up_at_the_cap_and_starts_clean_after() {
        let stall = LandStall::new(Some(3), Some(1_000));
        assert_eq!(stall.round("a", true, 10), StallAnswer::Retry);
        assert_eq!(stall.round("a", true, 20), StallAnswer::Retry);
        assert_eq!(
            stall.round("a", true, 30),
            StallAnswer::GiveUp {
                rounds: 3,
                since: 10
            }
        );
        assert_eq!(stall.round("a", true, 40), StallAnswer::Retry);
        assert_eq!(stall.round("a", false, 50), StallAnswer::Retry);
        assert_eq!(stall.round("a", true, 60), StallAnswer::Retry);
        assert_eq!(
            stall.round("a", true, 1_060),
            StallAnswer::GiveUp {
                rounds: 2,
                since: 60
            }
        );
    }
}
