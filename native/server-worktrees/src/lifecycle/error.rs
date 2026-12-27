//! The failures of the lifecycle. `Display` is the message Bun throws.

use std::fmt;

use topics_server_core::DbError;

#[derive(Debug)]
pub enum WorktreeError {
    /// `WorktreeRefusalError`: asked for something that is not allowed.
    Refused(String),
    /// `WorktreeOperationError`: git or the disk said no.
    Operation { message: String, stderr: String, code: Option<i32> },
    /// `WorktreePathConflictError`.
    PathConflict(String),
    Db(DbError),
    Other(String),
}

impl WorktreeError {
    pub(super) fn operation(message: String, detail: impl Into<String>) -> Self {
        WorktreeError::Operation { message, stderr: detail.into(), code: None }
    }

    /// What git said when it said something, else the message.
    pub fn detail(&self) -> String {
        match self {
            WorktreeError::Operation { stderr, .. } if !stderr.is_empty() => stderr.clone(),
            other => other.to_string(),
        }
    }
}

impl fmt::Display for WorktreeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WorktreeError::Refused(text) | WorktreeError::Other(text) => f.write_str(text),
            WorktreeError::Operation { message, .. } => f.write_str(message),
            WorktreeError::PathConflict(path) => write!(f, "Worktree path already in use: {path}"),
            WorktreeError::Db(DbError::Sqlite(error)) => write!(f, "{error}"),
            WorktreeError::Db(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for WorktreeError {}

impl From<DbError> for WorktreeError {
    fn from(error: DbError) -> Self {
        WorktreeError::Db(error)
    }
}

impl From<std::io::Error> for WorktreeError {
    fn from(error: std::io::Error) -> Self {
        WorktreeError::Other(error.to_string())
    }
}
