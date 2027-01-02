//! Every reason the cleanup has not to delete something, one by one, on
//! repositories and folders the test creates. Each case starts from a worktree
//! that WOULD go, and adds a single fact.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicI64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tempfile::TempDir;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{background, js, Db};
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};
use topics_server_worktrees::cleanup::*;
use topics_server_worktrees::lifecycle::{read_lock_off_disk, ListedWorktree};
use topics_server_worktrees::ports::*;

const DAY: i64 = 86_400_000;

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

fn write(path: PathBuf, text: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

fn commit(dir: &Path, file: &str) {
    write(dir.join(file), file);
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A repository on `main`, its worktree `work` at `root/app/work`, and a database.
struct Bench {
    dir: TempDir,
    repo: PathBuf,
    root: PathBuf,
    wt: PathBuf,
}

impl Bench {
    fn new() -> Bench {
        let dir = TempDir::new().expect("temp dir");
        let base = fs::canonicalize(dir.path()).expect("real");
        let base = PathBuf::from(text(&base).trim_start_matches(r"\\?\"));
        let (repo, root) = (base.join("repo"), base.join("worktrees"));
        fs::create_dir(&repo).expect("mkdir");
        sh(&repo, &["init", "-q"]);
        sh(&repo, &["config", "user.name", "t"]);
        sh(&repo, &["config", "user.email", "t@localhost"]);
        write(repo.join(".gitignore"), "node_modules\ndist\ndata\ntarget\n.env\n");
        commit(&repo, "a.txt");
        let wt = root.join("app").join("work");
        fs::create_dir_all(root.join("app")).expect("mkdir");
        sh(&repo, &["worktree", "add", "-q", "-b", "work", &text(&wt)]);
        let bench = Bench { dir, repo, root, wt };
        bench.sql(
            "CREATE TABLE worktrees (id TEXT, abs_path TEXT, mode TEXT, archived_checkout_ref TEXT);
             CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT);
             CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT);
             CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT, session_key TEXT);
             CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT);",
        );
        bench
    }

    fn database(&self) -> PathBuf {
        self.dir.path().join("topics.db")
    }

    fn db(&self) -> Db {
        Db::new(Some(self.database()), [])
    }

    fn sql(&self, sql: &str) {
        Connection::open(self.database()).expect("db").execute_batch(sql).expect("sql");
    }

    /// The path as git and the database write it.
    fn listed(&self) -> String {
        sh(&self.wt, &["rev-parse", "--show-toplevel"])
    }

    fn entries(&self) -> Vec<WorktreeEntry> {
        list_worktrees(&text(&self.repo))
    }
}

// ---- slimming ----

fn slim(bench: &Bench, siblings: bool) -> SlimResult {
    slim_worktree(&StandIn::default(), &bench.wt, &Skip::new(), &SlimOptions { sibling_proofs: siblings, cargo: None })
}

/// @covers WORKTREE-07
#[test]
fn slimming_takes_only_what_can_be_built_again() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x/index.js"), "x");
    write(b.wt.join("web/node_modules/y.js"), "y");
    write(b.wt.join("target/mine.txt"), "no CACHEDIR.TAG here");
    write(b.wt.join("data/only-copy.txt"), "ignored, and not an artifact");
    write(b.wt.join("dist/out.js"), "no package.json beside");
    write(b.wt.join("draft.txt"), "untracked");
    let before = sh(&b.wt, &["status", "--porcelain"]);
    let done = slim(&b, true);
    let mut gone: Vec<&str> = done.removed.iter().map(|r| r.rel_path.as_str()).collect();
    gone.sort_unstable();
    assert_eq!(gone, ["node_modules", "web/node_modules"]);
    for kept in ["target/mine.txt", "data/only-copy.txt", "dist/out.js", "draft.txt", "a.txt"] {
        assert!(b.wt.join(kept).exists(), "{kept}");
    }
    assert_eq!(sh(&b.wt, &["status", "--porcelain"]), before);
}

#[test]
fn slimming_leaves_an_artifact_git_does_not_ignore() {
    let b = Bench::new();
    write(b.wt.join("test-results/r.txt"), "not ignored");
    assert_eq!(slim(&b, false).refused, [Refused { rel_path: "test-results".into(), reason: SlimRefusal::NotIgnored }]);
    assert!(b.wt.join("test-results/r.txt").exists());
}

#[test]
fn slimming_leaves_an_artifact_with_tracked_files() {
    let b = Bench::new();
    write(b.wt.join("node_modules/patched.js"), "mine");
    sh(&b.wt, &["add", "-f", "node_modules/patched.js"]);
    assert_eq!(slim(&b, false).refused, [Refused { rel_path: "node_modules".into(), reason: SlimRefusal::Tracked }]);
    assert!(b.wt.join("node_modules/patched.js").exists());
}

#[test]
fn slimming_leaves_everything_when_git_does_not_answer() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x.js"), "x");
    fs::write(b.wt.join(".git"), "gitdir: /nowhere\n").expect("break");
    let done = slim(&b, false);
    assert!(done.removed.is_empty() && done.refused.len() == 1, "{done:?}");
    assert!(b.wt.join("node_modules/x.js").exists());
}

#[test]
fn slimming_leaves_a_dist_with_something_precious() {
    let b = Bench::new();
    write(b.wt.join("package.json"), "{}");
    write(b.wt.join("dist/deep/.env"), "SECRET=1");
    assert!(slim(&b, true).removed.is_empty());
    fs::remove_file(b.wt.join("dist/deep/.env")).expect("rm");
    assert_eq!(slim(&b, true).removed.len(), 1);
}

#[test]
fn slimming_obeys_the_skip_list() {
    let b = Bench::new();
    write(b.wt.join("node_modules/x.js"), "x");
    let done = slim_worktree(&StandIn::default(), &b.wt, &parse_slim_skip(Some(" node_modules, ")), &SlimOptions::default());
    assert_eq!(done, SlimResult::default());
}

#[cfg(unix)]
#[test]
fn slimming_and_purging_never_follow_a_link() {
    let b = Bench::new();
    write(b.repo.join("elsewhere/x.js"), "x");
    std::os::unix::fs::symlink(b.repo.join("elsewhere"), b.wt.join("node_modules")).expect("link");
    assert!(slim(&b, false).removed.is_empty());
    let held = b.root.join(".quarantine/2020-01-01-1577836800000/app");
    fs::create_dir_all(&held).expect("mkdir");
    std::os::unix::fs::symlink(b.repo.join("elsewhere"), held.join("ghost")).expect("link");
    assert_eq!(purge(&b.root, 1, js::now_ms()), 0);
    assert!(b.repo.join("elsewhere/x.js").exists());
}

// ---- quarantine ----

fn purge(root: &Path, days: i64, now: i64) -> usize {
    purge_quarantine(root, days, now, &|path| fs::remove_dir_all(path).is_ok(), &|_| false)
}

fn ghost(b: &Bench) -> PathBuf {
    let ghost = b.root.join("app").join("ghost");
    write(ghost.join("left.txt"), "x");
    assert!(mark_folder_owned(&b.root, &ghost, None, None, 0));
    ghost
}

#[test]
fn a_ghost_goes_to_quarantine_and_can_come_back() {
    let b = Bench::new();
    let folder = ghost(&b);
    let now = js::now_ms();
    let held = quarantine_ghost_folder(&b.root, &folder, now, true).expect("moved");
    assert!(!folder.exists() && held.join("left.txt").exists());
    assert_eq!(purge(&b.root, 7, now + 7 * DAY - 1), 0, "not before its days");
    assert_eq!(restore_quarantined(&b.root, &text(&held)), Some(text(&folder)));
    assert!(folder.join("left.txt").exists());
    let held = quarantine_folder(&b.root, &folder, now).expect("moved");
    write(folder.join("new.txt"), "somebody took the place");
    assert_eq!(restore_quarantined(&b.root, &text(&held)), None, "never over something");
    assert_eq!(purge(&b.root, 7, now + 7 * DAY), 1);
    assert!(!held.exists() && folder.join("new.txt").exists());
}

#[test]
fn each_doubt_alone_keeps_a_folder_out_of_quarantine() {
    let b = Bench::new();
    let folder = ghost(&b);
    let refused = |path: &Path| quarantine_ghost_folder(&b.root, path, 1_800_000_000_000, true).is_none();
    write(folder.join(".git"), "anything");
    assert!(refused(&folder), "it has a .git");
    fs::remove_file(folder.join(".git")).expect("rm");
    write(b.root.join("app/.git"), "anything");
    assert!(refused(&folder), "its parent is a checkout");
    fs::remove_file(b.root.join("app/.git")).expect("rm");
    forget_folder_owned(&b.root, &folder);
    assert!(refused(&folder), "no marker of Topics");
    assert!(mark_folder_owned(&b.root, &folder, None, None, 0));
    assert!(refused(&b.root.join("app")), "a project folder");
    assert!(refused(&b.root), "the root");
    assert!(refused(&b.repo), "outside the root");
    assert!(refused(&folder.join("left.txt")), "three levels down");
    assert!(quarantine_folder(&b.root, &b.repo, 0).is_none());
    assert!(folder.join("left.txt").exists());
    assert!(!refused(&folder), "with every doubt gone it moves");
}

// ---- the root pass ----

struct Live(Vec<String>);
impl LiveInside for Live {
    fn seen(&self, path: &str) -> Option<String> {
        self.0.iter().any(|p| Path::new(p) == Path::new(path)).then(|| "a live session is inside".into())
    }
    fn held_now(&self, path: &str) -> Option<String> {
        self.seen(path)
    }
    fn burst(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        Box::new(|path| self.seen(path))
    }
}

/// Somebody walks in between the scan and the move.
struct LateLive;
impl LiveInside for LateLive {
    fn seen(&self, _: &str) -> Option<String> {
        None
    }
    fn held_now(&self, _: &str) -> Option<String> {
        Some("processo nella cartella: sh".into())
    }
    fn burst(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        Box::new(|_| None)
    }
}

fn scripted(b: &Bench, more: Value) -> ScriptedHost {
    let mut host = json!({
        "settings": { "abandonDays": 7, "gcForeign": "merged", "maxPerProject": 20, "quarantineDays": 7 },
        "roots": { "root": text(&b.root), "extraRoots": [] },
        "projects": [{ "id": "p", "slug": "app", "path": text(&b.repo) }],
        "rows": [row(b, json!({}))],
        "trash": text(&b.dir.path().join("trash")),
        "foldersStay": true,
    });
    merge(&mut host, more);
    serde_json::from_value(host).expect("host")
}

fn merge(into: &mut Value, from: Value) {
    for (key, value) in from.as_object().expect("object") {
        into[key] = value.clone();
    }
}

fn row(b: &Bench, more: Value) -> Value {
    let mut row = json!({ "id": "w", "projectId": "p", "absPath": text(&b.wt), "branchName": "work", "mode": "branch", "status": "ready", "createdAtMs": 0 });
    merge(&mut row, more);
    row
}

fn root_pass(host: &ScriptedHost, live: &dyn LiveInside, now_ms: i64) -> RootPassResult {
    RootPass { host, live, quarantine_days: 7, abandon_days: 7.0, now_ms, saved_only: false, trash: host.trash() }.run().expect("pass").expect("a root")
}

/// @covers WORKTREE-STD-15
#[test]
fn the_root_pass_moves_an_old_ghost_and_nothing_else() {
    let b = Bench::new();
    let folder = ghost(&b);
    write(b.root.join("app/unknown/x.txt"), "no marker");
    write(b.root.join("other/.git/HEAD"), "a clone");
    write(b.root.join("other/src/x.rs"), "its source");
    let host = scripted(&b, json!({}));
    let later = js::now_ms() + 2 * DAY;
    assert_eq!(root_pass(&host, &Live(vec![]), js::now_ms()).ghosts_quarantined, 0, "younger than a day");
    assert_eq!(root_pass(&host, &Live(vec![text(&folder)]), later).ghosts_quarantined, 0, "a session inside");
    assert_eq!(root_pass(&host, &LateLive, later).ghosts_quarantined, 0, "a session that just came in");
    assert!(folder.exists());
    let done = root_pass(&host, &Live(vec![]), later);
    assert_eq!((done.ghosts_quarantined, done.registered, done.purged), (1, 0, 0));
    assert!(!folder.exists());
    for kept in ["app/unknown/x.txt", "other/src/x.rs", "app/work/a.txt"] {
        assert!(b.root.join(kept).exists(), "{kept}");
    }
}

#[test]
fn a_project_that_lives_in_the_root_is_never_descended_into() {
    let b = Bench::new();
    write(b.root.join("mine/src/x.rs"), "x");
    let projects: HashSet<String> = [text(&b.root.join("mine"))].into();
    let scan = scan_worktree_root(&b.root, js::now_ms(), &projects);
    assert_eq!(scan.checkouts, [text(&b.root.join("mine"))]);
    assert!(scan.entries.iter().all(|e| e.slug == "app"));
}

#[test]
fn a_checkout_made_by_hand_is_listed_and_not_registered() {
    let b = Bench::new();
    let host = scripted(&b, json!({ "rows": [] }));
    let later = js::now_ms() + 2 * DAY;
    assert_eq!(root_pass(&host, &Live(vec![]), later).registered, 0);
    assert!(mark_folder_owned(&b.root, &b.wt, None, None, 0));
    assert_eq!(root_pass(&host, &Live(vec![]), later).registered, 1);
    let acts = host.taken().join("\n");
    assert!(acts.contains(r#""branchName":"work""#) && acts.contains(r#""mode":"reuse""#), "{acts}");
}

#[test]
fn a_lock_of_somebody_else_is_seen_and_never_lifted() {
    let b = Bench::new();
    sh(&b.repo, &["worktree", "lock", "--reason", "mine, hands off", &text(&b.wt)]);
    let host = scripted(&b, json!({}));
    let done = root_pass(&host, &Live(vec![]), js::now_ms());
    assert_eq!(done.locked_by_others.len(), 1);
    fs::remove_dir_all(&b.wt).expect("rm");
    let done = root_pass(&host, &Live(vec![]), js::now_ms());
    assert_eq!((done.pruned, done.locked_by_others.len()), (0, 1));
    assert!(sh(&b.repo, &["worktree", "list"]).contains("work"));
}

#[test]
fn a_vanished_detached_checkout_keeps_its_commit_under_a_ref() {
    let b = Bench::new();
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    commit(&b.wt, "alone.txt");
    let head = sh(&b.wt, &["rev-parse", "HEAD"]);
    sh(&b.repo, &["worktree", "lock", "--reason", "claude-code:s1", &text(&b.wt)]);
    fs::remove_dir_all(&b.wt).expect("rm");
    let done = root_pass(&scripted(&b, json!({})), &Live(vec![]), js::now_ms());
    assert_eq!(done.pruned, 1);
    assert_eq!(sh(&b.repo, &["rev-parse", &format!("refs/topics/archive/lost-{head}")]), head);
}

// ---- the collector ----

fn stand_in(more: Value) -> StandIn {
    serde_json::from_value(more).expect("stand-in")
}

/// Runs one pass and answers its summary with what was asked of the server.
fn collect(b: &Bench, host: Value, ports: Value) -> (GcRunSummary, Vec<String>) {
    let host = Arc::new(scripted(b, host));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(ports)), b.db());
    let summary = runner.run_worktree_gc().expect("a pass");
    (summary, host.taken())
}

fn deletes(acts: &[String]) -> Vec<&String> {
    acts.iter().filter(|a| a.starts_with("delete")).collect()
}

fn done_task() -> Value {
    json!({ "tasks": { "w": { "taskId": "t", "status": "done" } } })
}

#[test]
fn a_closed_task_whose_work_is_on_main_is_collected() {
    let b = Bench::new();
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!(summary.sweep.reaped, 1);
    assert_eq!(deletes(&acts), ["delete w branch=true foreign=false"]);
}

#[test]
fn whoever_is_inside_keeps_the_worktree() {
    let path = |b: &Bench| text(&b.wt.join("src"));
    type Facts = fn(&Bench, String) -> Value;
    let cases: Vec<(&str, Facts)> = vec![
        ("a live session", |_, inside| json!({ "liveCwds": [inside] })),
        ("a script of Topics", |_, inside| json!({ "scripts": [inside] })),
        ("an outside tool", |b, _| json!({ "externalActive": [text(&b.wt)] })),
        ("a chat bound to the row", |b, _| {
            b.sql("INSERT INTO topics (id, worktree_id) VALUES ('0123456789', 'w')");
            json!({ "activeChats": ["topic:01234567"] })
        }),
        ("a running sub-agent", |b, inside| {
            b.sql(&format!("INSERT INTO subagents (cwd, state) VALUES ('{inside}', 'running')"));
            json!({})
        }),
        ("a sub-agent that can be resumed", |b, inside| {
            let ended = js::iso_time(js::now_ms() - DAY / 2);
            b.sql(&format!("INSERT INTO subagents (cwd, state, ended_at) VALUES ('{inside}', 'stopped', '{ended}')"));
            json!({})
        }),
        ("a turn in flight", |_, _| json!({ "inFlight": ["t"] })),
    ];
    for (name, facts) in cases {
        let b = Bench::new();
        let host = facts(&b, path(&b));
        let (summary, acts) = collect(&b, host, done_task());
        assert_eq!(summary.sweep.kept, 1, "{name}");
        assert!(deletes(&acts).is_empty(), "{name}: {acts:?}");
    }
}

#[test]
fn a_task_that_cannot_be_read_keeps_the_worktree() {
    let b = Bench::new();
    let (summary, acts) = collect(&b, json!({}), json!({ "taskError": "database is locked" }));
    assert_eq!((summary.sweep.errors, summary.sweep.reaped), (1, 0));
    assert!(deletes(&acts).is_empty(), "{acts:?}");
}

#[test]
fn a_foreign_lock_keeps_the_worktree() {
    let b = Bench::new();
    sh(&b.repo, &["worktree", "lock", "--reason", "mine", &text(&b.wt)]);
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!(summary.sweep.kept, 1);
    assert!(deletes(&acts).is_empty(), "{acts:?}");
}

/// @covers WORKTREE-10
#[test]
fn a_closed_task_with_commits_of_its_own_is_archived_and_keeps_its_branch() {
    let b = Bench::new();
    commit(&b.wt, "b.txt");
    let tip = sh(&b.wt, &["rev-parse", "HEAD"]);
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!((summary.sweep.archived, summary.sweep.freed), (1, 1));
    assert_eq!(deletes(&acts), ["delete w branch=false foreign=false"]);
    assert_eq!(sh(&b.repo, &["rev-parse", "refs/topics/archive/t"]), tip);
}

#[test]
fn an_archive_that_fails_keeps_the_worktree() {
    let b = Bench::new();
    commit(&b.wt, "b.txt");
    let mut ports = done_task();
    merge(&mut ports, json!({ "archiveFails": true }));
    let (summary, acts) = collect(&b, json!({}), ports);
    assert_eq!(summary.sweep.kept, 1);
    assert!(deletes(&acts).is_empty(), "{acts:?}");
}

/// The branch is on main, but the checkout moved off it with a commit nobody has.
#[test]
fn commits_off_the_branch_keep_the_worktree() {
    let b = Bench::new();
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    commit(&b.wt, "alone.txt");
    assert!(head_holds_commits_off_branch(&StandIn::default(), &b.wt, Some("work"), &b.repo));
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!(summary.sweep.reaped + summary.sweep.freed, 0);
    assert!(deletes(&acts).is_empty(), "{acts:?}");
}

#[test]
fn a_detached_checkout_is_judged_by_its_head() {
    let b = Bench::new();
    let status = |ports: &StandIn| head_status_of_checkout(ports, &b.wt, None, Mode::Detached, Some(&b.repo));
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    assert_eq!(status(&StandIn::default()), BranchState::Merged);
    commit(&b.wt, "alone.txt");
    assert_eq!(status(&StandIn::default()), BranchState::Unmerged);
    fs::write(b.wt.join(".git"), "gitdir: /nowhere\n").expect("break");
    assert_eq!(status(&StandIn::default()), BranchState::Unmerged, "git that does not answer is not 'merged'");
}

/// @covers WORKTREE-11
#[test]
fn uncommitted_work_is_put_on_the_branch_or_keeps_the_folder() {
    let b = Bench::new();
    write(b.wt.join("draft.txt"), "only copy");
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!(summary.sweep.kept, 1);
    assert!(deletes(&acts).is_empty(), "a task owns it: {acts:?}");
    let previewed = json!({ "previews": ["x"], "checkouts": { "x": { "id": "w", "absPath": text(&b.wt) } } });
    let (summary, acts) = collect(&b, previewed, json!({}));
    assert_eq!(summary.sweep.kept, 1);
    assert!(deletes(&acts).is_empty(), "a preview serves it: {acts:?}");
    let (summary, _) = collect(&b, json!({}), json!({}));
    assert_eq!((summary.sweep.residue_committed, summary.sweep.freed), (1, 1));
    assert_eq!(sh(&b.repo, &["show", "work:draft.txt"]), "only copy");
}

#[test]
fn a_removal_that_keeps_failing_is_left_alone() {
    let b = Bench::new();
    let host = Arc::new(scripted(&b, json!({ "deleteRefused": true })));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(done_task())), b.db());
    for _ in 0..5 {
        runner.run_worktree_gc();
    }
    assert_eq!(deletes(&host.taken()).len(), 3);
}

#[test]
fn a_task_that_cannot_be_parked_keeps_its_folder() {
    let b = Bench::new();
    let ports = json!({ "tasks": { "w": { "taskId": "t", "status": "in_progress" } } });
    let quiet = json!({ "idleDays": { "t": 30.0 } });
    let (summary, acts) = collect(&b, quiet.clone(), ports.clone());
    assert_eq!(summary.sweep.abandoned, 1);
    let order: Vec<usize> = ["release t park", "delete w branch=false"].iter().map(|s| acts.iter().position(|a| a.starts_with(s)).expect(s)).collect();
    assert!(order[0] < order[1], "the task is made safe first: {acts:?}");
    let mut failing = quiet;
    merge(&mut failing, json!({ "releaseError": "busy" }));
    let (summary, acts) = collect(&b, failing, ports);
    assert_eq!(summary.sweep.abandoned, 0);
    assert!(deletes(&acts).is_empty(), "{acts:?}");
}

#[test]
fn a_row_being_created_is_not_judged() {
    let b = Bench::new();
    for (name, status, more) in [
        ("just created", json!({ "status": "pending", "createdAtMs": js::now_ms() }), json!({})),
        ("materialising", json!({ "status": "pending" }), json!({ "materialising": ["w"] })),
        ("failed today", json!({ "status": "error", "createdAtMs": js::now_ms() }), json!({})),
        ("archived checkout", json!({ "archivedCheckoutRef": "refs/heads/work" }), json!({})),
    ] {
        let mut host = json!({ "rows": [row(&b, status)] });
        merge(&mut host, more);
        let (summary, acts) = collect(&b, host, done_task());
        assert_eq!(summary.sweep.total, 0, "{name}");
        assert!(deletes(&acts).is_empty(), "{name}: {acts:?}");
    }
}

#[test]
fn the_preview_does_nothing() {
    let b = Bench::new();
    ghost(&b);
    commit(&b.wt, "b.txt");
    write(b.wt.join("node_modules/x.js"), "x");
    let host = Arc::new(scripted(&b, json!({ "rows": [row(&b, json!({ "status": "pending" }))] })));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(done_task())), b.db());
    let plan = runner.plan_worktree_gc(false).expect("a plan");
    let of_row = plan.entries.iter().find(|e| e.entry.row_id.is_some()).and_then(|e| e.planned.as_ref()).expect("planned");
    assert_eq!(of_row.action, PlannedAction::ArchiveThenFree);
    let acts = host.taken();
    assert!(acts.iter().all(|a| a.starts_with("log ")), "{acts:?}");
    assert!(b.root.join("app/ghost").exists() && b.wt.join("node_modules/x.js").exists());
    assert!(Command::new("git").args(["rev-parse", "-q", "--verify", "refs/topics/archive/t"]).current_dir(&b.repo).output().is_ok_and(|o| !o.status.success()));
}

/// `work` and `other` hold a commit each that main lacks, `squashed` one that a
/// merged pull request put on main; every card is done.
fn three_branches(b: &Bench) -> (Value, Value) {
    let mut rows = vec![row(b, json!({}))];
    commit(&b.wt, "work.txt");
    for name in ["other", "squashed"] {
        let wt = b.root.join("app").join(name);
        sh(&b.repo, &["worktree", "add", "-q", "-b", name, &text(&wt)]);
        commit(&wt, &format!("{name}.txt"));
        rows.push(row(b, json!({ "id": name, "absPath": text(&wt), "branchName": name })));
    }
    sh(&b.repo, &["merge", "-q", "--squash", "squashed"]);
    sh(&b.repo, &["commit", "-q", "-m", "squashed (#1)"]);
    let pull = json!({ "number": 1, "mergeCommit": sh(&b.repo, &["rev-parse", "HEAD"]), "headRefOid": sh(&b.repo, &["rev-parse", "squashed"]), "intoDefault": true });
    let tasks: Value = ["w", "other", "squashed"].iter().map(|id| ((*id).to_owned(), json!({ "taskId": id, "status": "done" }))).collect::<serde_json::Map<_, _>>().into();
    (json!({ "rows": rows, "mergedPulls": { "squashed": [pull] } }), json!({ "tasks": tasks }))
}

fn planned(plan: &GcPlan) -> Vec<(String, Option<PlannedAction>)> {
    let mut all: Vec<_> = plan.entries.iter().map(|e| (e.entry.abs_path.clone(), e.planned.as_ref().map(|p| p.action))).collect();
    all.sort_by(|a, b| a.0.cmp(&b.0));
    all
}

/// @covers WORKTREE-25
#[test]
fn the_preview_asks_github_once_for_all_the_branches_of_a_repository() {
    let b = Bench::new();
    let (host, ports) = three_branches(&b);
    let host = Arc::new(scripted(&b, host));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(ports)), b.db());
    let plan = runner.plan_worktree_gc(false).expect("a plan");
    let lookups = host.lookups.lock().expect("lookups").clone();
    assert_eq!(lookups, [format!("3 branches of {}", text(&b.repo))]);
    // The answer is used: only the squashed branch is on main.
    let of = |id: &str| plan.entries.iter().find(|e| e.entry.row_id.as_deref() == Some(id)).and_then(|e| e.planned.as_ref()).map(|p| p.action);
    assert_eq!((of("w"), of("squashed")), (Some(PlannedAction::ArchiveThenFree), Some(PlannedAction::Reap)));
}

/// @covers WORKTREE-25
#[test]
fn a_slow_preview_lists_the_folders_at_once_and_ends_in_the_same_verdicts() {
    let b = Bench::new();
    let (mut host, ports) = three_branches(&b);
    // Rows with no folder: cheap, and the list is as long as a busy machine's.
    let rows = host["rows"].as_array_mut().expect("rows");
    rows.extend((0..257).map(|n| row(&b, json!({ "id": format!("gone-{n}"), "absPath": text(&b.root.join(format!("app/gone-{n}"))), "branchName": format!("gone-{n}") }))));
    host["lookupMs"] = json!(3000);
    let runner = Arc::new(GcRunner::new(Arc::new(scripted(&b, host)), Arc::new(stand_in(ports)), b.db()));
    let spawn = |work: Box<dyn FnOnce() + Send>| {
        std::thread::spawn(work);
    };
    let started = std::time::Instant::now();
    let first = runner.plan_within(false, None, Duration::from_millis(100), spawn).expect("a first answer");
    assert!(started.elapsed() < Duration::from_millis(2500), "{:?}", started.elapsed());
    let run = first.run.expect("still working");
    assert_eq!(first.plan.entries.len(), 260);
    assert!(!first.plan.unjudged.is_empty());

    let mut last = first;
    while last.run.is_some() {
        last = runner.plan_within(false, Some(run), Duration::from_millis(500), spawn).expect("the same preview");
    }
    assert!(last.plan.unjudged.is_empty());
    assert_eq!(planned(&last.plan), planned(&runner.plan_worktree_gc(false).expect("a plan")));
}

// ---- worktrees of other tools ----

#[test]
fn each_protection_alone_keeps_a_foreign_worktree() {
    let outside = |b: &Bench| json!({ "roots": { "root": text(&b.root.join("elsewhere")), "extraRoots": [] } });
    let removed = |b: &Bench, more: Value, ports: Value| {
        let mut host = outside(b);
        merge(&mut host, more);
        let (summary, acts) = collect(b, host, ports);
        (summary.foreign_removed, deletes(&acts).len())
    };
    let b = Bench::new();
    assert_eq!(removed(&b, json!({}), json!({})), (Some(1), 1), "merged, clean, old");
    assert_eq!(removed(&b, json!({ "rows": [row(&b, json!({ "createdAtMs": js::now_ms() }))] }), json!({})), (Some(0), 0), "younger than a day");
    assert_eq!(removed(&b, json!({ "rows": [row(&b, json!({ "createdAtMs": null }))] }), json!({})), (Some(0), 0), "unknown age");
    assert_eq!(removed(&b, json!({ "liveCwds": [text(&b.wt)] }), json!({})), (Some(0), 0), "a session inside");
    assert_eq!(removed(&b, json!({}), done_task()), (Some(0), 0), "a task holds it");
    assert_eq!(removed(&b, json!({}), json!({ "taskError": "locked" })), (Some(0), 0), "a task that cannot be read");
    assert_eq!(removed(&b, json!({}), json!({ "ownIgnored": { "file": ".env" } })), (Some(0), 0), "an ignored file of its own");
    assert_eq!(removed(&b, json!({}), json!({ "ownIgnored": "unreadable" })), (Some(0), 0), "ignored files unknown");
    let off = json!({ "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7 } });
    assert_eq!(removed(&b, off, json!({})), (None, 0), "switched off");
    write(b.wt.join("draft.txt"), "x");
    assert_eq!(removed(&b, json!({}), json!({})), (Some(0), 0), "uncommitted work");
    fs::remove_file(b.wt.join("draft.txt")).expect("rm");
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    commit(&b.wt, "alone.txt");
    assert_eq!(removed(&b, json!({}), json!({})), (Some(0), 0), "commits on a detached HEAD");
}

// ---- list only, holders, what only the folder has ----

fn listing_settings() -> Value {
    json!({ "settings": { "abandonDays": 7, "gcForeign": "merged", "maxPerProject": 0, "quarantineDays": 7, "listOnly": true } })
}

#[test]
fn a_list_only_pass_says_what_would_go_and_removes_nothing() {
    let b = Bench::new();
    let folder = ghost(&b);
    let host = Arc::new(scripted(&b, listing_settings()));
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(done_task())), b.db());
    let summary = runner.run_worktree_gc().expect("a pass");
    assert!(summary.list_only);
    assert_eq!((summary.sweep.reaped, summary.sweep.freed, runner.enforce_cap(None)), (0, 0, 0));
    assert!(summary.sweep.kept_reasons.iter().any(|(r, _)| r == "solo elenco: si toglierebbe"), "{summary:?}");
    let acts = host.taken();
    assert!(deletes(&acts).is_empty(), "{acts:?}");
    assert!(acts.iter().any(|a| a.contains("list only, would go")), "{acts:?}");
    assert!(folder.exists() && b.wt.exists());
}

#[test]
fn a_branch_left_behind_goes_only_when_its_pull_request_holds_it() {
    let b = Bench::new();
    b.sql("DROP TABLE tasks; CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT, prior_branch TEXT, base_branch TEXT, past_delivery_branches TEXT);");
    let main = sh(&b.repo, &["branch", "--show-current"]);
    for branch in ["topics/left", "topics/unmerged"] {
        sh(&b.repo, &["checkout", "-q", "-b", branch, &main]);
        commit(&b.repo, &branch.replace('/', "_"));
    }
    let head = sh(&b.repo, &["rev-parse", "topics/left"]);
    sh(&b.repo, &["checkout", "-q", &main]);
    sh(&b.repo, &["merge", "--squash", "-q", "topics/left"]);
    sh(&b.repo, &["commit", "-qm", "squash"]);
    let pull = json!({ "number": 7, "mergeCommit": sh(&b.repo, &["rev-parse", "HEAD"]), "headRefOid": head, "intoDefault": true });
    let there = |branch: &str| !sh(&b.repo, &["for-each-ref", &format!("refs/heads/{branch}")]).is_empty();
    for (mode, stays) in [("list", true), ("remove", false)] {
        let mut settings = json!({ "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7 });
        merge(&mut settings, json!({ "listOnly": mode == "list" }));
        let (summary, _) = collect(&b, json!({ "settings": settings, "mergedPulls": { "topics/left": [&pull] } }), json!({}));
        assert_eq!(summary.leftover_branches, Some(vec!["topics/left".to_string()]), "{mode}");
        assert_eq!((there("topics/left"), there("topics/unmerged")), (stays, true), "{mode}");
    }
}

/// Thousands of branches stay because they hold what their pull request did not: judging each
/// again at every restart was most of the processes of the cleanup.
/// @covers PERF-IDLE-READS-01
#[test]
fn a_branch_found_different_is_not_judged_again_after_a_restart() {
    found_different_once(false);
}

/// The mode an install starts with: no branch is removed there, and a restart costs the same.
/// @covers PERF-IDLE-READS-01
#[test]
fn nor_where_branches_always_stay() {
    found_different_once(true);
}

fn found_different_once(saved_only: bool) {
    let b = Bench::new();
    b.sql("DROP TABLE tasks; CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT, prior_branch TEXT, base_branch TEXT, past_delivery_branches TEXT);");
    let main = sh(&b.repo, &["branch", "--show-current"]);
    sh(&b.repo, &["checkout", "-q", "-b", "topics/more", &main]);
    commit(&b.repo, "merged.txt");
    let head = sh(&b.repo, &["rev-parse", "HEAD"]);
    sh(&b.repo, &["checkout", "-q", &main]);
    sh(&b.repo, &["merge", "--squash", "-q", "topics/more"]);
    sh(&b.repo, &["commit", "-qm", "squash"]);
    let pull = json!({ "number": 7, "mergeCommit": sh(&b.repo, &["rev-parse", "HEAD"]), "headRefOid": head, "intoDefault": true });
    sh(&b.repo, &["checkout", "-q", "topics/more"]);
    commit(&b.repo, "later.txt");
    sh(&b.repo, &["checkout", "-q", &main]);
    let settings = json!({ "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": saved_only });
    // Each pass is a runner of its own, as after a restart.
    let judged = || {
        let (_, acts) = collect(&b, json!({ "settings": settings, "reportDir": text(&b.root.join("reports")), "mergedPulls": { "topics/more": [&pull] } }), json!({}));
        acts.iter().filter(|a| a.contains("ramo topics/more tenuto")).count()
    };
    assert_eq!((judged(), judged()), (1, 0));
    // A new commit is a new question.
    sh(&b.repo, &["checkout", "-q", "topics/more"]);
    commit(&b.repo, "again.txt");
    sh(&b.repo, &["checkout", "-q", &main]);
    assert_eq!(judged(), 1);
}

#[test]
fn a_process_an_open_chat_or_an_unreadable_list_keeps_the_worktree() {
    let cases = [
        ("a process of the machine", "processo nella cartella: python3"),
        ("an open chat", "chat non archiviata sulla cartella"),
        ("processes nobody can read", "processi non leggibili (Windows): nel dubbio resta"),
    ];
    for (name, reason) in cases {
        let b = Bench::new();
        let host = match name {
            "a process of the machine" => json!({ "processes": [["python3", text(&b.wt.join("src"))]] }),
            "an open chat" => {
                b.sql(&format!("INSERT INTO topics (id, project_path, archived) VALUES ('c', '{}', 0)", b.listed()));
                json!({})
            }
            _ => json!({ "processesUnread": "Windows" }),
        };
        let (summary, acts) = collect(&b, host, done_task());
        assert!(deletes(&acts).is_empty(), "{name}: {acts:?}");
        assert_eq!(summary.sweep.kept_reasons, vec![(reason.to_owned(), 1)], "{name}");
    }
}

#[test]
fn another_branch_with_work_is_pinned_before_the_folder_goes() {
    let b = Bench::new();
    sh(&b.wt, &["checkout", "-q", "-b", "other"]);
    commit(&b.wt, "elsewhere.txt");
    let tip = sh(&b.wt, &["rev-parse", "HEAD"]);
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert_eq!((summary.sweep.archived, summary.sweep.freed), (1, 1), "{summary:?}");
    assert_eq!(deletes(&acts), ["delete w branch=false foreign=false"]);
    assert!(!sh(&b.repo, &["for-each-ref", "--points-at", &tip, "refs/topics/archive/custody"]).is_empty());
}

#[test]
fn commits_only_the_folder_reaches_are_put_under_one_ref_once() {
    let b = Bench::new();
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    commit(&b.wt, "alone.txt");
    let lost = sh(&b.wt, &["rev-parse", "HEAD"]);
    sh(&b.wt, &["checkout", "-q", "work"]);
    let refs = || sh(&b.repo, &["for-each-ref", "--format=%(refname)", "refs/topics/archive/salvage"]);
    assert_eq!(salvage_folder("w", &b.wt, &b.repo), None);
    let written = refs();
    assert!(written.starts_with("refs/topics/archive/salvage/w/"), "{written}");
    sh(&b.repo, &["merge-base", "--is-ancestor", &lost, &written]);
    assert_eq!(salvage_folder("w", &b.wt, &b.repo), None);
    assert_eq!(refs(), written, "asked twice it writes once");
}

#[test]
fn a_file_hidden_from_git_keeps_the_folder() {
    let b = Bench::new();
    sh(&b.wt, &["update-index", "--skip-worktree", "a.txt"]);
    write(b.wt.join("a.txt"), "local only");
    assert_eq!(hidden_file_reason(&b.wt).as_deref(), Some("file nascosto a git: a.txt"));
    let (summary, acts) = collect(&b, json!({}), done_task());
    assert!(deletes(&acts).is_empty(), "{acts:?}");
    assert_eq!(summary.sweep.kept_reasons, vec![("file nascosto a git: a.txt".to_owned(), 1)]);
}

#[test]
fn an_idle_round_that_only_lists_counts_and_keeps_the_folder() {
    let b = Bench::new();
    let report = sweep_after(&b, &Night::default(), 30, |o| o.list_only = &|| true);
    assert!(!report.apply && report.removed.count == 1 && b.wt.exists(), "{report:?}");
}

// ---- the cap ----

#[test]
fn the_cap_frees_the_oldest_and_never_who_is_at_work() {
    let b = Bench::new();
    let second = b.root.join("app/second");
    sh(&b.repo, &["worktree", "add", "-q", "-b", "second", &text(&second)]);
    let rows = json!([row(&b, json!({})), row(&b, json!({ "id": "w2", "absPath": text(&second), "branchName": "second", "createdAtMs": 5 }))]);
    let host = |more: Value| {
        let mut host = json!({ "rows": rows.clone(), "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 1, "quarantineDays": 7 } });
        merge(&mut host, more);
        Arc::new(scripted(&b, host))
    };
    let cap = |host: Arc<ScriptedHost>, ports: Value| {
        let freed = GcRunner::new(host.clone(), Arc::new(stand_in(ports)), b.db()).enforce_cap(Some("p"));
        (freed, deletes(&host.taken()).into_iter().cloned().collect::<Vec<_>>())
    };
    assert_eq!(cap(host(json!({})), json!({})), (1, vec!["delete w branch=true foreign=false".to_owned()]));
    let busy = host(json!({ "liveCwds": [text(&b.wt)] }));
    assert_eq!(cap(busy, json!({})), (1, vec!["delete w2 branch=true foreign=false".to_owned()]));
    let working = json!({ "tasks": { "w": { "taskId": "t", "status": "in_progress" }, "w2": { "taskId": "u", "status": "in_progress" } } });
    assert_eq!(cap(host(json!({})), working), (0, vec![]));
}

/// Worktrees beside `w`, each with its row.
fn more_rows(b: &Bench, names: &[&str]) -> Vec<Value> {
    let more = names.iter().map(|name| {
        let path = text(&b.root.join("app").join(name));
        sh(&b.repo, &["worktree", "add", "-q", "-b", name, &path]);
        row(b, json!({ "id": name, "absPath": path, "branchName": name }))
    });
    std::iter::once(row(b, json!({}))).chain(more).collect()
}

/// A lock put while the round let another go: the folder was free when the round began.
/// @covers PERF-ROUNDS-01
#[test]
fn a_folder_is_judged_by_what_is_true_after_the_others_had_their_turn() {
    let b = Bench::new();
    let mut host = scripted(&b, json!({ "rows": more_rows(&b, &["next"]) }));
    let (repo, next) = (b.repo.clone(), text(&b.root.join("app/next")));
    host.meanwhile.0 = Some(Box::new(move || {
        let (repo, next) = (repo.clone(), next.clone());
        std::thread::spawn(move || {
            let _turn = background::turn();
            sh(&repo, &["worktree", "lock", "--reason", "mine, hands off", &next]);
        });
        std::thread::sleep(std::time::Duration::from_millis(500));
    }));
    let host = Arc::new(host);
    let tasks = json!({ "tasks": { "w": { "taskId": "t", "status": "done" }, "next": { "taskId": "u", "status": "done" } } });
    let runner = GcRunner::new(host.clone(), Arc::new(stand_in(tasks)), b.db());
    let summary = background::in_turns(|| runner.run_worktree_gc()).expect("a pass");
    assert_eq!(deletes(&host.taken()), ["delete w branch=true foreign=false"]);
    assert_eq!(summary.sweep.kept_reasons, [("worktree bloccato da un altro (git worktree lock)".to_owned(), 1)]);
}

/// Over the cap for good: each folder is tried once, and not again at every birth and round for half an hour.
/// @covers PERF-ROUNDS-01, PERF-IDLE-READS-01
#[test]
fn the_cap_lets_others_go_between_two_folders_and_tries_each_once() {
    static LATER: AtomicI64 = AtomicI64::new(0);
    let b = Bench::new();
    let rows = more_rows(&b, &["two", "three", "four", "five", "six"]);
    rows.iter().for_each(|r| commit(Path::new(r["absPath"].as_str().expect("path")), "own.txt"));
    let host = Arc::new(scripted(&b, json!({ "rows": rows, "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 1, "quarantineDays": 7 } })));
    let tasks: serde_json::Map<String, Value> = ["w", "two", "three", "four", "five", "six"].map(|id| (id.to_owned(), json!({ "taskId": id, "status": "review" }))).into_iter().collect();
    let runner = GcRunner::with_clock(host.clone(), Arc::new(stand_in(json!({ "tasks": tasks }))), b.db(), || js::now_ms() + LATER.load(SeqCst));
    let tried = || host.taken().iter().filter(|a| a.contains("tenuti (di 1)")).count();
    let mut first = 0;
    std::thread::scope(|scope| {
        let round = scope.spawn(|| background::in_turns(|| runner.enforce_cap(Some("p"))));
        while { first += tried(); first == 0 && !round.is_finished() } {}
        let _turn = background::turn();
        first += tried();
    });
    assert!(first < 6 && first + tried() == 6, "{first} before the other went; each folder once");
    assert!(runner.enforce_cap(Some("p")) == 0 && runner.run_worktree_gc().is_some_and(|s| s.sweep.kept == 6));
    assert_eq!(tried(), 0, "kept a moment ago and asked again");
    assert_eq!((LATER.store(31 * 60_000, SeqCst), runner.enforce_cap(Some("p")), tried()), ((), 0, 6));
}

// ---- the idle sweep ----

/// Everything the sweep asks beside git; the defaults let a worktree go.
struct Night {
    card: ActiveCard,
    own_ignored: OwnIgnored,
    open: Option<Vec<String>>,
    allow: bool,
    lines: Mutex<Vec<String>>,
    measured: Mutex<Vec<String>>,
}

impl Default for Night {
    fn default() -> Self {
        Night { card: ActiveCard::Free, own_ignored: OwnIgnored::None, open: Some(vec![]), allow: true, lines: Mutex::default(), measured: Mutex::default() }
    }
}

impl IdleHost for Night {
    fn active_card(&self, _: &str, _: Option<&str>) -> ActiveCard {
        self.card.clone()
    }
    fn own_ignored(&self, _: &str, _: &str) -> OwnIgnored {
        self.own_ignored.clone()
    }
}

impl SweepHost for Night {
    fn open_paths(&self) -> Option<Vec<String>> {
        self.open.clone()
    }
    fn before_remove(&self, _: &WorktreeEntry) -> Result<bool, String> {
        Ok(self.allow)
    }
    fn log(&self, line: &str) {
        self.lines.lock().expect("lock").push(line.to_owned());
    }
    fn size(&self, path: &str) -> u64 {
        self.measured.lock().expect("lock").push(path.to_owned());
        1
    }
}

fn sweep_after(b: &Bench, host: &Night, days: i64, change: impl FnOnce(&mut SweepOptions)) -> SweepReport {
    let env = |_: &str| None;
    let mut options = SweepOptions {
        now_ms: js::now_ms() + days * DAY,
        policy: DEFAULT_IDLE_POLICY,
        apply: true,
        open_paths: Some(vec![]),
        unlock_topics_locks: false,
        list_only: &|| false,
        env: &env,
        switch_dir: Some(b.dir.path().to_path_buf()),
        gate: None,
    };
    change(&mut options);
    run_idle_sweep(&StandIn::default(), host, &b.entries(), &options)
}

/// Why the worktree stayed; it must still be there.
fn kept(b: &Bench, host: &Night, change: impl FnOnce(&mut SweepOptions)) -> String {
    let report = sweep_after(b, host, 30, change);
    assert_eq!(report.removed.count, 0);
    assert!(b.wt.join("a.txt").exists() || !b.wt.exists());
    let reasons = report.skipped.0.iter().chain(&report.removal_blocked.0).map(|(r, _)| r.as_str()).filter(|r| *r != "main-checkout");
    reasons.collect::<Vec<_>>().join(",")
}

/// @covers WORKTREE-19
#[test]
fn an_idle_worktree_goes_and_its_branch_stays() {
    let b = Bench::new();
    let report = sweep_after(&b, &Night::default(), 30, |_| {});
    assert_eq!(report.removed.count, 1, "{report:?}");
    assert!(!b.wt.exists());
    sh(&b.repo, &["rev-parse", "refs/heads/work"]);
}

#[test]
fn each_protection_alone_stops_the_idle_sweep() {
    let b = Bench::new();
    let calm = Night::default();
    let inside = || vec![format!("{}/src/x.rs", b.listed())];
    assert_eq!(kept(&b, &calm, |o| o.now_ms = js::now_ms()), "recently-active");
    assert_eq!(kept(&b, &calm, |o| o.now_ms = js::now_ms() + 3 * DAY), "", "only slimmed before seven days");
    assert_eq!(kept(&b, &calm, |o| o.open_paths = None), "process-probe-failed");
    assert_eq!(kept(&b, &calm, |o| o.open_paths = Some(inside())), "open-process");
    assert_eq!(kept(&b, &Night { open: None, ..Night::default() }, |_| {}), "process-probe-failed", "the second look fails");
    assert_eq!(kept(&b, &Night { open: Some(inside()), ..Night::default() }, |_| {}), "open-process", "opened meanwhile");
    assert_eq!(kept(&b, &Night { card: ActiveCard::Held("t".into()), ..Night::default() }, |_| {}), "active-card");
    assert_eq!(kept(&b, &Night { card: ActiveCard::Unknown, ..Night::default() }, |_| {}), "card-probe-failed");
    assert_eq!(kept(&b, &Night { own_ignored: OwnIgnored::File(".env".into()), ..Night::default() }, |_| {}), "own-ignored-file");
    assert_eq!(kept(&b, &Night { own_ignored: OwnIgnored::Unreadable, ..Night::default() }, |_| {}), "git-unreadable");
    assert_eq!(kept(&b, &Night { allow: false, ..Night::default() }, |_| {}), "", "the last word is no");
    write(b.wt.join("draft.txt"), "x");
    assert_eq!(kept(&b, &calm, |_| {}), "untracked-files");
    fs::remove_file(b.wt.join("draft.txt")).expect("rm");
    write(b.wt.join("a.txt"), "changed");
    assert_eq!(kept(&b, &calm, |_| {}), "uncommitted-changes");
    sh(&b.wt, &["checkout", "-q", "a.txt"]);
    sh(&b.repo, &["worktree", "lock", "--reason", "mine", &text(&b.wt)]);
    assert_eq!(kept(&b, &calm, |o| o.unlock_topics_locks = true), "locked");
    sh(&b.repo, &["worktree", "unlock", &text(&b.wt)]);
    let head = fs::read(b.repo.join(".git/worktrees/work/HEAD")).expect("head");
    fs::write(b.repo.join(".git/worktrees/work/HEAD"), "ref: refs/heads/nowhere\n").expect("break");
    assert_eq!(kept(&b, &calm, |_| {}), "git-unreadable", "an unknown HEAD is never on main");
    fs::write(b.repo.join(".git/worktrees/work/HEAD"), head).expect("mend");
    assert_eq!(sweep_after(&b, &calm, 30, |_| {}).removed.count, 1, "with every fact gone it goes");
}

/// Two hundred folders, most of them kept, at every round: measuring one reads every file in it.
/// @covers PERF-IDLE-READS-01
#[test]
fn only_a_folder_that_goes_is_measured() {
    let b = Bench::new();
    let (wt, trash) = (text(&b.wt), b.root.join("trash"));
    // For the whole test run: the options of a sweep take any lifetime.
    let gate: &CleanupGate = Box::leak(Box::new(CleanupGate::new(GateOptions {
        road: CleanupRoad::SessionEnd,
        mode: Box::new(|| GcMode::Saved),
        held: Box::new(|| None),
        db: None,
        trash: Some(Arc::new(move |path: &Path| fs::rename(path, &trash).map_err(|e| e.to_string()))),
        read_processes: Box::new(move || Ok(vec![ProcessCwd { command: "zsh".into(), cwd: wt.clone() }])),
        own_ignored: Box::new(|_, _| OwnIgnored::None),
        clock: js::now_ms,
        report_dir: None,
    })));
    let night = Night::default();
    let report = sweep_after(&b, &night, 30, |o| o.gate = Some(gate));
    assert_eq!((report.removed.count, report.unsaved.len()), (0, 1), "{report:?}");
    assert_eq!(*night.measured.lock().expect("lock"), Vec::<String>::new());
}

#[test]
fn commits_nobody_else_has_are_reported_and_not_even_slimmed() {
    let b = Bench::new();
    commit(&b.wt, "b.txt");
    write(b.wt.join("node_modules/x.js"), "x");
    let report = sweep_after(&b, &Night::default(), 30, |_| {});
    assert_eq!((report.flagged.len(), report.removed.count, report.slimmed.dirs), (1, 0, 0));
    assert!(b.wt.join("node_modules/x.js").exists());
    // A tip that a later push of the branch contains is safe but is not the same commit.
    let tip = sh(&b.wt, &["rev-parse", "HEAD"]);
    commit(&b.wt, "c.txt");
    sh(&b.repo, &["update-ref", "refs/remotes/origin/work", "work"]);
    sh(&b.wt, &["reset", "-q", "--hard", &tip]);
    assert_eq!(kept(&b, &Night::default(), |_| {}), "not-on-origin");
}

#[test]
fn a_dry_round_and_a_switched_off_round_touch_nothing() {
    let b = Bench::new();
    let dry = sweep_after(&b, &Night::default(), 30, |o| o.apply = false);
    assert!(dry.removed.count == 1 && b.wt.exists());
    write(b.dir.path().join("disabled"), "");
    let off = sweep_after(&b, &Night::default(), 30, |_| {});
    assert!(off.off.is_some() && off.removed.count == 0 && b.wt.exists());
    let env = |name: &str| (name == "TOPICS_WORKTREE_IDLE_SWEEP").then(|| " Off ".to_owned());
    assert!(idle_sweep_off_reason(&env, Path::new("/nowhere")).is_some());
}

#[test]
fn a_worktree_that_stays_gets_its_lock_back() {
    let b = Bench::new();
    sh(&b.repo, &["worktree", "lock", "--reason", "topics:work", &text(&b.wt)]);
    assert_eq!(kept(&b, &Night::default(), |_| {}), "locked", "not asked to look past it");
    let late = Night { open: Some(vec![b.listed()]), ..Night::default() };
    assert_eq!(kept(&b, &late, |o| o.unlock_topics_locks = true), "open-process");
    assert!(read_lock_off_disk(&b.wt).is_some_and(|l: ListedWorktree| l.lock_reason.as_deref() == Some("topics:work")));
    assert_eq!(sweep_after(&b, &Night::default(), 30, |o| o.unlock_topics_locks = true).removed.count, 1);
}

#[test]
fn the_card_of_a_worktree_is_found_by_row_and_by_branch() {
    let b = Bench::new();
    let path = b.listed();
    let ask = |ports: Value| active_card_over(&b.db(), &stand_in(ports), &path, Some("work"));
    b.sql(&format!("INSERT INTO worktrees VALUES ('w', '{path}', 'branch', NULL)"));
    assert_eq!(ask(json!({})), ActiveCard::Free);
    assert_eq!(ask(done_task()), ActiveCard::Free);
    assert_eq!(ask(json!({ "tasks": { "w": { "taskId": "t", "status": "backlog" } } })), ActiveCard::Held("t".into()));
    assert_eq!(ask(json!({ "taskError": "locked" })), ActiveCard::Unknown);
    b.sql("INSERT INTO tasks VALUES ('u', 'review', 0, NULL, 'work')");
    assert_eq!(ask(json!({})), ActiveCard::Held("u".into()));
    let nowhere = Db::new(None, []);
    assert_eq!(active_card_over(&nowhere, &StandIn::default(), &path, None), ActiveCard::Unknown);
}

// ---- finished sessions ----

#[derive(Default)]
struct Sessions {
    list_only: bool,
    active: Vec<String>,
    acts: Mutex<Vec<String>>,
}

impl SessionPorts for Sessions {
    fn list_only(&self) -> bool {
        self.list_only
    }
    fn chat_active(&self, key: &str) -> bool {
        self.active.iter().any(|k| k == key)
    }
    fn begin_removal(&self, id: &str, reference: &str) -> Result<(), String> {
        self.acts.lock().expect("lock").push(format!("begin {id} {reference}"));
        Ok(())
    }
    fn finish_removal(&self, id: &str, removed: bool) {
        self.acts.lock().expect("lock").push(format!("finish {id} {removed}"));
    }
    fn forget_row(&self, id: &str) {
        self.acts.lock().expect("lock").push(format!("forget {id}"));
    }
}

struct Session {
    b: Bench,
    ports: StandIn,
    host: Sessions,
    roots: Option<Vec<String>>,
    open: Option<Vec<String>>,
}

impl Session {
    fn new() -> Session {
        let b = Bench::new();
        b.sql(&format!("INSERT INTO worktrees VALUES ('w', '{}', 'branch', NULL)", b.listed()));
        Session { b, ports: StandIn::default(), host: Sessions::default(), roots: None, open: Some(vec![]) }
    }
    fn reap(&self) -> SessionReapOutcome {
        let reap = SessionReap {
            db: &self.b.db(),
            ports: &self.ports,
            host: &self.host,
            roots: self.roots.clone().unwrap_or_else(|| vec![text(&self.b.root)]),
            now_ms: None,
            env: &|_| None,
            switch_dir: Some(self.b.dir.path().to_path_buf()),
            open_paths: &|| self.open.clone(),
            stop_inside: &|_| {},
            gate: None,
        };
        reap.reap(&self.b.listed())
    }
    fn kept(&self, name: &str, reason: &str) {
        let got = self.reap();
        assert_eq!(got.reason.as_deref(), Some(reason), "{name}");
        assert!(self.b.wt.exists(), "{name}");
    }
}

#[test]
fn a_finished_session_gives_its_worktree_back() {
    let s = Session::new();
    assert!(s.reap().removed);
    assert!(!s.b.wt.exists());
    assert_eq!(*s.host.acts.lock().expect("lock"), ["forget w"]);
    sh(&s.b.repo, &["rev-parse", "refs/heads/work"]);
}

#[test]
fn an_archived_chat_leaves_the_ref_to_reopen_it() {
    let s = Session::new();
    s.b.sql("INSERT INTO topics VALUES ('c', 'w', NULL, 1, 'k'); INSERT INTO retirements VALUES ('topic', 'c', 'tab-close')");
    assert!(s.reap().removed);
    assert_eq!(*s.host.acts.lock().expect("lock"), ["begin w refs/heads/work", "finish w true"]);
}

#[test]
fn each_protection_alone_keeps_the_worktree_of_a_session() {
    let sql = |statement: &str| {
        let s = Session::new();
        s.b.sql(&statement.replace("{path}", &s.b.listed()));
        s
    };
    sql("DELETE FROM worktrees").kept("no row", "not-registered");
    sql("UPDATE worktrees SET mode = 'reuse'").kept("a branch of somebody else", "reuse-row");
    sql("UPDATE worktrees SET archived_checkout_ref = 'x'").kept("already archived", "archived-checkout");
    sql("INSERT INTO subagents VALUES ('{path}/src', 'running', NULL, 's')").kept("a running sub-agent", "live-subagent");
    let recent = js::iso_time(js::now_ms() - DAY / 2);
    sql(&format!("INSERT INTO subagents VALUES ('{{path}}', 'stopped', '{recent}', 's')")).kept("a sub-agent that can be resumed", "live-subagent");
    sql("INSERT INTO topics VALUES ('c', 'w', NULL, 0, 'k')").kept("an open chat", "bound-chat");
    sql("INSERT INTO topics VALUES ('c', 'w', NULL, 1, 'k')").kept("a chat no person archived", "bound-chat");
    sql("INSERT INTO topics VALUES ('c', NULL, '{path}', 0, 'k')").kept("a chat working in the folder", "live-chat");
    let mut s = sql("INSERT INTO topics VALUES ('c', 'w', NULL, 1, 'k'); INSERT INTO retirements VALUES ('topic', 'c', 'archive')");
    s.host.active = vec!["k".into()];
    s.kept("a chat still answering", "bound-chat");
    sql("DROP TABLE subagents").kept("owners unknown", "owner-probe-failed");
    sql("INSERT INTO topics VALUES ('c', NULL, NULL, 1, 'k'); INSERT INTO tasks VALUES ('t', 'todo', 0, 'c', 'work')").kept("a queued card names the branch", "active-card");
    sql("DROP TABLE worktrees").kept("no registry", "registry-unreadable");

    let mut s = Session::new();
    s.roots = Some(vec![text(&s.b.repo)]);
    s.kept("outside the roots", "outside-root");
    let mut s = Session::new();
    s.open = None;
    s.kept("processes unknown", "process-probe-failed");
    let mut s = Session::new();
    s.open = Some(vec![s.b.listed()]);
    s.kept("a process inside", "open-process");
    let mut s = Session::new();
    s.ports.own_ignored = Some(OwnIgnored::File(".env".into()));
    s.kept("a file of its own", "own-ignored-file");
    let s = Session::new();
    write(s.b.wt.join("draft.txt"), "x");
    s.kept("untracked work", "untracked-files");
    let s = Session::new();
    commit(&s.b.wt, "b.txt");
    s.kept("commits nobody has", "unpublished-commits");
    let s = Session::new();
    sh(&s.b.repo, &["worktree", "lock", "--reason", "mine", &text(&s.b.wt)]);
    s.kept("locked by somebody", "locked");
    let s = Session::new();
    write(s.b.dir.path().join("disabled"), "");
    s.kept("switched off", "off");
    let mut s = Session::new();
    s.host.list_only = true;
    s.kept("the cleanup only lists", "list-only");
}

#[test]
fn the_main_checkout_is_never_a_session_worktree() {
    let s = Session::new();
    let reap = SessionReap {
        db: &s.b.db(),
        ports: &s.ports,
        host: &s.host,
        roots: vec![text(s.b.repo.parent().expect("parent"))],
        now_ms: None,
        env: &|_| None,
        switch_dir: Some(s.b.dir.path().to_path_buf()),
        open_paths: &|| Some(vec![]),
        stop_inside: &|_| {},
        gate: None,
    };
    assert_eq!(reap.reap(&text(&s.b.repo)).reason.as_deref(), Some("main-checkout"));
    assert!(s.b.repo.join("a.txt").exists());
}

// ---- throwaway checkouts, the summary, one run at a time ----

/// @covers WORKTREE-STD-02
#[test]
fn the_scratch_sweep_takes_its_kinds_and_leaves_the_leased_ones() {
    let b = Bench::new();
    let land = scratch_dir(ScratchKind::Land, &b.root).join("one");
    let leased = scratch_dir(ScratchKind::NodeChecks, &b.root).join("two");
    write(land.join("x"), "x");
    write(leased.join("x"), "x");
    assert_eq!(sweep_scratch(&StandIn::default(), &b.root, &SWEPT_AT_BOOT), Ok(vec![land.clone()]));
    assert!(!land.exists() && leased.exists() && b.wt.exists());
}

#[test]
fn passes_asked_together_run_once() {
    let b = Bench::new();
    let host = Arc::new(scripted(&b, json!({ "deleteRefused": true })));
    let runner = Arc::new(GcRunner::new(host.clone(), Arc::new(stand_in(done_task())), b.db()));
    let barrier = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                barrier.wait();
                assert!(runner.run_worktree_gc().is_some());
            });
        }
    });
    assert!(deletes(&host.taken()).len() <= 2);
}

struct Measures(Mutex<usize>);
impl SummaryHost for Measures {
    fn plan(&self) -> Result<Option<PlanPayload>, String> {
        let mut n = self.0.lock().expect("lock");
        *n += 1;
        if *n > 1 { Err("no plan".into()) } else { Ok(Some(PlanPayload { entries: vec![], foreign_count: 2, scan_ms: 1, over_cap: vec![], pending: 0, run: None })) }
    }
    fn root(&self) -> String {
        "/r".into()
    }
    fn free_gb(&self, _: &str) -> Option<f64> {
        Some(1.26)
    }
    fn log(&self, _: &str) {}
}

#[test]
fn the_summary_survives_a_failed_measure() {
    let source = SummarySource::new(Box::new(Measures(Mutex::new(0))));
    let first = source.refresh().expect("measured");
    assert_eq!((first.foreign, first.root_free_gb), (2, Some(1.3)));
    assert_eq!(source.refresh(), Some(first));
    source.invalidate();
    assert_eq!(source.refresh(), None);
}
