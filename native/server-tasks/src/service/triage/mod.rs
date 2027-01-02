//! Placement triage: a card is placed (version, branch, what it waits for,
//! duplicate) when it is born and when it changes. Every choice is stored with
//! its one line of why and can be undone; the board's workflow says whether it
//! is applied, proposed or not made. A "version" is a big card of the Plan and a
//! "branch" one of its areas. The wire shapes are `shared/triage.ts`.
//!
//! The model is not called from here: [`request`] builds what it must read,
//! [`decide`] turns its answer into choices, [`execute`] writes them. Git is not
//! read here either: the caller says which cards are published.

mod apply;
mod decide;
mod facts;
mod versions;
#[cfg(test)]
mod tests;

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::api::{Result, TaskError, TaskService};
use crate::service::core::*;

pub use decide::{Choice, Request};

/// The signature of what the triage writes on its own.
pub const TRIAGE_AUTHOR: &str = "triage";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Apply,
    Propose,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Modes {
    pub version: Mode,
    pub branch: Mode,
    pub dependency: Mode,
    pub duplicate: Mode,
    pub new_version: Mode,
    pub close_version: Mode,
    pub move_date: Mode,
}

impl Modes {
    /// A board with no open version is new: it proposes everything. One with a
    /// version applies what places a card and proposes what changes the Plan. A
    /// duplicate is proposed on every board: archiving takes a card out of sight,
    /// and the younger of two may be what a person has just asked for.
    /// What a person set wins over both.
    pub fn resolve(has_open_version: bool, set: &Map<String, Value>) -> Self {
        let placing = if has_open_version { Mode::Apply } else { Mode::Propose };
        let pick = |key: &str, default: Mode| match set.get(key).and_then(Value::as_str) {
            Some("apply") => Mode::Apply,
            Some("propose") => Mode::Propose,
            Some("off") => Mode::Off,
            _ => default,
        };
        Modes {
            version: pick("version", placing),
            branch: pick("branch", placing),
            dependency: pick("dependency", placing),
            duplicate: pick("duplicate", Mode::Propose),
            new_version: pick("newVersion", Mode::Propose),
            close_version: pick("closeVersion", Mode::Propose),
            move_date: pick("moveDate", Mode::Propose),
        }
    }

    /// With every choice off there is nothing to ask a model.
    pub fn places_nothing(&self) -> bool {
        [self.version, self.branch, self.dependency, self.duplicate, self.new_version].iter().all(|m| *m == Mode::Off)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    /// Empty for a choice of a dry run, which is not stored.
    pub id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub task_text: Option<String>,
    pub kind: String,
    pub value: Value,
    pub reason: String,
    pub state: String,
    pub created_at: String,
    pub decided_at: Option<String>,
    pub decided_by: Option<String>,
}

fn decision_of(row: &Row) -> Decision {
    let take = |key: &str| text(row, key).unwrap_or_default();
    Decision {
        id: take("id"),
        project_id: take("project_id"),
        task_id: text(row, "task_id"),
        task_text: text(row, "task_text"),
        kind: take("kind"),
        value: serde_json::from_str(&take("value")).unwrap_or(Value::Null),
        reason: take("reason"),
        state: take("state"),
        created_at: take("created_at"),
        decided_at: text(row, "decided_at"),
        decided_by: text(row, "decided_by"),
    }
}

const SELECT_DECISIONS: &str = "SELECT d.*, t.text AS task_text FROM triage_decisions d LEFT JOIN tasks t ON t.id = d.task_id";

fn decision(svc: &TaskService, project: &str, id: &str) -> Result<Decision> {
    let found = one(svc.db, &format!("{SELECT_DECISIONS} WHERE d.id = ? AND d.project_id = ?"), &[&id, &project])?;
    found.map(|r| decision_of(&r)).ok_or_else(|| TaskError::new("not_found", "decision not found"))
}

/// Paid answers nobody can read that a queued card gets.
const UNREADABLE_LIMIT: i64 = 5;
/// A queue date never due: the triggers bring it back to now on a change.
const NOT_BEFORE_A_CHANGE: &str = "9999-12-31T00:00:00.000Z";

impl<'a> TaskService<'a> {
    pub fn triage_modes(&self, project: &str) -> Result<Modes> {
        let set = crate::side::cards::workflow::read_workflow_rules(self.db, project)?.triage;
        Ok(Modes::resolve(!facts::open_versions(self, project)?.is_empty(), &set))
    }

    /// Queued cards old enough to be read, oldest first, with their board.
    pub fn triage_due(&self, queued_before: &str, limit: i64) -> Result<Vec<(String, String)>> {
        let found = rows(
            self.db,
            "SELECT t.project_id, q.task_id FROM triage_queue q JOIN tasks t ON t.id = q.task_id \
              WHERE q.queued_at <= ? ORDER BY q.queued_at, q.task_id LIMIT ?",
            &[&queued_before, &limit],
        )?;
        Ok(found.iter().filter_map(|r| Some((text(r, "project_id")?, text(r, "task_id")?))).collect())
    }

    /// Whether any of these queued cards is on its first pass.
    pub fn triage_first_pass(&self, ids: &[String]) -> Result<bool> {
        let found = one(
            self.db,
            "SELECT 1 FROM triage_queue WHERE first_pass = 1 AND task_id IN (SELECT value FROM json_each(?1))",
            &[&id_param(ids)],
        )?;
        Ok(found.is_some())
    }

    /// Cards that could not be read wait until `until` before the next try.
    pub fn triage_postpone(&self, ids: &[String], until: &str) -> Result<()> {
        run(self.db, "UPDATE triage_queue SET queued_at = ?1 WHERE task_id IN (SELECT value FROM json_each(?2))", &[&until, &id_param(ids)])?;
        Ok(())
    }

    /// The model's answer on these cards could not be read: they are asked again
    /// at `retry_at`, and after `UNREADABLE_LIMIT` such answers only when they
    /// change. A card queued after `read_before` changed meanwhile and is left.
    pub fn triage_unreadable(&self, ids: &[String], read_before: &str, retry_at: &str) -> Result<()> {
        run(
            self.db,
            "UPDATE triage_queue SET unreadable = unreadable + 1, queued_at = CASE WHEN unreadable + 1 >= ?1 THEN ?2 ELSE ?3 END \
              WHERE queued_at <= ?4 AND task_id IN (SELECT value FROM json_each(?5))",
            &[&UNREADABLE_LIMIT, &NOT_BEFORE_A_CHANGE, &retry_at, &read_before, &id_param(ids)],
        )?;
        Ok(())
    }

    /// Whether an answer holds the verdicts that were asked for.
    pub fn triage_readable(answer: &str) -> bool {
        decide::parse(answer).is_some()
    }

    /// What the model must read about these cards of a board. Without `reread`
    /// an unchanged card is left out and the round is capped.
    pub fn triage_request(&self, project: &str, ids: &[String], reread: bool) -> Result<Request> {
        decide::request(self, project, ids, reread)
    }

    /// Every open card the triage places.
    pub fn triage_open_cards(&self, project: &str) -> Result<Vec<String>> {
        Ok(facts::open_cards(self, project)?.iter().filter_map(|r| text(r, "id")).collect())
    }

    /// The choices of an answer, checked against the facts. Reads only.
    pub fn triage_decide(&self, request: &Request, answer: &str) -> Result<Vec<Choice>> {
        decide::decide(self, request, answer)
    }

    /// Writes the choices: applied where the board says so and the facts allow,
    /// proposed otherwise.
    pub fn triage_execute(&self, project: &str, choices: &[Choice]) -> Result<Vec<Decision>> {
        apply::execute(self, project, choices)
    }

    /// The cards of `request` were read: they leave the queue, unless they
    /// changed again while the model was thinking.
    pub fn triage_settled(&self, request: &Request) -> Result<()> {
        decide::settled(self, request)
    }

    /// What a dry run shows: the choices as decisions, and what would stay out.
    pub fn triage_preview(&self, project: &str, choices: &[Choice]) -> Result<(Vec<Decision>, usize, usize)> {
        apply::preview(self, project, choices)
    }

    /// Open cards of a board with no version and in no pending proposal of one.
    pub fn triage_unplaced(&self, project: &str) -> Result<usize> {
        apply::unplaced_without_proposal(self, project, &[])
    }

    /// Why a card must not be moved, or `None`: a written reason (`time`,
    /// `person`, `proposal`) or an agent on it (`working`).
    pub fn triage_stopped(&self, task_id: &str) -> Result<Option<&'static str>> {
        facts::stopped(self, task_id)
    }

    /// The finished cards of the open versions of a board: the ones whose
    /// publication decides whether a version is finished.
    pub fn triage_finished_cards(&self, project: &str) -> Result<Vec<String>> {
        versions::finished_cards(self, project)
    }

    /// Closing a version and moving its date, from the facts alone.
    pub fn triage_versions(&self, project: &str, published: &HashSet<String>) -> Result<Vec<Decision>> {
        versions::settle(self, project, published)
    }

    /// Boards with a version still open.
    pub fn triage_boards_with_versions(&self) -> Result<Vec<String>> {
        versions::boards(self)
    }

    pub fn triage_list(&self, project: &str, state: &str, task_id: Option<&str>) -> Result<Vec<Decision>> {
        let found = rows(
            self.db,
            &format!(
                "{SELECT_DECISIONS} WHERE d.project_id = ?1 AND (?2 = 'all' OR d.state = ?2) AND (?3 IS NULL OR d.task_id = ?3) \
                 ORDER BY d.created_at DESC, d.rowid DESC LIMIT 500"
            ),
            &[&project, &state, &task_id],
        )?;
        Ok(found.iter().map(decision_of).collect())
    }

    /// Accepts a proposal; with `value` the corrected one is applied instead.
    pub fn triage_accept(&self, project: &str, id: &str, value: Option<&Value>, by: &str, published: &HashSet<String>) -> Result<Decision> {
        apply::accept(self, project, id, value, by, published)
    }

    pub fn triage_reject(&self, project: &str, id: &str, why: Option<&str>, by: &str) -> Result<Decision> {
        apply::reject(self, project, id, why, by)
    }

    pub fn triage_undo(&self, project: &str, id: &str, by: &str) -> Result<Decision> {
        apply::undo(self, project, id, by)
    }
}
