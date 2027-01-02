//! Landing into a live checkout that holds uncommitted work, without a stash:
//! the stash is one stack shared by every worktree. The work is photographed
//! under a ref first, then the folder only fast-forwards; a file both sides
//! changed is merged on copies, and a conflict moves nothing.

use std::collections::HashSet;
use std::io;
use std::path::Path;

use super::text::{names, tail, trim};
use super::{path_text, with_files, Git, TempDir};
use crate::ports::history::RepoReads;
use crate::ports::Output;

pub const LAND_CARRY_PREFIX: &str = "refs/topics/land-carry/";
pub const LAND_CARRY_RETENTION_DAYS: i64 = 14;

/// Commits the uncommitted work of `cwd` under a ref, on a copy of the index.
/// `None`: the caller refuses the land, work it cannot photograph must not move.
pub fn photograph_work(git: Git<'_>, repos: &dyn RepoReads, cwd: &str, task_id: &str, now_ms: i64) -> Option<String> {
    let dir = TempDir::new("land-carry-").ok()?;
    // Never stage a repo that is not this worktree's own.
    if !repos.is_own_git_root(cwd) {
        return None;
    }
    let said = |out: Output| (out.code == 0).then(|| trim(&out.stdout).to_owned()).filter(|s| !s.is_empty());
    let git_dir = said(git.run(cwd, &["rev-parse", "--absolute-git-dir"]))?;
    let index = dir.join("index");
    // A copy keeps the stat cache, so `add -A` only rereads what changed.
    std::fs::copy(Path::new(&git_dir).join("index"), &index).ok()?;
    let index = path_text(&index);
    let env = [("GIT_INDEX_FILE", index.as_str())];
    if git.with(cwd, &["add", "-A"], &env, None).code != 0 {
        return None;
    }
    let tree = said(git.with(cwd, &["write-tree"], &env, None))?;
    let commit = said(git.run(cwd, &["commit-tree", &tree, "-p", "HEAD", "-m", "land carry: uncommitted work before a land"]))?;
    let safe: String = task_id
        .chars()
        .flat_map(|c| {
            let keep = c.is_ascii_alphanumeric() || "._-".contains(c);
            std::iter::repeat_n(if keep { c } else { '-' }, if keep { 1 } else { c.len_utf16() })
        })
        .collect();
    let name = format!("{LAND_CARRY_PREFIX}{safe}-{now_ms}");
    (git.run(cwd, &["update-ref", &name, &commit]).code == 0).then_some(name)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefusalCode {
    DirtyOverlap,
    UntrackedCollision,
    DirtyCheckout,
}

impl RefusalCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DirtyOverlap => "dirty-overlap",
            Self::UntrackedCollision => "untracked-collision",
            Self::DirtyCheckout => "dirty-checkout",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub code: RefusalCode,
    pub files: Vec<String>,
    pub detail: String,
}

/// `Ok(kept)`: landed; `kept` are files written during the land, whose earlier
/// text is in the photo alone.
pub type AdvanceResult = Result<Vec<String>, Refusal>;

fn refuse<T>(code: RefusalCode, files: Vec<String>, detail: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal { code, files, detail: detail.into() })
}

struct LiveWork {
    /// Files both the card and the live folder changed.
    overlap: Vec<String>,
    staged: HashSet<String>,
    /// Untracked files the card brings exactly as they are on disk.
    already_there: Vec<String>,
}

/// The untracked `files` whose content or mode, as git would store them, is not
/// what `target` holds. A git that fails answers all of them.
fn unlike_target(git: Git<'_>, cwd: &str, files: &[String], target: &str) -> Vec<String> {
    let unlike = || {
        let dir = TempDir::new("land-carry-same-").ok()?;
        let index = path_text(&dir.join("index"));
        let env = [("GIT_INDEX_FILE", index.as_str())];
        let said = |args: &[&str], stdin: Option<&str>| Some(git.with(cwd, args, &env, stdin)).filter(|out| out.code == 0);
        said(&["read-tree", target], None)?;
        said(&["update-index", "--add", "-z", "--stdin"], Some(&files.join("\0")))?;
        Some(names(&said(&["diff", "--cached", "--name-only", "--no-renames", "-z", target], None)?.stdout))
    };
    unlike().unwrap_or_else(|| files.to_vec())
}

/// Files whose mode in the live folder differs from HEAD's.
fn mode_changed(git: Git<'_>, cwd: &str, files: &[String]) -> Vec<String> {
    if files.is_empty() {
        return Vec::new();
    }
    // Raw entries: ":<old mode> <new mode> <old sha> <new sha> <status>" NUL path NUL.
    let raw = names(&git.run(cwd, &with_files(&["diff", "--raw", "-z", "--no-renames", "HEAD", "--"], files)).stdout);
    let changed = raw.chunks_exact(2).filter_map(|pair| {
        let [entry, path] = pair else { return None };
        let mut modes = entry.get(1..).unwrap_or("").split(' ');
        (modes.next() != modes.next()).then(|| path.clone())
    });
    changed.collect()
}

/// Refuses an untracked file in the way unless `target` holds the same one, a
/// file staged and edited again (its staged version would be lost) and a mode
/// change (the merge carries text only).
fn check_live_work(git: Git<'_>, cwd: &str, changed: &[String], target: &str) -> Result<LiveWork, Refusal> {
    let list = |args: &[&str]| names(&git.run(cwd, args).stdout);
    let untracked: HashSet<String> = list(&["ls-files", "--others", "--exclude-standard", "-z"]).into_iter().collect();
    let already_there: Vec<String> = changed.iter().filter(|f| untracked.contains(*f)).cloned().collect();
    if !already_there.is_empty() {
        let collision = unlike_target(git, cwd, &already_there, target);
        if !collision.is_empty() {
            return refuse(RefusalCode::UntrackedCollision, collision, "");
        }
    }
    let staged_list = list(&["diff", "--cached", "--name-only", "-z"]);
    let modified = list(&["diff", "--name-only", "-z"]);
    let staged: HashSet<String> = staged_list.iter().cloned().collect();
    let by_card: HashSet<&String> = changed.iter().collect();
    let only_modified = modified.iter().filter(|f| !staged.contains(*f));
    let overlap: Vec<String> = staged_list.iter().chain(only_modified).filter(|f| by_card.contains(f)).cloned().collect();
    let partial: Vec<String> = overlap.iter().filter(|f| staged.contains(*f) && modified.contains(f)).cloned().collect();
    if !partial.is_empty() {
        return refuse(RefusalCode::DirtyOverlap, partial, "");
    }
    let modes = mode_changed(git, cwd, &overlap);
    if !modes.is_empty() {
        return refuse(RefusalCode::DirtyOverlap, modes, "il file ha un cambio di permessi non committato"); // allow-italian: shown on the card
    }
    Ok(LiveWork { overlap, staged, already_there })
}

/// The file as text; bytes that are not UTF-8 become U+FFFD, as in Bun.
fn read(cwd: &str, file: &str) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&std::fs::read(Path::new(cwd).join(file))?).into_owned())
}

struct MergedFile {
    name: String,
    /// The live text before the land.
    live: String,
    merged: String,
}

/// Three-way merge of each file on copies. A file missing on one side, or not
/// plain UTF-8, is a conflict: never merged blind.
fn merge_on_copies(git: Git<'_>, cwd: &str, files: &[String], base_ref: &str, theirs_ref: &str) -> io::Result<(Vec<MergedFile>, Vec<String>)> {
    let dir = TempDir::new("land-carry-merge-")?;
    let merge_one = |i: usize, name: &String| -> Option<MergedFile> {
        let live = read(cwd, name).ok()?;
        let base = git.run(cwd, &["show", &format!("{base_ref}:{name}")]);
        let theirs = git.run(cwd, &["show", &format!("{theirs_ref}:{name}")]);
        if base.code != 0 || theirs.code != 0 || [&live, &base.stdout, &theirs.stdout].iter().any(|t| t.contains('\u{fffd}')) {
            return None;
        }
        let mut copies = Vec::new();
        for (kind, text) in [("mine", &live), ("base", &base.stdout), ("theirs", &theirs.stdout)] {
            let copy = dir.join(&format!("{i}.{kind}"));
            std::fs::write(&copy, text).ok()?;
            copies.push(path_text(&copy));
        }
        // Merges into the first file.
        if git.run(&path_text(&dir.0), &with_files(&["merge-file"], &copies)).code != 0 {
            return None;
        }
        let merged = String::from_utf8_lossy(&std::fs::read(dir.join(&format!("{i}.mine"))).ok()?).into_owned();
        Some(MergedFile { name: name.clone(), live, merged })
    };
    let (mut done, mut conflicts) = (Vec::new(), Vec::new());
    for (i, name) in files.iter().enumerate() {
        match merge_one(i, name) {
            Some(file) => done.push(file),
            None => conflicts.push(name.clone()),
        }
    }
    Ok((done, conflicts))
}

/// Says BEFORE anything irreversible whether the live checkout can take the card
/// branch `theirs`. The advance checks again: time passes between the two.
pub fn precheck_live_checkout(git: Git<'_>, cwd: &str, theirs: &str) -> io::Result<AdvanceResult> {
    let base = git.run(cwd, &["merge-base", "HEAD", theirs]);
    let diff = git.run(cwd, &["diff", "--name-only", "-z", "--no-renames", &format!("HEAD...{theirs}")]);
    if base.code != 0 || trim(&base.stdout).is_empty() || diff.code != 0 {
        let why = [base.stderr.as_str(), &diff.stderr, "git non ha saputo dire cosa cambia la card"]; // allow-italian: shown on the card
        let why = why.into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        return Ok(refuse(RefusalCode::DirtyCheckout, vec![], tail(trim(why), 200)));
    }
    let work = match check_live_work(git, cwd, &names(&diff.stdout), theirs) {
        Ok(work) => work,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if work.overlap.is_empty() {
        return Ok(Ok(vec![]));
    }
    let (_, conflicts) = merge_on_copies(git, cwd, &work.overlap, trim(&base.stdout), theirs)?;
    Ok(if conflicts.is_empty() { Ok(vec![]) } else { refuse(RefusalCode::DirtyOverlap, conflicts, "") })
}

/// Puts the live text of `files` (name, text) back, unless someone wrote the file
/// meanwhile. Returns the files skipped.
pub fn restore_live_files(git: Git<'_>, cwd: &str, files: &[(&str, &str)], staged: &HashSet<String>) -> io::Result<Vec<String>> {
    let mut skipped = Vec::new();
    for (name, text) in files {
        if let Some(current) = read(cwd, name).ok().filter(|current| current != text) {
            let head = git.run(cwd, &["show", &format!("HEAD:{name}")]);
            if head.code != 0 || current != head.stdout {
                skipped.push((*name).to_owned());
                continue;
            }
        }
        std::fs::write(Path::new(cwd).join(name), text)?;
        if staged.contains(*name) {
            git.run(cwd, &["add", "--", name]);
        }
    }
    Ok(skipped)
}

/// Moves the live checkout to `target`, a descendant of its HEAD, keeping its
/// uncommitted work.
pub fn advance_live_checkout(git: Git<'_>, cwd: &str, target: &str) -> io::Result<AdvanceResult> {
    let changed = names(&git.run(cwd, &["diff", "--name-only", "-z", "--no-renames", "HEAD", target]).stdout);
    let LiveWork { overlap, staged, already_there } = match check_live_work(git, cwd, &changed, target) {
        Ok(work) => work,
        Err(refusal) => return Ok(Err(refusal)),
    };
    // Git fast-forwards over an untracked file only when the index already holds
    // the target's version, and then never writes it. One edited since the check
    // is indexed as edited: git refuses it.
    let index_untracked = |how: &str| git.with(cwd, &["update-index", how, "-z", "--stdin"], &[], Some(&already_there.join("\0")));
    let fast_forward = || {
        let mut out = Output { code: 0, ..Output::default() };
        if !already_there.is_empty() {
            out = index_untracked("--add");
        }
        if out.code == 0 {
            out = git.run(cwd, &["merge", "--ff-only", target]);
        }
        if out.code == 0 {
            return Ok(());
        }
        if !already_there.is_empty() {
            index_untracked("--force-remove");
        }
        let why = if out.stderr.is_empty() { out.stdout } else { out.stderr };
        Err(tail(trim(&why), 200).to_owned())
    };
    if overlap.is_empty() {
        return Ok(match fast_forward() {
            Ok(()) => Ok(vec![]),
            Err(why) => refuse(RefusalCode::DirtyCheckout, vec![], why),
        });
    }

    let (merged, conflicts) = merge_on_copies(git, cwd, &overlap, "HEAD", target)?;
    if !conflicts.is_empty() {
        return Ok(refuse(RefusalCode::DirtyOverlap, conflicts, ""));
    }
    // Read again right before resetting: no write newer than the merged text is lost.
    let mut touched = Vec::new();
    for file in &merged {
        if read(cwd, &file.name)? != file.live {
            touched.push(file.name.clone());
        }
    }
    if !touched.is_empty() {
        return Ok(refuse(RefusalCode::DirtyOverlap, touched, "il file è cambiato mentre il land lo fondeva")); // allow-italian: shown on the card
    }

    // The overlapping files go back to HEAD so the fast-forward is allowed; a
    // failure below puts the live text back.
    let restore = || -> io::Result<String> {
        let live: Vec<_> = merged.iter().map(|f| (f.name.as_str(), f.live.as_str())).collect();
        let skipped = restore_live_files(git, cwd, &live, &staged)?;
        Ok(if skipped.is_empty() { String::new() } else { format!(" (non rimessi, scritti nel frattempo: {})", skipped.join(", ")) }) // allow-italian: shown on the card
    };
    if git.run(cwd, &with_files(&["checkout", "HEAD", "--"], &overlap)).code != 0 {
        let note = restore()?;
        return Ok(refuse(RefusalCode::DirtyCheckout, overlap, format!("git non ha rimesso a posto i file da fondere{note}"))); // allow-italian: shown on the card
    }
    if let Err(why) = fast_forward() {
        let note = restore()?;
        return Ok(refuse(RefusalCode::DirtyCheckout, overlap, format!("{why}{note}")));
    }
    // A file someone wrote during the fast-forward is theirs and stays.
    let mut kept = Vec::new();
    for file in &merged {
        let now = git.run(cwd, &["show", &format!("{target}:{}", file.name)]);
        if now.code != 0 || read(cwd, &file.name)? != now.stdout {
            kept.push(file.name.clone());
            continue;
        }
        std::fs::write(Path::new(cwd).join(&file.name), &file.merged)?;
        if staged.contains(&file.name) {
            git.run(cwd, &["add", "--", &file.name]);
        }
    }
    Ok(Ok(kept))
}

/// Drops the photos older than the retention. `None`: the refs could not be read.
pub fn prune_land_carry_refs(git: Git<'_>, repo: &str, now_ms: i64, retention_days: i64) -> Option<Vec<String>> {
    let list = git.run(repo, &["for-each-ref", "--format=%(refname)%09%(objectname)%09%(creatordate:unix)", LAND_CARRY_PREFIX]);
    if list.code != 0 {
        return None;
    }
    let mut dropped = Vec::new();
    for line in list.stdout.split('\n') {
        let mut fields = line.split('\t');
        let (Some(name), Some(sha), Some(unix)) = (fields.next(), fields.next(), fields.next()) else { continue };
        // `Number("")` is 0: a photo with no date is as old as can be.
        let unix = if trim(unix).is_empty() { Some(0) } else { trim(unix).parse::<i64>().ok() };
        let old = unix.is_some_and(|at| now_ms - at.saturating_mul(1000) > retention_days * 86_400_000);
        if name.is_empty() || sha.is_empty() || !old {
            continue;
        }
        // The sha guards a ref that moved between the read and the write.
        if git.run(repo, &["update-ref", "-d", name, sha]).code == 0 {
            dropped.push(name.to_owned());
        }
    }
    Some(dropped)
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Repos};
    use super::*;
    use crate::testing::LocalRunner;

    const BASE: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";

    /// main with `shared` and `a`; the card changes line 1 of `shared` and adds `card`.
    fn live(name: &str) -> Repo {
        let repo = Repo::new(name);
        repo.commit("a", "a\n", "a");
        repo.commit("shared", BASE, "shared");
        repo.git(&["switch", "-qc", "topics/card"]);
        repo.write("card", "card\n");
        repo.commit("shared", &BASE.replace("one", "ONE"), "card");
        repo.git(&["switch", "-q", "main"]);
        repo
    }

    fn git() -> Git<'static> {
        Git::land(&LocalRunner)
    }

    /// Both the precheck and the advance refuse, and nothing moves.
    fn refused(repo: &Repo, code: RefusalCode, file: &str) {
        let head = repo.git(&["rev-parse", "HEAD"]);
        let status = repo.git(&["status", "--porcelain"]);
        for got in [precheck_live_checkout(git(), repo.path(), "topics/card"), advance_live_checkout(git(), repo.path(), "topics/card")] {
            let refusal = got.unwrap().unwrap_err();
            assert_eq!((refusal.code, refusal.files), (code, vec![file.to_owned()]));
        }
        assert_eq!((repo.git(&["rev-parse", "HEAD"]), repo.git(&["status", "--porcelain"])), (head, status));
    }

    #[test]
    fn work_the_card_does_not_touch_stays_and_the_photo_holds_it() {
        let repo = live("carry-free");
        repo.write("a", "mine\n");
        repo.git(&["add", "a"]);
        repo.write("new", "untracked\n");
        let photo = photograph_work(git(), &Repos, repo.path(), "t/1", 7).unwrap();
        assert_eq!(photo, "refs/topics/land-carry/t-1-7");
        assert_eq!((repo.git(&["show", &format!("{photo}:a")]), repo.git(&["show", &format!("{photo}:new")])), ("mine".into(), "untracked".into()));
        assert_eq!(precheck_live_checkout(git(), repo.path(), "topics/card").unwrap(), Ok(vec![]));
        assert_eq!(advance_live_checkout(git(), repo.path(), "topics/card").unwrap(), Ok(vec![]));
        assert_eq!(repo.git(&["diff", "--cached", "--name-only"]), "a");
        assert_eq!((repo.read("a"), repo.read("card")), ("mine\n".into(), "card\n".into()));
    }

    #[test]
    fn a_folder_inside_another_repo_is_never_photographed() {
        let repo = live("carry-inner");
        std::fs::create_dir(repo.dir.join("inner")).unwrap();
        assert_eq!(photograph_work(git(), &Repos, &format!("{}/inner", repo.path()), "t", 1), None);
    }

    #[test]
    fn edits_on_other_lines_are_merged_and_stay_uncommitted() {
        for staged in [false, true] {
            let repo = live("carry-merge");
            repo.write("shared", &BASE.replace("seven", "SEVEN"));
            if staged {
                repo.git(&["add", "shared"]);
            }
            assert_eq!(advance_live_checkout(git(), repo.path(), "topics/card").unwrap(), Ok(vec![]));
            assert_eq!(repo.read("shared"), BASE.replace("one", "ONE").replace("seven", "SEVEN"));
            assert!(!repo.git(&["show", "HEAD:shared"]).contains("SEVEN"));
            assert_eq!(repo.git(&["diff", "--cached", "--name-only"]), if staged { "shared" } else { "" });
        }
    }

    #[test]
    fn the_same_line_is_refused() {
        let repo = live("carry-line");
        repo.write("shared", &BASE.replace("one", "mine"));
        refused(&repo, RefusalCode::DirtyOverlap, "shared");
    }

    #[test]
    fn an_untracked_file_in_the_way_is_refused() {
        let repo = live("carry-untracked");
        repo.write("card", "mine\n");
        refused(&repo, RefusalCode::UntrackedCollision, "card");
    }

    #[test]
    fn an_untracked_file_the_card_brings_as_it_is_lets_it_land_and_is_not_rewritten() {
        let repo = live("carry-same");
        repo.write("card", "card\n");
        repo.write("shared", &BASE.replace("seven", "SEVEN"));
        let written = || std::fs::metadata(repo.dir.join("card")).unwrap().modified().unwrap();
        let before = written();
        assert_eq!(precheck_live_checkout(git(), repo.path(), "topics/card").unwrap(), Ok(vec![]));
        assert_eq!(repo.git(&["status", "--porcelain", "card"]), "?? card");
        assert_eq!(advance_live_checkout(git(), repo.path(), "topics/card").unwrap(), Ok(vec![]));
        assert_eq!((repo.git(&["rev-parse", "HEAD"]), written()), (repo.git(&["rev-parse", "topics/card"]), before));
        assert_eq!(repo.git(&["status", "--porcelain"]), "M shared");
    }

    #[test]
    fn one_different_untracked_file_among_identical_ones_is_the_only_one_named() {
        let repo = live("carry-mixed");
        repo.git(&["switch", "-q", "topics/card"]);
        repo.commit("other [1]", "other\n", "other");
        repo.git(&["switch", "-q", "main"]);
        repo.write("card", "card\n");
        repo.write("other [1]", "mine\n");
        refused(&repo, RefusalCode::UntrackedCollision, "other [1]");
    }

    #[test]
    fn a_fast_forward_that_fails_leaves_the_identical_file_untracked() {
        let repo = live("carry-same-failed");
        repo.git(&["switch", "-q", "topics/card"]);
        repo.commit("folder/file", "file\n", "folder");
        repo.git(&["switch", "-q", "main"]);
        repo.write("card", "card\n");
        // A file where the card needs a folder: git alone refuses it.
        repo.write("folder", "mine\n");
        let refusal = advance_live_checkout(git(), repo.path(), "topics/card").unwrap().unwrap_err();
        assert_eq!(refusal.code, RefusalCode::DirtyCheckout);
        assert_eq!(repo.git(&["status", "--porcelain"]), "?? card\n?? folder");
        assert_eq!((repo.read("card"), repo.read("folder")), ("card\n".into(), "mine\n".into()));
    }

    #[cfg(unix)]
    #[test]
    fn an_identical_untracked_file_with_another_mode_is_refused() {
        let repo = live("carry-same-mode");
        repo.write("card", "card\n");
        std::fs::set_permissions(repo.dir.join("card"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        refused(&repo, RefusalCode::UntrackedCollision, "card");
    }

    #[test]
    fn a_file_staged_and_edited_again_is_refused() {
        let repo = live("carry-partial");
        repo.write("shared", &BASE.replace("seven", "SEVEN"));
        repo.git(&["add", "shared"]);
        repo.write("shared", &BASE.replace("five", "FIVE"));
        refused(&repo, RefusalCode::DirtyOverlap, "shared");
    }

    #[cfg(unix)]
    #[test]
    fn a_mode_change_is_refused() {
        let repo = live("carry-mode");
        std::fs::set_permissions(repo.dir.join("shared"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        refused(&repo, RefusalCode::DirtyOverlap, "shared");
    }

    #[test]
    fn a_file_that_is_not_text_is_refused() {
        let repo = live("carry-binary");
        std::fs::write(repo.dir.join("shared"), [0xff, 0xfe]).unwrap();
        refused(&repo, RefusalCode::DirtyOverlap, "shared");
    }

    #[test]
    fn a_restore_does_not_overwrite_a_newer_write() {
        let repo = live("carry-restore");
        repo.write("shared", "newer\n");
        let live = [("shared", "old live\n"), ("a", "old a\n")];
        assert_eq!(restore_live_files(git(), repo.path(), &live, &HashSet::new()).unwrap(), ["shared"]);
        assert_eq!((repo.read("shared"), repo.read("a")), ("newer\n".into(), "old a\n".into()));
    }

    #[test]
    fn old_photos_are_dropped_and_recent_ones_stay() {
        let repo = live("carry-prune");
        repo.write("a", "mine\n");
        photograph_work(git(), &Repos, repo.path(), "new", 1).unwrap();
        repo.git_env(&["commit", "-qam", "old"], &[("GIT_COMMITTER_DATE", "2020-01-01T00:00:00Z")]);
        repo.git(&["update-ref", "refs/topics/land-carry/old", "HEAD"]);
        let at = super::super::text::parse_date("2020-01-20T00:00:00Z").unwrap();
        assert_eq!(prune_land_carry_refs(git(), repo.path(), at, 14), Some(vec!["refs/topics/land-carry/old".into()]));
        assert_eq!(repo.git(&["for-each-ref", "--format=%(refname)", LAND_CARRY_PREFIX]), "refs/topics/land-carry/new-1");
        assert_eq!(prune_land_carry_refs(git(), "/nowhere", at, 14), None);
    }
}
