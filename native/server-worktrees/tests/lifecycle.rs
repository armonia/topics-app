//! Each guard that keeps unsaved work, tried alone on repositories made here.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use topics_server_core::rusqlite;
use topics_server_worktrees::api::*;
use topics_server_worktrees::lifecycle::driver::{open_store, Host};
use topics_server_worktrees::lifecycle::OWNER_LOCK_PREFIX;
use topics_server_worktrees::ports::{KnownProject, OwnedScript};

const WAIT: Duration = Duration::from_secs(60);

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args).current_dir(dir).output().expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn commit(dir: &Path, file: &str) {
    fs::write(dir.join(file), file).expect("write");
    sh(dir, &["add", "-A"]);
    sh(dir, &["commit", "-qm", file]);
}

/// A repository cloned inside `dir` and committed: the branch gets a pointer, no
/// `.gitmodules`, and the status of `dir` is clean.
fn commit_clone(dir: &Path) {
    let clone = dir.join("tool");
    fs::create_dir(&clone).expect("mkdir");
    sh(&clone, &["init", "-q", "-b", "main"]);
    commit(&clone, "only-here.txt");
    sh(dir, &["add", "tool"]);
    sh(dir, &["commit", "-qm", "tool"]);
}

struct Bench {
    host: Arc<Host>,
    manager: Arc<WorktreeManager>,
    repo: PathBuf,
    base: PathBuf,
    _dir: tempfile::TempDir,
}

fn bench_with(change: impl FnOnce(&mut Host)) -> Bench {
    let dir = tempfile::tempdir().expect("tempdir");
    let base = canonical_path(dir.path());
    let repo = base.join("repo");
    fs::create_dir(&repo).expect("mkdir");
    sh(&repo, &["init", "-q", "-b", "main"]);
    sh(&repo, &["config", "user.name", "t"]);
    sh(&repo, &["config", "user.email", "t@localhost"]);
    commit(&repo, "a.txt");
    let db = base.join("topics.db");
    let schema = "CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT, archived INTEGER DEFAULT 0);
        CREATE TABLE topics (session_key TEXT, worktree_id TEXT, project_path TEXT);
        CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, branch_name TEXT,
          base_ref TEXT, mode TEXT NOT NULL, abs_path TEXT NOT NULL UNIQUE, is_pushed INTEGER NOT NULL DEFAULT 0,
          branch_renamed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', error_message TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'topics', session_ref TEXT, archived_checkout_ref TEXT);
        CREATE UNIQUE INDEX idx_worktrees_project_name ON worktrees(project_id, name);";
    let connection = rusqlite::Connection::open(&db).expect("db");
    connection.execute_batch(schema).expect("schema");
    connection.execute("INSERT INTO projects (id, slug, path) VALUES ('p', 'proj', ?)", [repo.to_string_lossy()]).expect("project");
    let mut host = Host {
        projects: vec![KnownProject { id: "p".into(), slug: "proj".into(), path: repo.to_string_lossy().into_owned() }],
        root: base.join("worktrees"),
        ..Host::default()
    };
    change(&mut host);
    let host = Arc::new(host);
    let manager = WorktreeManager::new(open_store(&db).expect("store"), host.clone());
    Bench { host, manager, repo, base, _dir: dir }
}

fn bench() -> Bench {
    bench_with(|_| {})
}

impl Bench {
    fn asked(name: &str) -> CreateWorktree {
        CreateWorktree { project_id: "p".into(), name: Some(name.into()), mode: Mode::Branch, base_ref: "main".into(), resume_branch: None }
    }

    fn worktree(&self, name: &str) -> (Worktree, PathBuf) {
        let row = self.manager.create(Self::asked(name)).expect("create");
        let row = self.manager.await_materialisation(&row.id, WAIT).expect("wait");
        assert_eq!(row.status, "ready", "{row:?} {:?}", self.host.acts());
        let path = PathBuf::from(&row.abs_path);
        (row, path)
    }

    fn sql(&self, change: &str) {
        rusqlite::Connection::open(self.base.join("topics.db")).and_then(|db| db.execute_batch(change)).expect("sql");
    }

    fn delete(&self, id: &str) -> Result<bool, WorktreeError> {
        self.manager.delete(id, DeleteWorktree::default())
    }

    /// The deletion was refused and nothing was lost.
    fn assert_kept(&self, row: &Worktree, refusal: &str) {
        let error = self.delete(&row.id).expect_err("refused").to_string();
        assert!(error.starts_with(refusal), "{error}");
        assert!(Path::new(&row.abs_path).exists());
        assert!(self.manager.store.get(&row.id).expect("db").is_some());
        assert!(!sh(&self.repo, &["branch", "--list", row.branch_name.as_deref().unwrap_or_default()]).is_empty());
    }

    /// A worktree made by another tool, outside the root.
    fn foreign(&self, args: &[&str]) -> (String, PathBuf) {
        let path = self.base.join("elsewhere");
        let text = path.to_string_lossy().into_owned();
        sh(&self.repo, &[&["worktree", "add", "-q"], args, &[text.as_str()]].concat());
        (text, path)
    }
}

const UNCOMMITTED: &str = "worktree has uncommitted changes";
const LOCKED: &str = "worktree is locked by someone else";

#[test]
fn a_worktree_is_born_ready_locked_and_marked_and_dies_with_its_branch() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    assert_eq!(row.branch_name.as_deref(), Some("topics/work"));
    assert_eq!(read_owner_marker(&path).expect("marker").worktree_id, row.id);
    let listed = list_repo_worktrees(&bench.repo).expect("list");
    assert!(listed.iter().any(ListedWorktree::locked_by_topics));
    assert!(!bench.manager.is_materialising(&row.id) || bench.host.acts().contains(&"broadcast worktree:updated ready".to_owned()));
    assert!(bench.delete(&row.id).expect("delete"));
    assert!(!path.exists());
    assert_eq!(sh(&bench.repo, &["branch", "--list", "topics/*"]), "");
    assert_eq!(sh(&bench.repo, &["for-each-ref", "refs/topics"]), "", "a merged branch needs no copy");
    assert!(!bench.delete(&row.id).expect("again"));
}

#[test]
fn uncommitted_work_stays() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    fs::write(path.join("new.txt"), "x").expect("write");
    bench.assert_kept(&row, UNCOMMITTED);
    fs::remove_file(path.join("new.txt")).expect("rm");
    fs::write(path.join("a.txt"), "changed").expect("write");
    bench.assert_kept(&row, UNCOMMITTED);
}

#[test]
fn a_clone_committed_in_the_folder_keeps_it_and_an_empty_pointer_does_not() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    commit_clone(&path);
    assert_eq!(sh(&path, &["status", "--porcelain", "--ignored"]), "", "git says nothing");
    bench.assert_kept(&row, "sottomodulo nella cartella");
    fs::remove_dir_all(path.join("tool")).expect("rm");
    fs::create_dir(path.join("tool")).expect("mkdir");
    assert!(bench.delete(&row.id).expect("delete"));
}

/// A landed card, a losing attempt, a clean-up of the dispatcher.
#[test]
fn a_finished_folder_goes_to_the_trash_whole_or_stays() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    fs::write(bench.repo.join(".git/info/exclude"), "out\n").expect("write");
    fs::create_dir(path.join("out")).expect("mkdir");
    fs::write(path.join("out/final.mp4"), "only here").expect("write");
    let full: TrashDoor = Arc::new(|_| Err("full".into()));
    let refused = bench.manager.delete_to_trash(&row.id, full).expect_err("refused").to_string();
    assert_eq!((refused.as_str(), path.join("out/final.mp4").exists()), ("Cestino: full", true));
    assert!(bench.manager.store.get(&row.id).expect("db").is_some());
    let bin = bench.base.join("bin");
    let into = bin.clone();
    let door: TrashDoor = Arc::new(move |path| fs::rename(path, &into).map_err(|error| error.to_string()));
    assert!(bench.manager.delete_to_trash(&row.id, door).expect("moved"));
    assert!(bin.join("out/final.mp4").exists());
    assert!(!path.exists() && bench.manager.store.get(&row.id).expect("db").is_none());
    assert_eq!(sh(&bench.repo, &["branch", "--list", "topics/*"]), "");
}

/// The ends of a card do not stop at what git ignores under a name that is usually rebuilt.
/// Topics' own Trash looks as the folder goes in, and never deletes by itself a file or a
/// commit that is only there: not after its time, not on a full disk.
///
/// @covers WORKTREE-09
#[test]
fn work_only_in_an_ignored_folder_is_never_deleted_for_good() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    sh(&bench.base, &["init", "-q", "--bare", "origin.git"]);
    sh(&bench.repo, &["remote", "add", "origin", &bench.base.join("origin.git").to_string_lossy()]);
    sh(&bench.repo, &["push", "-q", "origin", "--all"]);
    fs::write(bench.repo.join(".git/info/exclude"), "out\n").expect("write");
    fs::create_dir_all(path.join("out/tool")).expect("mkdir");
    fs::write(path.join("out/final.mp4"), "only here").expect("write");
    sh(&path.join("out/tool"), &["init", "-q"]);
    commit(&path.join("out/tool"), "never-published.rs");

    let (now, dir) = (topics_server_core::js::now_ms(), bench.base.join("home/removed-folders"));
    let into = dir.clone();
    let door: TrashDoor = Arc::new(move |path| move_to_own_trash(path, &into, OwnTrashLabel::default(), now));
    assert!(bench.manager.delete_to_trash(&row.id, door).expect("it goes in all the same"));
    let entry = own_trash_entries(&dir).remove(0).1;
    let out = dir.join(&entry.id).join("folder/out");
    let db = topics_server_core::Db::new(Some(bench.base.join("topics.db")), []);
    let why = || why_entry_stays(&db, &dir, &entry, now, &SavedMemo::default()).map(|held| (held.by, held.why));
    for free_gb in [100.0, 1.0] {
        let clock = OwnTrashClock::default();
        for half_hour in 0..=(8 * 48) {
            let at = now + half_hour * 30 * 60_000;
            let kept = |entry: &OwnTrashEntry| why_entry_stays(&db, &dir, entry, at, &SavedMemo::default());
            assert_eq!(expire_own_trash(&dir, &clock, at, 12.0, &|| Some(free_gb), &kept), 0, "half hour {half_hour}, {free_gb} GB free");
        }
    }
    assert!(out.join("final.mp4").exists() && out.join("tool/.git").exists(), "the only copy is whole");
    let (by, said) = why().expect("kept");
    assert!(by == OwnTrashKeptBy::Files && said.contains("out"), "{by:?}: {said}");
}

#[test]
fn a_checkout_nobody_can_read_stays() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    // No `.git` left, and a branch that does not exist: there is nothing to compare with.
    bench.sql("UPDATE worktrees SET branch_name = 'topics/nothing'");
    fs::remove_file(path.join(".git")).expect("rm");
    assert!(bench.delete(&row.id).expect_err("refused").to_string().starts_with(UNCOMMITTED));
    assert!(path.join("a.txt").exists());
}

#[test]
fn an_unregistered_checkout_with_new_files_stays() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    fs::write(path.join("new.txt"), "x").expect("write");
    fs::remove_dir_all(bench.repo.join(".git/worktrees/work")).expect("unregister");
    bench.assert_kept(&row, UNCOMMITTED);
    // The same folder without the new file is a copy of the branch: it goes, by our own hand.
    fs::remove_file(path.join("new.txt")).expect("rm");
    assert!(bench.delete(&row.id).expect("delete"));
    assert!(!path.exists());
}

#[test]
fn commits_that_are_only_on_the_branch_are_saved_before_it_goes() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    commit(&path, "b.txt");
    let head = sh(&path, &["rev-parse", "HEAD"]);
    assert!(bench.delete(&row.id).expect("delete"));
    assert_eq!(sh(&bench.repo, &["for-each-ref", "--format=%(objectname)", "refs/topics/archive/custody"]), head);
}

#[test]
fn a_branch_whose_base_is_unknown_is_kept() {
    let bench = bench();
    let (row, _) = bench.worktree("work");
    bench.sql("UPDATE worktrees SET base_ref = 'nowhere'");
    assert!(bench.delete(&row.id).expect("delete"));
    assert!(!sh(&bench.repo, &["branch", "--list", "topics/work"]).is_empty());
}

#[test]
fn a_foreign_lock_protects_even_from_a_person() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let text = path.to_string_lossy();
    for reason in ["somebody", "claude-code:session"] {
        sh(&bench.repo, &["worktree", "unlock", &text]);
        sh(&bench.repo, &["worktree", "lock", "--reason", reason, &text]);
        bench.assert_kept(&row, LOCKED);
        let discard = DeleteWorktree { discard: true, ..Default::default() };
        assert!(bench.manager.delete(&row.id, discard).is_err());
        assert!(path.exists());
    }
}

#[test]
fn a_lock_git_cannot_list_is_read_off_the_disk() {
    let bench = bench();
    let (_, path) = bench.worktree("work");
    let nowhere = bench.base.join("nowhere");
    assert!(!unlock_owned(&nowhere, &path, |_| false), "a failed list never reads as unlocked");
    fs::write(path.join(".git"), "not a pointer").expect("write");
    assert!(!unlock_owned(&nowhere, &path, |_| true), "nobody can tell");
}

#[test]
fn a_claude_code_lock_is_lifted_only_when_every_fact_says_so() {
    let marker = OwnerMarker {
        worktree_id: "w".into(),
        project_id: "p".into(),
        created_at: String::new(),
        creator: Some("claude-code".into()),
        session: Some(OwnerSession { id: "s".into(), transcript: None }),
        machine: None,
    };
    let day = 24 * 3_600_000;
    let over = ClaudeCodeLockFacts {
        lock_reason: "claude-code:s".into(),
        marker: Some(marker.clone()),
        transcript_idle_ms: Some(8 * day),
        dirty: false,
        merged_or_pushed: true,
        age_ms: Some(2 * day),
        abandon_ms: (7 * day) as f64,
    };
    assert!(claude_code_lock_verdict(&over).lift);
    let held = [
        ("another tool", ClaudeCodeLockFacts { lock_reason: "other:s".into(), ..over.clone() }),
        ("no marker", ClaudeCodeLockFacts { marker: None, ..over.clone() }),
        ("another session", ClaudeCodeLockFacts { lock_reason: "claude-code:z".into(), ..over.clone() }),
        ("another creator", ClaudeCodeLockFacts { marker: Some(OwnerMarker { creator: None, ..marker }), ..over.clone() }),
        ("transcript unreadable", ClaudeCodeLockFacts { transcript_idle_ms: None, ..over.clone() }),
        ("transcript recent", ClaudeCodeLockFacts { transcript_idle_ms: Some(6 * day), ..over.clone() }),
        ("dirty", ClaudeCodeLockFacts { dirty: true, ..over.clone() }),
        ("not pushed", ClaudeCodeLockFacts { merged_or_pushed: false, ..over.clone() }),
        ("no date", ClaudeCodeLockFacts { age_ms: None, ..over.clone() }),
        ("young", ClaudeCodeLockFacts { age_ms: Some(day - 1), ..over.clone() }),
    ];
    for (name, facts) in held {
        assert!(!claude_code_lock_verdict(&facts).lift, "{name}");
    }
}

#[test]
fn the_facts_of_a_claude_code_lock_come_from_the_checkout() {
    let bench = bench();
    let (_, path) = bench.worktree("work");
    let transcript = bench.base.join("session.jsonl");
    fs::write(&transcript, "{}").expect("write");
    let marker = |created_at: &str| OwnerMarker {
        worktree_id: "w".into(),
        project_id: "p".into(),
        created_at: created_at.into(),
        creator: Some("claude-code".into()),
        session: Some(OwnerSession { id: "s".into(), transcript: Some(transcript.to_string_lossy().into_owned()) }),
        machine: None,
    };
    let in_ten_days = topics_server_core::js::now_ms() + 10 * 24 * 3_600_000;
    let verdict = |now| claude_code_lock_verdict(&read_claude_code_lock_facts(&path, "claude-code:s", 7.0, now));
    assert!(write_owner_marker(&path, &marker("2026-01-01T00:00:00.000Z")));
    assert_eq!(verdict(in_ten_days).reason, "commits that are on no remote");
    sh(&bench.repo, &["update-ref", "refs/remotes/origin/main", "main"]);
    assert!(verdict(in_ten_days).lift);
    assert!(write_owner_marker(&path, &marker("2026-01-01T00:00:00Z")));
    assert!(verdict(in_ten_days).lift, "the date as the hook of Claude Code writes it");
    assert!(!verdict(topics_server_core::js::now_ms()).lift, "the session just wrote");
    fs::write(path.join("new.txt"), "x").expect("write");
    assert_eq!(verdict(in_ten_days).reason, "the tree has changes");
    fs::remove_file(path.join("new.txt")).expect("rm");
    assert!(write_owner_marker(&path, &marker("yesterday")));
    // With no date the files already refuse: git is not asked, and its two facts keep the values that refuse.
    let undated = read_claude_code_lock_facts(&path, "claude-code:s", 7.0, in_ten_days);
    assert_eq!((undated.age_ms, undated.dirty, undated.merged_or_pushed), (None, true, false));
    assert!(!claude_code_lock_verdict(&undated).lift);
    let clean = ClaudeCodeLockFacts { dirty: false, merged_or_pushed: true, ..undated };
    assert_eq!(claude_code_lock_verdict(&clean).reason, "younger than 24 h");
}

#[test]
fn an_archived_checkout_is_not_deleted_and_comes_back() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let removal = bench.manager.begin_archived_removal(&row.id, "refs/heads/topics/work").expect("begin");
    assert!(bench.manager.restore_archived(&row.id).expect_err("busy").to_string().starts_with("Worktree cleanup is in progress"));
    let text = path.to_string_lossy();
    sh(&bench.repo, &["worktree", "unlock", &text]);
    sh(&bench.repo, &["worktree", "remove", &text]);
    removal.finish(true).expect("finish");
    assert!(!bench.delete(&row.id).expect("delete"));
    bench.manager.restore_archived(&row.id).expect("restore");
    assert!(path.join("a.txt").exists());
    assert_eq!(bench.manager.store.get(&row.id).expect("db").expect("row").archived_checkout_ref, None);
}

#[test]
fn a_restore_never_takes_an_occupied_path_or_a_lost_branch() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let restore = |reference: &str| {
        bench.manager.begin_archived_removal(&row.id, reference).expect("begin").finish(true).expect("finish");
        bench.manager.restore_archived(&row.id).map_err(|e| e.to_string())
    };
    assert_eq!(restore("refs/heads/topics/work"), Ok(()), "the original is still in place");
    assert_eq!(restore("refs/heads/main"), Err("The original worktree path is occupied.".into()));
    let text = path.to_string_lossy();
    sh(&bench.repo, &["worktree", "unlock", &text]);
    sh(&bench.repo, &["worktree", "remove", &text]);
    fs::create_dir_all(&path).expect("mkdir");
    fs::write(path.join("mine.txt"), "x").expect("write");
    assert_eq!(restore("refs/heads/topics/work"), Err("The original worktree path is occupied.".into()));
    assert!(path.join("mine.txt").exists());
    fs::remove_dir_all(&path).expect("rm");
    assert_eq!(restore("refs/heads/nothing"), Err("The original worktree branch is unavailable.".into()));
}

#[test]
fn a_folder_outside_the_roots_is_only_forgotten() {
    let bench = bench();
    let (text, path) = bench.foreign(&["-b", "theirs"]);
    let adopted = run_relocation(&bench.manager, RelocateAction::Adopt, &text).expect("adopt");
    let id = adopted.row_id.expect("row");
    assert!(bench.delete(&id).expect("delete"));
    assert!(path.join("a.txt").exists());
    // With `include_foreign` git removes it, and refuses when there is work inside.
    let id = run_relocation(&bench.manager, RelocateAction::Adopt, &text).expect("adopt").row_id.expect("row");
    fs::write(path.join("new.txt"), "x").expect("write");
    let foreign = DeleteWorktree { include_foreign: true, ..Default::default() };
    assert!(bench.manager.delete(&id, foreign).is_err());
    assert!(path.join("new.txt").exists());
    fs::remove_file(path.join("new.txt")).expect("rm");
    assert!(bench.manager.delete(&id, foreign).expect("delete"));
    assert!(!path.exists());
    assert!(!sh(&bench.repo, &["branch", "--list", "theirs"]).is_empty(), "the branch is never touched");
}

#[test]
fn each_refusal_alone_stops_a_move_and_a_removal() {
    type Setup = fn(&mut Host);
    type Change = fn(&Bench, &Path);
    let cases: [(RelocateRefusal, Setup, Change); 6] = [
        (RelocateRefusal::Dirty, |_| {}, |_, path| fs::write(path.join("new.txt"), "x").expect("write")),
        (RelocateRefusal::Locked, |_| {}, |bench, path| {
            sh(&bench.repo, &["worktree", "lock", &path.to_string_lossy()]);
        }),
        (RelocateRefusal::LiveSession, |host| host.live = true, |_, _| {}),
        (RelocateRefusal::ActiveTask, |host| host.task_active = true, |bench, path| {
            run_relocation(&bench.manager, RelocateAction::Adopt, &path.to_string_lossy()).expect("adopt");
        }),
        (RelocateRefusal::Submodules, |_| {}, |bench, path| {
            let repo = bench.repo.to_string_lossy();
            sh(path, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &repo, "sub"]);
            sh(path, &["commit", "-qm", "sub"]);
        }),
        (RelocateRefusal::Submodules, |_| {}, |_, path| commit_clone(path)),
    ];
    for (refusal, host, change) in cases {
        let bench = bench_with(host);
        let (text, path) = bench.foreign(&["-b", "theirs"]);
        change(&bench, &path);
        for action in [RelocateAction::Move, RelocateAction::Remove] {
            let result = run_relocation(&bench.manager, action, &text).expect("run");
            assert!(!result.ok, "{refusal:?} {action:?}");
            assert_eq!(result.check.refusals, vec![refusal], "{:?}", result.check);
            assert!(path.join("a.txt").exists());
        }
    }
}

#[test]
fn a_detached_folder_that_alone_holds_its_commits_is_not_removed() {
    let bench = bench();
    let (text, path) = bench.foreign(&["--detach"]);
    commit(&path, "b.txt");
    let result = run_relocation(&bench.manager, RelocateAction::Remove, &text).expect("run");
    assert_eq!(result.check.refusals, vec![RelocateRefusal::UnmergedCommits]);
    assert!(path.exists());
    sh(&path, &["reset", "-q", "--hard", "main"]);
    assert!(run_relocation(&bench.manager, RelocateAction::Remove, &text).expect("run").ok);
    assert!(!path.exists());
}

/// @covers WORKTREE-STD-07
#[test]
fn a_foreign_worktree_moves_into_the_root_with_its_commits() {
    let bench = bench();
    let (text, path) = bench.foreign(&["-b", "theirs"]);
    commit(&path, "b.txt");
    let result = run_relocation(&bench.manager, RelocateAction::Move, &text).expect("run");
    assert!(result.ok, "{result:?}");
    let to = PathBuf::from(result.to.expect("to"));
    assert!(to.join("b.txt").exists() && !path.exists());
    assert_eq!(read_owner_marker(&to).expect("marker").worktree_id, result.row_id.expect("row"));
    let again = check_relocation(&bench.manager, RelocateAction::Move, &to.to_string_lossy()).expect("check");
    assert_eq!(again.refusals, vec![RelocateRefusal::InsideRoot]);
}

#[test]
fn a_move_whose_row_cannot_be_written_is_put_back() {
    let bench = bench();
    let (text, path) = bench.foreign(&["-b", "theirs"]);
    // The path it would move to is already another row's, with no folder.
    let to = bench.base.join("worktrees").join("proj").join("elsewhere");
    let other = NewWorktree {
        project_id: "p".into(),
        name: "other".into(),
        branch_name: None,
        base_ref: None,
        mode: Mode::Detached,
        abs_path: to.to_string_lossy().into_owned(),
        source: None,
        session_ref: None,
    };
    bench.manager.store.create(other).expect("row");
    let result = run_relocation(&bench.manager, RelocateAction::Move, &text).expect("run");
    assert!(result.error.expect("error").ends_with("the worktree was put back"));
    assert!(path.join("a.txt").exists() && !to.exists());
}

#[test]
fn only_a_loose_folder_is_quarantined_and_it_comes_back() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let run = |action, path: &Path| run_relocation(&bench.manager, action, &path.to_string_lossy()).expect("run");
    assert_eq!(run(RelocateAction::Quarantine, &path).check.refusals, vec![RelocateRefusal::NotAGhost], "a checkout");
    fs::remove_file(path.join(".git")).expect("rm");
    assert_eq!(run(RelocateAction::Quarantine, &path).check.refusals, vec![RelocateRefusal::NotAGhost], "it has a row");
    bench.manager.store.delete(&row.id).expect("row");
    assert_eq!(run(RelocateAction::Quarantine, &path).check.refusals, vec![RelocateRefusal::NotAGhost], "git lists it");
    let loose = path.with_file_name("loose");
    fs::create_dir(&loose).expect("mkdir");
    fs::write(loose.join("mine.txt"), "x").expect("write");
    let moved = run(RelocateAction::Quarantine, &loose);
    let kept = PathBuf::from(moved.to.expect("to"));
    assert!(kept.join("mine.txt").exists() && !loose.exists());
    fs::create_dir(&loose).expect("mkdir");
    assert_eq!(run(RelocateAction::Restore, &kept).check.refusals, vec![RelocateRefusal::TargetExists]);
    fs::remove_dir(&loose).expect("rm");
    assert!(run(RelocateAction::Restore, &kept).ok);
    assert!(loose.join("mine.txt").exists());
    assert_eq!(run(RelocateAction::Restore, &loose).check.refusals, vec![RelocateRefusal::NotQuarantined]);
}

#[test]
fn a_live_session_keeps_a_loose_folder_in_place() {
    let bench = bench_with(|host| host.live = true);
    let loose = bench.base.join("worktrees").join("proj").join("loose");
    fs::create_dir_all(&loose).expect("mkdir");
    let result = run_relocation(&bench.manager, RelocateAction::Quarantine, &loose.to_string_lossy()).expect("run");
    assert_eq!(result.check.refusals, vec![RelocateRefusal::LiveSession]);
    assert!(loose.exists());
}

#[test]
fn a_refused_creation_leaves_nothing_behind() {
    let bench = bench_with(|host| host.hook_refusal = Some("not today".into()));
    assert_eq!(bench.manager.create(Bench::asked("work")).expect_err("refused").to_string(), "not today");
    assert!(bench.manager.store.list(None, None).expect("db").is_empty());
    let nested = bench.base.join("worktrees").join("proj").join("taken");
    fs::create_dir_all(&nested).expect("mkdir");
    fs::write(nested.join("mine.txt"), "x").expect("write");
    assert!(bench.manager.create(Bench::asked("taken")).expect_err("refused").to_string().starts_with("Target path already exists"));
    assert!(nested.join("mine.txt").exists());
    assert!(matches!(bench.manager.create(Bench::asked("Bad Name")), Err(WorktreeError::Refused(_))));
}

#[test]
fn a_failed_creation_keeps_its_row_with_what_git_said() {
    let bench = bench();
    let row = bench.manager.create(CreateWorktree { base_ref: "nowhere".into(), ..Bench::asked("work") }).expect("create");
    let row = bench.manager.await_materialisation(&row.id, WAIT).expect("wait");
    assert_eq!(row.status, "error");
    assert!(row.error_message.expect("message").contains("nowhere"));
}

#[test]
fn creations_queue_up_and_a_taken_name_is_drawn_again() {
    let bench = bench();
    let rows: Vec<Worktree> =
        (0..4).map(|_| bench.manager.create(CreateWorktree { name: None, ..Bench::asked("x") }).expect("create")).collect();
    for row in &rows {
        assert_eq!(bench.manager.await_materialisation(&row.id, WAIT).expect("wait").status, "ready");
    }
    let tried = std::cell::RefCell::new(Vec::new());
    let name = generate_worktree_name(|name| {
        tried.borrow_mut().push(name.to_owned());
        tried.borrow().len() < 3
    });
    assert_eq!(tried.borrow().last(), Some(&name), "a taken name is never given");
}

#[test]
fn processes_inside_are_only_named_unless_armed() {
    let bench = bench_with(|host| {
        let inside = host.root.join("proj").join("work").join("client");
        host.scripts = vec![
            OwnedScript { pid: 11, project_path: inside.to_string_lossy().into_owned() },
            OwnedScript { pid: 12, project_path: host.root.join("proj").join("work-2").to_string_lossy().into_owned() },
        ];
    });
    let (row, _) = bench.worktree("work");
    assert!(bench.delete(&row.id).expect("delete"));
    let acts = bench.host.acts();
    assert!(acts.iter().any(|act| act.contains("pid=11")));
    assert!(!acts.iter().any(|act| act.contains("pid=12") || act.starts_with("kill")));
}

#[test]
fn an_agent_starts_from_its_branch_or_not_at_all() {
    let bench = bench();
    let origin = bench.base.join("origin.git");
    sh(&bench.repo, &["clone", "-q", "--bare", ".", &origin.to_string_lossy()]);
    sh(&bench.repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    let make = |base| create_agent_worktree(&bench.manager, "p", WAIT, base, false, &|_| {});
    assert!(make(Some("nowhere")).expect_err("no fallback").to_string().starts_with("base branch 'nowhere' is not on origin"));
    assert!(bench.manager.store.list(None, None).expect("db").is_empty());
    assert!(make(Some("main")).is_ok());
    assert!(make(None).is_ok());
}

#[test]
fn a_revived_branch_gets_the_base_and_a_conflict_is_undone() {
    let bench = bench();
    let origin = bench.base.join("origin.git");
    sh(&bench.repo, &["branch", "topics/old"]);
    commit(&bench.repo, "base.txt");
    sh(&bench.repo, &["clone", "-q", "--bare", ".", &origin.to_string_lossy()]);
    sh(&bench.repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    sh(&bench.repo, &["fetch", "-q", "origin"]);
    let revived = revive_agent_worktree(&bench.manager, "p", "topics/old", WAIT, "main").expect("revive");
    let row = bench.manager.store.get(&revived.worktree_id).expect("db").expect("row");
    assert_eq!((row.name.as_str(), revived.merge_conflict.len()), ("old", 0));
    assert!(Path::new(&row.abs_path).join("base.txt").exists());

    sh(&bench.repo, &["branch", "topics/clash", "main~1"]);
    let clash = bench.base.join("clash");
    sh(&bench.repo, &["worktree", "add", "-q", &clash.to_string_lossy(), "topics/clash"]);
    fs::write(clash.join("base.txt"), "mine").expect("write");
    sh(&clash, &["add", "-A"]);
    sh(&clash, &["commit", "-qm", "mine"]);
    sh(&bench.repo, &["worktree", "remove", &clash.to_string_lossy()]);
    let revived = revive_agent_worktree(&bench.manager, "p", "topics/clash", WAIT, "main").expect("revive");
    assert_eq!(revived.merge_conflict, vec!["base.txt".to_owned()]);
    let row = bench.manager.store.get(&revived.worktree_id).expect("db").expect("row");
    assert_eq!(fs::read_to_string(Path::new(&row.abs_path).join("base.txt")).expect("read"), "mine");
}

#[test]
fn a_branch_git_still_ties_to_a_folder_that_is_gone_is_reopened() {
    let bench = bench();
    let origin = bench.base.join("origin.git");
    sh(&bench.repo, &["clone", "-q", "--bare", ".", &origin.to_string_lossy()]);
    sh(&bench.repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    sh(&bench.repo, &["fetch", "-q", "origin"]);
    let gone = |name: &str, reason: &str| {
        let folder = bench.base.join(name);
        let path = folder.to_string_lossy().into_owned();
        sh(&bench.repo, &["worktree", "add", "-q", "-b", &format!("topics/{name}"), &path]);
        commit(&folder, "work.txt");
        sh(&bench.repo, &["worktree", "lock", "--reason", reason, &path]);
        fs::remove_dir_all(&folder).expect("remove");
        revive_agent_worktree(&bench.manager, "p", &format!("topics/{name}"), WAIT, "main")
    };
    let revived = gone("ours", &format!("{OWNER_LOCK_PREFIX}ours")).expect("revive");
    let row = bench.manager.store.get(&revived.worktree_id).expect("db").expect("row");
    assert!(Path::new(&row.abs_path).join("work.txt").exists());
    assert!(gone("theirs", "mine").is_err(), "a foreign lock is not ours to lift");
}

#[test]
fn the_shared_cargo_folder_is_only_for_worktrees_of_the_root() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let (foreign, _) = bench.foreign(&["-b", "theirs"]);
    let db = rusqlite::Connection::open(bench.base.join("topics.db")).expect("db");
    let topic = "INSERT INTO topics (session_key, worktree_id, project_path) VALUES (?, ?, ?)";
    db.execute(topic, rusqlite::params!["row", row.id, None::<String>]).expect("topic");
    db.execute(topic, rusqlite::params!["loose", None::<String>, path.to_string_lossy()]).expect("topic");
    db.execute(topic, rusqlite::params!["foreign", None::<String>, foreign]).expect("topic");
    let root = bench.base.join("worktrees");
    let roots = CargoRoots { shared: true, root: root.clone(), default_root: root.clone() };
    // On Windows a copy cannot mark its code apart, so nothing is shared.
    let wanted = cfg!(unix).then(|| root.join("_cache").join("cargo").join("proj"));
    let target = |key: &str, roots: &CargoRoots| worktree_cargo_env(&db, key, roots).map(|[(name, dir), _]| (name, dir));
    let wanted = wanted.map(|dir| ("CARGO_TARGET_DIR", dir));
    assert_eq!(target("row", &roots), wanted);
    assert_eq!(target("loose", &roots), wanted);
    assert_eq!(target("foreign", &roots), None);
    assert_eq!(target("nobody", &roots), None);
    assert_eq!(target("row", &CargoRoots { shared: false, ..roots }), None);
}

/// Two copies of one crate, one cargo folder, and the files of the second older
/// than the build of the first: cargo looks at dates, so without the mark of the
/// copy the second runs the code of the first.
///
/// @covers WORKTREE-STD-04
#[cfg(unix)]
#[test]
fn a_rust_test_runs_the_code_of_its_own_copy() {
    let bench = bench();
    let db = rusqlite::Connection::open(bench.base.join("topics.db")).expect("db");
    let root = bench.base.join("worktrees");
    let roots = CargoRoots { shared: true, root: root.clone(), default_root: root };
    let copies = ["first", "second"].map(|name| {
        let (row, path) = bench.worktree(name);
        db.execute("INSERT INTO topics (session_key, worktree_id) VALUES (?, ?)", [name, &row.id]).expect("topic");
        fs::create_dir(path.join("src")).expect("mkdir");
        fs::write(path.join("Cargo.toml"), "[package]\nname = \"probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n[workspace]\n").expect("write");
        fs::write(path.join("src/lib.rs"), format!("#[test]\nfn whose() {{ println!(\"code of {name}\"); }}\n")).expect("write");
        for file in ["Cargo.toml", "src/lib.rs"] {
            let hour_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
            fs::File::options().write(true).open(path.join(file)).and_then(|f| f.set_modified(hour_ago)).expect("date");
        }
        (name, path)
    });
    for (name, path) in &copies {
        let env = worktree_cargo_env(&db, name, &roots).expect("a worktree of the root");
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let out = Command::new(cargo).args(["test", "--offline", "--lib", "--", "--nocapture"]).current_dir(path).envs(env).output().expect("cargo");
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(said.contains(&format!("code of {name}")), "{name}: {said}{}", String::from_utf8_lossy(&out.stderr));
        assert!(!sh(path, &["status", "--porcelain"]).contains("cargo"), "the mark is not in the files of the copy");
    }
}

#[cfg(unix)]
#[test]
fn an_include_never_writes_or_reads_through_a_link() {
    use std::os::unix::fs::symlink;
    let bench = bench();
    let (_, path) = bench.worktree("work");
    fs::write(bench.base.join("secret"), "s").expect("write");
    fs::write(bench.repo.join(".worktreeinclude"), "*.env\ndir/\n").expect("write");
    fs::write(bench.repo.join("ok.env"), "x").expect("write");
    symlink(bench.base.join("secret"), bench.repo.join("out.env")).expect("link");
    fs::create_dir(bench.repo.join("dir")).expect("mkdir");
    fs::write(bench.repo.join("dir/file"), "x").expect("write");
    let outside = bench.base.join("outside");
    fs::create_dir(&outside).expect("mkdir");
    symlink(&outside, path.join("dir")).expect("link");
    let includes = copy_worktree_includes(&bench.repo, &path).expect("copy");
    assert_eq!(includes.copied, vec!["ok.env".to_owned()]);
    assert_eq!(includes.skipped.len(), 2);
    assert!(fs::read_dir(&outside).expect("dir").next().is_none());
}

/// `git worktree add` runs this hook, so it stands for a slow or stuck creation.
#[cfg(unix)]
fn slow_checkouts(repo: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let hook = repo.join(".git/hooks/post-checkout");
    fs::create_dir_all(hook.parent().expect("hooks")).expect("mkdir");
    fs::write(&hook, format!("#!/bin/sh\n{script}\n")).expect("hook");
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// The creations of a project stand in one line: the time given to each one
/// starts when its own begins, not when it was asked for.
/// @covers WORKTREE-24
#[cfg(unix)]
#[test]
fn a_creation_waiting_in_line_does_not_run_out_of_time() {
    let bench = bench();
    // Eight of one second stand in line for longer than the five given to each; one alone has four seconds to spare on a busy machine.
    slow_checkouts(&bench.repo, "sleep 1");
    let rows: Vec<Worktree> = (0..8).map(|n| bench.manager.create(Bench::asked(&format!("card-{n}"))).expect("create")).collect();
    let ended: Vec<_> = std::thread::scope(|scope| {
        let waits: Vec<_> = rows.iter().map(|row| scope.spawn(|| bench.manager.await_materialisation(&row.id, Duration::from_secs(5)))).collect();
        waits.into_iter().map(|wait| wait.join().expect("join")).collect()
    });
    for end in ended {
        assert_eq!(end.expect("ready in its turn").status, "ready");
    }
}

/// @covers WORKTREE-24
#[cfg(unix)]
#[test]
fn a_stuck_creation_still_fails_and_the_line_behind_it_is_given_up_without_a_folder() {
    let bench = bench();
    slow_checkouts(&bench.repo, "sleep 5");
    let stuck = bench.manager.create(Bench::asked("stuck")).expect("create");
    let behind = bench.manager.create(Bench::asked("behind")).expect("create");
    let timeout = Duration::from_secs(1);
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| bench.manager.await_materialisation(&stuck.id, timeout));
        let second = scope.spawn(|| bench.manager.await_materialisation(&behind.id, timeout));
        (first.join().expect("join"), second.join().expect("join"))
    });
    let first = first.expect_err("stuck").to_string();
    assert!(first.contains("did not materialise within 1000ms"), "{first}");
    let second = second.expect_err("never started").to_string();
    assert!(second.contains("never started"), "{second}");
    // Once the line moves again, nobody builds the folder that was given up.
    assert_eq!(bench.manager.await_materialisation(&stuck.id, WAIT).expect("wait").status, "ready");
    std::thread::sleep(Duration::from_secs(1));
    assert!(!Path::new(&behind.abs_path).exists());
    assert_eq!(bench.manager.store.get(&behind.id).expect("get").expect("row").status, "error");
}

/// @covers WORKTREE-22
#[test]
fn a_folder_taken_back_before_its_archive_script_does_not_run_it() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let ran = bench.base.join("ran");
    let config = serde_json::json!({ "archive": { "command": "git", "args": ["init", "-q", ran.to_string_lossy()] } });
    fs::create_dir_all(bench.repo.join(".topics")).expect("mkdir");
    fs::write(bench.repo.join(".topics/worktree.json"), config.to_string()).expect("write");
    // Free at the first question, held from the next one on.
    let asked = std::cell::Cell::new(0);
    let held = || (asked.replace(asked.get() + 1) > 0).then(|| "a turn started".to_owned());
    assert!(!bench.manager.delete_unless_held(&row.id, DeleteWorktree::default(), &held, None).expect("delete"));
    assert!(path.exists(), "the folder stays");
    assert!(!ran.exists(), "the script would run again at the next attempt");
}

/// @covers WORKTREE-22
#[test]
fn an_origin_with_another_history_is_neither_merged_in_nor_asked_what_is_on_main() {
    let bench = bench();
    let mirror = bench.base.join("mirror");
    sh(&bench.base, &["init", "-q", "-b", "main", "mirror"]);
    commit(&mirror, "public.txt");
    sh(&bench.repo, &["remote", "add", "origin", &mirror.to_string_lossy()]);
    sh(&bench.repo, &["fetch", "-q", "origin"]);
    sh(&bench.repo, &["branch", "topics/old"]);
    commit(&bench.repo, "base.txt");

    let revived = revive_agent_worktree(&bench.manager, "p", "topics/old", WAIT, "main").expect("revive");
    let row = bench.manager.store.get(&revived.worktree_id).expect("db").expect("row");
    assert_eq!(revived.merge_conflict, Vec::<String>::new());
    assert!(Path::new(&row.abs_path).join("base.txt").exists());

    assert_eq!(resolve_main_ref(&bench.repo), "main");
    sh(&bench.repo, &["branch", "topics/landed"]);
    let custody = guard_branch_delete(&bench.repo, "topics/landed", Some("main"));
    assert_eq!(custody, BranchCustody::Merged);
}
