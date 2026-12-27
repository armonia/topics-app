//! `server/services/reconciler/*.ts`: the card reconciler (KANBAN-RECON-01, 02).
//!
//! It reads nothing on its own: the facts of a card come in as [`CardFacts`]
//! through [`FactsPort`], what it does goes out through [`EffectPort`], what it
//! remembers lives in its own `reconciler_*` tables.

use serde::Serialize;
use topics_server_core::step_owners::StepOwners;

mod compare;
mod decide;
mod ledger;
mod pass;
#[cfg(test)]
mod tests;

pub use compare::{compare, observe, today_steps, Observed, IDLE_GRACE_MS};
pub use decide::{
    decide, effect_state, same_commit, EffectState, CI_RETRY_MS, CONFLICT_BOUNCE_REASON, MAX_CI_ATTEMPTS, PERSON_REMINDER_MS, PR_CI_RED_REASON,
    RETRY_BUSY_MS, RETRY_DEPENDENCY_MS, RETRY_UNREADABLE_MS, REVIEW_CI_UNREAD_REASON,
};
pub use ledger::{ActionRow, ActionState, CardRecord, CardView, Divergence, DivergenceKind, Ledger, ListedPull, LoggedDivergence};
pub use pass::{
    FactsPort, ReconcilerPass, EFFECT_GRACE_MS, EXPLAIN_AFTER_MS, FAILED_RETRY_MS, MAX_ATTEMPTS, MERGE_MAX_ATTEMPTS, MERGE_RETRY_MS, READ_TIMEOUT_MS,
};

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
words!(PullStep { Review = "review", Merge = "merge", FixReview = "fix_review" });
words!(NoCodeVerdict { Close = "close", Wait = "wait", Person = "person" });
words!(ReconcilerMode { Off = "off", Shadow = "shadow", On = "on" });

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChecksFact {
    pub state: ChecksState,
    /// The commit the verdict (or the running measure) is about.
    pub commit: Option<String>,
    /// CI run attempt on that commit: the round number of a CI rerun.
    pub attempt: i64,
    /// Set when this verdict is read from the pull request's CI: the commit those runs are about.
    pub head: Option<String>,
    /// When the failed run ended, epoch ms.
    pub failed_at: Option<i64>,
    /// What broke, when it was the machine.
    pub why: Option<String>,
}

impl ChecksFact {
    /// A verdict of the card's own bar.
    pub fn own(state: ChecksState, commit: Option<String>) -> Self {
        Self { state, commit, attempt: 0, head: None, failed_at: None, why: None }
    }
}

/// What closes a delivery that carries no commit, or why it is not closed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoCodeFact {
    pub verdict: NoCodeVerdict,
    pub why: String,
}

/// An open pull request no card of the board carries, ready to be merged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReadyPull {
    pub number: i64,
    pub title: String,
    pub url: String,
    /// Who looks at it: a login.
    pub owner: String,
    pub next: PullStep,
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
    /// `unit_ran`: the unit suite ran green on the delivered commit.
    Go { conflict: bool, unit_ran: bool },
    /// No open pull request, or GitHub did not answer: the reviewer starts, and the card says so.
    Unread,
    Red { name: String },
    Waiting { why: String },
    Expired { why: String },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Holds {
    /// A person took the card ("I'll take it"): nothing is done on it.
    pub taken: bool,
    /// A question only a person can answer.
    pub question: Option<String>,
    /// The bounce cap left the card to a person.
    pub bounce_cap: bool,
    /// Declared wait, epoch ms.
    pub deferred_until: Option<i64>,
    /// Waiting on another card.
    pub blocked: bool,
    pub open_steps: bool,
    /// In progress with no turn on purpose (delivered, on a node, queued for a seat): why. Never restarted.
    pub handed_over: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Policy {
    /// Who does each step on this card (KANBAN-RECON-03), read again at every pass.
    pub owners: StepOwners,
    pub dispatch_on: bool,
    pub checks_declared: bool,
    pub review_required: bool,
    /// The merge needs no further yes: a person asked for it, or the card may land alone.
    pub merge_approved: bool,
    /// A land decision is written on the card: the reconciler may queue it again.
    pub land_requested: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchFact {
    pub exists: bool,
    pub on_main: bool,
    /// A commit of the delivered branch that is not on main.
    pub outside: Option<String>,
}

/// `Merged` means a merged pull request that carries the delivered commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrFact {
    pub state: PrState,
    pub conflicting: bool,
    pub behind: bool,
    /// The commit an open pull request shows.
    pub head: Option<String>,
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
    /// Read for a card in review with no commit.
    pub no_code: Option<Fact<NoCodeFact>>,
    pub review: Fact<ReviewFact>,
    /// Read only while a reviewer is about to start; `None` = not asked.
    pub review_ci: Option<ReviewCi>,
    pub land: Fact<LandState>,
    /// The delivered commit still conflicts after the capped rounds (KANBAN-RECON-07).
    pub conflict_stuck: bool,
    /// Why the last land of this card did not reach main, when known.
    pub land_failure: Option<String>,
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
        /// A step is running right now: the card is not standing still.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        busy: bool,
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
    /// Steps this port does not take stay with the existing automation.
    fn can(&self, _step: Step, _facts: &CardFacts) -> bool {
        true
    }
    /// Write on the card why it stands still (a wait or a person) and when it is looked at again.
    fn explain(&self, _card_id: &str, _decision: &Decision) -> Result<(), String> {
        Ok(())
    }
    /// The retry cap is reached: stop every other door from retrying this commit.
    fn give_up(&self, _key: &ActionKey, _reason: &str) -> Result<(), String> {
        Ok(())
    }
}
