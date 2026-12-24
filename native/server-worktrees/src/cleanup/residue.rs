//! `server/services/worktree-residue.ts`: uncommitted work goes on the branch
//! before its folder is freed, or the folder stays.

use std::path::Path;

use serde::Serialize;

use crate::api::{git_signed, GitResult};
use crate::git::{is_conflicted, is_own_git_root, worktree_registration_lost};

pub const RESIDUE_SUBJECT: &str = "Residuo non committato, messo al sicuro dalla potatura";
pub const RESIDUE_BODY: &str = "La cartella di questo worktree stava per essere liberata per fare spazio: questi file\n\
erano nell'albero e su nessun commit, quindi la cartella ne era l'unica copia.\n\
\n\
NON è una consegna: non è passato da nessun cancello e non l'ha rivisto nessuno.\n\
Esiste solo perché non andasse perso quando il checkout se n'è andato.\n";

const IN_PROGRESS: [&str; 4] = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"];

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Residue {
    pub ok: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<usize>,
}

fn kept(reason: impl Into<String>) -> Residue {
    Residue { reason: reason.into(), ..Residue::default() }
}

fn short(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

pub fn commit_worktree_residue(path: &Path) -> Residue {
    commit_residue_with(path, |args| git_signed(path, args))
}

/// The same with the git to run given by the caller.
pub fn commit_residue_with(path: &Path, run: impl Fn(&[&str]) -> GitResult) -> Residue {
    if worktree_registration_lost(path) {
        return kept("cartella non più registrata in git (.git/worktrees/<name> assente): niente da committare");
    }
    for reference in IN_PROGRESS {
        let out = run(&["rev-parse", "--verify", "--quiet", reference]);
        if out.ok() && !out.stdout.trim().is_empty() {
            return kept(format!("{reference}: c'è un'operazione git a metà, lo stato è di chi la stava risolvendo"));
        }
    }
    let head = run(&["symbolic-ref", "--quiet", "HEAD"]);
    if !head.ok() || head.stdout.trim().is_empty() {
        return kept("HEAD staccata: il commit non sarebbe raggiungibile da nessun ramo");
    }
    let status = run(&["status", "--porcelain"]);
    if !status.ok() {
        return kept("git status non ha risposto");
    }
    if status.stdout.trim().is_empty() {
        return kept("niente da salvare: l'albero è pulito");
    }
    let lines = || status.stdout.split('\n').filter(|l| !l.is_empty());
    if lines().any(|l| is_conflicted(&l.chars().take(2).collect::<String>())) {
        return kept("percorsi in conflitto: sigillare i marcatori sarebbe peggio che tenere la cartella");
    }
    let files = lines().count();
    if !is_own_git_root(path, true) {
        return kept("la cartella non è la radice di un repo suo: non si salva niente");
    }
    let add = run(&["add", "-A"]);
    if !add.ok() {
        return kept(format!("git add fallito: {}", short(&add.stderr)));
    }
    let message = format!("{RESIDUE_SUBJECT}\n\n{RESIDUE_BODY}");
    let commit = run(&["commit", "--no-verify", "-m", &message]);
    if !commit.ok() {
        let said = if commit.stderr.is_empty() { &commit.stdout } else { &commit.stderr };
        return kept(format!("git commit fallito: {}", short(said)));
    }
    let new = run(&["rev-parse", "--short", "HEAD"]).stdout.trim().to_owned();
    Residue { ok: true, reason: format!("{files} percorsi salvati sul branch"), commit: (!new.is_empty()).then_some(new), files: Some(files) }
}
