//! The gates of a land, then the fresh load of the card: every route that lands
//! or publishes a card runs this exact pair first.

use serde::Serialize;
use serde_json::{json, Value};

use super::approval_merge_group_gate::ApprovalCiVerdict;
use crate::ports::{Card, Cards};

/// The answer a route gives as it is.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Refusal {
    pub status: u16,
    pub body: Value,
}

/// Project, card, `force === true`. The refusal of the card's own checks.
pub type ChecksGate<'a> = &'a dyn Fn(&str, &str, bool) -> Option<Refusal>;
/// The merge queue's gate (LAND-33); absent where the caller already passed it.
pub type QueueGate<'a> = Option<&'a dyn Fn(&str, &str, bool) -> ApprovalCiVerdict>;

/// `force` is what the land itself must get.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct GatePassed {
    pub force: bool,
    pub warning: Option<String>,
}

pub fn pass_queue_gate(
    checks: ChecksGate<'_>,
    queue: QueueGate<'_>,
    project_id: &str,
    task_id: &str,
    force: bool,
) -> Result<GatePassed, Refusal> {
    let Some(queue) = queue else {
        return Ok(GatePassed {
            force,
            warning: None,
        });
    };
    let queue = queue(project_id, task_id, force);
    if let Some(refusal) = queue.refusal {
        return Err(refusal);
    }
    // Overriding the queue's red is not skipping the land: unless the card's own checks are red
    // too, the request goes the normal road and reaches the queue.
    let queue_only = queue.queue_red_forced && checks(project_id, task_id, false).is_none();
    Ok(GatePassed {
        force: force && !queue_only,
        warning: queue.warning,
    })
}

/// Runs the gates, then reloads the card.
pub fn gate_then_load_before_land(
    cards: &dyn Cards,
    checks: ChecksGate<'_>,
    queue: QueueGate<'_>,
    project_id: &str,
    task_id: &str,
    force: bool,
) -> Result<(Card, GatePassed), Refusal> {
    if let Some(refusal) = checks(project_id, task_id, force) {
        return Err(refusal);
    }
    let passed = pass_queue_gate(checks, queue, project_id, task_id, force)?;
    match cards.card(task_id, Some(project_id)) {
        Some(card) => Ok((card, passed)),
        None => Err(Refusal {
            status: 404,
            body: json!({ "error": "task not found", "code": "not_found" }),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn red() -> Refusal {
        Refusal {
            status: 409,
            body: json!({ "error": "red" }),
        }
    }

    #[test]
    fn the_queues_refusal_stops_the_land() {
        let queue = |_: &str, _: &str, _: bool| ApprovalCiVerdict {
            refusal: Some(red()),
            ..Default::default()
        };
        assert_eq!(
            pass_queue_gate(&|_, _, _| None, Some(&queue), "p", "t", false),
            Err(red())
        );
    }

    #[test]
    fn forcing_the_queues_red_does_not_skip_the_land_unless_the_checks_are_red_too() {
        let queue = |_: &str, _: &str, _: bool| ApprovalCiVerdict {
            queue_red_forced: true,
            ..Default::default()
        };
        let force = |checks: ChecksGate<'_>| {
            pass_queue_gate(checks, Some(&queue), "p", "t", true).map(|p| p.force)
        };
        assert_eq!(force(&|_, _, _| None), Ok(false));
        assert_eq!(force(&|_, _, _| Some(red())), Ok(true));
    }
}
