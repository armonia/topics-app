//! `server/services/work-on-main.ts`: is the whole delivered work still on main?
//!
//! Ancestry, a squash and a merged pull request say the work reached main; none says
//! it is still there. So every file the branch brought is asked, from where it forked.
//! Taken back is not moved on: main writing its own new lines over the card's is later
//! work (LAND-05); main returning to what it had before the card is an undo.
//! Meaningful only after something said the work arrived.

use std::collections::HashSet;
use std::path::Path;

use super::support::Scratch;
use super::{filter_unique_source_files, integration_branch, publish_main_disabled, published_main_ref};
use crate::api::git;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkOnMain {
    There,
    Gone,
    /// Git could not say: whoever closes a card treats it as not there.
    Unclear,
}

fn answer(repo: &Path, args: &[&str]) -> Option<String> {
    let found = git(repo, args);
    found.ok().then(|| found.stdout.trim().to_owned())
}

/// Where the work of `tip` starts: the fork point with main, seen from before the
/// merge that brought it in.
pub fn work_base_on_main(repo: &Path, tip: &str, main_ref: &str) -> Option<String> {
    let fork_with = |reference: &str| answer(repo, &["merge-base", reference, tip]).filter(|sha| !sha.is_empty());
    match git(repo, &["merge-base", "--is-ancestor", tip, main_ref]).code {
        1 => return fork_with(main_ref),
        0 => {}
        _ => return None,
    }
    // Already in main's history, where the fork point is the tip itself: ask main as it was before the merge.
    let range = format!("{tip}..{main_ref}");
    let on_path = answer(repo, &["rev-list", "--ancestry-path", "--merges", &range])?;
    let first_parent = answer(repo, &["rev-list", "--first-parent", "--merges", &range])?;
    let line: HashSet<&str> = first_parent.lines().collect();
    if let Some(introducing) = on_path.lines().rfind(|m| line.contains(m)) {
        let tip_sha = answer(repo, &["rev-parse", &format!("{tip}^{{commit}}")]);
        let fork = fork_with(&format!("{introducing}^1"));
        if fork.is_some() && fork != tip_sha {
            return fork;
        }
    }
    // On main's own line (fast-forward): no merge says where the work started.
    match answer(repo, &["rev-list", "--parents", "-n", "1", tip])?.split_whitespace().skip(1).count() {
        // The root commit started from nothing.
        0 => answer(repo, &["hash-object", "-t", "tree", "/dev/null"]),
        1 => answer(repo, &["rev-parse", &format!("{tip}^1")]),
        _ => answer(repo, &["rev-parse", &format!("{tip}^2")]),
    }
}

#[derive(Default)]
struct Clash<'a> {
    ours: Vec<&'a str>,
    base: Vec<&'a str>,
    theirs: Vec<&'a str>,
}

/// The conflicts of a `merge-file --diff3` output, each with its three sides.
fn conflicts(merged: &str) -> Vec<Clash<'_>> {
    let mut out: Vec<Clash<'_>> = Vec::new();
    let mut side = None;
    for line in merged.split('\n') {
        match (line, side) {
            ("<<<<<<< ours", _) => {
                out.push(Clash::default());
                side = Some(0);
            }
            ("||||||| base", Some(_)) => side = Some(1),
            ("=======", Some(_)) => side = Some(2),
            (">>>>>>> theirs", Some(_)) => side = None,
            (_, Some(at)) => {
                if let Some(clash) = out.last_mut() {
                    [&mut clash.ours, &mut clash.base, &mut clash.theirs][at].push(line);
                }
            }
            _ => {}
        }
    }
    out
}

/// Main holds only old lines and the card's where they clash, or has a line the card had replaced.
fn taken_back(clash: &Clash<'_>) -> bool {
    let real = || clash.ours.iter().filter(|l| !l.trim().is_empty());
    let old: HashSet<&str> = clash.base.iter().copied().collect();
    let work: HashSet<&str> = clash.theirs.iter().copied().collect();
    real().all(|l| old.contains(l) || work.contains(l)) || real().any(|l| old.contains(l) && !work.contains(l))
}

/// One file of the work, three ways: where it started, the delivery, main.
fn file_on_main(repo: &Path, path: &str, base: &str, tip: &str, main_ref: &str) -> WorkOnMain {
    let literal = format!(":(top,literal){path}");
    let blob = |rev: &str| {
        let found = git(repo, &["ls-tree", "-z", "--full-tree", rev, "--", &literal]);
        found.ok().then(|| found.stdout.split('\t').next().unwrap_or("").to_owned())
    };
    let (Some(before), Some(work), Some(now)) = (blob(base), blob(tip), blob(main_ref)) else { return WorkOnMain::Unclear };
    if now == work {
        return WorkOnMain::There;
    }
    // Exactly as before the card, or the card's new file is gone.
    if now == before || now.is_empty() {
        return WorkOnMain::Gone;
    }
    let Some(dir) = Scratch::new("work-on-main-") else { return WorkOnMain::Unclear };
    let sides = [("ours", main_ref), ("base", base), ("theirs", tip)].map(|(name, rev)| (dir.path().join(name), rev));
    let mut main_text = None;
    for (file, rev) in &sides {
        let shown = git(repo, &["cat-file", "blob", &format!("{rev}:{path}")]);
        // Absent on a side (a file the card added has no base): an empty one.
        let text = if shown.ok() { shown.stdout } else { String::new() };
        // A binary file has no lines to compare. In the delivery and on main, and neither
        // what it was nor what the card left: somebody updated it since, which is later work.
        if text.contains('\0') {
            return if work.is_empty() { WorkOnMain::Unclear } else { WorkOnMain::There };
        }
        if std::fs::write(file, &text).is_err() {
            return WorkOnMain::Unclear;
        }
        if *rev == main_ref && main_text.is_none() {
            main_text = Some(text);
        }
    }
    let names: Vec<String> = sides.iter().map(|(file, _)| file.to_string_lossy().into_owned()).collect();
    let merge = |flag: &str| {
        let mut args = vec!["merge-file", "-p", flag, "-L", "ours", "-L", "base", "-L", "theirs"];
        args.extend(names.iter().map(String::as_str));
        let found = git(repo, &args);
        // The exit code counts the conflicts; 128 and above is a failure.
        (0..128).contains(&found.code).then_some(found.stdout)
    };
    let (Some(kept), Some(marked), Some(main)) = (merge("--ours"), merge("--diff3"), main_text) else { return WorkOnMain::Unclear };
    // Work that applies cleanly to main is work main does not have.
    if kept != main || conflicts(&marked).iter().any(taken_back) {
        WorkOnMain::Gone
    } else {
        WorkOnMain::There
    }
}

pub fn work_on_main(repo: &Path, tip: &str, main_ref: &str) -> WorkOnMain {
    let Some(base) = work_base_on_main(repo, tip, main_ref) else { return WorkOnMain::Unclear };
    let listed = git(repo, &["diff", "--name-only", "-z", "--no-renames", &base, tip]);
    if !listed.ok() {
        return WorkOnMain::Unclear;
    }
    let changed: Vec<&str> = listed.stdout.split('\0').filter(|p| !p.is_empty()).collect();
    // Generated and lockstep paths differ on every branch: they speak only when they are all the work there is.
    let source = filter_unique_source_files(&changed);
    let compared = if source.is_empty() { changed.iter().map(|p| (*p).to_owned()).collect() } else { source };
    let mut found = WorkOnMain::There;
    for path in &compared {
        match file_on_main(repo, path, &base, tip, main_ref) {
            WorkOnMain::Gone => return WorkOnMain::Gone,
            WorkOnMain::Unclear => found = WorkOnMain::Unclear,
            WorkOnMain::There => {}
        }
    }
    found
}

/// False: there is an origin to read and it did not answer, so this checkout's main may be old.
fn refresh_published_main(repo: &Path) -> bool {
    if publish_main_disabled(repo) || !git(repo, &["config", "--get", "remote.origin.url"]).ok() {
        return true;
    }
    git(repo, &["fetch", "--quiet", "origin", &integration_branch(repo)]).ok()
}

/// The same question of the published main, refreshed first: a squash made on GitHub may not have been read yet.
pub fn work_on_published_main(repo: &Path, tip: &str) -> WorkOnMain {
    if !refresh_published_main(repo) {
        return WorkOnMain::Unclear;
    }
    work_on_main(repo, tip, &published_main_ref(repo))
}
