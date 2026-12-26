//! `shared/close-state.ts`: can this chat be closed, and if not what it waits
//! for. Facts in, verdict out.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use topics_server_shared::services::daemon_state::date_parse;

use super::phrase::Said;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(crate) struct Wait {
    /// Same key, same thing waited for.
    pub key: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(rename = "prNumber", skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<i64>,
    #[serde(rename = "taskId", skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
}

impl Wait {
    pub fn new(key: impl Into<String>, kind: &str, label: impl Into<String>) -> Self {
        Self { key: key.into(), kind: kind.into(), label: label.into(), repo: None, pr_number: None, task_id: None, at: None }
    }
    pub fn pr(repo: &str, number: i64) -> Self {
        Self { repo: Some(repo.into()), pr_number: Some(number), ..Self::new(pr_key(repo, number), "pr", "") }
    }
}

pub(crate) fn at_ms(text: &str) -> Option<i64> {
    let ms = date_parse(text);
    ms.is_finite().then_some(ms as i64)
}

pub(crate) fn pr_key(repo: &str, number: i64) -> String {
    format!("pr:{}#{number}", repo.to_lowercase())
}

#[derive(Debug, Clone)]
pub(crate) struct Declaration {
    pub closable: bool,
    pub reason: String,
    pub waits: Vec<Wait>,
    pub declared_at: String,
}

/// A wait read from a table; `parked`: a backlog card, which a closing statement outranks.
#[derive(Debug, Clone)]
pub(crate) struct Fact {
    pub wait: Wait,
    pub parked: bool,
}

/// What the last assistant messages say, their waits resolved.
#[derive(Debug, Default)]
pub(crate) struct Text {
    pub verdict: Option<Said>,
    pub stands: bool,
    pub asks: bool,
    pub questions: bool,
    pub waits: Vec<Wait>,
}

pub(crate) struct Facts<'a> {
    pub working: bool,
    pub declaration: Option<&'a Declaration>,
    pub declaration_stands: bool,
    pub person_wrote_since: bool,
    pub text: Text,
    pub unanswered: bool,
    pub cut_short: bool,
    pub pending: &'a [Fact],
    pub settled: &'a HashSet<String>,
    pub now: i64,
}

pub(crate) struct Verdict {
    /// `closable`, `waiting`, `undeclared` or `working`.
    pub phase: &'static str,
    pub waits: Vec<Wait>,
    /// Somebody said the chat can go, and nothing newer took it back.
    pub explicit: bool,
}

fn referenced(wait: &Wait) -> bool {
    wait.kind == "pr" || wait.kind == "card"
}

fn settled(wait: &Wait, facts: &Facts) -> bool {
    match wait.kind.as_str() {
        "pr" | "card" => facts.settled.contains(&wait.key),
        "time" => wait.at.as_deref().and_then(at_ms).is_some_and(|at| at <= facts.now),
        _ => false,
    }
}

pub(crate) fn verdict(facts: &Facts) -> Verdict {
    let text = &facts.text;
    let wrote = text.stands && !text.questions && text.verdict == Some(Said::Closable);
    let declared = facts.declaration.is_some_and(|d| d.closable) && facts.declaration_stands && !text.questions;
    let mut said: Vec<Wait> = Vec::new();
    let mut stated: Vec<&Wait> = Vec::new();
    if let Some(d) = facts.declaration.filter(|d| !d.closable) {
        said.extend(d.waits.iter().filter(|w| !(facts.person_wrote_since && wrote) || referenced(w)).cloned());
        if facts.declaration_stands {
            stated.extend(&d.waits);
        }
    }
    let keeps_open = text.verdict == Some(Said::KeepOpen) && facts.declaration.is_none_or(|d| facts.person_wrote_since || d.closable);
    if keeps_open {
        said.extend(text.waits.iter().cloned());
        if text.stands {
            stated.extend(&text.waits);
        }
    }
    // While a turn runs, the last message on record is what it is answering.
    if !facts.working {
        if text.asks && !facts.unanswered {
            said.push(Wait::new("question:last-message", "question", ""));
        }
        if facts.unanswered {
            said.push(Wait::new("answer", "answer", ""));
        } else if facts.cut_short {
            said.push(Wait::new("unfinished", "unfinished", ""));
        }
    }
    let explicit = (wrote || declared) && !keeps_open;
    // As a `Map`: the first place of a key is kept, a later fact replaces its value.
    let mut waits: Vec<Wait> = Vec::new();
    for fact in facts.pending.iter().filter(|f| !(f.parked && explicit)) {
        match waits.iter_mut().find(|w| w.key == fact.wait.key) {
            Some(held) => *held = fact.wait.clone(),
            None => waits.push(fact.wait.clone()),
        }
    }
    for wait in &said {
        if !waits.iter().any(|w| w.key == wait.key) && !settled(wait, facts) {
            waits.push(wait.clone());
        }
    }
    // What the chat said it waited for is over, and it named nothing else.
    let waited_through = !stated.is_empty() && stated.iter().all(|w| referenced(w) && settled(w, facts)) && !text.questions;
    let phase = if facts.working {
        "working"
    } else if !waits.is_empty() {
        "waiting"
    } else if explicit || waited_through {
        "closable"
    } else {
        "undeclared"
    };
    Verdict { phase, waits, explicit }
}
