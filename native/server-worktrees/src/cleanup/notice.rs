//! `server/services/worktree-abandon-notice.ts`: the one line a person reads to
//! know whether work was lost. It says only what was checked.

use std::path::Path;

use serde::Deserialize;

use crate::branches::{branch_exists_in_repo, count_commits_ahead};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NoticeBranch {
    Present,
    Gone,
    /// Nobody could look: neither a promise nor an alarm.
    Unverified,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskFate {
    #[default]
    Backlog,
    Stays,
}

/// The delivery of the task, as the caller already read it.
#[derive(Debug, Clone, Default)]
pub struct Delivery<'a> {
    pub landed: bool,
    pub commit: Option<&'a str>,
    pub fate: TaskFate,
}

pub fn compose_abandon_notice(reason: &str, branch: Option<&str>, state: NoticeBranch, ahead: Option<u64>, delivery: &Delivery) -> String {
    let reason = reason.trim().trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let head = if reason.is_empty() { "Worktree liberato.".to_owned() } else { format!("Worktree liberato: {reason}.") };
    let tail = match delivery.fate {
        TaskFate::Stays => "Il task resta dov'è: il dispatcher non lo sposta di colonna, la decisione è di chi lo guarda.",
        TaskFate::Backlog => "Il task torna in backlog perché la sessione non c'è più.",
    };
    let middle = match (branch.filter(|b| !b.is_empty()), state) {
        (None, _) => "Questo worktree non aveva un branch proprio: non c'è un ref da cui ripartire.".to_owned(),
        (Some(b), NoticeBranch::Gone) if delivery.landed => {
            let proof = match delivery.commit.filter(|c| !c.is_empty()) {
                Some(commit) => format!("Il commit di consegna `{}` risulta su main.", commit.chars().take(8).collect::<String>()),
                None => "La consegna risulta su main.".to_owned(),
            };
            format!("Verificato ora: il branch `{b}` non c'è più perché il lavoro è ATTERRATO. {proof} Il ramo è stato potato dal land: non c'è niente da recuperare.")
        }
        (Some(b), NoticeBranch::Gone) => format!(
            "⚠️ Verificato ora: `git rev-parse --verify {b}` non risolve: il branch NON c'è, \
             quindi non posso dire che il lavoro committato sia salvo. \
             Dove guardare: `git reflog` e `git fsck --lost-found` nel repo del progetto."
        ),
        (Some(b), NoticeBranch::Unverified) => format!(
            "Il branch `{b}` NON è stato verificato (repo del progetto non raggiungibile): \
             controlla con `git rev-parse --verify {b}` prima di dare per salvo il lavoro."
        ),
        (Some(b), NoticeBranch::Present) => match ahead {
            None => format!("Verificato ora: il branch `{b}` c'è (i commit oltre main non sono contabili). Per riprendere: `git switch {b}`."),
            Some(0) => format!("Verificato ora: il branch `{b}` c'è ma non ha commit oltre main, quindi non c'è lavoro committato da recuperare."),
            Some(n) => format!("Verificato ora: il branch `{b}` c'è, con {n} commit oltre main. Per riprendere: `git switch {b}`."),
        },
    };
    format!("{head} {middle} {tail}")
}

/// Looks at the repository, then writes.
pub fn abandon_notice_from_repo(reason: &str, repo: Option<&Path>, branch: Option<&str>, delivery: &Delivery) -> String {
    let branch = branch.filter(|b| !b.is_empty());
    let (state, ahead) = match (repo.filter(|r| r.exists()), branch) {
        (Some(repo), Some(name)) if branch_exists_in_repo(repo, Some(name)) => (NoticeBranch::Present, count_commits_ahead(repo, Some(name), &crate::branches::integration_branch(repo))),
        (Some(_), Some(_)) => (NoticeBranch::Gone, None),
        _ => (NoticeBranch::Unverified, None),
    };
    compose_abandon_notice(reason, branch, state, ahead, delivery)
}
