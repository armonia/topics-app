//! What the git module must never do to somebody's work, on repositories made
//! here: snapshots that touch nothing, a restore that takes back only what the
//! turn wrote, a live checkout nobody moves.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tempfile::TempDir;
use topics_server_worktrees::api::*;
use topics_server_worktrees::ports::{GitPorts, OnFsEvent, WatchHandle};
use CheckpointKind::{After, Before, Manual};

const SESSION: &str = "topic-42/session";

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(args).current_dir(dir).output().expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

fn read(dir: &Path, file: &str) -> String {
    fs::read_to_string(dir.join(file)).expect("read")
}

/// A repository on `main` with `f.txt` and `g.txt` committed.
fn repo() -> (TempDir, PathBuf) {
    let root = TempDir::new().expect("temp dir");
    let repo = root.path().join("live");
    fs::create_dir(&repo).expect("mkdir");
    sh(&repo, &["init", "-q", "-b", "main"]);
    for (key, value) in [("user.name", "t"), ("user.email", "t@localhost"), ("core.autocrlf", "false"), ("core.hooksPath", "none")] {
        sh(&repo, &["config", key, value]);
    }
    write(&repo, "f.txt", "one\n");
    write(&repo, "g.txt", "one\n");
    sh(&repo, &["add", "-A"]);
    sh(&repo, &["commit", "-qm", "first"]);
    (root, repo)
}

fn capture(repo: &Path, session: &str, kind: CheckpointKind) -> TurnCheckpoint {
    capture_turn_checkpoint(repo, session, "turn", kind, KEEP_PER_SESSION).expect("captured").expect("something to record")
}

fn plan(repo: &Path, target: &TurnCheckpoint) -> RestorePlan {
    build_restore_plan(repo, SESSION, &target.commit, false).expect("a plan")
}

fn codes(plan: &RestorePlan) -> Vec<RestoreBlockerCode> {
    plan.blockers.iter().map(|blocker| blocker.code).collect()
}

// ---- checkpoints ----

#[test]
fn a_snapshot_leaves_the_index_head_branches_and_files_alone() {
    let (_root, repo) = repo();
    write(&repo, "staged.txt", "staged\n");
    sh(&repo, &["add", "staged.txt"]);
    write(&repo, "f.txt", "edited\n");
    write(&repo, "new.txt", "new\n");
    let seen = |repo: &Path| {
        [&["status", "--porcelain"][..], &["rev-parse", "HEAD"], &["log", "--oneline"], &["branch", "--list"], &["ls-files", "-s"]]
            .map(|args| sh(repo, args))
    };
    let before = seen(&repo);
    let saved = capture(&repo, SESSION, Before);
    assert_eq!(seen(&repo), before);
    assert_eq!(read(&repo, "f.txt"), "edited\n");
    assert!(saved.reference.starts_with(CHECKPOINT_REF_ROOT));
    // Staged, edited and new files are all in it.
    for (file, text) in [("staged.txt", "staged"), ("f.txt", "edited"), ("new.txt", "new")] {
        assert_eq!(sh(&repo, &["show", &format!("{}:{file}", saved.commit)]), text);
    }
}

#[test]
fn ignored_files_stay_out_of_a_snapshot() {
    let (_root, repo) = repo();
    write(&repo, ".gitignore", ".env\n");
    write(&repo, ".env", "secret\n");
    let saved = capture(&repo, SESSION, Before);
    let names = sh(&repo, &["ls-tree", "-r", "--name-only", &saved.commit]);
    assert_eq!(names.lines().collect::<Vec<_>>(), [".gitignore", "f.txt", "g.txt"]);
}

#[test]
fn the_same_bytes_are_saved_once_but_the_end_of_a_turn_always_is() {
    let (_root, repo) = repo();
    capture(&repo, SESSION, Before);
    assert_eq!(capture_turn_checkpoint(&repo, SESSION, "again", Before, 50), Ok(None));
    capture(&repo, SESSION, After);
    // After a mark a restore point must exist, whatever the bytes.
    capture(&repo, SESSION, Before);
    capture(&repo, SESSION, After);
    let kinds: Vec<_> = list_turn_checkpoints(&repo, SESSION).iter().map(|c| c.kind).collect();
    assert_eq!(kinds, [After, Before, After, Before]);
    assert_eq!(list_restore_points(&repo, SESSION).len(), 2);
}

#[test]
fn pruning_counts_restore_points_and_never_touches_another_session() {
    let (_root, repo) = repo();
    capture(&repo, "other", Before);
    for round in 0..4 {
        capture_turn_checkpoint(&repo, SESSION, &format!("turn {round}"), Before, 2).expect("before");
        write(&repo, "f.txt", &format!("round {round}\n"));
        capture_turn_checkpoint(&repo, SESSION, &format!("turn {round}"), After, 2).expect("after");
    }
    let labels: Vec<_> = list_restore_points(&repo, SESSION).into_iter().map(|c| c.label).collect();
    assert_eq!(labels, ["turn 3", "turn 2"]);
    assert_eq!(list_turn_checkpoints(&repo, SESSION).len(), 4, "the marks stay with their turns");
    // No restore point to count from: nothing goes.
    capture(&repo, "marks", After);
    assert_eq!(prune_turn_checkpoints(&repo, "marks", 1), 0);
    assert_eq!(drop_turn_checkpoints(&repo, SESSION), 4);
    assert_eq!(list_turn_checkpoints(&repo, "other").len(), 1);
}

#[test]
fn a_folder_that_lost_its_git_is_not_snapshotted_from_the_repository_above() {
    let (_root, repo) = repo();
    let orphan = repo.join("worktrees/gone");
    write(&orphan, "x.txt", "x\n");
    let refused = capture_turn_checkpoint(&orphan, SESSION, "turn", Before, 50);
    assert_eq!(refused, Err("refusing to snapshot: no repo of its own here".into()));
    assert!(list_turn_checkpoints(&repo, SESSION).is_empty());
}

#[test]
fn no_repository_and_no_folder_are_not_errors() {
    let root = TempDir::new().expect("temp dir");
    assert_eq!(capture_turn_checkpoint(root.path(), SESSION, "turn", Before, 50), Ok(None));
    let gone = checkpoint_git(&root.path().join("gone"), &["status"], Vec::new(), CHECKPOINT_GIT_TIMEOUT);
    assert_eq!(gone.code, 127);
    assert!(gone.stderr.contains("working directory does not exist"));
}

#[test]
fn a_git_that_hangs_is_killed_and_says_so() {
    let (_root, repo) = repo();
    // An alias that sleeps stands in for a git waiting on `index.lock`.
    let started = Instant::now();
    let out = checkpoint_git(&repo, &["-c", "alias.wait=!sleep 20", "wait"], Vec::new(), Duration::from_millis(300));
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    assert_eq!(out.code, 124);
    assert!(out.stderr.contains("timed out"));
}

// ---- restore ----

#[test]
fn a_restore_undoes_the_turn_and_only_the_turn() {
    let (_root, repo) = repo();
    write(&repo, "gone.txt", "to be deleted by the turn\n");
    write(&repo, "mine.txt", "the person, before\n");
    // As a pattern, the first name matches the second and not itself.
    write(&repo, "a[1].txt", "one\n");
    write(&repo, "a1.txt", "one\n");
    let before = capture(&repo, SESSION, Before);
    write(&repo, "f.txt", "by the turn\n");
    write(&repo, "made.txt", "by the turn\n");
    write(&repo, "a[1].txt", "by the turn\n");
    fs::remove_file(repo.join("gone.txt")).expect("rm");
    capture(&repo, SESSION, After);
    // The person goes on: a file the turn never touched, and a new one.
    write(&repo, "g.txt", "the person\n");
    write(&repo, "person.txt", "the person\n");
    write(&repo, "a1.txt", "the person\n");
    sh(&repo, &["add", "g.txt"]);
    let (head, staged) = (sh(&repo, &["rev-parse", "HEAD"]), sh(&repo, &["diff", "--cached"]));

    let plan = plan(&repo, &before);
    assert!(plan.safe, "{plan:?}");
    let outcome = apply_restore_plan(&repo, &plan).expect("restored");
    assert_eq!((outcome.restored, outcome.removed, outcome.branch.as_deref()), (3, 1, Some("main")));
    assert_eq!(read(&repo, "f.txt"), "one\n");
    assert_eq!((read(&repo, "a[1].txt"), read(&repo, "a1.txt")), ("one\n".into(), "the person\n".into()));
    assert_eq!(read(&repo, "gone.txt"), "to be deleted by the turn\n");
    assert!(!repo.join("made.txt").exists());
    assert_eq!(read(&repo, "g.txt"), "the person\n");
    assert_eq!(read(&repo, "person.txt"), "the person\n");
    assert_eq!(read(&repo, "mine.txt"), "the person, before\n");
    assert_eq!((sh(&repo, &["rev-parse", "HEAD"]), sh(&repo, &["diff", "--cached"])), (head, staged));
}

#[test]
fn a_file_changed_after_the_turn_is_skipped_and_named() {
    let (_root, repo) = repo();
    let before = capture(&repo, SESSION, Before);
    for file in ["f.txt", "made.txt", "g.txt"] {
        write(&repo, file, "by the turn\n");
    }
    capture(&repo, SESSION, After);
    write(&repo, "f.txt", "the person, later\n");
    write(&repo, "made.txt", "the person, later\n");
    let plan = plan(&repo, &before);
    let skipped: Vec<_> = plan.skipped.iter().map(|e| (e.path.as_str(), e.reason.as_deref())).collect();
    let why = Some("changed-after-checkpoint");
    assert_eq!(skipped, [("f.txt", why), ("made.txt", why)]);
    apply_restore_plan(&repo, &plan).expect("restored");
    assert_eq!(read(&repo, "f.txt"), "the person, later\n");
    assert_eq!(read(&repo, "made.txt"), "the person, later\n");
    assert_eq!(read(&repo, "g.txt"), "one\n");
}

#[test]
fn an_unsafe_plan_is_refused_whole() {
    let (_root, repo) = repo();
    let before = capture(&repo, SESSION, Before);
    write(&repo, "f.txt", "whose?\n");
    // The end of the turn was never recorded.
    let lost = plan(&repo, &before);
    assert_eq!(codes(&lost), [RestoreBlockerCode::NoTurnMark]);
    assert_eq!(apply_restore_plan(&repo, &lost), Err("restore refused: no-turn-mark".into()));
    // Still writing.
    let running = build_restore_plan(&repo, SESSION, &before.commit, true).expect("a plan");
    assert_eq!(codes(&running), [RestoreBlockerCode::TurnInProgress]);
    assert!(apply_restore_plan(&repo, &running).is_err());
    capture(&repo, SESSION, After);
    // Another session snapshotted this folder later.
    let tree = sh(&repo, &["write-tree"]);
    let later = Command::new("git")
        .args(["commit-tree", &tree, "-m", "topics-checkpoint: x"])
        .env("GIT_COMMITTER_DATE", "4000000000 +0000")
        .current_dir(&repo)
        .output()
        .expect("git runs");
    let later = String::from_utf8_lossy(&later.stdout).trim().to_owned();
    sh(&repo, &["update-ref", &format!("{CHECKPOINT_REF_ROOT}/other/0000000000"), &later]);
    let crossed = plan(&repo, &before);
    assert_eq!(codes(&crossed), [RestoreBlockerCode::OtherSessionActive]);
    assert!(apply_restore_plan(&repo, &crossed).is_err());
    assert_eq!(read(&repo, "f.txt"), "whose?\n", "a refusal writes nothing");
}

#[test]
fn a_checkpoint_of_another_session_is_not_a_target() {
    let (_root, repo) = repo();
    let theirs = capture(&repo, "other", Before);
    capture(&repo, SESSION, Before);
    assert_eq!(codes(&plan(&repo, &theirs)), [RestoreBlockerCode::NoCheckpoint]);
}

#[test]
fn a_plan_that_points_outside_the_project_deletes_nothing_there() {
    let (root, repo) = repo();
    write(root.path(), "outside.txt", "somebody else's\n");
    let absolute = root.path().join("outside.txt").to_string_lossy().into_owned();
    let entry = |path: &str| RestorePlanEntry { path: path.into(), state: RestorePathState::Added, reason: None };
    let mut plan = plan(&repo, &capture(&repo, SESSION, Manual));
    plan.entries = vec![entry("../outside.txt"), entry(&absolute)];
    assert_eq!(apply_restore_plan(&repo, &plan).expect("applied").removed, 0);
    assert!(root.path().join("outside.txt").exists());
}

// ---- the live checkout ----

/// The live checkout and a linked worktree of it.
fn live() -> (TempDir, String, String) {
    let (root, repo) = repo();
    let linked = root.path().join("linked");
    sh(&repo, &["worktree", "add", "-q", "-b", "card", &linked.to_string_lossy()]);
    // As git spells it, which is what `only_root` is compared with.
    let top = |dir: &Path| sh(dir, &["rev-parse", "--show-toplevel"]);
    let (live, linked) = (top(&repo), top(&linked));
    (root, live, linked)
}

fn hook(command: &str, cwd: &str) -> Option<String> {
    let request = serde_json::json!({ "tool_input": { "command": command }, "cwd": cwd }).to_string();
    live_checkout_guard_hook(&request, cwd, None).expect("readable")
}

#[test]
fn nothing_moves_the_branch_or_rewrites_the_tree_of_a_live_checkout() {
    let (_root, live, linked) = live();
    let refused = [
        "git checkout -b x", "git switch -c x", "git checkout card", "git checkout --detach", "echo hi; git checkout card",
        "x=$(git checkout card)", "git -c a.b=c checkout card", "git read-tree --empty 2>/dev/null; true", "git checkout-index -a -f",
        "git update-index --refresh", "git rm -r --cached .", "git stash", "git clean -fd", "git reset --hard",
        "git reset --soft HEAD~1", "git reset abc123", "git reset --mixed origin/main", "git checkout-index --prefix=./sub/ -a",
        "git checkout-index --prefix=$D/ -a", "GIT_INDEX_FILE=$(mktemp) git checkout-index -a -f",
        "cat <<EOF\nbody\nEOF\ngit checkout card",
    ];
    let other = Path::new(&live).with_file_name("another-checkout");
    std::fs::create_dir_all(&other).expect("folder");
    let other = other.to_string_lossy();
    for command in refused {
        assert!(hook(command, &live).is_some_and(|why| why.contains("live checkout")), "let through: {command}");
        assert!(live_checkout_refusal(command, &live, &live).is_some(), "let through: {command}");
        assert_eq!(hook(command, &linked), None, "a linked worktree is the agent's own: {command}");
        // A destination nothing can read is doubted whatever the production checkout is.
        if !command.contains("=$D") {
            assert_eq!(live_checkout_refusal(command, &live, &other), None, "not the production one: {command}");
        }
    }
    for command in [format!("git -C {live} checkout -b x"), format!("cd {live} && git checkout -B x"), format!("cd '{live}'; git stash")] {
        assert!(hook(&command, &linked).is_some(), "let through: {command}");
    }
}

#[cfg(unix)]
#[test]
fn a_live_checkout_reached_through_a_link_is_still_live() {
    let (root, live, _linked) = live();
    let link = Path::new(&live).with_file_name("link-to-live");
    std::os::unix::fs::symlink(&live, &link).expect("symlink");
    let link = link.to_string_lossy().into_owned();
    for (cwd, only) in [(&link, &link), (&live, &link), (&link, &live)] {
        assert!(live_checkout_refusal("git checkout -b x", cwd, only).is_some(), "let through: {cwd} {only}");
    }
    let into = format!("git checkout-index -a --prefix={link}/out/");
    assert!(live_checkout_refusal(&into, &live, &live).is_some(), "let through: {into}");
    drop(root);
}

#[test]
fn reads_repairs_and_scratch_indexes_stay_allowed_in_a_live_checkout() {
    let (_root, live, _linked) = live();
    // Git Bash keeps `/elsewhere` under its own install folder, which the guard cannot place: on
    // Windows it refuses it, in doubt, so the folder outside is written with its drive.
    let outside = if cfg!(windows) { "git checkout-index --prefix=C:/elsewhere/out/ -a" } else { "git checkout-index --prefix=/elsewhere/out/ -a" };
    if cfg!(windows) {
        assert!(live_checkout_refusal("git checkout-index --prefix=/elsewhere/out/ -a", &live, &live).is_some());
    }
    let allowed = [
        "git status && git log", "git reset", "git reset -q HEAD -- a b", "git stash list",
        "git clean -nd", "git merge-tree --write-tree HEAD HEAD",
        "GIT_INDEX_FILE=$(mktemp) git read-tree HEAD", "export GIT_INDEX_FILE=/tmp/i && git read-tree --empty",
        outside, "cat <<'EOF' > notes\ngit checkout card\nEOF", "cat <<-EOF\n\tgit stash\n\tEOF",
    ];
    for command in allowed {
        assert_eq!(hook(command, &live), None, "{command}");
        assert_eq!(live_checkout_refusal(command, &live, &live), None, "{command}");
    }
    assert_eq!(hook("git checkout card", "/no/such/folder"), None);
    assert!(live_checkout_guard_hook("not json", &live, None).is_err());
}

/// What a main working tree may do and the production one may not.
#[test]
fn the_production_checkout_takes_no_commit_merge_or_restore() {
    let (_root, live, linked) = live();
    let commands = [
        "git checkout -- f.txt", "git checkout .", "git restore .", "git commit -qm x", "git merge --ff-only HEAD",
        "git pull --ff-only", "git update-ref refs/heads/main HEAD",
    ];
    // The one a worktree shares with the live checkout: its branch.
    let shared = "git update-ref refs/heads/main HEAD";
    for command in commands {
        assert_eq!(hook(command, &live), None, "another main working tree: {command}");
        assert!(live_checkout_refusal(command, &live, &live).is_some(), "let through: {command}");
        assert_eq!(live_checkout_refusal(command, &linked, &live).is_some(), command == shared, "a linked worktree: {command}");
    }
}

#[cfg(unix)]
#[test]
fn every_spelling_of_git_on_the_production_checkout_is_refused() {
    let (_root, live, linked) = live();
    let beside = format!("../{}", Path::new(&live).file_name().expect("name").to_string_lossy());
    assert!(live_checkout_refusal("/usr/bin/git checkout -b x", &live, &live).is_some());
    let commands = [
        format!("git --git-dir={live}/.git --work-tree={live} checkout -b x"),
        format!("(cd {beside}; git checkout card)"),
        format!("pushd {live} && git checkout card"),
        "git -C $L checkout card".to_string(),
        format!("bash -c 'cd {live} && git checkout card'"),
    ];
    for command in &commands {
        assert!(live_checkout_refusal(command, &linked, &live).is_some(), "let through: {command}");
    }
}

#[cfg(unix)]
#[test]
fn file_tools_write_nothing_in_the_production_checkout() {
    let (root, live, linked) = live();
    let link = Path::new(&live).with_file_name("link-to-live");
    std::os::unix::fs::symlink(&live, &link).expect("symlink");
    let within = format!("{live}/trees/card");
    sh(Path::new(&live), &["worktree", "add", "-q", "-b", "within", &within]);
    let status = |tool: &str, path: &str, cwd: &str| {
        let key = if tool == "NotebookEdit" { "notebook_path" } else { "file_path" };
        let request = serde_json::json!({ "tool_name": tool, "tool_input": { key: path }, "cwd": cwd }).to_string();
        live_checkout_guard_hook(&request, cwd, Some(&live)).expect("readable")
    };
    for tool in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
        for (path, cwd) in [(format!("{live}/a.ts"), &linked), ("a.ts".into(), &live), (format!("{}/a.ts", link.display()), &linked)] {
            assert!(status(tool, &path, cwd).is_some(), "let through: {tool} {path}");
        }
        for (path, cwd) in [(format!("{linked}/a.ts"), &linked), ("a.ts".into(), &within), (format!("{within}/a.ts"), &live)] {
            assert_eq!(status(tool, &path, cwd), None, "{tool} {path}");
        }
    }
    drop(root);
}

#[test]
fn the_production_checkout_is_the_configured_one_or_the_one_of_the_source() {
    let (_root, live, _linked) = live();
    let source = Path::new(&live).join("server");
    fs::create_dir(&source).expect("mkdir");
    assert_eq!(production_checkout_root(Some("/configured"), &source).as_deref(), Some("/configured"));
    assert_eq!(production_checkout_root(Some(""), &source), Some(live));
}

// ---- the watcher ----

#[derive(Default)]
struct Ports {
    events: Mutex<Vec<Value>>,
    watched: Mutex<Vec<(PathBuf, bool, OnFsEvent)>>,
}

struct Shared(Arc<Ports>);

impl GitPorts for Shared {
    fn watch(&self, dir: &Path, recursive: bool, on_event: OnFsEvent) -> Result<WatchHandle, String> {
        self.0.watched.lock().expect("lock").push((dir.to_owned(), recursive, on_event));
        Ok(Box::new(()))
    }
    fn broadcast(&self, event: Value) {
        self.0.events.lock().expect("lock").push(event);
    }
    fn log(&self, _message: &str) {}
}

#[test]
fn a_burst_of_git_events_is_one_push_about_the_worktree_that_changed() {
    let (_root, live, linked) = live();
    let ports = Arc::new(Ports::default());
    let cache = Arc::new(StatusCache::default());
    let watchers = GitWatchers::with_delay(Arc::new(Shared(ports.clone())), cache.clone(), Duration::from_millis(100));
    let linked = Path::new(&linked);
    watchers.watch(linked, Some("w-1"));
    watchers.watch(linked, Some("w-1"));
    {
        let watched = ports.watched.lock().expect("lock");
        assert!(watched[0].0.ends_with("worktrees/linked"), "the folder of the worktree, not of its parent: {:?}", watched[0].0);
        assert!(watched.len() <= 2, "watched once");
        write(Path::new(&live), "parent.txt", "x\n");
        write(linked, "own.txt", "x\n");
        let start = cache.generation(linked);
        for name in ["index", "index.lock", "HEAD", "FETCH_HEAD", "index"] {
            (watched[0].2)(Some(name));
        }
        assert_eq!(cache.generation(linked), start + 3, "only what the status reads");
    }
    let settled = |wanted: usize| {
        let deadline = Instant::now() + Duration::from_secs(20);
        while ports.events.lock().expect("lock").len() < wanted && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(400));
        ports.events.lock().expect("lock").len()
    };
    assert_eq!(settled(1), 1);
    let event = ports.events.lock().expect("lock")[0].clone();
    assert_eq!((event["type"].as_str(), event["worktreeId"].as_str()), (Some("git:status"), Some("w-1")));
    assert_eq!(event["status"]["branch"], "card");
    assert!(event["status"]["files"].to_string().contains("own.txt") && !event["status"]["files"].to_string().contains("parent.txt"));
    assert_eq!(cache.read(linked).as_ref(), Some(&event["status"]), "the push fills the cache of the route");
    // Nothing new to say, then something.
    watchers.refresh(linked, None);
    assert_eq!(ports.events.lock().expect("lock").len(), 1);
    write(linked, "own2.txt", "x\n");
    watchers.refresh(linked, None);
    assert_eq!(ports.events.lock().expect("lock").len(), 2);
    // Stopped in the middle of a burst: no push.
    (ports.watched.lock().expect("lock")[0].2)(Some("HEAD"));
    watchers.unwatch(linked);
    assert_eq!(settled(3), 2);
}

#[test]
fn a_cached_status_lives_five_seconds_or_five_minutes_when_everything_is_watched() {
    let cache = Arc::new(StatusCache::default());
    let (_root, repo) = repo();
    let watchers = GitWatchers::new(Arc::new(Shared(Arc::default())), cache.clone());
    let (status, now) = (serde_json::json!({ "branch": "main" }), Instant::now());
    let at = |seconds: u64| cache.read_at(&repo, now + Duration::from_secs(seconds)).is_some();
    cache.write_at(&repo, &status, now);
    assert!(at(4) && !at(5));
    watchers.watch(&repo, None);
    assert!(!at(5), "one watcher of two is not enough");
    cache.set_file_watcher(&repo, true);
    assert!(at(299) && !at(300));
    cache.invalidate(&repo);
    assert!(!at(0));
    let off = StatusCache::disabled();
    off.write_at(&repo, &status, now);
    assert_eq!(off.read_at(&repo, now), None);
}
