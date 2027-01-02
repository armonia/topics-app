//! What the cleanup does by itself (WORKTREE-09): only a folder saved in full
//! goes, to the Trash, and no automatic removal forces git. Without Bun.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tempfile::TempDir;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;
use topics_server_worktrees::api::*;
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};
use topics_server_worktrees::lifecycle::driver::{open_store, Host};
use topics_server_worktrees::ports::KnownProject;

const HOUR: i64 = 3_600_000;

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

/// A repository with a remote and its published worktree `work`.
struct Bench {
    _dir: TempDir,
    base: PathBuf,
    repo: PathBuf,
    wt: PathBuf,
}

impl Bench {
    fn new() -> Bench {
        let dir = TempDir::new().expect("temp dir");
        let base = canonical_path(dir.path());
        let (repo, wt) = (base.join("repo"), base.join("worktrees/app/work"));
        fs::create_dir(&repo).expect("mkdir");
        sh(&repo, &["init", "-q"]);
        write(repo.join(".gitignore"), "out\n.env\n");
        commit(&repo, "a.txt");
        sh(&base, &["init", "-q", "--bare", "origin.git"]);
        sh(&repo, &["remote", "add", "origin", &text(&base.join("origin.git"))]);
        fs::create_dir_all(base.join("worktrees/app")).expect("mkdir");
        sh(&repo, &["worktree", "add", "-q", "-b", "work", &text(&wt)]);
        sh(&repo, &["push", "-q", "origin", "main", "work"]);
        let bench = Bench { _dir: dir, base, repo, wt };
        bench.sql(
            "CREATE TABLE worktrees (id TEXT, abs_path TEXT, branch_name TEXT, mode TEXT, archived_checkout_ref TEXT);
             CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT);
             CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT);
             CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, state TEXT);
             CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT, session_key TEXT);
             CREATE TABLE projects (path TEXT, publish_mode TEXT);",
        );
        bench
    }

    fn sql(&self, sql: &str) {
        Connection::open(self.base.join("topics.db")).expect("db").execute_batch(sql).expect("sql");
    }

    /// One pass of the collector in `saved`, the worktree of a closed card.
    fn pass(&self, settings: serde_json::Value, more: serde_json::Value) -> (GcRunSummary, Vec<String>) {
        let mut all = json!({ "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true });
        for (key, value) in settings.as_object().expect("object") {
            all[key] = value.clone();
        }
        let mut host = json!({
            "settings": all,
            "roots": { "root": text(&self.base.join("worktrees")), "extraRoots": [] },
            "projects": [{ "id": "p", "slug": "app", "path": text(&self.repo) }],
            "rows": [{ "id": "w", "projectId": "p", "absPath": text(&self.wt), "branchName": "work", "mode": "branch", "status": "ready", "createdAtMs": 0 }],
            "trash": text(&self.base.join("trash")),
            "reportDir": text(&self.base.join("reports")),
        });
        for (key, value) in more.as_object().expect("object") {
            host[key] = value.clone();
        }
        let host: Arc<ScriptedHost> = Arc::new(serde_json::from_value(host).expect("host"));
        let ports: StandIn = serde_json::from_value(json!({ "tasks": { "w": { "taskId": "t", "status": "done" } } })).expect("ports");
        let runner = GcRunner::new(host.clone(), Arc::new(ports), Db::new(Some(self.base.join("topics.db")), []));
        let summary = runner.run_worktree_gc().expect("pass");
        (summary, host.taken())
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.base.join("reports").join(name)).unwrap_or_default()
    }
}

#[test]
fn a_saved_folder_goes_to_the_trash_with_the_line_to_rebuild_it() {
    let b = Bench::new();
    let head = sh(&b.wt, &["rev-parse", "HEAD"]);
    b.pass(json!({}), json!({}));
    assert!(!b.wt.exists());
    assert_eq!(fs::read_to_string(b.base.join("trash/work/a.txt")).expect("in the Trash, whole"), "a.txt");
    assert_eq!(sh(&b.repo, &["rev-parse", "work"]), head, "the branch stays");
    assert!(b.read("removals.jsonl").contains(&head));
    assert!(b.read("cleanup-last-gc.json").contains("\"to\": \"trash\""));
}

/// The pictures of a card stay in its folder while it is open, and the folder is not kept
/// for them once it is closed: they go to the Trash with it.
///
/// @covers WORKTREE-07
#[test]
fn a_finished_folder_goes_to_the_trash_with_what_its_tests_showed() {
    let b = Bench::new();
    write(b.repo.join(".git/info/exclude"), "test-results\nplaywright-report\n");
    write(b.wt.join("test-results/card/proof.png"), "seen that day");
    write(b.wt.join("client/playwright-report/index.html"), "the report");
    assert!(file_only_in_folder(&b.wt, &b.repo).is_some(), "on no branch");
    b.pass(json!({}), json!({}));
    let trash = b.base.join("trash/work");
    assert!(!b.wt.exists(), "{}", b.read("cleanup-last-gc.json"));
    assert_eq!(fs::read_to_string(trash.join("test-results/card/proof.png")).expect("whole"), "seen that day");
    assert!(trash.join("client/playwright-report/index.html").exists());
}

/// The last look, right before the door, asks what the first answer asked: the pictures of a
/// test run go along, and any other file that is only there keeps the folder beside them.
///
/// @covers WORKTREE-07
#[test]
fn the_last_look_lets_the_pictures_go_and_no_other_file() {
    let b = Bench::new();
    write(b.repo.join(".git/info/exclude"), "test-results\n");
    write(b.wt.join("test-results/card/proof.png"), "seen that day");
    write(b.wt.join("out/take.mp4"), "the only copy");
    let trash = b.base.join("trash");
    let door = trash.clone();
    // No first answer on this road: what stops the folder here is the last look alone.
    let gate = CleanupGate::new(GateOptions {
        road: CleanupRoad::SessionEnd,
        mode: Box::new(|| GcMode::Saved),
        held: Box::new(|| None),
        db: None,
        trash: Some(Arc::new(move |path: &Path| fs::rename(path, &door).map_err(|e| e.to_string()))),
        given_back: Box::new(|_| None),
        read_processes: Box::new(|| Ok(Vec::new())),
        own_ignored: Box::new(|_, _| topics_server_worktrees::ports::OwnIgnored::None),
        clock: now_ms,
        report_dir: None,
    });
    let folder = CleanupFolder { path: text(&b.wt), repo: text(&b.repo), branch: Some("work".into()), id: None, closed_card: None };
    let why = gate.remove(&folder).expect("it stays");
    assert!(why.contains("out/"), "{why}");
    assert_eq!(fs::read_to_string(b.wt.join("out/take.mp4")).expect("where it was"), "the only copy");

    fs::remove_dir_all(b.wt.join("out")).expect("rm");
    assert_eq!(gate.remove(&folder), None);
    assert!(!b.wt.exists());
    assert_eq!(fs::read_to_string(trash.join("test-results/card/proof.png")).expect("whole"), "seen that day");
}

/// The round of Topics' own Trash `days` after `now`, with the rule that keeps an entry.
/// Topics has been on for the day before it, so the clock holds nothing.
fn trash_round(db: &Db, dir: &Path, now: i64, days: i64, free_gb: f64) -> usize {
    let clock = OwnTrashClock::default();
    let round = |at: i64| {
        let memo = SavedMemo::default();
        expire_own_trash(dir, &clock, at, 12.0, &|| Some(free_gb), &|entry| why_entry_stays(db, dir, entry, at, &memo))
    };
    let at = now + days * 24 * HOUR;
    for ago in (1..=48).rev() {
        assert_eq!(round(at - ago * HOUR / 2), 0, "held");
    }
    round(at)
}

/// The ends of a card put in Topics' own Trash folders whose commits are only in the
/// repository: seven days, a year or a full disk never delete one. Published, it goes.
///
/// @covers WORKTREE-09
#[test]
fn a_folder_whose_work_is_published_nowhere_is_never_deleted_for_good() {
    let b = Bench::new();
    commit(&b.wt, "only-here.txt");
    let (db, dir, now) = (Db::new(Some(b.base.join("topics.db")), []), b.base.join("home/removed-folders"), now_ms());
    move_to_own_trash(&b.wt, &dir, OwnTrashLabel::default(), now).expect("in the Trash");
    let entry = own_trash_entries(&dir).remove(0).1;
    let folder = dir.join(&entry.id).join("folder");
    let held = why_entry_stays(&db, &dir, &entry, now, &SavedMemo::default());
    assert_eq!(held.map(|held| held.by), Some(OwnTrashKeptBy::Work));
    for (days, free_gb) in [(8, 100.0), (2, 1.0), (365, 1.0)] {
        assert_eq!(trash_round(&db, &dir, now, days, free_gb), 0, "{days} days, {free_gb} GB free");
        assert_eq!(fs::read_to_string(folder.join("only-here.txt")).expect("whole"), "only-here.txt");
    }
    // A remote that does not answer is a doubt, and a doubt keeps.
    let (origin, away) = (b.base.join("origin.git"), b.base.join("away.git"));
    sh(&b.repo, &["push", "-q", "origin", &format!("{}:refs/heads/work", entry.head.as_deref().expect("head"))]);
    fs::rename(&origin, &away).expect("away");
    assert_eq!(trash_round(&db, &dir, now, 8, 100.0), 0, "the remote does not answer");
    fs::rename(&away, &origin).expect("back");
    assert_eq!(trash_round(&db, &dir, now, 8, 100.0), 1);
    assert!(!folder.exists());
}

/// A clone of its own carries its commits with it, and the card names none: no remote
/// can be asked. The same for a commit git no longer has.
///
/// @covers WORKTREE-09
#[test]
fn a_repository_whose_commit_cannot_be_asked_about_is_never_deleted_for_good() {
    let b = Bench::new();
    let clone = b.base.join("worktrees/app/clone");
    sh(&b.base, &["init", "-q", &text(&clone)]);
    commit(&clone, "only-here.txt");
    let (db, dir, now) = (Db::new(Some(b.base.join("topics.db")), []), b.base.join("home/removed-folders"), now_ms());
    move_to_own_trash(&clone, &dir, OwnTrashLabel::default(), now).expect("in the Trash");
    let folder = |entry: &OwnTrashEntry| dir.join(&entry.id).join("folder");
    let of_the_clone = own_trash_entries(&dir).remove(0).1;
    assert_eq!(trash_round(&db, &dir, now, 365, 1.0), 0);
    assert!(folder(&of_the_clone).join("only-here.txt").exists());

    // A published checkout, whose card then names a commit nobody has.
    move_to_own_trash(&b.wt, &dir, OwnTrashLabel::default(), now + 1).expect("in the Trash");
    let mut of_the_checkout = own_trash_entries(&dir).remove(1).1;
    of_the_checkout.head = Some("0".repeat(40));
    let card = serde_json::to_string(&of_the_checkout).expect("card");
    fs::write(dir.join(&of_the_checkout.id).join("entry.json"), card).expect("write");
    assert_eq!(trash_round(&db, &dir, now, 365, 1.0), 0);
    assert!(folder(&of_the_checkout).join("a.txt").exists());
}

/// A card reopened after its folder went in there still needs it: the entry stays while
/// the card is open, or while nobody can read the cards.
///
/// @covers WORKTREE-09
#[test]
fn the_folder_of_a_card_that_is_open_again_is_never_deleted_for_good() {
    let b = Bench::new();
    let (db, dir, now) = (Db::new(Some(b.base.join("topics.db")), []), b.base.join("home/removed-folders"), now_ms());
    let cards = [("open", "'review', 0"), ("done", "'done', 0"), ("archived", "'todo', 1"), ("gone", "")];
    for (at, (name, card)) in cards.into_iter().enumerate() {
        if !card.is_empty() {
            b.sql(&format!("INSERT INTO tasks (id, status, archived) VALUES ('{name}', {card})"));
        }
        let from = b.base.join("worktrees/app").join(name);
        write(from.join("f.txt"), name);
        move_to_own_trash(&from, &dir, OwnTrashLabel { task: Some(name.into()), ..Default::default() }, now + at as i64).expect("in the Trash");
    }
    let left = || own_trash_entries(&dir).into_iter().map(|(_, entry)| entry.name).collect::<Vec<_>>();
    assert_eq!(trash_round(&db, &dir, now, 365, 1.0), 3);
    assert_eq!(left(), ["open"]);
    let open = own_trash_entries(&dir).remove(0).1;
    let held = why_entry_stays(&db, &dir, &open, now, &SavedMemo::default());
    assert_eq!(held.map(|held| held.by), Some(OwnTrashKeptBy::Card));

    let nobody = Db::new(Some(b.base.join("repo/a.txt")), []);
    assert_eq!(trash_round(&nobody, &dir, now, 365, 1.0), 0, "the cards cannot be read");
    b.sql("UPDATE tasks SET status = 'done' WHERE id = 'open'");
    assert_eq!(trash_round(&db, &dir, now, 365, 1.0), 1);
    assert!(left().is_empty());
}

#[test]
fn what_is_not_saved_in_full_stays_whole_and_the_report_says_why() {
    type Change = fn(&Bench);
    let cases: [(&str, Change); 6] = [
        ("commit non pubblicati: 1", |b| commit(&b.wt, "local.txt")),
        ("file ignorato suo: out/", |b| write(b.wt.join("out/video.mp4"), "only here")),
        // Uncommitted work is stopped by the sweep's own probe, before the gate.
        ("modifiche non committate", |b| write(b.wt.join("draft.txt"), "x")),
        ("chat non archiviata", |b| b.sql(&format!("INSERT INTO topics VALUES ('c', NULL, '{}', 0, 'k')", text(&b.wt)))),
        // A chat that does not say whether it is archived counts as open.
        ("chat non archiviata", |b| b.sql(&format!("INSERT INTO topics VALUES ('c', NULL, '{}', NULL, 'k')", text(&b.wt)))),
        // Committed and pushed, a clone inside is a pointer: its own commits are in no status.
        ("sottomodulo nella cartella", |b| {
            sh(&b.wt, &["init", "-q", "tool"]);
            commit(&b.wt.join("tool"), "only-here.txt");
            sh(&b.wt, &["add", "tool"]);
            sh(&b.wt, &["commit", "-qm", "tool"]);
            sh(&b.repo, &["push", "-q", "origin", "work"]);
        }),
    ];
    for (reason, change) in cases {
        let b = Bench::new();
        change(&b);
        b.pass(json!({}), json!({}));
        assert!(b.wt.join("a.txt").exists(), "{reason}");
        assert!(!b.base.join("trash").exists(), "{reason}");
        assert!(b.read("cleanup-last-gc.json").contains(reason), "{reason}: {}", b.read("cleanup-last-gc.json"));
        assert_eq!(b.read("removals.jsonl"), "", "{reason}");
    }
}

/// Git exits 0 and names on stderr the folder it could not open: clean is not proven.
#[cfg(unix)]
#[test]
fn a_folder_git_cannot_open_keeps_the_checkout_and_is_named() {
    use std::os::unix::fs::PermissionsExt;
    let b = Bench::new();
    let closed = b.wt.join("closed");
    write(closed.join("draft.txt"), "not saved");
    fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).expect("chmod");
    if fs::read_dir(&closed).is_ok() {
        return; // root reads anything
    }
    let only = file_only_in_folder(&b.wt, &b.repo);
    b.pass(json!({}), json!({}));
    let report = b.read("cleanup-last-gc.json");
    fs::set_permissions(&closed, fs::Permissions::from_mode(0o755)).expect("chmod");
    assert!(only.as_deref().is_some_and(|why| why.starts_with("git non legge tutta la cartella") && why.contains("closed")), "{only:?}");
    assert!(closed.join("draft.txt").exists() && !b.base.join("trash").exists(), "{report}");
}

/// Detached commits that are only the head of a pull request: published for the
/// gate, on no branch for whoever archives them. The folder was cleared, written
/// down as gone, refused, and tried again every six hours.
///
/// @covers WORKTREE-09
#[test]
fn a_detached_copy_on_no_branch_is_kept_with_its_reason_and_no_line_in_the_register() {
    let b = Bench::new();
    sh(&b.wt, &["checkout", "-q", "--detach"]);
    commit(&b.wt, "local.txt");
    sh(&b.wt, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
    let (summary, acts) = b.pass(json!({}), json!({}));
    assert!(b.wt.join("local.txt").exists());
    assert_eq!(b.read("removals.jsonl"), "");
    let why = "commit non pubblicati: HEAD staccata, su nessun ramo";
    assert!(acts.iter().any(|act| act.starts_with("log") && act.contains("worktrees/app/work") && act.contains(why)), "{acts:?}");
    assert!(b.read("cleanup-last-gc.json").contains(why), "{summary:?} {}", b.read("cleanup-last-gc.json"));
}

/// @covers WORKTREE-09
#[test]
fn a_removal_the_trash_refuses_leaves_no_line_and_the_lines_of_others_stay() {
    let b = Bench::new();
    write(b.base.join("reports/removals.jsonl"), "{\"path\":\"/another\"}\n");
    b.pass(json!({}), json!({ "trashRefuses": "disco pieno" }));
    assert!(b.wt.join("a.txt").exists());
    assert_eq!(b.read("removals.jsonl"), "{\"path\":\"/another\"}\n");
    assert!(b.read("cleanup-last-gc.json").contains("disco pieno"));
}

/// Where nothing is ever published the local `main` is where work is saved: the
/// remote is an archive that no longer moves.
#[test]
fn without_publishing_what_the_local_main_holds_is_saved() {
    for (publish, merged, goes) in [("none", true, true), ("none", false, false), ("github", true, false)] {
        let b = Bench::new();
        b.sql(&format!("INSERT INTO projects VALUES ('{}', '{publish}')", text(&b.repo)));
        commit(&b.wt, "local.txt");
        if merged {
            sh(&b.repo, &["merge", "-q", "work"]);
        }
        // Not `saved` alone: a folder with commits off `main` would have its branch archived.
        b.pass(json!({}), json!({}));
        assert_eq!(!b.wt.exists(), goes, "{publish} merged={merged}: {}", b.read("cleanup-last-gc.json"));
    }
}

#[test]
fn over_the_disk_cap_the_oldest_finished_folders_go_and_the_others_stay() {
    let b = Bench::new();
    // Listed youngest first: the order of removal must come from the age, not from the list.
    let made = [("new", 30), ("mid", 20), ("old", 10), ("open", 1), ("busy", 2), ("dirty", 3)];
    let mut rows = Vec::new();
    for (name, born) in made {
        let wt = b.base.join("worktrees/app").join(name);
        sh(&b.repo, &["worktree", "add", "-q", "-b", name, &text(&wt)]);
        fs::write(wt.join("big.bin"), vec![7u8; 1 << 20]).expect("write");
        sh(&wt, &["add", "-A"]);
        sh(&wt, &["commit", "-qm", "big"]);
        sh(&b.repo, &["push", "-q", "origin", name]);
        rows.push(json!({ "id": name, "projectId": "p", "absPath": text(&wt), "branchName": name, "mode": "branch", "status": "ready", "createdAtMs": born }));
    }
    let at = |name: &str| b.base.join("worktrees/app").join(name);
    write(at("dirty").join("draft.txt"), "not saved");
    let tasks: serde_json::Map<String, serde_json::Value> = made
        .iter()
        .map(|(name, _)| (name.to_string(), json!({ "taskId": name, "status": if *name == "open" { "review" } else { "done" } })))
        .collect();
    let host: ScriptedHost = serde_json::from_value(json!({
        // Six folders of 1 MB: room for four.
        "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true, "maxBytes": 4_500_000 },
        "roots": { "root": text(&b.base.join("worktrees")), "extraRoots": [] },
        "projects": [{ "id": "p", "slug": "app", "path": text(&b.repo) }],
        "rows": rows,
        "liveCwds": [text(&at("busy"))],
        "trash": text(&b.base.join("trash")),
        "reportDir": text(&b.base.join("reports")),
    }))
    .expect("host");
    let ports: StandIn = serde_json::from_value(json!({ "tasks": tasks })).expect("ports");
    let runner = GcRunner::new(Arc::new(host), Arc::new(ports), Db::new(Some(b.base.join("topics.db")), []));
    assert_eq!(runner.enforce_cap(None), 2);
    let there: Vec<&str> = made.iter().map(|m| m.0).filter(|name| at(name).exists()).collect();
    assert_eq!(there, ["new", "open", "busy", "dirty"]);
}

/// Folders of done cards, `f00` the oldest, for the weights of the disk cap.
struct Shelf {
    b: Bench,
    names: Vec<String>,
}

impl Shelf {
    /// Without the worktree `work`: no row of a shelf names it.
    fn bench() -> Bench {
        let b = Bench::new();
        sh(&b.repo, &["worktree", "remove", &text(&b.wt)]);
        b
    }

    /// Saved checkouts of 1 MB: every one of them may go.
    fn saved(count: usize) -> Shelf {
        let shelf = Shelf { b: Shelf::bench(), names: (0..count).map(|i| format!("f{i:02}")).collect() };
        for name in &shelf.names {
            let wt = shelf.at(name);
            sh(&shelf.b.repo, &["worktree", "add", "-q", "-b", name, &text(&wt)]);
            fs::write(wt.join("big.bin"), vec![7u8; 1 << 20]).expect("write");
            sh(&wt, &["add", "-A"]);
            sh(&wt, &["commit", "-qm", "big"]);
        }
        let mut push = vec!["push", "-q", "origin"];
        push.extend(shelf.names.iter().map(String::as_str));
        sh(&shelf.b.repo, &push);
        shelf
    }

    /// Plain folders, enough where nothing is meant to go.
    fn plain(count: usize) -> Shelf {
        let shelf = Shelf { b: Shelf::bench(), names: (0..count).map(|i| format!("f{i:02}")).collect() };
        for name in &shelf.names {
            write(shelf.at(name).join("file"), "x");
        }
        shelf
    }

    fn at(&self, name: &str) -> PathBuf {
        self.b.base.join("worktrees/app").join(name)
    }

    fn round(&self, max_bytes: u64) -> usize {
        self.told(max_bytes).0
    }

    /// How many went and what the log says. A runner of its own, as after a
    /// restart: only the files are shared.
    fn told(&self, max_bytes: u64) -> (usize, String) {
        let root = self.b.base.join("worktrees");
        let rows: Vec<_> = self
            .names
            .iter()
            .enumerate()
            .map(|(born, name)| json!({ "id": name, "projectId": "p", "absPath": text(&self.at(name)), "branchName": name, "mode": "branch", "status": "ready", "createdAtMs": born }))
            .collect();
        let tasks: serde_json::Map<String, serde_json::Value> =
            self.names.iter().map(|name| (name.clone(), json!({ "taskId": name, "status": "done" }))).collect();
        let host: ScriptedHost = serde_json::from_value(json!({
            "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 100, "quarantineDays": 7, "savedOnly": true, "maxBytes": max_bytes },
            "roots": { "root": text(&root), "extraRoots": [text(&root), text(&root.join("_cache/old"))] },
            "projects": [{ "id": "p", "slug": "app", "path": text(&self.b.repo) }],
            "rows": rows,
            "trash": text(&self.b.base.join("trash")),
            "reportDir": text(&self.b.base.join("reports")),
        }))
        .expect("host");
        let host = Arc::new(host);
        let ports: StandIn = serde_json::from_value(json!({ "tasks": tasks })).expect("ports");
        let runner = GcRunner::new(host.clone(), Arc::new(ports), Db::new(Some(self.b.base.join("topics.db")), []));
        (runner.enforce_cap(None), host.taken().join("\n"))
    }

    /// A file of so many MB at a path under the root, in a folder no row names.
    fn stranger(&self, path: &str, mb: usize) -> PathBuf {
        let file = self.b.base.join("worktrees").join(path);
        fs::create_dir_all(file.parent().expect("parent")).expect("mkdir");
        fs::write(&file, vec![7u8; mb << 20]).expect("write");
        file
    }

    /// Every folder in the file of the weights, from the root.
    fn weighed(&self) -> Vec<String> {
        let file: serde_json::Value = serde_json::from_str(&self.b.read("disk-weights.json")).expect("a readable file of weights");
        let root = self.b.base.join("worktrees");
        let from_root = |path: &String| text(Path::new(path).strip_prefix(&root).expect("under the root")).replace('\\', "/");
        file.as_object().expect("object").keys().map(from_root).collect()
    }

    fn there(&self) -> usize {
        self.names.iter().filter(|name| self.at(name).exists()).count()
    }

    /// Writes the file of the weights: (folder, bytes, when).
    fn weigh_as(&self, entries: impl IntoIterator<Item = (usize, u64, i64)>) {
        let all: serde_json::Map<String, serde_json::Value> =
            entries.into_iter().map(|(i, bytes, at)| (text(&self.at(&self.names[i])), json!({ "bytes": bytes, "at": at }))).collect();
        write(self.b.base.join("reports/disk-weights.json"), &serde_json::Value::Object(all).to_string());
    }

    /// (bytes, when) of each folder in the file, `None` where it has no weight.
    fn weights(&self) -> Vec<Option<(u64, i64)>> {
        let file: serde_json::Value = serde_json::from_str(&self.b.read("disk-weights.json")).expect("a readable file of weights");
        let entry = |name: &String| file.get(text(&self.at(name))).map(|w| (w["bytes"].as_u64().expect("bytes"), w["at"].as_i64().expect("at")));
        self.names.iter().map(entry).collect()
    }
}

const ROOMY: u64 = 1 << 40;

#[test]
fn a_restart_does_not_weigh_again_what_the_file_holds() {
    let shelf = Shelf::plain(3);
    shelf.round(ROOMY);
    let first = shelf.weights();
    assert!(first.iter().all(Option::is_some), "{first:?}");
    for name in &shelf.names {
        fs::write(shelf.at(name).join("more"), vec![7u8; 1 << 20]).expect("write");
    }
    shelf.round(ROOMY);
    assert_eq!(shelf.weights(), first);
}

#[test]
fn a_round_weighs_twenty_at_most_the_never_weighed_first_then_the_oldest() {
    // 3 never weighed and 22 old weights, the older the higher the folder.
    let shelf = Shelf::plain(25);
    let start = now_ms();
    let stale = |i: usize| start - 10 * HOUR - i as i64 * 60_000;
    shelf.weigh_as((3..25).map(|i| (i, 1, stale(i))));
    shelf.round(ROOMY);
    let weighed: Vec<usize> = (0..25).filter(|i| shelf.weights()[*i].is_some_and(|(_, at)| at >= start)).collect();
    let expected: Vec<usize> = (0..3).chain(8..25).collect();
    assert_eq!(weighed, expected);

    // More never weighed than a round takes: the old weights wait.
    let shelf = Shelf::plain(25);
    shelf.weigh_as((22..25).map(|i| (i, 1, stale(i))));
    shelf.round(ROOMY);
    let weights = shelf.weights();
    assert_eq!(weights.iter().flatten().filter(|(_, at)| *at >= start).count(), 20);
    assert!(weights[22..].iter().all(|w| w.is_some_and(|(bytes, _)| bytes == 1)), "{weights:?}");
}

#[test]
fn nothing_goes_while_one_folder_has_no_weight() {
    let shelf = Shelf::saved(22);
    assert_eq!(shelf.round(1), 0);
    assert_eq!((shelf.there(), shelf.weights().iter().flatten().count()), (22, 20));
    // All weighed now. Two weighings went to the last folders, 18 are left to read again before a removal.
    assert_eq!(shelf.round(1), 18);
    assert_eq!(shelf.there(), 4);
}

#[test]
fn a_broken_file_of_weights_is_no_weight_and_the_round_goes_on() {
    let shelf = Shelf::saved(22);
    let cut = format!("{{\"{}\":{{\"bytes\":999999999999,\"at\":1}},", text(&shelf.at("f00")));
    write(shelf.b.base.join("reports/disk-weights.json"), &cut);
    assert_eq!(shelf.round(1), 0);
    assert_eq!((shelf.there(), shelf.weights().iter().flatten().count()), (22, 20));
}

#[test]
fn a_folder_is_weighed_again_right_before_the_cap_removes_it() {
    let shelf = Shelf::saved(3);
    // The file remembers the oldest as ten times what it holds now.
    let at = now_ms() - HOUR;
    shelf.weigh_as([(0, 10 << 20, at), (1, 1 << 20, at), (2, 1 << 20, at)]);
    assert_eq!(shelf.round(5 << 20), 0);
    assert_eq!(shelf.there(), 3);
    assert!(shelf.weights()[0].is_some_and(|(bytes, _)| bytes < 2 << 20));
}

#[test]
fn folders_that_stay_do_not_use_up_the_weighings() {
    let shelf = Shelf::saved(22);
    for name in &shelf.names[..21] {
        write(shelf.at(name).join("draft.txt"), "not saved");
    }
    let at = now_ms() - HOUR;
    shelf.weigh_as((0..22).map(|i| (i, 1 << 20, at)));
    assert_eq!(shelf.round(1), 1);
    assert!(!shelf.at("f21").exists());
}

/// @covers WORKTREE-09
#[test]
fn folders_no_row_names_count_for_the_disk_cap_and_are_never_removed() {
    let shelf = Shelf::saved(2);
    write(shelf.at("f01").join("draft.txt"), "not saved");
    let files = [
        shelf.stranger("app/alien/big.bin", 2),
        shelf.stranger("_cache/build/deep/big.bin", 4),
        // A checkout at the first level: one folder, not its `src` and `docs`.
        shelf.stranger("clone/.git/big.bin", 1),
        shelf.stranger("clone/src/big.bin", 3),
        shelf.stranger("clone/docs/big.bin", 4),
        // Under another root, itself inside the first one.
        shelf.stranger("_cache/old/app/lost/big.bin", 16),
        // Topics' own.
        shelf.stranger(".topics-owned/big.bin", 32),
    ];
    #[cfg(unix)]
    std::os::unix::fs::symlink(shelf.at("f01"), shelf.b.base.join("worktrees/_cache/link")).expect("symlink");

    let (freed, log) = shelf.told(1);
    let line = "over the disk cap: 31 MB held by 1 worktrees and 4 folders Topics does not know (30 MB, never removed), cap 0 MB;";
    assert!(log.contains(line), "{log}");
    assert_eq!((freed, shelf.there()), (1, 1), "only the saved one with a row goes");
    assert_eq!(shelf.weighed(), ["_cache/build", "_cache/old/app/lost", "app/alien", "app/f01", "clone"]);
    // A second round has their weights already: still nothing of theirs moves.
    assert_eq!(shelf.round(1), 0);
    assert!(files.iter().all(|file| file.exists()), "{files:?}");
}

/// @covers WORKTREE-09
#[test]
fn over_the_disk_cap_with_no_worktree_at_all_the_log_still_says_so() {
    let shelf = Shelf::plain(0);
    let file = shelf.stranger("_scratch/try/big.bin", 2);
    let (freed, log) = shelf.told(1 << 20);
    assert_eq!(freed, 0);
    assert!(log.contains("2 MB held by 0 worktrees and 1 folders Topics does not know (2 MB, never removed), cap 1 MB"), "{log}");
    assert!(file.exists());
}

/// @covers WORKTREE-09
#[test]
fn folders_no_row_names_are_weighed_after_the_worktrees_within_the_same_twenty() {
    let shelf = Shelf::plain(3);
    for i in 0..20 {
        write(shelf.b.base.join(format!("worktrees/_cache/c{i:02}/file")), "x");
    }
    shelf.round(ROOMY);
    assert!(shelf.weights().iter().all(Option::is_some));
    assert_eq!(shelf.weighed().len(), 20);
    shelf.round(ROOMY);
    assert_eq!(shelf.weighed().len(), 23, "the first weights are kept, the rest follows");
}

#[test]
fn with_no_trash_or_one_that_refuses_the_folder_stays() {
    for (more, reason) in [(json!({ "trash": null }), "nessun Cestino"), (json!({ "trashRefuses": "disk" }), "Cestino: disk")] {
        let b = Bench::new();
        b.pass(json!({}), more);
        assert!(b.wt.join("a.txt").exists(), "{reason}");
        assert!(b.read("cleanup-last-gc.json").contains(reason), "{reason}");
    }
}

#[test]
fn the_first_round_only_tells_and_the_next_day_it_acts() {
    let b = Bench::new();
    let (summary, acts) = b.pass(json!({ "listOnly": true, "firstRound": true }), json!({}));
    assert!(summary.list_only && b.wt.exists());
    assert!(acts.iter().any(|a| a.starts_with("cleanup notice ") && a.contains("work")), "{acts:?}");

    let dir = b.base.join("state");
    let env = |_: &str| None;
    let now = 1_000_000 * HOUR;
    assert!(cleanup_mode(&dir, GcMode::Saved, &env, now).first_round);
    let told = announce_cleanup(&[], &Announce { dir: &dir, language: None, own_trash: true, notify: &|_| false, now_ms: now });
    assert!(!told && cleanup_mode(&dir, GcMode::Saved, &env, now + 48 * HOUR).first_round, "a notice not written starts no count");
    let seen = Mutex::new(Vec::new());
    let notify = |n: &Notice| {
        seen.lock().expect("lock").push(n.body.clone());
        true
    };
    assert!(announce_cleanup(&[], &Announce { dir: &dir, language: Some("it"), own_trash: true, notify: &notify, now_ms: now }));
    let said = seen.lock().expect("lock")[0].clone();
    assert!(said.contains("worktreeGcMode su list"));
    // Topics' own Trash: no word about the system having none.
    assert!(!said.contains("non ne ha"), "{said}");
    for wait in [0, 24 * HOUR - 1, -48 * HOUR] {
        assert_eq!(cleanup_mode(&dir, GcMode::Saved, &env, now + wait).mode, GcMode::List, "{wait}");
    }
    assert_eq!(cleanup_mode(&dir, GcMode::Saved, &env, now + 24 * HOUR).mode, GcMode::Saved);
}

// Windows lists nobody: see `on_windows_a_finished_folder_goes_as_soon_as_nobody_works_in_it`.
#[cfg(unix)]
#[test]
fn a_process_holding_a_file_of_the_folder_open_is_seen() {
    let b = Bench::new();
    let held = fs::File::open(b.wt.join("a.txt")).expect("open");
    let mut child = Command::new("sleep").arg("30").current_dir("/").stdin(held).spawn().expect("sleep");
    std::thread::sleep(Duration::from_millis(100));
    let seen = read_open_paths();
    let _ = child.kill();
    let _ = child.wait();
    // A read may be partial on a shared machine; when it is whole, the file is in it.
    if let Ok(all) = seen {
        assert!(all.iter().any(|p| p.command == "sleep" && Path::new(&p.cwd) == b.wt.join("a.txt")), "{all:?}");
    }
}

// ---- the manager: the other roads of an automatic removal ----

struct Made {
    _dir: TempDir,
    repo: PathBuf,
    manager: Arc<WorktreeManager>,
    row: Worktree,
    path: PathBuf,
}

fn made() -> Made {
    let dir = TempDir::new().expect("temp dir");
    let base = canonical_path(dir.path());
    let repo = base.join("repo");
    fs::create_dir(&repo).expect("mkdir");
    sh(&repo, &["init", "-q"]);
    sh(&repo, &["config", "user.name", "t"]);
    sh(&repo, &["config", "user.email", "t@localhost"]);
    commit(&repo, "a.txt");
    let db = base.join("topics.db");
    let connection = Connection::open(&db).expect("db");
    connection
        .execute_batch(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT, archived INTEGER DEFAULT 0);
             CREATE TABLE topics (session_key TEXT, worktree_id TEXT, project_path TEXT);
             CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, branch_name TEXT,
               base_ref TEXT, mode TEXT NOT NULL, abs_path TEXT NOT NULL UNIQUE, is_pushed INTEGER NOT NULL DEFAULT 0,
               branch_renamed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', error_message TEXT,
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'topics', session_ref TEXT, archived_checkout_ref TEXT);",
        )
        .expect("schema");
    let host = Arc::new(Host {
        projects: vec![KnownProject { id: "p".into(), slug: "proj".into(), path: text(&repo) }],
        root: base.join("worktrees"),
        ..Host::default()
    });
    let manager = WorktreeManager::new(open_store(&db).expect("store"), host);
    let asked = CreateWorktree { project_id: "p".into(), name: Some("work".into()), mode: Mode::Branch, base_ref: "main".into(), resume_branch: None };
    let row = manager.create(asked).expect("create");
    let row = manager.await_materialisation(&row.id, Duration::from_secs(60)).expect("wait");
    let path = PathBuf::from(&row.abs_path);
    Made { _dir: dir, repo, manager, row, path }
}

#[test]
fn a_file_written_after_the_last_check_is_not_forced_away() {
    let m = made();
    let asked = Mutex::new(0);
    // Asked twice; the second time is right before git removes the folder.
    let write_late = || {
        let mut n = asked.lock().expect("lock");
        *n += 1;
        if *n == 2 {
            write(m.path.join("late.txt"), "only here");
        }
        None
    };
    let error = m.manager.delete_unless_held(&m.row.id, DeleteWorktree::default(), &write_late, None).expect_err("refused").to_string();
    assert!(error.starts_with("worktree has uncommitted changes"), "{error}");
    assert_eq!(fs::read_to_string(m.path.join("late.txt")).expect("still there"), "only here");
    assert!(m.manager.store.get(&m.row.id).expect("db").is_some());
}

#[test]
fn a_folder_the_cleanup_could_not_take_keeps_its_lock() {
    let m = made();
    let lock = || read_lock_off_disk(&m.path).expect("read").lock_reason;
    let before = lock();
    assert!(before.as_deref().is_some_and(|r| r.starts_with("topics:")), "{before:?}");
    let refused = || Some("Cestino: disk".to_owned());
    assert!(!m.manager.delete_unless_held(&m.row.id, DeleteWorktree::default(), &|| None, Some(&refused)).expect("kept"));
    assert_eq!(lock(), before);
    assert!(m.path.join("a.txt").exists() && m.manager.store.get(&m.row.id).expect("db").is_some());
    assert!(!sh(&m.repo, &["branch", "--list", "topics/work"]).is_empty());
}

#[test]
fn a_tool_leftover_goes_without_forcing_git() {
    let m = made();
    write(m.path.join("graphify-out/graph.json"), "{}");
    assert!(m.manager.delete(&m.row.id, DeleteWorktree::default()).expect("deleted"));
    assert!(!m.path.exists());
}
