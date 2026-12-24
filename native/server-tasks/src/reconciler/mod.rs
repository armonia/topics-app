//! The card reconciler (KANBAN-RECON-01, 02; `server/services/reconciler/*`).
//!
//! It imports nothing from chat, routes or the dispatcher: what it reads comes
//! in as [`CardFacts`], what it does goes out through [`Effects`], what it
//! remembers lives in its own `reconciler_*` tables, written by [`ledger`] only.

use serde::{Deserialize, Serialize};

pub mod compare;
pub mod decide;
pub mod ledger;
pub mod pass;
#[cfg(test)]
mod tests;

pub use compare::{compare, observe, today_steps, Observed, IDLE_GRACE_MS};
pub use decide::{decide, effect_state, same_commit, EffectState};
pub use ledger::{ActionRow, ActionState, CardRecord, Divergence, Ledger};
pub use pass::{Effects, Facts, Pass, Store, EFFECT_GRACE_MS, FAILED_RETRY_MS, MAX_ATTEMPTS, READ_TIMEOUT};

/// A fact read from the outside world, or "could not tell" with the reason.
pub type Fact<T> = Result<T, String>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    StartAgent,
    MeasureChecks,
    Review,
    Bounce,
    RerunCi,
    RebaseBase,
    Merge,
    Close,
}

impl Step {
    pub const ALL: [Step; 8] =
        [Step::StartAgent, Step::MeasureChecks, Step::Review, Step::Bounce, Step::RerunCi, Step::RebaseBase, Step::Merge, Step::Close];

    pub fn as_str(self) -> &'static str {
        match self {
            Step::StartAgent => "start_agent",
            Step::MeasureChecks => "measure_checks",
            Step::Review => "review",
            Step::Bounce => "bounce",
            Step::RerunCi => "rerun_ci",
            Step::RebaseBase => "rebase_base",
            Step::Merge => "merge",
            Step::Close => "close",
        }
    }

    pub fn parse(text: &str) -> Option<Step> {
        Step::ALL.into_iter().find(|s| s.as_str() == text)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChecksState {
    Unmeasured,
    Running,
    Pass,
    Fail,
    FailInfra,
}

impl ChecksState {
    pub fn as_str(self) -> &'static str {
        match self {
            ChecksState::Unmeasured => "unmeasured",
            ChecksState::Running => "running",
            ChecksState::Pass => "pass",
            ChecksState::Fail => "fail",
            ChecksState::FailInfra => "fail_infra",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChecksFact {
    pub state: ChecksState,
    /// The commit the verdict (or the running measure) is about.
    pub commit: Option<String>,
    /// CI run attempt on that commit: the round number of a CI rerun.
    pub attempt: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewState {
    None,
    Running,
    Pass,
    Reject,
}

impl ReviewState {
    pub fn as_str(self) -> &'static str {
        match self {
            ReviewState::None => "none",
            ReviewState::Running => "running",
            ReviewState::Pass => "pass",
            ReviewState::Reject => "reject",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewFact {
    pub state: ReviewState,
    pub commit: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Holds {
    /// A question only a person can answer.
    pub question: Option<String>,
    /// The bounce cap left the card to a person.
    pub bounce_cap: bool,
    /// Declared wait, epoch ms.
    pub deferred_until: Option<i64>,
    /// Waiting on another card.
    pub blocked: bool,
    pub open_steps: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Policy {
    pub dispatch_on: bool,
    pub checks_declared: bool,
    pub review_required: bool,
    /// The merge needs no further yes: a person asked for it, or the card may land alone.
    pub merge_approved: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BranchFact {
    pub exists: bool,
    pub on_main: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrState {
    None,
    Open,
    /// A merged pull request that carries the delivered commit.
    Merged,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrFact {
    pub state: PrState,
    pub conflicting: bool,
    pub behind: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CardFacts {
    pub card_id: String,
    pub project_id: String,
    /// `backlog`, `todo`, `in_progress`, `review` or `done`.
    pub status: String,
    pub archived: bool,
    /// Work round: how many times the card has been handed to an agent.
    pub round: i64,
    /// The delivered commit; none before the first delivery or for a delivery without code.
    pub commit: Option<String>,
    pub holds: Holds,
    pub policy: Policy,
    /// Whether an agent is live.
    pub turn_live: Fact<bool>,
    /// Why no new agent can start now (memory floor, no seat), or nothing.
    pub machine_block: Fact<Option<String>>,
    pub quota_spent_until: Fact<Option<i64>>,
    pub branch: Fact<BranchFact>,
    pub pr: Fact<PrFact>,
    pub checks: Fact<ChecksFact>,
    pub review: Fact<ReviewFact>,
    /// Whether a land is queued.
    pub land_queued: Fact<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Decision {
    Act {
        step: Step,
        commit: String,
        round: i64,
        reason: String,
    },
    Wait {
        reason: String,
        #[serde(rename = "resumeAt")]
        resume_at: i64,
    },
    Person {
        reason: String,
        #[serde(rename = "resumeAt")]
        resume_at: i64,
    },
    /// Closed or archived: nothing left to do.
    None,
}

impl Decision {
    pub fn kind(&self) -> &'static str {
        match self {
            Decision::Act { .. } => "act",
            Decision::Wait { .. } => "wait",
            Decision::Person { .. } => "person",
            Decision::None => "none",
        }
    }
}

/// The idempotency key of one effect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionKey {
    pub card_id: String,
    pub step: Step,
    pub commit: String,
    pub round: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Off,
    Shadow,
    On,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Off => "off",
            Mode::Shadow => "shadow",
            Mode::On => "on",
        }
    }
}
