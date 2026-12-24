//! `shared/command-runs.ts`: a run of a command from the chat.

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Running,
    Done,
    Error,
    Stopped,
    Unknown,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandRun {
    pub run_id: String,
    pub block_key: i64,
    pub command: String,
    pub cwd: String,
    pub status: RunStatus,
    pub exit_code: Option<i64>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub output: Option<String>,
    pub dropped_lines: i64,
}
