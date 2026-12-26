//! `server/services/reconciler/*.ts`: the card reconciler (KANBAN-RECON-01, 02).
//!
//! It reads nothing on its own: the facts of a card come in as [`CardFacts`]
//! through [`FactsPort`], what it does goes out through [`EffectPort`], what it
//! remembers lives in its own `reconciler_*` tables.

use serde::Serialize;

mod compare;
mod decide;
mod ledger;
mod pass;
#[cfg(test)]
mod tests;

pub use compare::{compare, observe, today_steps, Observed, IDLE_GRACE_MS};
pub use decide::{
    decide, effect_state, same_commit, EffectState, MAX_CI_ATTEMPTS, PERSON_REMINDER_MS, RETRY_BUSY_MS, RETRY_DEPENDENCY_MS,
    RETRY_UNREADABLE_MS,
};
pub use ledger::{ActionRow, ActionState, CardRecord, CardView, Divergence, DivergenceKind, Ledger, ListedPull, LoggedDivergence, ReadyPull};
pub use pass::{FactsPort, ReconcilerPass, EFFECT_GRACE_MS, FAILED_RETRY_MS, MAX_ATTEMPTS, READ_TIMEOUT_MS};

/// A fact read from the outside world, or "could not tell" with the reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fact<T> {
    Known(T),
    Unknown(String),
}

impl<T> Fact<T> {
    pub fn unknown(why: impl Into<String>) -> Self {
        Fact::Unknown(why.into())
    }
    pub fn known(&self) -> Option<&T> {
        match self {
            Fact::Known(value) => Some(value),
            Fact::Unknown(_) => None,
        }
    }
}

macro_rules! words {
    ($(#[$doc:meta])* $name:ident { $($variant:ident = $word:literal),+ $(,)? }) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
        pub enum $name {
            $(#[serde(rename = $word)] $variant),+
        }
        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $word),+ }
            }
            pub fn parse(word: &str) -> Option<Self> {
                match word { $($word => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}
pub(crate) use words;

words!(Step {
    StartAgent = "start_agent",
    MeasureChecks = "measure_checks",
    Review = "review",
    Bounce = "bounce",
    RerunCi = "rerun_ci",
    RebaseBase = "rebase_base",
    Merge = "merge",
    Close = "close",
});
words!(Status { Backlog = "backlog", Todo = "todo", InProgress = "in_progress", Review = "review", Done = "done" });
words!(TurnState { Live = "live", None = "none" });
words!(ChecksState { Unmeasured = "unmeasured", Running = "running", Pass = "pass", Fail = "fail", FailInfra = "fail_infra" });
words!(ReviewState { None = "none", Running = "running", Pass = "pass", Reject = "reject" });
words!(PrState { None = "none", Open = "open", Merged = "merged", Closed = "closed" });
words!(LandState { Idle = "idle", Queued = "queued" });
words!(ReconcilerMode { Off = "off", Shadow = "shadow", On = "on" });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChecksFact {
    pub state: ChecksState,
    /// The commit the verdict (or the running measure) is about.
    pub commit: Option<String>,
    /// CI run attempt on that commit: the round number of a CI rerun.
    pub attempt: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewFact {
    pub state: ReviewState,
    pub commit: Option<String>,
}

/// The pull request CI of the delivered commit, as an automatic reviewer about
/// to start sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewCi {
    /// Green, no CI in the repository, or a state another step owns: the reviewer starts.
    Go { conflict: bool },
    /// No open pull request, or GitHub did not answer: the reviewer starts, and the card says so.
    Unread,
    Red { name: String },
    Waiting { why: String },
    Expired { why: String },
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

/// `Merged` means a merged pull request that carries the delivered commit.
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
    pub status: Status,
    pub archived: bool,
    /// Work round: how many times the card has been handed to an agent.
    pub round: i64,
    /// The delivered commit; `None` before the first delivery or for a delivery without code.
    pub commit: Option<String>,
    pub holds: Holds,
    pub policy: Policy,
    pub turn: Fact<TurnState>,
    /// Why no new agent can start now (memory floor, no seat), or `None`.
    pub machine: Fact<Option<String>>,
    /// The model quota is spent until then, epoch ms.
    pub quota: Fact<Option<i64>>,
    pub branch: Fact<BranchFact>,
    pub pr: Fact<PrFact>,
    pub checks: Fact<ChecksFact>,
    pub review: Fact<ReviewFact>,
    /// Read only while a reviewer is about to start; `None` = not asked.
    pub review_ci: Option<ReviewCi>,
    pub land: Fact<LandState>,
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

/// The idempotency key of one effect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionKey {
    pub card_id: String,
    pub step: Step,
    pub commit: String,
    pub round: i64,
}

/// The only way the reconciler changes the world. `perform` REQUESTS the effect
/// and returns as soon as the request is durable on the other side.
pub trait EffectPort: Send + Sync {
    fn perform(&self, key: &ActionKey, reason: &str) -> Result<(), String>;
}
