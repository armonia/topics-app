//! What keeps work from being lost on a branch, on repositories the test creates,
//! and the same answers as Bun.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tempfile::TempDir;
use topics_server_worktrees::api::*;
use topics_server_worktrees::ports::*;

fn try_sh(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn sh(dir: &Path, args: &[&str]) -> String {
    try_sh(dir, args).unwrap_or_else(|| panic!("git {args:?} in {}", dir.display()))
}

fn commit(dir: &Path, file: &str) -> String {
    fs::write(dir.join(file), file).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
    sh(dir, &["rev-parse", "HEAD"])
}

/// A bare origin, the checkout of the board and the one of a node.
struct World {
    root: TempDir,
    origin: PathBuf,
    work: PathBuf,
    node: PathBuf,
}

fn world() -> World {
    let root = TempDir::new().expect("temp dir");
    let (origin, work, node) = (root.path().join("origin.git"), root.path().join("work"), root.path().join("node"));
    sh(root.path(), &["init", "-q", "--template=", "--bare", "-b", "main", "origin.git"]);
    sh(root.path(), &["clone", "-q", "--template=", "origin.git", "work"]);
    sh(&work, &["checkout", "-q", "-B", "main"]);
    commit(&work, "a.txt");
    sh(&work, &["push", "-q", "origin", "main"]);
    sh(&work, &["remote", "set-head", "origin", "main"]);
    sh(root.path(), &["clone", "-q", "--template=", "origin.git", "node"]);
    World { root, origin, work, node }
}

impl World {
    /// A branch with one commit of its own, on origin, with main checked out again.
    fn branch(&self, name: &str) -> String {
        sh(&self.work, &["checkout", "-q", "-b", name, "main"]);
        let tip = commit(&self.work, &name.replace('/', "_"));
        sh(&self.work, &["push", "-q", "origin", name]);
        sh(&self.work, &["checkout", "-q", "main"]);
        tip
    }

    fn on_origin(&self, branch: &str) -> Option<String> {
        try_sh(&self.origin, &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")])
    }
}

/// The other slices, as little as these tests need.
#[derive(Default)]
struct Fake {
    queue_full: bool,
    installs: AtomicUsize,
}

impl BranchPorts for Fake {
    fn github_turn(&self) -> Result<(), String> {
        if self.queue_full { Err("queue full".into()) } else { Ok(()) }
    }
    fn change_undone_on(&self, _: &Path, _: &str, _: &str, _: &str) -> Option<bool> {
        None
    }
    fn some_hunk_undone_on(&self, _: &Path, _: &str, _: &str, _: &str, _: &[String]) -> Option<bool> {
        None
    }
    fn install_deps(&self, _: &Path) -> Result<(), String> {
        self.installs.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
    fn discard_worktree(&self, repo: Option<&Path>, path: &Path) {
        let _ = fs::remove_dir_all(path);
        if let Some(repo) = repo {
            sh(repo, &["worktree", "prune"]);
        }
    }
    fn drop_registrations_of(&self, _: &Path, _: &Path) {}
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        let common = path.join(".git").is_file().then(|| try_sh(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"]))??;
        Path::new(&common).parent().map(Path::to_path_buf)
    }
    fn scratch_dir(&self, kind: &str) -> PathBuf {
        PathBuf::from(kind)
    }
    fn projects_inside_worktrees(&self, _: &[ProjectRow], _: Option<&Path>) -> Vec<String> {
        Vec::new()
    }
    fn log(&self, _: &str) {}
}

/// Far after every commit of the tests.
const LATER: i64 = 4_000_000_000_000;

fn card(branch: &str, finished: bool, closed_at_ms: i64) -> CardBranches {
    CardBranches { finished, branches: vec![branch.into()], commits: Vec::new(), closed_at_ms: Some(closed_at_ms) }
}

fn finished(branch: &str) -> CardBranches {
    card(branch, true, LATER)
}

fn sweep(w: &World, cards: &[CardBranches]) -> FinishedBranchSweep {
    let read = || Ok(BranchLives::new(cards.to_vec()));
    sweep_finished_branches_on_origin(&Fake::default(), &w.work, &read).expect("board").expect("origin")
}

/// @covers WORKTREE-17
#[test]
fn a_finished_branch_leaves_origin_only_with_its_tip_under_a_tag() {
    let w = world();
    let tip = w.branch("topics/done");
    let done = sweep(&w, &[finished("topics/done")]);
    assert_eq!(done.deleted, ["topics/done"]);
    assert_eq!(w.on_origin("topics/done"), None);
    assert_eq!(sh(&w.work, &["rev-parse", "refs/tags/archive/topics-done"]), tip);
}

#[test]
fn open_unknown_and_reused_branches_stay_on_origin() {
    let w = world();
    for name in ["topics/open", "topics/shared", "topics/unknown", "topics/reused"] {
        w.branch(name);
    }
    let cards = [
        card("topics/open", false, LATER),
        finished("topics/shared"),
        card("topics/shared", false, LATER),
        finished("topics/shared"),
        // Closed long before the commit was made: somebody else has the name now.
        card("topics/reused", true, 1_000),
    ];
    let done = sweep(&w, &cards);
    assert!(done.deleted.is_empty() && done.archived.is_empty(), "{done:?}");
    for name in ["topics/open", "topics/shared", "topics/unknown", "topics/reused"] {
        assert!(w.on_origin(name).is_some(), "{name}");
    }
}

#[test]
fn a_tag_that_holds_another_commit_is_never_moved() {
    let w = world();
    let old = sh(&w.work, &["rev-parse", "main"]);
    sh(&w.work, &["update-ref", "refs/tags/archive/topics-done", &old]);
    let tip = w.branch("topics/done");
    let done = sweep(&w, &[finished("topics/done")]);
    let second = format!("archive/topics-done-{}", &tip[..8]);
    assert_eq!(done.archived.get("topics/done"), Some(&second));
    assert_eq!(sh(&w.work, &["rev-parse", "refs/tags/archive/topics-done"]), old);
    // Both names taken: the branch stays.
    let tip = w.branch("topics/again");
    for tag in ["archive/topics-again".to_owned(), format!("archive/topics-again-{}", &tip[..8])] {
        sh(&w.work, &["update-ref", &format!("refs/tags/{tag}"), &old]);
    }
    let done = sweep(&w, &[finished("topics/again")]);
    assert_eq!((done.deleted.len(), done.problems.len()), (0, 1));
    assert_eq!(w.on_origin("topics/again"), Some(tip));
}

/// @covers LAND-26
/// A repository that works on `topics/trial`, the branch a finished card once had.
/// @covers LAND-23
#[test]
fn the_declared_work_branch_is_the_base_and_is_never_swept_from_origin() {
    let w = world();
    let tip = w.branch("topics/trial");
    assert_eq!(resolve_main_ref(&w.work), "origin/main");
    sh(&w.work, &["config", "topics.mainBranch", "topics/trial"]);
    assert_eq!(resolve_main_ref(&w.work), "origin/topics/trial");
    let done = sweep(&w, &[finished("topics/trial")]);
    assert!(done.deleted.is_empty(), "{done:?}");
    assert_eq!(w.on_origin("topics/trial"), Some(tip));
}

#[test]
fn a_card_reopened_or_unreadable_during_the_pass_keeps_its_branch() {
    let w = world();
    w.branch("topics/done");
    let reads = AtomicUsize::new(0);
    let reopened = || {
        let first = reads.fetch_add(1, Ordering::Relaxed) == 0;
        Ok(BranchLives::new([card("topics/done", first, LATER)]))
    };
    let done = sweep_finished_branches_on_origin(&Fake::default(), &w.work, &reopened).expect("board").expect("origin");
    assert_eq!((done.deleted.len(), done.problems.len()), (0, 1));
    let reads = AtomicUsize::new(0);
    let broken = || match reads.fetch_add(1, Ordering::Relaxed) {
        0 => Ok(BranchLives::new([finished("topics/done")])),
        _ => Err("database is locked".to_owned()),
    };
    assert!(sweep_finished_branches_on_origin(&Fake::default(), &w.work, &broken).is_err());
    assert!(w.on_origin("topics/done").is_some());
}

#[test]
fn a_branch_that_moved_after_the_look_is_not_deleted() {
    let w = world();
    w.branch("topics/done");
    let reads = AtomicUsize::new(0);
    // The second read comes right before the delete: somebody pushes in between.
    let read = || {
        if reads.fetch_add(1, Ordering::Relaxed) == 1 {
            sh(&w.node, &["fetch", "-q"]);
            sh(&w.node, &["checkout", "-q", "topics/done"]);
            commit(&w.node, "live.txt");
            sh(&w.node, &["push", "-q", "origin", "topics/done"]);
        }
        Ok(BranchLives::new([finished("topics/done")]))
    };
    let done = sweep_finished_branches_on_origin(&Fake::default(), &w.work, &read).expect("board").expect("origin");
    assert_eq!((done.deleted.len(), done.problems.len()), (0, 1), "{done:?}");
    assert_eq!(w.on_origin("topics/done"), Some(sh(&w.node, &["rev-parse", "HEAD"])));
}

#[test]
fn a_full_github_queue_means_no_answer_and_no_act() {
    let w = world();
    w.branch("topics/done");
    let full = Fake { queue_full: true, ..Fake::default() };
    let read = || Ok(BranchLives::new([finished("topics/done")]));
    assert_eq!(sweep_finished_branches_on_origin(&full, &w.work, &read), Ok(None));
    commit(&w.work, "b.txt");
    let refused = ensure_branch_on_origin(&full, Some(&w.work), "main").expect_err("not pushed");
    assert_eq!(refused.reason, "push rifiutato: queue full");
    let base = fetch_remote_base(&full, &w.work, "main");
    assert_eq!((base.reference.as_deref(), base.fetch_error.as_str()), (Some("origin/main"), "queue full"));
}

#[test]
fn a_push_never_drops_a_commit_only_origin_has() {
    let w = world();
    w.branch("topics/card");
    sh(&w.node, &["fetch", "-q"]);
    sh(&w.node, &["checkout", "-q", "topics/card"]);
    let theirs = commit(&w.node, "theirs.txt");
    sh(&w.node, &["push", "-q", "origin", "topics/card"]);
    sh(&w.work, &["checkout", "-q", "topics/card"]);
    commit(&w.work, "mine.txt");
    assert!(ensure_branch_on_origin(&Fake::default(), Some(&w.work), "topics/card").is_err());
    assert_eq!(w.on_origin("topics/card"), Some(theirs));
}

#[test]
fn a_rebased_branch_replaces_its_old_self_on_origin() {
    let w = world();
    w.branch("topics/card");
    commit(&w.work, "main-moved.txt");
    sh(&w.work, &["checkout", "-q", "topics/card"]);
    sh(&w.work, &["rebase", "-q", "main"]);
    assert_eq!(ensure_branch_on_origin(&Fake::default(), Some(&w.work), "topics/card"), Ok(()));
    assert_eq!(w.on_origin("topics/card"), Some(sh(&w.work, &["rev-parse", "topics/card"])));
}

/// What the node sends for `branch`, forked from main.
fn delivery(w: &World, branch: &str) -> (String, String, Vec<u8>) {
    let base = sh(&w.node, &["rev-parse", "origin/main"]);
    sh(&w.node, &["checkout", "-q", "-B", branch, "origin/main"]);
    let tip = commit(&w.node, "delivered.txt");
    let bundle = bundle_branch(&Fake::default(), Some(&w.node), branch, BundleReach::Margin(0)).expect("a bundle");
    (base, tip, bundle)
}

#[test]
fn a_local_branch_with_work_of_its_own_is_not_overwritten_by_a_node() {
    let w = world();
    let (base, _, bundle) = delivery(&w, "topics/card");
    sh(&w.work, &["checkout", "-q", "-b", "topics/card"]);
    let mine = commit(&w.work, "mine.txt");
    sh(&w.work, &["checkout", "-q", "main"]);
    let done = plant_branch(&Fake::default(), Some(&w.work), "topics/card", Some(&base), &bundle);
    assert!(!done.planted && done.reason.as_deref().unwrap_or_default().contains("mine.txt"), "{done:?}");
    assert_eq!(sh(&w.work, &["rev-parse", "topics/card"]), mine);
    assert_eq!(sh(&w.work, &["for-each-ref", "refs/topics"]), "");
}

/// The board declares a requirement with an empty commit: a round that goes back to its
/// agent comes again without that commit, and is planted all the same.
///
/// @covers KANBAN-WORK-REF-01
#[test]
fn an_empty_commit_of_the_board_does_not_hold_the_next_delivery_of_a_node() {
    let w = world();
    let (base, _, first) = delivery(&w, "topics/card");
    assert!(plant_branch(&Fake::default(), Some(&w.work), "topics/card", Some(&base), &first).planted);
    sh(&w.work, &["checkout", "-q", "topics/card"]);
    sh(&w.work, &["commit", "-q", "--allow-empty", "-m", "chore: declare", "-m", "Req: DEMO-01"]);
    sh(&w.work, &["checkout", "-q", "main"]);
    let tip = commit(&w.node, "again.txt");
    let again = bundle_branch(&Fake::default(), Some(&w.node), "topics/card", BundleReach::Margin(0)).expect("a bundle");
    let done = plant_branch(&Fake::default(), Some(&w.work), "topics/card", Some(&base), &again);
    assert!(done.planted, "{done:?}");
    assert_eq!(sh(&w.work, &["rev-parse", "topics/card"]), tip);
}

#[test]
fn a_checkout_with_unsaved_files_keeps_its_branch() {
    let w = world();
    let (base, tip, bundle) = delivery(&w, "topics/card");
    sh(&w.work, &["checkout", "-q", "-b", "topics/card"]);
    fs::write(w.work.join("unsaved.txt"), "x").expect("write");
    let plant = || plant_branch(&Fake::default(), Some(&w.work), "topics/card", Some(&base), &bundle);
    assert!(!plant().planted);
    assert_eq!(sh(&w.work, &["rev-parse", "topics/card"]), base);
    fs::remove_file(w.work.join("unsaved.txt")).expect("remove");
    let done = plant();
    assert_eq!((done.planted, done.commit, done.commit_count), (true, Some(tip), 1));
}

#[test]
fn what_cannot_be_read_is_never_clean_merged_or_empty() {
    let w = world();
    let missing = w.root.path().join("missing");
    let tip = w.branch("topics/card");
    let own = OwnCommitsOptions::default();
    assert_eq!(list_own_commits(&missing, "topics/card", &own), None);
    assert_eq!(count_own_commits(&w.work, "nothing", &own), None);
    assert_eq!(delivery_pointer(&missing, "topics/card", &own), None);
    assert_eq!(worktree_diff_stat(&w.work, Some("nothing"), "main"), None);
    assert_eq!(branch_status_from_repo(&w.work, Some("topics/card"), "nowhere"), BranchStatus::Unmerged);
    assert_eq!(commit_status_from_repo(&Fake::default(), &w.work, Some(&tip), "nowhere"), CommitStatus::Unmerged);
    assert_eq!(commit_is_ancestor(&w.work, "nothing", "main"), None);
    assert!(!branch_content_is_on_main(&w.work, "topics/card", "nowhere"));
    assert!(!branch_content_was_on_main(&Fake::default(), &w.work, "topics/card", "nowhere"));
    assert_eq!(stray_branches(&missing, "topics/card"), None);
    assert_eq!(scan_branches_outside_base(&missing), BranchScan::NoPath);
}

#[test]
fn a_content_whose_fate_cannot_be_told_is_not_on_main() {
    let w = world();
    w.branch("topics/card");
    sh(&w.work, &["merge", "-q", "--squash", "topics/card"]);
    sh(&w.work, &["commit", "-qm", "squashed"]);
    // The port answers "cannot tell" about the hunks.
    assert!(!branch_content_was_on_main(&Fake::default(), &w.work, "topics/card", "main"));
    assert!(branch_content_is_on_main(&w.work, "topics/card", "main"));
}

#[test]
fn a_live_checkout_that_cannot_be_asked_is_not_clean() {
    let w = world();
    let unknown = LiveWorktreeReading { dirty: None, branch: None };
    // A folder without `.git` inside a clean repository: git would answer for that one.
    let inside = w.work.join("inside");
    fs::create_dir(&inside).expect("mkdir");
    assert_eq!(probe_live_worktree(&inside), unknown);
    assert_eq!(probe_live_worktree(&w.root.path().join("missing")), unknown);
    sh(&w.work, &["checkout", "-q", "-b", "topics/card"]);
    commit(&w.work, "b.txt");
    fs::write(w.work.join("unsaved.txt"), "x").expect("write");
    assert_eq!(probe_live_worktree(&w.work), LiveWorktreeReading { dirty: Some(true), branch: Some("topics/card".into()) });
}

#[test]
fn the_sweep_of_checkouts_leaves_the_ones_in_use() {
    let w = world();
    let tip = w.branch("topics/card");
    let ports = Arc::new(Fake::default());
    let pool = NodeCheckouts::new(ports.clone(), w.root.path().join("checks"), 1, Duration::from_secs(600));
    let lease = pool.open_delivery(&w.work, "topics/card", &tip, "0123456789").expect("a checkout");
    assert_eq!(lease.head(), Some(tip.clone()));
    assert!(pool.sweep().is_empty());
    let path = lease.cwd().to_path_buf();
    lease.release();
    assert!(pool.sweep().is_empty() && path.exists(), "a warm checkout is in use too");
    // Warm but without its `.git`: git must not reach the repository above.
    fs::remove_file(path.join(".git")).expect("remove");
    let again = pool.open(&w.work, "main", None, "0123456789").expect("a new checkout");
    assert_ne!(again.cwd(), path);
    assert!(!path.exists());
    assert_eq!(ports.installs.load(Ordering::Relaxed), 2);
    assert!(pool.open(&w.work, "nothing", None, "x").is_none());
}

#[test]
fn a_warm_checkout_goes_when_its_time_is_over() {
    let w = world();
    let pool = NodeCheckouts::new(Arc::new(Fake::default()), w.root.path().join("checks"), 1, Duration::from_millis(50));
    let lease = pool.open(&w.work, "main", None, "card").expect("a checkout");
    let path = lease.cwd().to_path_buf();
    lease.release();
    let started = Instant::now();
    while path.exists() && started.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!path.exists());
}

/// A branch whose content a squash put on main, which main then edited again.
fn squashed(w: &World, branch: &str) -> MergedPull {
    let head = w.branch(branch);
    sh(&w.work, &["merge", "--squash", "-q", branch]);
    sh(&w.work, &["commit", "-qm", "squash"]);
    let merge = sh(&w.work, &["rev-parse", "HEAD"]);
    fs::write(w.work.join(branch.replace('/', "_")), "edited later").expect("write");
    sh(&w.work, &["commit", "-qam", "later"]);
    sh(&w.work, &["push", "-q", "origin", "main"]);
    MergedPull { number: 7, merge_commit: Some(merge), head_ref_oid: Some(head), into_default: true }
}

/// GitHub with these merged pull requests, whatever the branch.
struct Merged(Vec<MergedPull>);

impl MergedPullPorts for Merged {
    fn merged_pulls_of(&self, _: &Path, _: &str) -> Result<Vec<MergedPull>, String> {
        Ok(self.0.clone())
    }
    fn merged_pulls(&self, _: &Path) -> Result<MergedPullsByBranch, String> {
        Ok(MergedPullsByBranch::new())
    }
    fn fetch_origin(&self, _: &Path) {}
}

#[test]
fn a_branch_its_merged_pull_request_holds_is_not_called_unmerged() {
    let w = world();
    let pull = squashed(&w, "topics/done");
    assert_eq!(branch_status_from_repo(&w.work, Some("topics/done"), "main"), BranchStatus::Unmerged);
    let reader = MergedBranchReader::default();
    let asked = |pulls: Vec<MergedPull>| reader.status(&Merged(pulls), &w.work, Some("topics/done"));
    assert_eq!(asked(vec![pull.clone()]), BranchStatus::Merged);
    assert_eq!(asked(Vec::new()), BranchStatus::Unmerged);
    // A file the squash did not put on main keeps the branch, and is named.
    sh(&w.work, &["checkout", "-q", "topics/done"]);
    commit(&w.work, "after.txt");
    sh(&w.work, &["checkout", "-q", "main"]);
    assert_eq!(asked(vec![pull]), BranchStatus::Unmerged);
    assert!(reader.note(&w.work, Some("topics/done")).is_some_and(|n| n.contains("#7") && n.contains("`after.txt`")));
}

#[test]
fn the_merged_pull_requests_are_listed_once_and_a_fork_is_not_ours() {
    let index = MergedPrIndex::default();
    let row = |n: u32, repo: &str| format!("{n}\t2026-12-0{n}\t2026-12-01\tm{n}\ttopics/x\th{n}\t{repo}\tmain\tmain\n");
    let out = row(2, "o/r") + &row(1, "o/r") + &row(3, "fork/r");
    let got = index.read("o/r", &|_| GitResult { code: 0, stdout: out.clone(), stderr: String::new() }).expect("rows");
    assert_eq!(got["topics/x"].iter().map(|p| p.number).collect::<Vec<_>>(), [2, 1]);
    assert!(index.read("o/r", &|_| GitResult { code: 1, stdout: String::new(), stderr: "rate limited".into() }).is_err());
}

/// LAND-35: what reached main and was taken back, whole or in part, is not there.
#[test]
fn work_taken_back_from_main_is_not_read_as_there() {
    const WORK: &str = "node work\n1\n2\n3\n4\n5\n6\n7\n8\nmore node work\n";
    for (history, expected) in [
        ("merged", WorkOnMain::There),
        ("squashed", WorkOnMain::There),
        ("rewritten", WorkOnMain::There),
        ("reverted", WorkOnMain::Gone),
        ("squash-reverted", WorkOnMain::Gone),
        ("partly-reverted", WorkOnMain::Gone),
    ] {
        let w = world();
        let write = |text: &str, message: &str| {
            fs::write(w.work.join("work.txt"), text).expect("write");
            sh(&w.work, &["add", "-A"]);
            sh(&w.work, &["commit", "-qm", message]);
        };
        sh(&w.work, &["checkout", "-q", "-b", "topics/two", "main"]);
        // Two commits on one file: the last patch alone cannot speak for the work.
        write("node work\n", "first");
        write(WORK, "second");
        let tip = sh(&w.work, &["rev-parse", "HEAD"]);
        sh(&w.work, &["checkout", "-q", "main"]);
        if matches!(history, "squashed" | "squash-reverted") {
            sh(&w.work, &["merge", "-q", "--squash", "topics/two"]);
            sh(&w.work, &["commit", "-qm", "a group (#1)"]);
        } else {
            sh(&w.work, &["merge", "-q", "--no-ff", "topics/two", "-m", "merge task x"]);
        }
        match history {
            "reverted" => drop(sh(&w.work, &["revert", "--no-edit", "-m", "1", "HEAD"])),
            "squash-reverted" => drop(sh(&w.work, &["revert", "--no-edit", "HEAD"])),
            "partly-reverted" => write(&WORK.replace("more node work\n", ""), "take one part back"),
            "rewritten" => write(&WORK.replace("node work", "main's own words"), "later work"),
            _ => {}
        }
        assert_eq!(work_on_main(&w.work, &tip, "main"), expected, "{history}");
    }
}

/// LAND-35: a binary file main updated again is later work; put back as before, it is an undo.
#[test]
fn an_image_another_card_updated_is_still_there() {
    let w = world();
    let write = |bytes: &str, message: &str| {
        fs::write(w.work.join("shot.png"), bytes).expect("write");
        sh(&w.work, &["add", "-A"]);
        sh(&w.work, &["commit", "-qm", message]);
    };
    write("\0before", "the image as it was");
    sh(&w.work, &["checkout", "-q", "-b", "topics/image", "main"]);
    write("\0the card's", "the card's image");
    let tip = sh(&w.work, &["rev-parse", "HEAD"]);
    sh(&w.work, &["checkout", "-q", "main"]);
    sh(&w.work, &["merge", "-q", "--no-ff", "topics/image", "-m", "merge task y"]);
    write("\0another card's", "another card updates it");
    assert_eq!(work_on_main(&w.work, &tip, "main"), WorkOnMain::There);
    write("\0before", "back as it was");
    assert_eq!(work_on_main(&w.work, &tip, "main"), WorkOnMain::Gone);
}

/// LAND-35: an origin that does not answer leaves an old main behind: nothing is judged on it.
#[test]
fn an_origin_that_does_not_answer_is_unclear() {
    let w = world();
    let tip = sh(&w.work, &["rev-parse", "HEAD"]);
    sh(&w.work, &["remote", "remove", "origin"]);
    assert_eq!(work_on_published_main(&w.work, &tip), WorkOnMain::There);
    sh(&w.work, &["remote", "add", "origin", w.work.join("gone.git").to_str().expect("path")]);
    assert_eq!(work_on_published_main(&w.work, &tip), WorkOnMain::Unclear);
}

/// @covers PERF-ROUNDS-01
#[test]
fn the_checkouts_left_behind_go_one_per_turn_and_others_go_between() {
    let w = world();
    let root = w.root.path().join("checks");
    for card in ["aaaaaaaa", "bbbbbbbb", "cccccccc"] {
        fs::create_dir_all(root.join(card)).expect("mkdir");
    }
    let pool = NodeCheckouts::new(Arc::new(Fake::default()), root, 0, Duration::ZERO);
    let (turns, opened) = (std::cell::Cell::new(0), std::cell::Cell::new(0));
    let gone = pool.sweep_in_turns(&pool.left_behind(), &|| {
        turns.set(turns.get() + 1);
        // Between two removals the pool is free: it would wait for ever otherwise.
        if let Some(lease) = pool.open(&w.work, "main", None, "0123456789") {
            opened.set(opened.get() + 1);
            lease.release();
        }
    });
    assert_eq!((gone.len(), turns.get(), opened.get()), (3, 3, 3));
}

/// The reviewers open their checkouts in the same folder, outside the pool.
/// @covers PERF-ROUNDS-01
#[test]
fn a_checkout_made_after_the_start_is_not_swept() {
    let w = world();
    let root = w.root.path().join("checks");
    for left in ["review-aaaaaaaa", "reviewer-bbbbbbbb-01234567"] {
        fs::create_dir_all(root.join(left)).expect("mkdir");
    }
    let pool = NodeCheckouts::new(Arc::new(Fake::default()), root.clone(), 0, Duration::ZERO);
    let left = pool.left_behind();
    // One review starts anew, one starts again under the name it had before the restart.
    std::thread::sleep(Duration::from_millis(20));
    fs::remove_dir_all(root.join("reviewer-bbbbbbbb-01234567")).expect("remove");
    for made in ["reviewer-bbbbbbbb-01234567", "review-cccccccc"] {
        fs::create_dir_all(root.join(made)).expect("mkdir");
    }
    assert_eq!(pool.sweep_in_turns(&left, &|| ()), [root.join("review-aaaaaaaa")]);
    assert!(root.join("reviewer-bbbbbbbb-01234567").exists() && root.join("review-cccccccc").exists());
}
