//! The public types and functions of the crate.
//!
//! Every function blocks. Field names in JSON are those of Bun (camelCase).

use serde::{Deserialize, Serialize};

/// The receipt of a land, the body of the `202` and of `GET .../land`
/// (`LandingTicket` of `shared/board-questions.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingTicket {
    pub task_id: String,
    pub phase: LandingPhase,
    /// Lands ahead of this one in its lane; 0 = it is its turn.
    pub ahead: usize,
    pub queued_at: String,
    pub settled_at: Option<String>,
    /// Why it `failed`; `None` in every other phase.
    pub error: Option<String>,
    /// Set on `settled`, when it can be told.
    pub outcome: Option<LandOutcome>,
    /// Why the outcome is `unlanded`.
    pub reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LandingPhase {
    Queued,
    Running,
    Settled,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LandOutcome {
    Landed,
    Unlanded,
    Unverifiable,
    Skipped,
    Nothing,
    Waiting,
}

/// Is the delivery of a card on main.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LandingState {
    Landed,
    Unlanded,
    Unverifiable,
    Superseded,
    Unpushed,
}

/// The status git gives a commit or a branch against main.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommitStatus {
    Merged,
    Unmerged,
    Reverted,
    Gone,
    Empty,
}

pub fn classify_landing(status: CommitStatus) -> LandingState {
    match status {
        CommitStatus::Merged => LandingState::Landed,
        CommitStatus::Unmerged | CommitStatus::Reverted => LandingState::Unlanded,
        // `Gone` is no proof of anything missing, and an `Empty` delivery commit
        // cannot speak for the branch under it.
        CommitStatus::Gone | CommitStatus::Empty => LandingState::Unverifiable,
    }
}

/// Two shas of the same commit, one possibly abbreviated (7 characters at least).
pub fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    let x = a.unwrap_or("").trim().to_lowercase();
    let y = b.unwrap_or("").trim().to_lowercase();
    x.len() >= 7 && y.len() >= 7 && (x.starts_with(&y) || y.starts_with(&x))
}

/// Does a landing touch server code. `None` (unknown files) reads as yes.
pub fn touches_server(files: Option<&[String]>) -> bool {
    files.is_none_or(|files| {
        files
            .iter()
            .any(|f| f.starts_with("server/") || f == "server.ts" || f.starts_with("shared/"))
    })
}

/// The request flows: the land of a card and the checks round of a delivery.
/// `Flow::new` takes the ports of `ports::flow`; a land asked for answers with a
/// [`LandingTicket`].
pub use crate::flow::{checks_lanes, Flow, FlowOptions, FlowPorts, LandRunOpts, LegRequest};
