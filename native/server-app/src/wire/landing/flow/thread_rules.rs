//! How a card's thread and its description are read by the automatic land.

use serde_json::{json, Value};
use topics_server_landing::ports::{ThreadComment, ThreadRules};
use topics_server_review::checks::api::is_held_by_bounce_cap;
use topics_server_shared::shared::waits_on_person::waits_line;
use topics_server_shared::shared::workflow;
use topics_server_tasks::ports::QueryPorts;
use topics_server_tasks::pure::{board_contract, board_questions, comment_author, task_labels::who_closes};

use super::super::super::shared::SharedPorts;
use super::Host;

/// What the automatic land and its sweep read off a card and its thread.
impl ThreadRules for Host {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        workflow::ask_needs_person(&SharedPorts, text, class)
    }
    /// Unreadable counts as a question.
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool {
        let comments: Vec<Value> = thread.iter().map(|c| json!({ "author": c.author, "kind": c.kind, "content": c.content })).collect();
        self.board().map_or(true, |board| board.agent_ask_in_thread(&Value::Array(comments)).is_some())
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        is_held_by_bounce_cap(description)
    }
    /// Unreadable counts as waiting.
    fn waits_on_owner(&self, description: Option<&str>) -> bool {
        self.board().map_or(true, |board| waits_line(description, &board.owner_names()).is_some())
    }
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool {
        who_closes(labels, checks_state) == "conductor"
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        !matches!(comment.kind.as_deref(), Some("service" | "status" | "review-note"))
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), comment.quiet)
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.as_str().to_string()
    }
}
