//! May a card land with nobody pressing the button. Pure: every refusal has a
//! reason, for the log, and leaves the card in review.

use topics_server_core::land_stops::{land_stops, LandReadings};
pub use topics_server_core::land_stops::{
    scheduled_review_cmd, AutoLandBoard, AutoLandCard, CardCheck, CardLabel, SCHEDULED_REVIEW_PREFIX, STALE_CHECKS_REASON,
};

use crate::ports::{ThreadComment, ThreadRules};

/// `delegated`: an independent reviewer's ok stands in for the eyes of a person.
pub fn auto_land_verdict(rules: &dyn ThreadRules, card: &AutoLandCard, board: &AutoLandBoard, thread: &[ThreadComment], delegated: bool) -> Result<(), String> {
    let labels: Vec<String> = card.labels.iter().map(|l| l.label.clone()).collect();
    let is_ci = |row: &CardCheck| rules.is_ci_evidence(row.cmd.as_deref().unwrap_or_default()) && row.ok && row.skipped != Some(true);
    let read = LandReadings {
        closes_alone: rules.closes_alone(&labels, card.checks_state.as_deref()),
        own_ci: card.checks.iter().flatten().any(is_ci),
        asks_person: rules.ask_needs_person(card.human_ask.as_deref().unwrap_or_default(), card.human_ask_class.as_deref()),
        bounce_cap: rules.held_by_bounce_cap(card.description.as_deref()),
        waits_on_owner: rules.waits_on_owner(card.description.as_deref()),
        person_spoke: person_spoke_since_review(rules, card.review_at.as_deref(), thread),
        agent_asks: rules.agent_asks(thread),
    };
    land_stops(card, board, &read, delegated).first().map_or(Ok(()), |stop| Err(stop.reason().to_owned()))
}

/// Whoever wrote after the card entered review waits for an answer, not for a
/// merge. With no review stamp, only a person speaking LAST counts.
pub fn person_spoke_since_review(rules: &dyn ThreadRules, review_at: Option<&str>, thread: &[ThreadComment]) -> bool {
    if let Some(since) = review_at.filter(|s| !s.is_empty()) {
        return thread.iter().any(|c| rules.is_person_speech(c) && c.created_at.as_deref().is_some_and(|at| !at.is_empty() && at >= since));
    }
    for comment in thread.iter().rev().filter(|c| rules.is_thread_speech(c)) {
        if matches!(rules.author_kind(comment.author.as_deref()).as_str(), "system" | "dispatcher" | "verifier") {
            continue;
        }
        return rules.is_person_speech(comment);
    }
    false
}
