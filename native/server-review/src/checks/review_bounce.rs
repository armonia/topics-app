//! `server/services/tasks/review-bounce.ts`: a card that keeps going back from
//! review to work goes to a person.

use topics_server_core::rusqlite::Connection;

use super::text::trim;
use crate::ports::checks::{BounceDesk, CountedRound};

const MAX_REVIEW_BOUNCES: usize = 3;
/// Start of the question; the counter that follows it changes.
const ASK_MARKER: &str = " \u{2014} Questa card è già tornata in lavoro";
/// Restarts the count: only the moves after the latest one are counted.
const RESET_NOTE: &str = "Tetto ai rimbalzi azzerato: una persona ha deciso sulla card.";
const RESET_LIKE: &str = "Tetto ai rimbalzi azzerato%";

fn is_ask_line(line: &str) -> bool {
    line.starts_with("aspetta: ") && line.contains(ASK_MARKER)
}

/// Is the card waiting for a person because the cap refused a send back?
pub fn is_held_by_bounce_cap(description: Option<&str>) -> bool {
    description.unwrap_or("").split('\n').any(is_ask_line)
}

#[derive(Debug, Clone, Default)]
pub struct BounceMove<'a> {
    pub task_id: &'a str,
    pub project_id: Option<&'a str>,
    pub is_subtask: bool,
    /// The status the card has now.
    pub current: &'a str,
    /// The status the patch asks for.
    pub status: Option<&'a str>,
    /// The description of the patch, or the one of the card.
    pub description: Option<&'a str>,
    pub actor: &'a str,
    pub by: Option<&'a str>,
    /// The sender's words, when the door has them: they tell one cause from another.
    pub reason: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapOutcome {
    /// The patch goes on as it is.
    Unchanged,
    /// A person answered the question: the patch goes on with this description.
    Answered { description: String },
    /// Refused: drop `status` and `stage` from the patch, and write this description.
    Held { description: String },
}

fn without_long_gaps(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut breaks = 0;
    for c in text.chars() {
        breaks = if c == '\n' { breaks + 1 } else { 0 };
        if breaks <= 2 {
            out.push(c);
        }
    }
    out
}

/// Applied to every move of a card. A person's move always passes and restarts the
/// count; after three send backs by anybody else the next one is refused.
pub fn cap_review_bounce(desk: &dyn BounceDesk, db: &Connection, m: &BounceMove) -> Result<CapOutcome, String> {
    let Some(status) = m.status.filter(|s| !s.is_empty() && *s != "review" && m.current == "review" && !m.is_subtask) else {
        return Ok(CapOutcome::Unchanged);
    };
    let description = m.description.unwrap_or("");
    let is_role = |author: &str| matches!(author, "system" | "dispatcher" | "schedule");
    let signer = trim(m.by.unwrap_or(""));
    let project = m.project_id.filter(|p| !p.is_empty());
    if desk.recorded_actor(m.actor, m.by) == "human" && !is_role(signer) {
        if let Some(project) = project {
            desk.restart_rounds(m.task_id, project)?;
        }
        if !is_held_by_bounce_cap(Some(description)) {
            return Ok(CapOutcome::Unchanged);
        }
        let _ = desk.add_service_comment(m.task_id, RESET_NOTE);
        let kept: Vec<&str> = description.split('\n').filter(|l| !is_ask_line(l)).collect();
        return Ok(CapOutcome::Answered { description: trim(&without_long_gaps(&kept.join("\n"))).to_string() });
    }
    if status != "in_progress" {
        return Ok(CapOutcome::Unchanged);
    }
    // Reconciler "on": one count for every sender replaces the cap below.
    if let Some(counted) = project.map(|p| desk.count_round(m.task_id, p, m.by.unwrap_or(m.actor), m.reason)).transpose()?.flatten() {
        let CountedRound::Stop { rounds, why } = counted else { return Ok(CapOutcome::Unchanged) };
        let owner = desk.owner_name();
        let question = format!("aspetta: {owner}{ASK_MARKER} {rounds} volte dalla review: come si procede? ({why})");
        return hold(desk, m.task_id, description, &question, &format!("No more send-backs: {why}. The card waits for {owner}."));
    }
    // Where a reviewer covers classes, the send back of a red CI has its own cap.
    let exempt_system = project.is_some_and(|p| desk.reviewer_covers(p).is_ok_and(|c| !c.is_empty()));
    let authors: Vec<Option<String>> = db
        .prepare(
            "SELECT author FROM task_comments WHERE task_id = ?1 AND kind = 'status' AND content LIKE ?2 \
             AND rowid > COALESCE((SELECT MAX(rowid) FROM task_comments WHERE task_id = ?1 AND kind = 'service' AND content LIKE ?3), 0)",
        )
        .and_then(|mut q| q.query_map([m.task_id, "review→in_progress%", RESET_LIKE], |r| r.get(0))?.collect())
        .map_err(|e| e.to_string())?;
    let bounces = authors
        .iter()
        .map(|a| trim(a.as_deref().unwrap_or("")))
        .filter(|a| {
            let by_person = desk.recorded_actor("human", Some(a)) == "human" && !is_role(a) && *a != "verifier";
            !(by_person || (exempt_system && *a == "system"))
        })
        .count();
    if bounces < MAX_REVIEW_BOUNCES || (exempt_system && signer == "system") {
        return Ok(CapOutcome::Unchanged);
    }
    let owner = desk.owner_name();
    let question = format!("aspetta: {owner}{ASK_MARKER} {bounces} volte dalla review: come si procede?");
    let note = format!("Rimbalzo review → lavoro bloccato dopo {bounces} giri: la card resta in review e aspetta {owner}.");
    hold(desk, m.task_id, description, &question, &note)
}

/// The refusal: the question in the description, one note per block, and no
/// decision taken before it that could still reach main.
fn hold(desk: &dyn BounceDesk, task_id: &str, description: &str, question: &str, note: &str) -> Result<CapOutcome, String> {
    let mut lines: Vec<&str> = description.split('\n').collect();
    match lines.iter().position(|l| is_ask_line(l)) {
        Some(at) => lines[at] = question,
        None => {
            if !description.is_empty() {
                lines.push("");
            }
            lines.push(question);
            let _ = desk.add_service_comment(task_id, note);
        }
    }
    let description = lines.join("\n");
    desk.clear_land_intent(task_id)?;
    Ok(CapOutcome::Held { description })
}
