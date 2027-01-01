//! Every protection that keeps unsaved work on disk, one by one, on repositories
//! the test creates.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use tempfile::TempDir;
use topics_server_worktrees::api::*;
use topics_server_worktrees::ports::*;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A repository on `main` and a worktree of it on `work`.
fn repo() -> (TempDir, PathBuf, PathBuf) {
    let root = TempDir::new().expect("temp dir");
    let repo = root.path().join("repo");
    fs::create_dir(&repo).expect("mkdir");
    sh(&repo, &["init", "-q"]);
    sh(&repo, &["config", "user.name", "t"]);
    sh(&repo, &["config", "user.email", "t@localhost"]);
    fs::write(repo.join("a.txt"), "one\n").expect("write");
    sh(&repo, &["add", "-A"]);
    sh(&repo, &["commit", "-qm", "first"]);
    let wt = root.path().join("worktrees").join("work");
    sh(&repo, &["worktree", "add", "-q", "-b", "work", wt.to_str().expect("utf8")]);
    (root, repo, wt)
}

fn commit(dir: &Path, file: &str) {
    fs::write(dir.join(file), file).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
}

#[test]
fn a_branch_with_commits_of_its_own_is_saved_before_it_can_be_deleted() {
    let (_root, repo, wt) = repo();
    commit(&wt, "b.txt");
    let head = sh(&repo, &["rev-parse", "work"]);
    match guard_branch_delete(&repo, "work", Some("main")) {
        BranchCustody::Kept { reference, sha } => {
            assert_eq!(sha, head);
            assert_eq!(sh(&repo, &["rev-parse", &reference]), head);
        }
        other => panic!("expected a saved branch, got {other:?}"),
    }
}

#[test]
fn a_branch_already_on_the_base_needs_no_copy() {
    let (_root, repo, wt) = repo();
    assert_eq!(guard_branch_delete(&repo, "work", None), BranchCustody::Merged);
    commit(&wt, "b.txt");
    sh(&repo, &["cherry-pick", "work"]);
    assert_eq!(guard_branch_delete(&repo, "work", None), BranchCustody::Merged);
}

#[test]
fn what_cannot_be_read_is_refused() {
    let (_root, repo, _wt) = repo();
    assert!(matches!(guard_branch_delete(&repo, "nothing", None), BranchCustody::Refuse { .. }));
    assert!(matches!(guard_branch_delete(&repo, "work", Some("nowhere")), BranchCustody::Refuse { .. }));
    assert!(matches!(guard_branch_delete(&repo.join("missing"), "work", None), BranchCustody::Refuse { .. }));
}

#[test]
fn modified_and_untracked_files_are_uncommitted_work() {
    let (_root, _repo, wt) = repo();
    assert_eq!(worktree_has_uncommitted(&wt, None), Some(false));
    fs::create_dir(wt.join("graphify-out")).expect("mkdir");
    fs::write(wt.join("graphify-out/graph.json"), "{}").expect("write");
    assert_eq!(worktree_has_uncommitted(&wt, None), Some(false), "junk alone is not work");
    fs::write(wt.join("new.txt"), "x").expect("write");
    assert_eq!(worktree_has_uncommitted(&wt, None), Some(true));
    fs::remove_file(wt.join("new.txt")).expect("rm");
    fs::write(wt.join("a.txt"), "changed\n").expect("write");
    assert_eq!(worktree_has_uncommitted(&wt, None), Some(true));
}

#[cfg(unix)]
#[test]
fn a_folder_git_cannot_open_is_neither_clean_nor_dirty() {
    use std::os::unix::fs::PermissionsExt;
    let (_root, repo, wt) = repo();
    fs::create_dir(wt.join("closed")).expect("mkdir");
    let mode = |bits| fs::set_permissions(wt.join("closed"), fs::Permissions::from_mode(bits)).expect("chmod");
    let asked = |lost: bool| {
        if lost {
            fs::remove_dir_all(repo.join(".git/worktrees/work")).expect("unregister");
        }
        mode(0o000);
        let answer = worktree_has_uncommitted(&wt, Some((&repo, "work")));
        // Root reads anything.
        let answer = if fs::read_dir(wt.join("closed")).is_ok() { None } else { answer };
        mode(0o755);
        answer
    };
    assert_eq!((asked(false), asked(true)), (None, None));
}

#[test]
fn an_unregistered_checkout_is_compared_to_its_branch_or_answers_unknown() {
    let (_root, repo, wt) = repo();
    fs::remove_dir_all(repo.join(".git/worktrees/work")).expect("unregister");
    assert!(worktree_registration_lost(&wt));
    assert_eq!(worktree_has_uncommitted(&wt, None), None);
    assert_eq!(worktree_has_uncommitted(&wt, Some((&repo, "work"))), Some(false));
    fs::write(wt.join("new.txt"), "x").expect("write");
    assert_eq!(worktree_has_uncommitted(&wt, Some((&repo, "work"))), Some(true));
    assert_eq!(worktree_has_uncommitted(&wt, Some((&repo, "nothing"))), None);
    assert!(!commit_worktree_residue(&wt).ok);
}

#[test]
fn residue_goes_on_the_branch() {
    let (_root, repo, wt) = repo();
    assert!(!commit_worktree_residue(&wt).ok, "a clean tree has nothing to save");
    fs::write(wt.join("new.txt"), "x").expect("write");
    let saved = commit_worktree_residue(&wt);
    assert!(saved.ok, "{saved:?}");
    assert_eq!(sh(&repo, &["show", "work:new.txt"]), "x");
}

#[test]
fn residue_is_not_sealed_over_a_conflict_a_merge_or_a_detached_head() {
    let (_root, repo, wt) = repo();
    fs::write(wt.join("a.txt"), "theirs\n").expect("write");
    sh(&wt, &["commit", "-qam", "theirs"]);
    fs::write(repo.join("a.txt"), "ours\n").expect("write");
    sh(&repo, &["commit", "-qam", "ours"]);
    assert!(!git(&wt, &["merge", "main"]).ok());
    let head = sh(&wt, &["rev-parse", "HEAD"]);
    assert!(commit_worktree_residue(&wt).reason.starts_with("MERGE_HEAD"));
    sh(&wt, &["merge", "--abort"]);
    sh(&wt, &["checkout", "-q", "--detach"]);
    fs::write(wt.join("new.txt"), "x").expect("write");
    assert!(commit_worktree_residue(&wt).reason.starts_with("HEAD staccata"));
    assert_eq!(sh(&wt, &["rev-parse", "HEAD"]), head);
}

#[test]
fn residue_never_lands_in_the_repository_above() {
    let (_root, repo, _wt) = repo();
    let inner = repo.join("plain");
    fs::create_dir(&inner).expect("mkdir");
    fs::write(inner.join("new.txt"), "x").expect("write");
    let head = sh(&repo, &["rev-parse", "HEAD"]);
    assert!(!commit_worktree_residue(&inner).ok);
    assert_eq!(sh(&repo, &["rev-parse", "HEAD"]), head);
}

/// A collector host where every fact is a field, recording what was done.
struct Host {
    task: Option<(TaskStatus, bool)>,
    live: bool,
    foreign: bool,
    locked: bool,
    busy: bool,
    dirt: Result<Vec<&'static str>, String>,
    no_git: bool,
    branch: BranchState,
    ignored: Option<String>,
    held_now: Option<String>,
    moved: Option<FolderBranch>,
    notes: Mutex<Vec<String>>,
    acts: Mutex<Vec<String>>,
}

impl Default for Host {
    fn default() -> Self {
        Host {
            task: Some((TaskStatus::Done, false)),
            live: false,
            foreign: false,
            locked: false,
            busy: false,
            dirt: Ok(vec![]),
            no_git: false,
            branch: BranchState::Merged,
            ignored: None,
            held_now: None,
            moved: None,
            notes: Mutex::default(),
            acts: Mutex::default(),
        }
    }
}

impl Host {
    fn act(&self, name: &str) -> Result<bool, String> {
        self.acts.lock().expect("lock").push(name.to_owned());
        Ok(true)
    }
    fn run(&self, source: Option<&str>) -> (SweepSummary, Vec<String>) {
        let wt = GcWorktree {
            id: "w".into(),
            project_id: "p".into(),
            abs_path: "/x".into(),
            branch_name: Some("work".into()),
            mode: Mode::Branch,
            source: source.map(str::to_owned),
            created_at_ms: Some(0),
        };
        let summary = sweep_worktrees(self, &[wt], 1000);
        (summary, self.acts.lock().expect("lock").clone())
    }
}

impl CleanupPorts for Host {
    fn resolve_task(&self, _: &str) -> Result<Option<TaskRef>, String> {
        Ok(self.task.map(|(status, archived)| TaskRef { task_id: "t".into(), status, archived }))
    }
    fn is_busy(&self, _: &str) -> bool {
        self.busy
    }
    fn live_inside(&self, _: &GcWorktree) -> Option<String> {
        self.live.then(String::new)
    }
    fn held_now(&self, _: &GcWorktree) -> Option<String> {
        self.held_now.clone()
    }
    fn folder_branch(&self, _: &GcWorktree) -> Option<FolderBranch> {
        self.moved.clone()
    }
    fn foreign(&self, _: &GcWorktree) -> bool {
        self.foreign
    }
    fn locked_by_others(&self, _: &GcWorktree) -> bool {
        self.locked
    }
    fn disk_present(&self, _: &str) -> bool {
        true
    }
    fn real_dirt(&self, _: &str) -> Result<Dirt, String> {
        self.dirt.clone().map(|paths| Dirt { ok: true, paths: paths.into_iter().map(str::to_owned).collect(), unregistered: false, no_git: self.no_git })
    }
    fn branch_status(&self, _: &GcWorktree) -> Result<BranchState, String> {
        Ok(self.branch)
    }
    fn merged_pr_note(&self, _: &GcWorktree) -> Option<String> {
        None
    }
    fn head_status(&self, _: &GcWorktree) -> Result<BranchState, String> {
        Ok(self.branch)
    }
    fn idle_days(&self, _: &str) -> Option<f64> {
        None
    }
    fn abandon_after_days(&self) -> f64 {
        7.0
    }
    fn can_abandon(&self) -> bool {
        true
    }
    fn abandon(&self, _: &str, _: &GcWorktree, _: &str) -> Result<bool, String> {
        self.act("abandon")
    }
    fn can_unbind(&self) -> bool {
        true
    }
    fn unbind(&self, _: &str, _: &GcWorktree, _: &str, _: bool) -> Result<bool, String> {
        self.act("unbind")
    }
    fn delivery_landed(&self, _: &str, _: &GcWorktree) -> Result<Option<bool>, String> {
        Ok(None)
    }
    fn archive_branch(&self, _: &str, _: &GcWorktree) -> Result<bool, String> {
        Err("no archive".into())
    }
    fn reap(&self, _: &str) -> Result<bool, String> {
        self.act("reap")
    }
    fn can_free_checkout(&self) -> bool {
        true
    }
    fn free_checkout(&self, _: &str) -> Result<bool, String> {
        self.act("free")
    }
    fn own_ignored(&self, _: &GcWorktree) -> Result<Option<String>, String> {
        Ok(self.ignored.clone())
    }
    fn note_on_task(&self, _: &str, message: &str, _: NoteKind) {
        self.notes.lock().expect("lock").push(message.to_owned());
    }
    fn stamp_delivery_branch(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn can_slim(&self) -> bool {
        true
    }
    fn slim(&self, _: &GcWorktree) -> Result<u64, String> {
        Ok(0)
    }
    fn can_commit_residue(&self) -> bool {
        false
    }
    fn commit_residue(&self, _: &GcWorktree) -> Result<bool, String> {
        Ok(false)
    }
    fn log(&self, _: &str) {}
}

#[test]
fn a_closed_clean_merged_worktree_is_reaped() {
    let (summary, acts) = Host::default().run(None);
    assert_eq!((summary.reaped, acts), (1, vec!["reap".to_owned()]));
}

#[test]
fn each_protection_alone_stops_every_removal() {
    let held: Vec<(&str, Host, Option<&str>)> = vec![
        ("live session", Host { live: true, ..Host::default() }, None),
        ("foreign folder", Host { foreign: true, ..Host::default() }, None),
        ("locked by others", Host { locked: true, ..Host::default() }, None),
        ("made by another tool today", Host::default(), Some("codex")),
        ("turn in progress", Host { busy: true, ..Host::default() }, None),
        ("task still open", Host { task: Some((TaskStatus::Todo, false)), ..Host::default() }, None),
        ("uncommitted work", Host { dirt: Ok(vec!["a.txt"]), ..Host::default() }, None),
        ("probe failed", Host { dirt: Err("boom".into()), ..Host::default() }, None),
        ("no .git", Host { no_git: true, ..Host::default() }, None),
        ("archive failed", Host { branch: BranchState::Unmerged, ..Host::default() }, None),
        ("own ignored files", Host { task: Some((TaskStatus::Review, false)), ignored: Some("own files".into()), ..Host::default() }, None),
    ];
    for (name, host, source) in held {
        let (summary, acts) = host.run(source);
        assert_eq!(summary.kept, 1, "{name}");
        assert!(acts.is_empty(), "{name}: {acts:?}");
    }
}

/// Every action but `keep` ends with the folder gone: each one asks again who is
/// there and what only the folder has, whatever the card says.
#[test]
fn a_late_holder_or_an_own_file_stops_every_kind_of_removal() {
    let task = |status| Some((status, false));
    let roads = [
        ("reap", task(TaskStatus::Done), BranchState::Merged),
        ("gone branch", None, BranchState::Gone),
        ("review free", task(TaskStatus::Review), BranchState::Merged),
        ("orphan free", None, BranchState::Unmerged),
    ];
    for (name, task, branch) in roads {
        let held = Host { task, branch, held_now: Some("processo nella cartella: python3".into()), ..Host::default() };
        let own = Host { task, branch, ignored: Some("file ignorato suo: .env".into()), ..Host::default() };
        for host in [held, own] {
            let (summary, acts) = host.run(None);
            assert!(acts.is_empty(), "{name}: {acts:?}");
            assert_eq!(summary.kept, 1, "{name}");
            // The digits of a command or a file name are not folded into `N`.
            assert!(summary.kept_reasons[0].0.contains("python3") || summary.kept_reasons[0].0.contains(".env"), "{name}");
        }
    }
}

#[test]
fn a_folder_that_moved_to_another_branch_says_so_on_the_card() {
    let moved = Some(FolderBranch { branch: "other".into(), stored_gone: true });
    let host = Host { task: Some((TaskStatus::Review, false)), moved, ..Host::default() };
    let (summary, acts) = host.run(None);
    assert_eq!((summary.freed, acts), (1, vec!["free".to_owned()]));
    let notes = host.notes.lock().expect("lock");
    assert!(notes[0].contains("`other`") && !notes[0].contains("`work`"), "{notes:?}");
}
