//! `shared/live-terminals.ts`: the shapes of `/api/live-terminals`.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LiveTerminalSource {
    Topics,
    Tmux,
    Terminal,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveTerminal {
    pub id: String,
    pub source: LiveTerminalSource,
    pub title: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub tty: Option<String>,
    pub busy: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// How the Terminal.app rows were obtained: `state` is "fresh", "stale",
/// "unread" or "off".
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAppRead {
    pub state: String,
    pub read_at: Option<String>,
}
