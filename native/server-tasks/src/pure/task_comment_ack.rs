//! `shared/task-comment-ack.ts`: the answer to a comment says where it went.

use serde::Serialize;

use crate::api::TaskComment;

/// `note`, `queued` or `answered`.
#[derive(Debug, Clone, Serialize)]
pub struct TaskCommentAcknowledgement {
    #[serde(flatten)]
    pub comment: TaskComment,
    pub delivery: &'static str,
}
