//! A card that waits with a fixed resume and is put in the backlog does not
//! resume by itself. The thread says who did it and why, and the note is what
//! tells the chat the card came from (`side/cards/outcome_wake.rs`).

use crate::api::*;
use crate::pure::comment_author::{agent_author, AGENT_AUTHOR_PREFIX, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID};
use crate::pure::js_text;
use crate::service::comments;
use crate::service::core::*;

/// How the note starts when somebody other than the card's own chat moved it:
/// only these are told to that chat.
pub(crate) const PARKED_WAIT_NOTE: &str = "Rinviata in backlog da "; // allow-italian: card thread text
const PARKED_BY_OWN_CHAT: &str = "Rinviata in backlog, deciso nella sua chat."; // allow-italian: card thread text

/// The note is cut when it reaches the chat, so neither part may crowd out the rest.
const REASON_MAX: usize = 300;
const WAITED_FOR_MAX: usize = 150;

fn mover(svc: &TaskService, by: &str) -> String {
    if by == "user" {
        return "una persona".into(); // allow-italian: card thread text
    }
    if by == agent_author(Some(UNIDENTIFIED_AGENT_ID)) || by == agent_author(Some(UNKNOWN_AGENT_ID)) {
        return "un agente senza identità".into(); // allow-italian: card thread text
    }
    let chat = by
        .strip_prefix(AGENT_AUTHOR_PREFIX)
        .and_then(|topic| one(svc.db, "SELECT name FROM topics WHERE id = ?", &[&topic]).ok().flatten())
        .and_then(|row| truthy_text(&row, "name"));
    match chat {
        Some(name) => format!("un agente della chat «{name}»"), // allow-italian: card thread text
        None => by.to_string(),
    }
}

/// One move of a card, read before it is written: empty unless it parks a fixed wait.
pub(super) struct Parking<'a> {
    task_id: &'a str,
    by: &'a str,
    reason: &'a str,
    wait: Option<FixedWait>,
}

/// What the card was waiting for.
struct FixedWait {
    until: String,
    waited_for: String,
}

/// The wait `wait_for_condition` left on the card, if its resume is still fixed.
/// A mail wait is not one: nobody was promised a time.
fn fixed_wait(row: &Row) -> Option<FixedWait> {
    if text(row, "dispatch_state").as_deref() != Some("waiting") || text(row, "wait_reason").is_some_and(|r| r.starts_with("mail-wait:")) {
        return None;
    }
    let until = truthy_text(row, "dispatch_deferred_until")?;
    // The agent's own words are in the wait note; `wait_reason` has its numbers blanked.
    let note = text(row, "dispatch_error").unwrap_or_default();
    let said = note.split_once(". Rilascio lo slot").map_or("", |(said, _)| said);
    let waited_for = said.strip_prefix("In attesa: ").unwrap_or("").to_string(); // allow-italian: card thread text
    Some(FixedWait { until, waited_for })
}

impl<'a> Parking<'a> {
    /// Refuses an agent that parks a fixed wait without saying why: a person may
    /// just drag the card.
    pub(super) fn read(args: &'a UpdateArgs, row: &Row, to: Option<&str>) -> Result<Self> {
        let parks = to == Some("backlog") && text(row, "status").as_deref() != Some("backlog") && args.system_action.is_none();
        let by = args.by.as_str();
        let reason = js_text::trim(args.status_reason.as_deref().unwrap_or(""));
        let wait = fixed_wait(row).filter(|_| parks);
        let agent = by.starts_with(AGENT_AUTHOR_PREFIX) || (args.actor == Actor::Agent && !matches!(by, "system" | "dispatcher" | "verifier" | "schedule"));
        if wait.is_some() && agent && reason.is_empty() {
            return Err(TaskError::new(
                "parked_wait_needs_reason",
                "questa card è in attesa con una ripresa fissata: portata in backlog non riparte più da sola. Richiama la stessa modifica con `reason` = perché la rinvii (finisce sulla card e nella chat da cui è nata).", // allow-italian: the message the route answers
            ));
        }
        Ok(Self { task_id: &args.task_id, by, reason, wait })
    }

    /// Writes on the thread who parked the wait and why.
    pub(super) fn note(&self, svc: &TaskService, row: &Row) {
        let Some(wait) = &self.wait else { return };
        let (task_id, by) = (self.task_id, self.by);
        let opener = truthy_text(row, "origin_topic_id").or_else(|| truthy_text(row, "created_by_topic_id"));
        let head = if opener.is_some_and(|topic| by == agent_author(Some(&topic))) {
            PARKED_BY_OWN_CHAT.to_string()
        } else {
            format!("{PARKED_WAIT_NOTE}{}.", mover(svc, by))
        };
        let reason = if self.reason.is_empty() { "nessuno scritto".to_string() } else { js_text::head(self.reason, REASON_MAX) }; // allow-italian: card thread text
        let mut content = format!(
            "{head} Motivo: {reason}. Aveva una ripresa fissata per {}: non riparte più da sola.", // allow-italian: card thread text
            wait.until
        );
        if !wait.waited_for.is_empty() {
            content.push_str(&format!(" Aspettava: {}.", js_text::head(&wait.waited_for, WAITED_FOR_MAX))); // allow-italian: card thread text
        }
        let args = AddCommentArgs { task_id: task_id.into(), author: "system".into(), content, ..Default::default() };
        if let Err(error) = comments::add_comment(svc, &args) {
            eprintln!("[tasks] the parked wait of {task_id} is not on its thread: {}", error.message);
        }
    }
}
