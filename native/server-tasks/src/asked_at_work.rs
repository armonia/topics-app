//! What a card asks while its agent goes on working, as the task service answers it.
use crate::api::{Result, Task, TaskService};
use serde_json::Value;

impl TaskService<'_> {
    /// The answers its agent has not received, as the one message that hands them over.
    pub fn owed_answers(&self, task_id: &str) -> Option<topics_server_core::card_questions::OwedMessage> {
        topics_server_core::card_questions::owed_answers_message(self.db, task_id)
    }
    /// These answers are with the agent: a node took them, a brief carries them, or it read them on the card.
    pub fn answers_handed_over(&self, task_id: &str, answers: &[Value]) -> Result<Option<Task>> {
        topics_server_core::card_questions::set_delivered(self.db, answers)?;
        self.questions_changed(task_id)
    }
    /// The questions of a card at work on a node, as the node lists them. The card when something changed.
    pub fn mirror_questions(&self, task_id: &str, listed: &[Value]) -> Result<Option<Task>> {
        if topics_server_core::card_questions::mirror_node_questions(self.db, task_id, listed)? { self.questions_changed(task_id) } else { Ok(None) }
    }
    /// What the card asks has changed: the card as it is now, for the frame, with the counts the lists carry.
    pub fn questions_changed(&self, task_id: &str) -> Result<Option<Task>> {
        let Some(row) = crate::service::core::get_task_row(self, task_id)? else { return Ok(None) };
        let card = crate::service::mapping::row_to_task(self, &row)?;
        Ok(crate::service::mapping::with_subtask_counts(self, vec![card])?.into_iter().next())
    }
}
