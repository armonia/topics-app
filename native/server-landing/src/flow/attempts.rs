//! `tasks-land-attempts.ts`: whether a card's turn is live, and the closing of
//! the attempts a finished turn left `running`.

use serde_json::Value;

use super::{filled, head, text, Flow};
use crate::ports::flow::Attempt;

/// The session of a topic.
pub(super) fn session_key(topic: &str) -> String {
    format!("topic:{}", head(topic, 8))
}

impl Flow {
    /// The `running` attempts of a card; none when the table is missing.
    pub fn running_attempts(&self, task_id: &str) -> Vec<Attempt> {
        self.ports
            .attempts
            .list(task_id)
            .map(|all| all.into_iter().filter(|a| a.state == "running").collect())
            .unwrap_or_default()
    }

    /// The row's state alone is no proof: the session's stream is asked, and only
    /// a host that cannot answer falls back to the row.
    fn attempt_turn_is_live(&self, attempt: &Attempt, assigned: Option<&str>) -> bool {
        let key = attempt
            .topic_id
            .as_deref()
            .or(assigned)
            .filter(|t| !t.is_empty())
            .map(session_key);
        !self.ports.host.sees_streams() || key.is_some_and(|k| self.ports.host.has_live_turn(&k))
    }

    /// The card says an agent is at work, or its topic has an open stream, or a
    /// `running` attempt has a turn in progress.
    pub fn card_turn_is_live(&self, card: &Value) -> bool {
        let running = self.running_attempts(text(card, "id").unwrap_or(""));
        self.turn_is_live_with(card, &running)
    }

    pub(super) fn turn_is_live_with(&self, card: &Value, running: &[Attempt]) -> bool {
        let assigned = filled(card, "assignedTopicId");
        let stream = assigned.is_some_and(|t| self.ports.host.has_live_turn(&session_key(t)));
        self.ports
            .review
            .is_agent_working(text(card, "dispatchState"))
            || stream
            || running
                .iter()
                .any(|a| self.attempt_turn_is_live(a, assigned))
    }

    /// A delivery entered review: `running` attempts with no turn are orphans.
    pub fn close_orphan_attempts(&self, task_id: &str) -> usize {
        let Some(task) = self.task(task_id, None) else {
            return 0;
        };
        let Some(commit) =
            filled(&task, "deliveryCommit").filter(|_| text(&task, "status") == Some("review"))
        else {
            return 0;
        };
        let assigned = filled(&task, "assignedTopicId");
        let mut closed = 0;
        for attempt in self.running_attempts(task_id) {
            // A host that cannot say whether a turn is live closes nothing.
            if !self.ports.host.sees_streams() || self.attempt_turn_is_live(&attempt, assigned) {
                continue;
            }
            if self
                .ports
                .attempts
                .finish(
                    &attempt.id,
                    "delivered",
                    Some(commit),
                    "closed on delivery: the session had no turn in progress",
                )
                .is_ok()
            {
                closed += 1;
            }
        }
        closed
    }
}
