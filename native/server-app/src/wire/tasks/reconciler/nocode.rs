//! A delivery with no commit: what closes it (`services/reconciler-topics-nocode.ts`,
//! KANBAN-RECON-01). Two proofs only: the agent's own words carry one, or name a
//! card of the same board that already did the work and is done. Never while any
//! commit of the card's branches is outside main, and never over a person.

use topics_server_core::step_owners;
use topics_server_landing::history::carried::OutsideMain;
use topics_server_metering::review::api::{duplicate_said, judge_no_code, NoCodeDecision, NoCodeInput, Role, ThreadLine};
use topics_server_tasks::pure::board_questions::{is_person_speech, is_thread_speech};
use topics_server_tasks::pure::comment_author::comment_author_label;
use topics_server_tasks::reconciler::{Fact, NoCodeFact, NoCodeVerdict};
use topics_server_tasks::{Task, TaskComment};

use super::facts::Deps;

type Answer = Fact<NoCodeFact>;

fn known(verdict: NoCodeVerdict, why: impl Into<String>) -> Answer {
    Fact::Known(NoCodeFact { verdict, why: why.into() })
}

fn person(why: impl Into<String>) -> Answer {
    known(NoCodeVerdict::Person, why)
}

fn short(sha: &str, len: usize) -> &str {
    sha.get(..len).unwrap_or(sha)
}

/// `threadLinesOf`: who spoke, what and when.
fn thread_lines(comments: &[TaskComment]) -> Vec<ThreadLine> {
    let role = |c: &TaskComment| {
        let author = Some(c.author.as_str());
        if is_person_speech(Some(&c.kind), author, c.quiet) {
            Role::Person
        } else if matches!(comment_author_label(author).kind.as_str(), "user" | "guest" | "system" | "dispatcher" | "verifier") {
            Role::Other
        } else {
            Role::Agent
        }
    };
    let line = |c: &TaskComment| ThreadLine { role: role(c), content: c.content.clone(), at: Some(c.created_at.clone()) };
    comments.iter().filter(|c| is_thread_speech(Some(&c.kind))).map(line).collect()
}

/// The delivered branch, then the card's earlier ones.
fn branches_of(t: &Task) -> Vec<&str> {
    let past = t.past_delivery_branches.iter().flatten().map(String::as_str);
    let mut out: Vec<&str> = Vec::new();
    for name in t.delivery_branch.as_deref().into_iter().chain(t.prior_branch.as_deref()).chain(past).map(str::trim) {
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

fn outside_check(deps: &Deps, t: &Task) -> Option<Answer> {
    let branches = branches_of(t);
    if branches.is_empty() {
        return None;
    }
    let Some(repo) = (deps.repo_of)(&t.id, &t.project_id) else { return Some(Fact::unknown("the card's repository was not found")) };
    let delivered = t.delivery_branch.as_deref().map(str::trim);
    branches.into_iter().find_map(|branch| {
        let commit = t.prior_commit.as_deref().filter(|_| Some(branch) == delivered);
        match (deps.outside_main)(&repo, branch, commit) {
            OutsideMain::Nothing => None,
            OutsideMain::Commit(sha) => Some(person(format!("the branch also has commit {}, which is not on main", short(&sha, 10)))),
            OutsideMain::Unknown => Some(Fact::unknown("cannot tell whether the whole branch is on main")),
        }
    })
}

fn duplicate_of(deps: &Deps, t: &Task, id: &str, proven: bool) -> Result<Answer, String> {
    let (id, name) = (id.to_lowercase(), short(id, 8));
    let cards = deps.cards_in(&t.project_id, &["done", "review", "in_progress", "todo", "backlog"])?;
    let Some(twin) = cards.iter().find(|c| c.id != t.id && c.id.starts_with(&id)) else {
        return Ok(person(format!("said to duplicate card {name}, which is not on this board")));
    };
    let waiting = || known(NoCodeVerdict::Wait, format!("duplicate of card {name}, which is not done on main yet"));
    if twin.status != "done" {
        return Ok(waiting());
    }
    match twin.delivery_commit.as_deref().filter(|c| !c.is_empty()) {
        // A done card with no commit proves nothing by itself.
        None if !proven => return Ok(person(format!("said to duplicate card {name}, which is done with no commit: a person closes it"))),
        None => {}
        Some(commit) => match (deps.repo_of)(&twin.id, &twin.project_id).and_then(|repo| (deps.on_main)(&repo, commit)) {
            None => return Ok(Fact::unknown(format!("cannot tell whether card {name} is on main"))),
            Some(false) => return Ok(waiting()),
            Some(true) => {}
        },
    }
    Ok(known(NoCodeVerdict::Close, format!("duplicate of card {name}, which is done")))
}

/// A person took the card, or somebody chose a person for a step of it. The merge
/// switch being off is no choice about closing.
fn person_chosen(deps: &Deps, card_id: &str) -> Result<bool, String> {
    let read = deps.board.read(|svc| Ok(step_owners::is_held(svc.db, card_id).and_then(|held| Ok((held, step_owners::card_owners(svc.db, card_id, true)?)))));
    let (held, o) = read.map_err(|e| e.message)?.map_err(|e| e.to_string())?;
    Ok(held || o.approval != "ai" || o.review != "ai" || o.work != "ai")
}

pub(super) fn read_no_code(deps: &Deps, card_id: &str) -> Answer {
    read(deps, card_id).unwrap_or_else(Fact::Unknown)
}

fn read(deps: &Deps, card_id: &str) -> Result<Answer, String> {
    let Some(detail) = deps.board.read(|svc| svc.get(card_id, None)).map_err(|e| e.message)? else { return Ok(Fact::unknown("the card is gone")) };
    let t = &detail.task;
    if t.labels.iter().any(|l| l["label"] == "visibile") {
        return Ok(person("the delivery is to be looked at: a person closes it"));
    }
    if t.auto_merge_intent == "no" || person_chosen(deps, card_id)? {
        return Ok(person("this card waits for a person's approval"));
    }
    if t.delivery_uncommitted_files.unwrap_or(0) > 0 {
        return Ok(person("files were left uncommitted in the card's folder"));
    }

    let thread = thread_lines(&detail.comments);
    let agent: Vec<&str> = thread.iter().filter(|l| l.role == Role::Agent).map(|l| l.content.as_str()).collect();
    let said = duplicate_said(&agent[agent.len().saturating_sub(3)..]);
    let verdict = judge_no_code(&NoCodeInput {
        title: t.text.clone(),
        description: t.description.clone().unwrap_or_default(),
        human_ask: t.human_ask.clone().unwrap_or_default(),
        review_at: t.review_at.clone(),
        thread: thread.clone(),
    });
    let proof = match verdict {
        NoCodeDecision::Person { why, .. } => return Ok(person(format!("delivered without a commit, a person decides: {why}"))),
        NoCodeDecision::Close { proof } => Some(proof),
        NoCodeDecision::Agent { .. } => None,
    };
    if said.is_none() && proof.is_none() {
        return Ok(person("delivered without a commit and without proof: a person closes it"));
    }
    if let Some(stop) = outside_check(deps, t) {
        return Ok(stop);
    }
    match said {
        Some(id) => duplicate_of(deps, t, &id, proof.is_some()),
        None => Ok(known(NoCodeVerdict::Close, proof.unwrap_or_default())),
    }
}
