//! `server/services/node-branch-plant.ts`: the delivery of a card that ran on a node
//! becomes a local branch here. A local branch with work of its own is never moved.

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::support::{is_object_id, lines, remote_git, unique, Scratch};
use crate::api::{git, GitResult, LONG, TIMEOUT_CODE};
use crate::ports::BranchPorts;

const BASE_MISSING: &str = "il punto di partenza della consegna non è in questo checkout, nemmeno dopo aver aggiornato da origin: \
     il pacchetto del nodo contiene solo il lavoro successivo, quindi non si applica. Aggiorna questo repo e riprova.";

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlantBranchResult {
    pub planted: bool,
    pub commit: Option<String>,
    /// Commits above the fork point: `0` is what makes a run an empty one.
    pub commit_count: u64,
    /// Why nothing was planted, in words meant for the card.
    pub reason: Option<String>,
}

fn refused(reason: impl Into<String>) -> PlantBranchResult {
    PlantBranchResult { reason: Some(reason.into()), ..Default::default() }
}

fn ref_is_safe(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
        && !name.starts_with('-')
        && !name.contains("..")
}

fn sha_is_safe(sha: &str) -> bool {
    (7..=64).contains(&sha.len()) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn origin_url_of(repo: &Path) -> Option<String> {
    let out = git(repo, &["remote", "get-url", "origin"]);
    Some(out.stdout.trim().to_owned()).filter(|url| out.ok() && !url.is_empty())
}

/// `origin/main`, or what `origin/HEAD` points at.
fn origin_default_branch_ref(repo: &Path) -> String {
    let head = git(repo, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    let name = head.stdout.trim();
    if head.ok() && !name.is_empty() {
        return name.to_owned();
    }
    let known = |c: &&str| git(repo, &["rev-parse", "--verify", "-q", &format!("refs/remotes/{c}")]).ok();
    ["origin/main", "origin/master"].into_iter().find(known).unwrap_or("origin/main").to_owned()
}

/// Nothing of the card's own: a merge the board made to take main in, the empty commit it
/// declares a requirement with (KANBAN-WORK-REF-01), or a commit main already has.
fn is_board_realign_only(repo: &Path, sha: &str, main_ref: &str) -> bool {
    let on_main = |commit: &str| git(repo, &["merge-base", "--is-ancestor", commit, main_ref]).ok();
    let listed = git(repo, &["rev-list", "--parents", "-n", "1", sha]);
    let parents: Vec<&str> = listed.stdout.split_whitespace().skip(1).collect();
    let nothing_own = match parents.as_slice() {
        [parent] => git(repo, &["diff", "--quiet", parent, sha]).ok(),
        [_, merged @ ..] => merged.iter().all(|parent| on_main(parent)),
        [] => false,
    };
    nothing_own || on_main(sha)
}

fn worktree_checking_out(repo: &Path, branch: &str) -> Option<PathBuf> {
    let list = git(repo, &["worktree", "list", "--porcelain"]);
    if !list.ok() {
        return None;
    }
    let wanted = format!("refs/heads/{branch}");
    let mut current = None;
    for line in list.stdout.split('\n') {
        if let Some(path) = line.strip_prefix("worktree ") {
            current = Some(PathBuf::from(path.trim()));
        } else if line.strip_prefix("branch ").is_some_and(|b| b.trim() == wanted) {
            return current;
        }
    }
    None
}

struct Planter<'a> {
    ports: &'a dyn BranchPorts,
    repo: &'a Path,
    branch: &'a str,
    base: &'a str,
}

impl Planter<'_> {
    /// Calls that read the bundle or the network get the long deadline: a loaded
    /// machine once lost two valid deliveries to the short one.
    fn slow(&self, args: &[&str]) -> GitResult {
        remote_git(self.ports, self.repo, args, LONG)
    }

    fn tip(&self) -> Option<String> {
        let out = git(self.repo, &["rev-parse", "--verify", "-q", &format!("refs/heads/{}", self.branch)]);
        Some(out.stdout.trim().to_owned()).filter(|sha| out.ok() && !sha.is_empty())
    }

    fn planted(&self, commit: Option<String>) -> PlantBranchResult {
        let commit_count = commit.as_ref().map_or(0, |tip| {
            let out = git(self.repo, &["rev-list", "--count", &format!("{}..{tip}", self.base)]);
            if out.ok() { out.stdout.trim().parse().unwrap_or(0) } else { 0 }
        });
        PlantBranchResult { planted: true, commit, commit_count, reason: None }
    }

    fn has_base(&self) -> bool {
        git(self.repo, &["cat-file", "-e", &format!("{}^{{commit}}", self.base)]).ok()
    }

    /// The node had nothing to send: the branch is planted on the base.
    fn without_bundle(&self) -> PlantBranchResult {
        if git(self.repo, &["branch", self.branch, self.base]).ok() {
            return PlantBranchResult { planted: true, commit: Some(self.base.to_owned()), ..Default::default() };
        }
        match self.tip() {
            Some(tip) => self.planted(Some(tip)),
            None => refused("non sono riuscito a creare il ramo della consegna in questo checkout"),
        }
    }

    fn from_bundle(&self, file: &str) -> PlantBranchResult {
        let verified = self.slow(&["bundle", "verify", file]);
        if !verified.ok() {
            return refused(if verified.code == TIMEOUT_CODE {
                "la verifica del bundle del nodo non ha risposto"
            } else {
                "il bundle del nodo non è valido"
            });
        }
        let fetched = self.slow(&["fetch", file, &format!("{0}:refs/heads/{0}", self.branch)]);
        if fetched.ok() {
            return self.planted(self.tip());
        }
        let why = if fetched.code == TIMEOUT_CODE {
            "il ramo del nodo non si è scaricato in tempo"
        } else {
            "il ramo del nodo non si è potuto scaricare"
        };
        self.over_local_branch(file).unwrap_or_else(|detail| refused(format!("{why}{detail}")))
    }

    /// Git refused because the branch is here already, diverged or checked out. It is
    /// moved only when nothing on it would be lost; `Err` = what to add to the reason.
    fn over_local_branch(&self, file: &str) -> Result<PlantBranchResult, String> {
        let unknown = || String::new();
        let local_tip = self.tip().ok_or_else(unknown)?;
        let heads = self.slow(&["bundle", "list-heads", file, &format!("refs/heads/{}", self.branch)]);
        let new_tip = heads.stdout.split_whitespace().next().unwrap_or_default();
        if !heads.ok() || !is_object_id(new_tip) {
            return Err(unknown());
        }
        let incoming = format!("refs/topics/incoming/{}", unique());
        let moved = if self.slow(&["fetch", file, &format!("{}:{incoming}", self.branch)]).ok() {
            self.move_branch(&local_tip, new_tip)
        } else {
            Err(unknown())
        };
        git(self.repo, &["update-ref", "-d", &incoming]);
        moved
    }

    fn move_branch(&self, local_tip: &str, new_tip: &str) -> Result<PlantBranchResult, String> {
        let extras = git(self.repo, &["rev-list", &format!("{new_tip}..{local_tip}")]);
        if !extras.ok() {
            return Err(String::new());
        }
        let main_ref = origin_default_branch_ref(self.repo);
        if let Some(own) = lines(&extras.stdout).iter().find(|sha| !is_board_realign_only(self.repo, sha, &main_ref)) {
            let subject = git(self.repo, &["log", "-1", "--format=%s", own]).stdout;
            return Err(format!(" (il ramo locale ha un lavoro proprio che non è un riallineamento: «{}»)", subject.trim()));
        }
        if let Some(checkout) = worktree_checking_out(self.repo, self.branch) {
            let status = git(&checkout, &["status", "--porcelain"]);
            if !status.ok() {
                return Err(String::new());
            }
            if !status.stdout.trim().is_empty() {
                return Err(" (il ramo è aperto in una copia di lavoro con modifiche non salvate)".into());
            }
            if !git(&checkout, &["switch", "--detach", "-q"]).ok() {
                return Err(String::new());
            }
        }
        if !git(self.repo, &["update-ref", &format!("refs/heads/{}", self.branch), new_tip]).ok() {
            return Err(String::new());
        }
        Ok(self.planted(Some(new_tip.to_owned())))
    }
}

/// `repo` = the local checkout of the card's project; `base_sha` = where the node
/// forked from; an empty `bundle` = the node had nothing to send.
pub fn plant_branch(ports: &dyn BranchPorts, repo: Option<&Path>, branch: &str, base_sha: Option<&str>, bundle: &[u8]) -> PlantBranchResult {
    let Some(repo) = repo.filter(|r| !r.as_os_str().is_empty()) else {
        return refused("questo progetto non ha un checkout su questa macchina");
    };
    if !ref_is_safe(branch) {
        return refused(format!("il nome del ramo «{branch}» non è utilizzabile"));
    }
    let Some(base) = base_sha.filter(|sha| sha_is_safe(sha)) else {
        return refused("il nodo non ha dichiarato il commit di base della consegna");
    };
    let planter = Planter { ports, repo, branch, base };
    if !planter.has_base() {
        planter.slow(&["fetch", "--no-tags", "origin"]);
        if !planter.has_base() {
            return refused(BASE_MISSING);
        }
    }
    if bundle.is_empty() {
        return planter.without_bundle();
    }
    let written = Scratch::new("topics-node-bundle-").and_then(|dir| {
        let file = dir.path().join("delivery.bundle");
        std::fs::write(&file, bundle).ok().map(|()| (dir, file))
    });
    match written {
        Some((_dir, file)) => planter.from_bundle(&file.to_string_lossy()),
        None => refused("il ramo del nodo non si è potuto scaricare"),
    }
}
