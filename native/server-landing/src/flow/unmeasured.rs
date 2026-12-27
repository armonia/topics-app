//! `tasks-land-unmeasured.ts`: the bar the land reads before it merges, the three
//! ways it says no, and the drag into Done with a silent CI.

use serde_json::Value;

use super::words::*;
use super::{filled, text, Flow};
use crate::ports::flow::FlowNote;

impl Flow {
    /// The card opened to repair a red main: the gates about main's CI do not
    /// hold for it. Unreadable: not a repair card.
    pub fn repairs_main_ci(&self, task_id: &str) -> bool {
        let mut repairs = false;
        self.ports.store.with(&mut |db| {
            let key: Option<String> = db
                .query_row(
                    "SELECT claude_task_id FROM tasks WHERE id = ?",
                    [task_id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            repairs = key.is_some_and(|k| k.starts_with("main-ci-red:"));
        });
        repairs
    }

    /// A card whose delivery no bar ever measured does not land on a board that
    /// declares one. `force` lifts ONLY the silent CI.
    pub fn unmeasured_stop(&self, project_id: &str, task_id: &str, force: bool) -> Option<String> {
        let task = self.task(task_id, Some(project_id))?;
        let declared = self
            .ports
            .cards
            .board_settings(project_id)
            .ok()?
            .review_checks;
        if declared.is_empty() {
            return None;
        }
        let rows: &[Value] = task
            .get("checks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let state = text(&task, "checksState");
        if state.is_none() && rows.is_empty() {
            return Some(CHECKS_NEVER_MEASURED_STOP.into());
        }
        if state == Some("running") {
            return Some(CHECKS_RUNNING_STOP.into());
        }
        if self.ports.review.ci_verdict_missing(&task)
            && !force
            && !self.repairs_main_ci(task_id)
            && self.ports.ci.board_mode(project_id) != "before"
        {
            return Some(CHECKS_NO_CI_VERDICT_STOP.into());
        }
        // With a CI phase the `github-ci:*` rows are not on the card at land time.
        let phased = self.ports.ci.board_mode(project_id) != "off";
        let missing: Vec<&str> = declared
            .iter()
            .filter(|d| !(phased && d.cmd.starts_with("github-ci:")))
            .filter(|d| !rows.is_empty() && !rows.iter().any(|r| text(r, "cmd") == Some(&d.cmd)))
            .map(|d| d.name.as_str())
            .collect();
        (!missing.is_empty()).then(|| format!("la barra della board non è stata misurata per intero (mancano: {}): non atterra finché non gira", missing.join(", ")))
        // allow-italian: line on the card
    }

    /// Dragging into Done with a silent CI: the card stays in review with the
    /// decision to land kept. `true` = held.
    pub fn hold_done_for_silent_ci(&self, project_id: &str, task_id: &str) -> bool {
        let Some(task) = self.task(task_id, Some(project_id)) else {
            return false;
        };
        if text(&task, "status") != Some("review") || filled(&task, "deliveryBranch").is_none() {
            return false;
        }
        if !self.ports.review.ci_verdict_missing(&task)
            || self.repairs_main_ci(task_id)
            || self.ports.ci.board_mode(project_id) == "before"
        {
            return false;
        }
        if self.ports.ci.landed_on_main(&crate::ports::Card(task))
            || self
                .ports
                .cards
                .set_land_intent(task_id, Some("human"))
                .is_err()
        {
            return false;
        }
        // The intent is what matters.
        let _ = self.ports.cards.add_comment(&FlowNote {
            task_id,
            author: "system",
            kind: Some("service"),
            replaces: Some("CI senza verdetto su"),
            content: CI_NO_VERDICT_NOTE,
            once: false,
        }); // allow-italian: the line it replaces
        true
    }
}
