//! `server/services/land-prepush-message.ts` and `unpushed-lands-settle.ts`.
//! Git and the hook run through ports: their runners belong to other owners.
//! Everything here blocks: call it off the async threads.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::text;
use crate::ports::{LandedState, PrePushRunner};

const HOOK_DEADLINE: Duration = Duration::from_secs(60);
const QUERY: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Verdict {
    pub refused: bool,
    pub detail: String,
}

fn accepted(detail: impl Into<String>) -> Verdict {
    Verdict { refused: false, detail: detail.into() }
}

/// Runs the repo's `pre-push` hook over `base..sha`.
pub fn pre_push_verdict(run: &dyn PrePushRunner, cwd: &Path, base: &str, sha: &str) -> Verdict {
    // `--git-path hooks/...` ignores `core.hooksPath` on older git, so the setting is read first.
    let configured = run.git(cwd, &["config", "--path", "--get", "core.hooksPath"], QUERY, false);
    let mut dir = if configured.code == 0 { PathBuf::from(text::trim(&configured.stdout)) } else { PathBuf::new() };
    if !dir.as_os_str().is_empty() && !dir.is_absolute() {
        dir = cwd.join(dir);
    }
    if dir.as_os_str().is_empty() {
        let found = run.git(cwd, &["rev-parse", "--path-format=absolute", "--git-path", "hooks"], QUERY, false);
        if found.code != 0 {
            return accepted(format!("git-path {} {}", found.code, found.stderr));
        }
        dir = PathBuf::from(text::trim(&found.stdout));
    }
    if dir.as_os_str().is_empty() {
        return accepted("no hooks dir");
    }
    let hook = dir.join("pre-push");
    if !hook.exists() {
        return accepted(format!("no hook at {}", hook.display()));
    }
    let hook_name = hook.to_string_lossy().into_owned();
    // Windows cannot exec an extensionless script; git runs hooks through sh there.
    let mut argv = if cfg!(windows) { vec!["sh".to_string()] } else { Vec::new() };
    argv.extend([hook_name.clone(), "origin".into(), "origin".into()]);
    let done = run.hook(cwd, &argv, &format!("refs/heads/main {sha} refs/heads/main {base}\n"), HOOK_DEADLINE);
    let exit = done.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "null".into());
    Verdict {
        refused: done.spawn_failed || done.exit_code != Some(0),
        detail: format!("{hook_name} exit={exit} spawnFailed={} {} {}", done.spawn_failed, done.spawn_error.unwrap_or_default(), done.stderr),
    }
}

/// Rewrites the merge message at HEAD when the hook refuses it.
pub fn neutralize_refused_merge_message(run: &dyn PrePushRunner, cwd: &Path, neutral: &str) -> bool {
    let head = run.git(cwd, &["rev-parse", "HEAD"], QUERY, false);
    let first = run.git(cwd, &["rev-parse", "HEAD^1"], QUERY, false);
    if head.code != 0 || first.code != 0 {
        return false;
    }
    if !pre_push_verdict(run, cwd, text::trim(&first.stdout), text::trim(&head.stdout)).refused {
        return false;
    }
    run.git(cwd, &["commit", "--amend", "--no-verify", "-m", neutral], Duration::from_secs(30), true).code == 0
}

/// Asks the hook about a message before any merge commit exists.
pub fn merge_message_refused(run: &dyn PrePushRunner, cwd: &Path, parent: &str, message: &str) -> bool {
    let tree = format!("{parent}^{{tree}}");
    let probe = run.git(cwd, &["commit-tree", &tree, "-p", parent, "-m", message], QUERY, true);
    if probe.code != 0 {
        return true;
    }
    pre_push_verdict(run, cwd, parent, text::trim(&probe.stdout)).refused
}

#[derive(Debug, Clone)]
pub struct UnpushedCard {
    pub id: String,
    pub delivery_commit: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SettleCounts {
    pub landed: usize,
    pub unlanded: usize,
    pub unknown: usize,
}

/// `Some(true)` on the published main, `Some(false)` verifiably not, `None` cannot tell.
pub fn is_on_published_main(git: &dyn LandedState, repo: &Path, card: &UnpushedCard, main_ref: &str) -> Option<bool> {
    if let Some(commit) = text::truthy(card.delivery_commit.as_deref()) {
        let ancestor = git.commit_is_ancestor(repo, commit, main_ref);
        if ancestor == Some(true) {
            return Some(true);
        }
        if ancestor.is_none() && !git.has_landed_merge(repo, &card.id, main_ref) {
            return None;
        }
    }
    Some(git.has_landed_merge(repo, &card.id, main_ref))
}

/// Calls `settle(card, landed)` for every card git could answer about.
pub fn settle_unpushed_cards(git: &dyn LandedState, repo: &Path, cards: &[UnpushedCard], settle: &mut dyn FnMut(&UnpushedCard, bool)) -> SettleCounts {
    let mut counts = SettleCounts::default();
    let main_ref = git.published_main_ref(repo);
    for card in cards {
        match is_on_published_main(git, repo, card, &main_ref) {
            Some(true) => {
                counts.landed += 1;
                settle(card, true);
            }
            Some(false) => {
                counts.unlanded += 1;
                settle(card, false);
            }
            None => counts.unknown += 1,
        }
    }
    counts
}
