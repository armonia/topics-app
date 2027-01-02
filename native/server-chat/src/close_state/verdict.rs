//! `shared/close-state.ts`: the verdict of one chat, facts in and verdict out.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use super::phrase::Said;
use super::ruling::Ruled;
use crate::external::util::parse_iso_ms;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WaitKind {
    /// Settles when it is merged or closed.
    Pr,
    /// Settles when it is done.
    Card,
    /// Declared by the agent: never settles by itself. One on an owner of the install is set
    /// aside when they write in the chat (`service`).
    Person,
    /// Settles when it passes.
    Time,
    /// The chat that runs this one: what a sub-agent declared as a person, with no question for them.
    Parent,
    Question,
    Goal,
    Mail,
    /// A scheduled job that comes back to this chat.
    Job,
    /// What the agent wrote with no reference anybody can check.
    Other,
    /// The person's last message got no answer.
    Answer,
    /// The last turn failed or was cut half way.
    Unfinished,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseWait {
    /// Same key, same thing waited for: `pr:owner/name#12`, `card:<id>`.
    pub key: String,
    pub kind: WaitKind,
    #[serde(default)]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    /// On a `Person` wait: they are needed once the chat's own work is over, not now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub after_work: bool,
}

impl CloseWait {
    pub fn new(key: impl Into<String>, kind: WaitKind, label: impl Into<String>) -> Self {
        Self { key: key.into(), kind, label: label.into(), repo: None, pr_number: None, task_id: None, at: None, after_work: false }
    }

    pub fn pr(repo: &str, number: i64) -> Self {
        Self { repo: Some(repo.into()), pr_number: Some(number), ..Self::new(pr_wait_key(repo, number), WaitKind::Pr, "") }
    }

    fn checkable(&self) -> bool {
        matches!(self.kind, WaitKind::Pr | WaitKind::Card)
    }
}

pub fn pr_wait_key(repo: &str, number: i64) -> String {
    format!("pr:{}#{number}", repo.to_lowercase())
}

pub fn card_wait_key(task_id: &str) -> String {
    format!("card:{task_id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// Something proves the work ended and nothing is pending.
    Closable,
    Waiting,
    /// Nothing is pending and nothing says the work ended.
    Undeclared,
    Working,
}

/// Another open chat that already follows everything this one waits for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffOffer {
    pub topic_id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseState {
    pub phase: Phase,
    pub waits: Vec<CloseWait>,
    /// `missing`: the end-of-work turn of the install's hook is not on record.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<&'static str>,
    pub handoff: Option<HandoffOffer>,
    /// The cards it opened and left to the board: nothing it waits for.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub handed_cards: Vec<String>,
}

/// What the agent declared at the end of its work, as stored.
#[derive(Debug, Clone, PartialEq)]
pub struct Declaration {
    pub closable: bool,
    pub reason: String,
    pub waits: Vec<CloseWait>,
    pub declared_at: String,
    /// What the judge said of its wait on the owner, for one message of theirs.
    pub owner_ruled: Option<Ruled>,
}

/// A wait read from a table. `parked`: a backlog card, which an explicit
/// "it can be closed" outranks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pending {
    pub wait: CloseWait,
    pub parked: bool,
}

/// What the last assistant messages say, their waits resolved by the reader.
pub struct TextFacts {
    pub verdict: Option<Said>,
    /// Nothing newer than them but the end-of-work turn.
    pub stands: bool,
    pub asks: bool,
    pub questions: bool,
    pub waits: Vec<CloseWait>,
}

pub struct CloseFacts<'a> {
    pub working: bool,
    pub declaration: Option<&'a Declaration>,
    /// Nothing but the end-of-work turn came after the declaration.
    pub declaration_stands: bool,
    pub person_wrote_since: bool,
    pub text: TextFacts,
    pub unanswered: bool,
    pub cut_short: bool,
    pub pending: Vec<Pending>,
    /// Keys of the pull requests ended and of the cards done.
    pub settled: &'a HashSet<String>,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    pub phase: Phase,
    pub waits: Vec<CloseWait>,
    /// Somebody said the chat can go, and nothing newer took it back.
    pub explicit: bool,
}

/// Does this wait end by itself, and has it?
fn is_settled(wait: &CloseWait, settled: &HashSet<String>, now: i64) -> bool {
    match wait.kind {
        WaitKind::Pr | WaitKind::Card => settled.contains(&wait.key),
        WaitKind::Time => wait.at.as_deref().and_then(parse_iso_ms).is_some_and(|at| at <= now),
        _ => false,
    }
}

/// - A fact in the tables always counts, except a parked card against a closing
///   statement.
/// - A declared wait leaves only by settling; once the person has written, a
///   closing statement also ends the declared waits nobody can check.
/// - "It can be closed" holds only while nothing but the end-of-work turn
///   follows it, the last turn ended well and no question is left.
/// - Silence is not a statement: `Undeclared`.
pub fn close_verdict(facts: CloseFacts) -> Verdict {
    let CloseFacts { declaration, text, .. } = &facts;
    let wrote = text.stands && !text.questions && text.verdict == Some(Said::Closable);
    let declared = declaration.is_some_and(|d| d.closable) && facts.declaration_stands && !text.questions;
    let mut said: Vec<CloseWait> = Vec::new();
    let mut stated: Vec<&CloseWait> = Vec::new();
    if let Some(d) = declaration.filter(|d| !d.closable) {
        said.extend(d.waits.iter().filter(|w| !(facts.person_wrote_since && wrote) || w.checkable()).cloned());
        if facts.declaration_stands {
            stated.extend(&d.waits);
        }
    }
    let keeps_open = text.verdict == Some(Said::KeepOpen) && declaration.is_none_or(|d| facts.person_wrote_since || d.closable);
    if keeps_open {
        said.extend(text.waits.iter().cloned());
        if text.stands {
            stated.extend(&text.waits);
        }
    }
    // While a turn runs, the last message on record is what it is answering.
    if !facts.working {
        if text.asks && !facts.unanswered {
            said.push(CloseWait::new("question:last-message", WaitKind::Question, ""));
        }
        if facts.unanswered {
            said.push(CloseWait::new("answer", WaitKind::Answer, ""));
        } else if facts.cut_short {
            said.push(CloseWait::new("unfinished", WaitKind::Unfinished, ""));
        }
    }
    // What the chat said it waited for is over, and it named nothing else.
    let waited_through = !stated.is_empty() && stated.iter().all(|w| w.checkable()) && !text.questions;

    let explicit = (wrote || declared) && !keeps_open;
    let mut waits: Vec<CloseWait> = Vec::new();
    for Pending { wait, parked } in &facts.pending {
        if *parked && explicit {
            continue;
        }
        match waits.iter_mut().find(|w| w.key == wait.key) {
            Some(known) => *known = wait.clone(),
            None => waits.push(wait.clone()),
        }
    }
    for wait in said {
        if !waits.iter().any(|w| w.key == wait.key) && !is_settled(&wait, facts.settled, facts.now) {
            waits.push(wait);
        }
    }
    let phase = if facts.working {
        Phase::Working
    } else if !waits.is_empty() {
        Phase::Waiting
    } else if explicit || waited_through {
        Phase::Closable
    } else {
        Phase::Undeclared
    };
    Verdict { phase, waits, explicit }
}
