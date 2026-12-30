//! The answers given on a card while its agent works (`services/card-questions.ts`, `services/answer-reads.ts`): what is
//! still owed, what the agent read by itself, and the start that carries the rest.

use std::rc::Rc;

use serde_json::Value;
use topics_server_core::card_questions::answers_read_in;

use crate::engine::Engine;
use crate::support::js_trim;
use crate::types::ResumeOpts;

/// The answers given on a card that its agent has not received.
pub(crate) struct Owed {
    pub text: String,
    pub comment_ids: Vec<String>,
    /// These answers as one key: a changed answer is another.
    pub key: String,
    pub answers: Vec<Value>,
}

impl Engine {
    /// The answers its agent has not received.
    pub(crate) fn owed(self: &Rc<Self>, task_id: &str) -> Option<Owed> {
        let owed = self.ports.owed_answers(task_id)?;
        let list = |key: &str| -> Vec<String> { owed[key].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect() };
        let answers = owed["answers"].as_array().cloned().unwrap_or_default();
        let key = answers.iter().map(|a| format!("{}:{}", a["id"].as_str().unwrap_or(""), a["commentId"].as_str().unwrap_or(""))).collect::<Vec<_>>().join(",");
        Some(Owed { text: owed["text"].as_str()?.to_string(), comment_ids: list("commentIds"), key, answers })
    }

    /// The answers still owed when a turn ends (`owedAtTurnEnd`). The ones its agent read on the card are marked delivered.
    /// Only a turn the agent closed counts: after a cut or an error it is started again anyway, with the answer.
    pub(crate) fn owed_at_turn_end(self: &Rc<Self>, task_id: &str, session_key: Option<&str>, closed: bool) -> Option<Owed> {
        let owed = self.owed(task_id)?;
        let Some(session_key) = session_key.filter(|_| closed) else { return Some(owed) };
        let read = answers_read_in(&owed.answers, &self.ports.get_task_reads(session_key));
        if read.is_empty() {
            return Some(owed);
        }
        match self.ports.answers_handed_over(task_id, &read) {
            Ok(card) => {
                self.log(&format!("{task_id}: {} answer(s) read on the card during the turn, not sent again", read.len()));
                if let Some(card) = card {
                    self.emit(&card);
                }
                self.owed(task_id)
            }
            Err(err) => {
                self.log_error(&format!("answers read by {task_id} not marked"), &err);
                Some(owed)
            }
        }
    }

    /// The words a turn starts with, and every answer still owed to the agent: whatever starts it, none is left behind.
    pub(crate) fn with_owed_answers(self: &Rc<Self>, task_id: &str, message: &str, opts: ResumeOpts) -> (String, ResumeOpts) {
        let Some(owed) = self.owed(task_id) else {
            self.core.carried_answers.borrow_mut().shift_remove(task_id);
            return (message.to_string(), opts);
        };
        self.core.carried_answers.borrow_mut().insert(task_id.to_string(), owed.key);
        if message.contains(&owed.text) {
            return (message.to_string(), opts);
        }
        let mut comment_ids = opts.comment_ids.unwrap_or_default();
        for id in owed.comment_ids {
            if !comment_ids.contains(&id) {
                comment_ids.push(id);
            }
        }
        let words = js_trim(message);
        let text = if words.is_empty() { owed.text } else { format!("{words}\n\n{}", owed.text) };
        (text, ResumeOpts { continuation: false, comment_ids: Some(comment_ids), from_person: opts.from_person })
    }

    /// The answers given on the card go to its agent (`services/card-answers.ts`). They live on their rows, so nothing is
    /// buffered here: a turn at work is left alone and its end picks them up, a card on a node is the lane's.
    pub async fn deliver_answers(self: &Rc<Self>, task_id: &str) {
        let slot = self.core.in_flight.borrow().get(task_id).map(|slot| slot.node.is_some());
        if slot == Some(true) {
            return self.remote_lane().send_answers(task_id).await;
        }
        let waits = self.core.slot_waits.borrow().contains_key(task_id) || self.core.retry_waits.borrow().contains_key(task_id);
        if slot.is_some() || waits {
            return;
        }
        if let Some(owed) = self.owed(task_id) {
            self.resume(task_id, &owed.text, ResumeOpts { continuation: false, comment_ids: Some(owed.comment_ids), from_person: true }).await;
        }
    }
}
