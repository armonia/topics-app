//! The read-only questions on commits, asked of repositories the test creates.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;
use topics_server_worktrees::api::*;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// Commits one file and gives back the id.
fn commit(dir: &Path, file: &str, text: &str) -> String {
    fs::write(dir.join(file), text).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
    sh(dir, &["rev-parse", "HEAD"])
}

/// A repository on `main` and a worktree of it on `work`.
fn repo() -> (TempDir, PathBuf, PathBuf) {
    let root = TempDir::new().expect("temp dir");
    let repo = root.path().join("repo");
    fs::create_dir(&repo).expect("mkdir");
    sh(&repo, &["init", "-q"]);
    commit(&repo, "a.txt", "one\n");
    let wt = root.path().join("worktrees").join("work");
    sh(&repo, &["worktree", "add", "-q", "-b", "work", wt.to_str().expect("utf8")]);
    (root, repo, wt)
}

fn squash_work(repo: &Path) {
    sh(repo, &["merge", "-q", "--squash", "work"]);
    sh(repo, &["commit", "-qm", "squash"]);
}

fn own(repo: &Path, branch: &str) -> Option<Vec<String>> {
    list_own_commits(repo, branch, &OwnCommitsOptions::default())
}

fn row<'a>(abs_path: &'a Path, branch_name: Option<&'a str>, mode: Mode) -> HeadStatusRow<'a> {
    HeadStatusRow { abs_path, branch_name, mode }
}

// ---- branches ----

#[test]
fn a_merged_branch_has_nothing_to_lose() {
    let (_root, repo, wt) = repo();
    commit(&wt, "b.txt", "two\n");
    commit(&repo, "c.txt", "three\n");
    sh(&repo, &["merge", "-q", "--no-edit", "work"]);
    assert_eq!(branch_status_from_repo(&repo, Some("work"), "main"), Ok(BranchState::Merged));
    assert_eq!(own(&repo, "work"), Some(vec![]));
    assert_eq!(count_own_commits(&repo, "work", &OwnCommitsOptions::default()), Some(0));
}

#[test]
fn a_squashed_branch_is_merged_by_content() {
    let (_root, repo, wt) = repo();
    let tip = commit(&wt, "b.txt", "two\n");
    commit(&repo, "c.txt", "three\n");
    squash_work(&repo);
    assert_eq!(commit_is_ancestor(&repo, &tip, "main"), Some(false));
    assert_eq!(branch_status_from_repo(&repo, Some("work"), "main"), Ok(BranchState::Merged));
    assert!(branch_content_is_on_main(&repo, "work", "main"));
    assert!(branch_content_was_on_main(&repo, "work", "main"));
    assert_eq!(commit_status_from_repo(&repo, Some(&tip), "main"), Ok(CommitStatus::Merged));
}

#[test]
fn a_squash_is_found_after_main_moved_on_but_not_after_a_revert() {
    let (_root, repo, wt) = repo();
    commit(&wt, "b.txt", "two\n");
    squash_work(&repo);
    commit(&repo, "b.txt", "two\nmore\n");
    assert_eq!(branch_status_from_repo(&repo, Some("work"), "main"), Ok(BranchState::Unmerged));
    assert!(!branch_content_is_on_main(&repo, "work", "main"));
    assert!(branch_content_was_on_main(&repo, "work", "main"));
    sh(&repo, &["rm", "-q", "b.txt"]);
    sh(&repo, &["commit", "-qm", "taken back"]);
    assert!(!branch_content_was_on_main(&repo, "work", "main"));
}

#[test]
fn one_edit_of_two_taken_back_is_seen() {
    let (_root, repo, wt) = repo();
    let text = |first: &str, last: &str| format!("{first}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n{last}\n");
    commit(&repo, "b.txt", &text("old top", "old end"));
    sh(&wt, &["merge", "-q", "main"]);
    commit(&wt, "b.txt", &text("new top", "new end"));
    squash_work(&repo);
    let base = sh(&repo, &["merge-base", "main", "work"]);
    let paths = ["b.txt".to_owned()];
    assert_eq!(some_hunk_undone_on(&repo, &base, "work", "main", &paths), Some(false));
    commit(&repo, "b.txt", &text("new top", "old end"));
    assert_eq!(some_hunk_undone_on(&repo, &base, "work", "main", &paths), Some(true));
    assert!(!branch_content_was_on_main(&repo, "work", "main"));
}

#[test]
fn a_branch_with_commits_of_its_own_is_unmerged() {
    let (_root, repo, wt) = repo();
    let tip = commit(&wt, "b.txt", "two\n");
    assert_eq!(branch_status_from_repo(&repo, Some("work"), "main"), Ok(BranchState::Unmerged));
    assert!(!branch_content_is_on_main(&repo, "work", "main"));
    assert!(!branch_content_was_on_main(&repo, "work", "main"));
    assert_eq!(count_commits_ahead(&repo, Some("work"), "main"), Some(1));
    let pointer = delivery_pointer(&repo, "work", &OwnCommitsOptions::default());
    assert_eq!(pointer, Some(DeliveryPointer { branch: "work".into(), commit: Some(tip) }));
}

#[test]
fn a_branch_that_only_changed_generated_files_is_judged_on_them() {
    let (_root, repo, wt) = repo();
    commit(&wt, "bun.lock", "relocked\n");
    assert_eq!(branch_status_from_repo(&repo, Some("work"), "main"), Ok(BranchState::Unmerged));
    assert_eq!(filter_unique_source_files(["bun.lock", "public/a.js", " src/a.rs ", ""]), ["src/a.rs"]);
}

#[test]
fn a_missing_branch_is_gone_and_an_unrelated_one_unmerged() {
    let (_root, repo, _wt) = repo();
    assert_eq!(branch_status_from_repo(&repo, Some("nothing"), "main"), Ok(BranchState::Gone));
    assert_eq!(branch_status_from_repo(&repo, None, "main"), Ok(BranchState::Gone));
    sh(&repo, &["checkout", "-q", "--orphan", "alone"]);
    sh(&repo, &["commit", "-qm", "alone"]);
    assert_eq!(branch_status_from_repo(&repo, Some("alone"), "main"), Ok(BranchState::Unmerged));
}

// ---- own commits ----

#[test]
fn inherited_commits_are_not_own() {
    let (_root, repo, _wt) = repo();
    sh(&repo, &["checkout", "-qb", "other"]);
    let inherited = commit(&repo, "x.txt", "x\n");
    sh(&repo, &["checkout", "-qb", "card"]);
    let mine = commit(&repo, "y.txt", "y\n");
    assert_eq!(own(&repo, "card"), Some(vec![mine.clone()]));

    // The branches of its own previous attempts are not subtracted, nor is an empty list.
    let both = Some(vec![mine.clone(), inherited]);
    let names = ["other".to_owned()];
    let earlier = OwnCommitsOptions { own_refs: &names, ..Default::default() };
    assert_eq!(list_own_commits(&repo, "card", &earlier), both);
    let prefixed = OwnCommitsOptions { own_ref_prefixes: &names, ..Default::default() };
    assert_eq!(list_own_commits(&repo, "card", &prefixed), both);
    let alone = OwnCommitsOptions { others: Some(&[]), ..Default::default() };
    assert_eq!(list_own_commits(&repo, "card", &alone), both);

    // An integration branch takes nothing away, a rescue commit adds nothing.
    sh(&repo, &["branch", &format!("{INTEGRATION_BRANCH_PREFIX}1")]);
    sh(&repo, &["commit", "-q", "--allow-empty", "-m", RESIDUE_SUBJECT]);
    assert_eq!(own(&repo, "card"), Some(vec![mine]));
    assert_eq!(count_own_commits(&repo, "card", &OwnCommitsOptions::default()), Some(1));
}

#[test]
fn the_diff_stat_measures_own_work_only() {
    let (_root, repo, wt) = repo();
    let nothing = worktree_diff_stat(&wt, None, "main").expect("measured");
    assert_eq!(nothing, WorktreeDiffStat::default());
    commit(&wt, "b.txt", "1\n2\n");
    let tip = commit(&wt, "a.txt", "changed\n");
    let stat = WorktreeDiffStat { commit: Some(tip), files_changed: 2, insertions: 3, deletions: 1 };
    assert_eq!(worktree_diff_stat(&wt, None, "main"), Some(stat));
    sh(&wt, &["checkout", "-q", "--detach"]);
    assert_eq!(worktree_diff_stat(&wt, None, "main"), None);
    assert_eq!(worktree_diff_stat(&repo, Some("work"), "nowhere"), None);
}

// ---- one commit ----

#[test]
fn a_copied_commit_is_merged_until_it_is_reverted() {
    let (_root, repo, wt) = repo();
    let tip = commit(&wt, "b.txt", "two\n");
    let status = || commit_status_from_repo(&repo, Some(&tip), "main");
    assert_eq!(status(), Ok(CommitStatus::Unmerged));
    commit(&repo, "c.txt", "three\n");
    sh(&repo, &["cherry-pick", &tip]);
    assert_eq!(status(), Ok(CommitStatus::Merged));
    // Edited afterwards is not undone.
    commit(&repo, "b.txt", "two\nmore\n");
    assert_eq!(status(), Ok(CommitStatus::Merged));
    sh(&repo, &["rm", "-q", "b.txt"]);
    sh(&repo, &["commit", "-qm", "taken back"]);
    assert_eq!(status(), Ok(CommitStatus::Reverted));
}

#[test]
fn a_commit_that_says_nothing_is_empty_and_a_lost_one_gone() {
    let (_root, repo, wt) = repo();
    commit(&wt, "b.txt", "two\n");
    sh(&wt, &["commit", "-q", "--allow-empty", "-m", "retrigger"]);
    assert_eq!(commit_status_from_repo(&repo, Some("work"), "main"), Ok(CommitStatus::Empty));
    commit(&repo, "c.txt", "three\n");
    sh(&wt, &["merge", "-q", "--no-edit", "main"]);
    assert_eq!(commit_status_from_repo(&repo, Some("work"), "main"), Ok(CommitStatus::Empty));
    assert_eq!(commit_status_from_repo(&repo, Some(&"a".repeat(40)), "main"), Ok(CommitStatus::Gone));
    assert_eq!(commit_status_from_repo(&repo, None, "main"), Ok(CommitStatus::Gone));
}

// ---- a git that fails ----

#[test]
fn a_git_that_fails_is_never_merged_nor_gone() {
    let (root, repo, wt) = repo();
    let tip = commit(&wt, "b.txt", "two\n");
    let plain = root.path().join("plain");
    fs::create_dir(&plain).expect("mkdir");
    for nowhere in [plain, root.path().join("missing")] {
        assert!(branch_status_from_repo(&nowhere, Some("work"), "main").is_err());
        assert!(commit_status_from_repo(&nowhere, Some(&tip), "main").is_err());
        assert!(branch_exists_in_repo(&nowhere, Some("work")).is_err());
        assert!(published_main_ref(&nowhere).is_err());
        assert!(resolve_main_ref(&nowhere).is_err());
        assert_eq!(commit_is_in(&nowhere, &tip, "main"), None);
        assert_eq!(own(&nowhere, "work"), None);
        assert_eq!(count_own_commits(&nowhere, "work", &OwnCommitsOptions::default()), None);
        assert_eq!(delivery_pointer(&nowhere, "work", &OwnCommitsOptions::default()), None);
        assert!(!branch_content_is_on_main(&nowhere, "work", "main"));
        assert!(!branch_content_was_on_main(&nowhere, "work", "main"));
    }
    // The repository answers, its main does not.
    assert!(branch_status_from_repo(&repo, Some("work"), "nowhere").is_err());
    assert!(commit_status_from_repo(&repo, Some(&tip), "nowhere").is_err());
    assert_eq!(commit_is_ancestor(&repo, &tip, "nowhere"), None);
    assert_eq!(count_commits_ahead(&repo, Some("work"), "nowhere"), None);
    assert!(change_undone_on(&repo, "main", "work", "nowhere").is_err());
}

// ---- which main ----

#[test]
fn the_published_main_wins_where_there_is_one() {
    let (_root, repo, _wt) = repo();
    assert_eq!(published_main_ref(&repo).as_deref(), Ok("main"));
    assert_eq!(resolve_main_ref(&repo), Ok("main"));
    sh(&repo, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert_eq!(published_main_ref(&repo).as_deref(), Ok("refs/remotes/origin/main"));
    assert_eq!(resolve_main_ref(&repo), Ok("origin/main"));
    sh(&repo, &["config", "topics.publishMain", "no"]);
    assert_eq!(published_main_ref(&repo).as_deref(), Ok("main"));
    sh(&repo, &["config", "topics.mainBranch", "trunk"]);
    assert_eq!(published_main_ref(&repo).as_deref(), Ok("trunk"));
}

// ---- HEAD of a checkout ----

#[test]
fn a_detached_head_is_judged_by_its_own_commits() {
    let (_root, repo, wt) = repo();
    sh(&wt, &["checkout", "-q", "--detach"]);
    let status = || head_status_of_checkout(&row(&wt, None, Mode::Detached), Some(&repo));
    assert_eq!(status(), BranchState::Merged);
    let tip = commit(&wt, "b.txt", "two\n");
    assert_eq!(status(), BranchState::Unmerged);
    sh(&repo, &["tag", "archive/other", &tip]);
    assert_eq!(status(), BranchState::Unmerged);
    sh(&repo, &["update-ref", "refs/topics/archive/card", &tip]);
    assert_eq!(status(), BranchState::Merged);
}

#[test]
fn a_head_only_on_the_local_main_is_not_published() {
    let (_root, repo, wt) = repo();
    sh(&repo, &["update-ref", "refs/remotes/origin/main", "main"]);
    let tip = commit(&repo, "c.txt", "three\n");
    sh(&wt, &["checkout", "-q", "--detach", &tip]);
    assert_eq!(head_status_of_checkout(&row(&wt, None, Mode::Detached), Some(&repo)), BranchState::Unmerged);
}

#[test]
fn a_reuse_row_follows_its_branch_only_while_head_is_on_it() {
    let (_root, repo, wt) = repo();
    commit(&wt, "b.txt", "two\n");
    commit(&repo, "c.txt", "three\n");
    squash_work(&repo);
    let reuse = row(&wt, Some("work"), Mode::Reuse);
    assert_eq!(head_status_of_checkout(&reuse, Some(&repo)), BranchState::Merged);
    assert!(!head_holds_commits_off_branch(&wt, Some("work"), &repo));
    sh(&wt, &["checkout", "-q", "--detach"]);
    commit(&wt, "d.txt", "the only copy\n");
    assert_eq!(head_status_of_checkout(&reuse, Some(&repo)), BranchState::Unmerged);
    assert!(head_holds_commits_off_branch(&wt, Some("work"), &repo));
}

#[test]
fn a_checkout_git_cannot_read_is_kept_and_a_missing_one_is_not() {
    let (root, repo, wt) = repo();
    let detached = |path: &Path| head_status_of_checkout(&row(path, None, Mode::Detached), Some(&repo));
    assert_eq!(detached(&root.path().join("missing")), BranchState::Merged);
    assert_eq!(head_status_of_checkout(&row(&wt, None, Mode::Detached), None), BranchState::Merged);
    let unborn = root.path().join("unborn");
    fs::create_dir(&unborn).expect("mkdir");
    assert_eq!(detached(&unborn), BranchState::Unmerged, "a folder that is no repository");
    sh(&unborn, &["init", "-q"]);
    assert_eq!(detached(&unborn), BranchState::Merged, "no commit yet");
    fs::remove_dir_all(repo.join(".git/worktrees/work")).expect("unregister");
    assert_eq!(detached(&wt), BranchState::Unmerged);
}

// ---- ignored files ----

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

#[test]
fn ignored_files_that_exist_nowhere_else_keep_the_folder() {
    let (root, repo, wt) = repo();
    commit(&wt, ".gitignore", ".env*\nbuild/\nnode_modules/\nnotes/\n");
    let own = || own_ignored_at(&wt, Some(&repo));
    write(&wt, "node_modules/x/index.js", "x");
    write(&wt, "build/app.js", "x");
    assert_eq!(own(), None);

    write(&wt, "build/.env", "A=1");
    assert_eq!(own().as_deref(), Some("file ignorato suo: build/.env"));
    write(&repo, "build/.env", "A=1");
    assert_eq!(own(), None, "a byte copy of the one in main");

    write(&wt, "notes/plan.md", "mine");
    assert_eq!(find_own_ignored_file(&wt, Some(&repo)), OwnIgnored::Found(Some("notes".into())));
    write(&repo, "notes/plan.md", "main");
    assert_eq!(own().as_deref(), Some("file ignorato suo: notes"), "same size, other bytes");
    write(&repo, "notes/plan.md", "mine");
    assert_eq!(own(), None);

    write(&wt, ".env.local", "B=2");
    assert_eq!(own().as_deref(), Some("file ignorato suo: .env.local"));
    fs::remove_file(wt.join(".env.local")).expect("remove");
    assert_eq!(own_ignored_at(&wt, None).as_deref(), Some("file ignorato suo: notes"), "no main to compare with");

    let plain = root.path().join("plain");
    fs::create_dir(&plain).expect("mkdir");
    assert_eq!(find_own_ignored_file(&plain, Some(&repo)), OwnIgnored::Unreadable);
    assert!(own_ignored_at(&plain, Some(&repo)).is_some());
}
