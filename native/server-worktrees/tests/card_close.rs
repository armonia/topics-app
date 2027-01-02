//! A card closes and its folders go (WORKTREE-22), or the card says why one stayed.
//! The cases of «a card closes» in `server/services/worktree-gc-saved.test.ts`, on
//! repositories made here: git, the files and the Trash folder are real.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tempfile::TempDir;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Db, SOLE_WRITER};
use topics_server_worktrees::api::*;
use topics_server_worktrees::cleanup::stand_in::{Meanwhile, ScriptedHost, StandIn};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

fn commit(dir: &Path, file: &str) {
    write(&dir.join(file), file);
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", file]);
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Card `t` closed, its chat on the published worktree `wt`, its evidence folder
/// with one screenshot attached to the thread and one loose frame.
struct Bench {
    _dir: TempDir,
    base: PathBuf,
    repo: PathBuf,
    wt: PathBuf,
    evidence: PathBuf,
}

impl Bench {
    fn new() -> Bench {
        let dir = TempDir::new().expect("temp dir");
        let base = canonical_path(dir.path());
        let (repo, wt) = (base.join("repo"), base.join("worktrees/app/work"));
        fs::create_dir(&repo).expect("mkdir");
        git(&repo, &["init", "-q"]);
        commit(&repo, "a.txt");
        git(&base, &["init", "-q", "--bare", "origin.git"]);
        git(&repo, &["remote", "add", "origin", &text(&base.join("origin.git"))]);
        fs::create_dir_all(base.join("worktrees/app")).expect("mkdir");
        git(&repo, &["worktree", "add", "-q", "-b", "work", &text(&wt)]);
        commit(&wt, "work.txt");
        git(&repo, &["push", "-q", "origin", "main", "work"]);
        let evidence = card_evidence_dir(&base.join("data"), "t");
        write(&evidence.join("after.png"), "png");
        write(&evidence.join("frame.png"), "png");
        write(&evidence.join("words/kickoff.prompt"), "the prompt");
        let bench = Bench { _dir: dir, base, repo, wt, evidence };
        bench.sql(
            "CREATE TABLE worktrees (id TEXT, abs_path TEXT, branch_name TEXT, mode TEXT, archived_checkout_ref TEXT);
             CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT);
             CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT, description TEXT);
             CREATE TABLE task_attempts (task_id TEXT, topic_id TEXT, worktree_id TEXT, state TEXT);
             CREATE TABLE task_comments (id TEXT, task_id TEXT, content TEXT, media TEXT);
             CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT, session_key TEXT);
             INSERT INTO topics VALUES ('chat', 'w', NULL, 0, 'k');
             INSERT INTO tasks VALUES ('t', 'done', 0, 'chat', 'work', NULL);
             INSERT INTO task_attempts VALUES ('t', 'chat', 'w', 'done');",
        );
        bench.sql(&format!("INSERT INTO worktrees VALUES ('w', '{}', 'work', 'branch', NULL)", text(&bench.wt)));
        let shot = bench.evidence.join("after.png");
        // Encoded as JSON: the backslashes of a Windows path are escapes there.
        bench.sql(&format!("INSERT INTO task_comments VALUES ('m', 't', 'see {}', '{}')", text(&shot), json!([text(&shot)])));
        bench
    }

    fn sql(&self, sql: &str) {
        run_sql(&self.base, sql);
    }

    fn one(&self, sql: &str) -> String {
        Connection::open(self.base.join("topics.db")).expect("db").query_row(sql, [], |r| r.get(0)).expect("row")
    }

    fn host(&self, more: Value) -> ScriptedHost {
        let mut host = json!({
            "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true },
            "roots": { "root": text(&self.base.join("worktrees")), "extraRoots": [] },
            "projects": [{ "id": "p", "slug": "app", "path": text(&self.repo) }],
            "rows": [{ "id": "w", "projectId": "p", "absPath": text(&self.wt), "branchName": "work", "mode": "branch", "status": "ready", "createdAtMs": 0 }],
            "trash": text(&self.base.join("trash")),
            "reportDir": text(&self.base.join("reports")),
        });
        for (key, value) in more.as_object().expect("object") {
            host[key] = value.clone();
        }
        serde_json::from_value(host).expect("host")
    }

    /// Closes the card and waits for the end: the folders gone, or the note.
    fn close(&self, host: ScriptedHost) -> String {
        let host = Arc::new(host);
        let closer = self.closer(&host);
        closer.close("t");
        let end = Instant::now() + Duration::from_secs(60);
        let mut said = Vec::new();
        loop {
            said.extend(host.taken());
            if let Some(note) = said.iter().find(|act| act.starts_with("comment t")) {
                return note.clone();
            }
            if (gone(&self.wt) && gone(&self.evidence)) || Instant::now() > end {
                return String::new();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn closer(&self, host: &Arc<ScriptedHost>) -> Arc<CardCloser> {
        let ports: StandIn = serde_json::from_value(json!({})).expect("ports");
        let waits = CloseWaits { attempts: vec![Duration::from_millis(20); 2], land_wait: Duration::from_millis(20), max_land_waits: 50, unanswered_wait: Duration::from_millis(20), max_unanswered_waits: 50 };
        CardCloser::new(host.clone(), Arc::new(ports), Db::new(Some(self.base.join("topics.db")), [SOLE_WRITER.to_string()]), self.base.join("data"), waits)
    }

    /// Nothing moved: neither the checkout, nor the evidence, nor the card's paths.
    fn intact(&self) {
        assert_eq!(fs::read_to_string(self.wt.join("work.txt")).expect("the work"), "work.txt");
        assert_eq!(fs::read_to_string(self.evidence.join("after.png")).expect("the shot"), "png");
        assert!(self.one("SELECT media FROM task_comments").contains("card-evidence"));
        assert!(!self.base.join("trash").exists());
    }
}

/// Gone for good: while Windows moves a folder it answers an error, which `exists` reads as gone.
fn gone(path: &Path) -> bool {
    matches!(path.try_exists(), Ok(false))
}

fn run_sql(base: &Path, sql: &str) {
    Connection::open(base.join("topics.db")).expect("db").execute_batch(sql).expect("sql");
}

/// @covers WORKTREE-23
#[test]
fn a_closed_card_takes_the_evidence_folder_left_under_a_former_root_too() {
    let b = Bench::new();
    let former = card_evidence_dir(&b.base.join("former"), "t");
    write(&former.join("old.png"), "png");
    let host = Arc::new(b.host(json!({})));
    let closer = b.closer(&host);
    closer.also_clean(b.base.join("former"));
    closer.close("t");
    let end = Instant::now() + Duration::from_secs(60);
    while !(gone(&b.evidence) && gone(&former)) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(gone(&b.evidence) && gone(&former), "{:?}", host.taken());
}

#[test]
fn merged_work_leaves_nothing_behind_and_the_attachment_still_opens() {
    let b = Bench::new();
    git(&b.repo, &["merge", "-q", "--no-ff", "--no-edit", "work"]);
    git(&b.repo, &["push", "-q", "origin", "main", ":work"]);
    let head = git(&b.wt, &["rev-parse", "HEAD"]);
    assert_eq!(b.close(b.host(json!({}))), "");
    assert!(gone(&b.wt) && gone(&b.evidence));
    assert_eq!(git(&b.repo, &["rev-parse", "work"]), head, "the branch stays");
    assert_eq!(fs::read_to_string(b.base.join("trash/work/work.txt")).expect("whole, in the Trash"), "work.txt");
    // Both removals left their line in the register, the evidence folder's too.
    let register = fs::read_to_string(b.base.join("reports/removals.jsonl")).expect("register");
    let logged: Vec<Value> = register.lines().map(|l| serde_json::from_str(l).expect("line")).collect();
    assert_eq!(logged.iter().map(|l| l["path"].clone()).collect::<Vec<_>>(), [json!(text(&b.wt)), json!(text(&b.evidence))]);
    assert_eq!((&logged[1]["road"], &logged[1]["repo"], &logged[1]["head"]), (&json!("card-close"), &json!(""), &Value::Null));
    // The report is written after the two folders are gone, which is all `close` waits for.
    let last = b.base.join("reports/cleanup-last-card-close.json");
    let end = Instant::now() + Duration::from_secs(60);
    while !last.exists() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    let report = fs::read_to_string(last).expect("report");
    assert!(report.contains("dal Cestino"));
    let media: Vec<String> = serde_json::from_str(&b.one("SELECT media FROM task_comments")).expect("media");
    assert!(media[0].contains("card-attachments"));
    assert_eq!(fs::read_to_string(&media[0]).expect("the attachment opens"), "png");
    assert!(b.one("SELECT content FROM task_comments").contains("card-attachments"));
    // Prompts are never thrown away, also when nothing names them.
    let words = card_attachments_dir(&b.base.join("data"), "t").join("words/kickoff.prompt");
    assert_eq!(fs::read_to_string(words).expect("the prompt"), "the prompt");
}

#[test]
fn an_archived_card_with_its_work_on_the_remote_loses_them_too() {
    let b = Bench::new();
    b.sql("UPDATE tasks SET status = 'todo', archived = 1");
    assert_eq!(b.close(b.host(json!({}))), "");
    assert!(!b.wt.exists() && !b.evidence.exists());
}

/// After a squash merge and a deleted branch the remote still holds the tip under
/// the pull request's ref; a commit made after it is only here.
#[test]
fn the_head_a_forge_keeps_for_a_pull_request_counts_as_published() {
    let b = Bench::new();
    let origin = b.base.join("origin.git");
    git(&origin, &["update-ref", "refs/pull/7/head", "refs/heads/work"]);
    git(&origin, &["update-ref", "-d", "refs/heads/work"]);
    assert_eq!(b.close(b.host(json!({}))), "");
    assert!(!b.wt.exists());

    let b = Bench::new();
    git(&b.base.join("origin.git"), &["update-ref", "refs/pull/7/head", "refs/heads/work"]);
    commit(&b.wt, "local");
    assert!(b.close(b.host(json!({}))).contains("commit non pubblicati: 1"));
    b.intact();
}

#[test]
fn a_doubt_keeps_both_folders_and_the_card_says_why() {
    type Prepare = fn(&Bench) -> Value;
    let cases: [(&str, Prepare); 12] = [
        ("le cartelle di Topics non si leggono", |_| json!({ "roots": null })), // allow-italian: text of the card
        ("file non salvati", |b| {
            write(&b.wt.join("new.txt"), "x");
            json!({})
        }),
        ("processo nella cartella: node", |b| json!({ "processes": [["node", text(&b.wt)]] })),
        ("processi non leggibili", |_| json!({ "processesUnread": "lsof" })),
        ("copia registrata", |b| {
            git(&b.repo, &["worktree", "add", "-q", "-b", "inner", &text(&b.wt.join("inner")), "main"]);
            json!({})
        }),
        // Merged on the local main and never published.
        ("commit non pubblicati", |b| {
            commit(&b.wt, "local");
            git(&b.repo, &["merge", "-q", "--no-ff", "--no-edit", "work"]);
            json!({})
        }),
        // A commit no branch names.
        ("commit non pubblicati", |b| {
            git(&b.wt, &["checkout", "-q", "--detach"]);
            commit(&b.wt, "loose");
            json!({})
        }),
        // Ignored by git, and only here.
        ("file ignorato suo", |b| {
            write(&b.repo.join(".git/info/exclude"), "out/\n");
            write(&b.wt.join("out/interview.mp4"), "video");
            json!({})
        }),
        // A clone in an ignored folder: git's list does not name it.
        ("file ignorato suo", |b| {
            write(&b.repo.join(".git/info/exclude"), "tmp/\n");
            git(&b.base, &["clone", "-q", &text(&b.base.join("origin.git")), &text(&b.wt.join("tmp/clone"))]);
            json!({})
        }),
        // A person still talks to the agent of the closed card: no process, no file yet.
        ("un turno nella chat della card è ancora in corso", |_| json!({ "activeChats": ["k"] })),
        ("un terminale o un agente lavora nella cartella", |b| json!({ "liveCwds": [text(&b.wt)] })),
        ("nessun Cestino su questo sistema", |_| json!({ "trash": null })),
    ];
    for (reason, prepare) in cases {
        // Windows cannot say where a process works: these two answers are Unix ones.
        // What holds a folder there is `a_process_working_in_the_checkout_keeps_it`.
        if cfg!(windows) && (reason.starts_with("processo nella") || reason.starts_with("processi")) { // allow-italian: text of the card
            continue;
        }
        let b = Bench::new();
        let more = prepare(&b);
        let note = b.close(b.host(more));
        assert!(note.contains("Pulizia alla chiusura") && note.contains(reason), "{reason}: {note}");
        b.intact();
    }
}

/// The Windows guard: a folder somebody works in cannot be renamed, so it stays.
#[cfg(windows)]
#[test]
fn a_process_working_in_the_checkout_keeps_it() {
    let b = Bench::new();
    let mut busy = Command::new("ping").args(["-n", "120", "127.0.0.1"]).current_dir(&b.wt).stdout(std::process::Stdio::null()).spawn().expect("ping runs");
    let note = b.close(b.host(json!({})));
    let _ = busy.kill();
    let _ = busy.wait();
    assert!(note.contains("un processo o un file aperto"), "{note}"); // allow-italian: text of the card
    b.intact();
}

#[test]
fn a_chat_that_is_not_the_cards_own_holds_the_checkout() {
    let b = Bench::new();
    b.sql("INSERT INTO topics VALUES ('other', 'w', NULL, 0, 'k2')");
    assert!(b.close(b.host(json!({}))).contains("chat non archiviata sulla cartella"));
    b.intact();
}

/// A removal can wait behind an install: the card is asked again right before.
#[test]
fn a_card_taken_back_while_the_removal_waits_keeps_its_checkout() {
    for case in ["the card is reopened", "a turn starts", "a commit is made"] {
        let b = Bench::new();
        let mut host = b.host(json!({}));
        let (base, wt, busy) = (b.base.clone(), b.wt.clone(), host.busy.clone());
        host.meanwhile = Meanwhile(Some(Box::new(move || match case {
            "the card is reopened" => run_sql(&base, "UPDATE tasks SET status = 'todo'"),
            "a turn starts" => busy.store(true, Ordering::SeqCst),
            _ if !wt.join("late").exists() => commit(&wt, "late"),
            _ => {}
        })));
        let host = Arc::new(host);
        b.closer(&host).close("t");
        let end = Instant::now() + Duration::from_secs(60);
        let mut said = Vec::new();
        while !said.iter().any(|act: &String| act.starts_with("held w")) && Instant::now() < end {
            said.extend(host.taken());
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(said.iter().any(|act| act.starts_with("held w")), "{case}: {said:?}");
        b.intact();
    }
}

#[test]
fn the_evidence_folder_passes_the_same_checks() {
    let alone = || {
        let b = Bench::new();
        b.sql("DELETE FROM task_attempts; UPDATE tasks SET assigned_topic_id = NULL");
        b
    };
    let b = alone();
    let list = json!({ "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true, "listOnly": true } });
    assert!(b.close(b.host(list)).contains("solo elenco"));
    b.intact();

    let b = alone();
    let copy = b.evidence.join("copy");
    git(&b.repo, &["worktree", "add", "-q", "-b", "inner", &text(&copy), "main"]);
    write(&copy.join("unsaved.ts"), "only here");
    assert!(b.close(b.host(json!({}))).contains("copia registrata"));
    assert_eq!(fs::read_to_string(copy.join("unsaved.ts")).expect("still there"), "only here");
    b.intact();
}

/// Commits made in a repository of its own inside the evidence folder are nowhere else.
#[test]
fn an_evidence_folder_with_a_repository_in_it_stays() {
    for kind in ["a clone", "a bare one", "a copy git has lost"] {
        let b = Bench::new();
        b.sql("DELETE FROM task_attempts; UPDATE tasks SET assigned_topic_id = NULL");
        let inner = b.evidence.join("try/copy");
        let origin = text(&b.base.join("origin.git"));
        match kind {
            "a clone" => {
                git(&b.base, &["clone", "-q", &origin, &text(&inner)]);
                commit(&inner, "only-here");
            }
            "a bare one" => drop(git(&b.base, &["clone", "-q", "--bare", &origin, &text(&inner)])),
            _ => {
                write(&inner.join(".git"), "gitdir: /nowhere/.git/worktrees/gone\n");
                write(&inner.join("only-here"), "x");
            }
        }
        let note = b.close(b.host(json!({})));
        assert!(note.contains("contiene un repository git"), "{kind}: {note}");
        assert!(inner.exists(), "{kind}");
        b.intact();
    }
}

/// The name of one file can be the start of another's: each attachment still opens.
#[test]
fn an_attachment_whose_name_starts_like_another_is_kept_too() {
    let b = Bench::new();
    let longer = b.evidence.join("after.png.orig");
    write(&longer, "first");
    b.sql(&format!("INSERT INTO task_comments VALUES ('n', 't', 'was {}', NULL)", text(&longer)));
    assert_eq!(b.close(b.host(json!({}))), "");
    let said = b.one("SELECT content FROM task_comments WHERE id = 'n'");
    assert_eq!(fs::read_to_string(said.strip_prefix("was ").expect("the path")).expect("it opens"), "first");
}

/// Measuring a big folder takes seconds, and somebody may open it meanwhile.
#[test]
fn whoever_enters_after_the_first_answer_still_holds_the_checkout() {
    let b = Bench::new();
    let (wt, asked, trash) = (text(&b.wt), Arc::new(std::sync::atomic::AtomicUsize::new(0)), b.base.join("trash"));
    let inside = wt.clone();
    let gate = CleanupGate::new(GateOptions {
        road: CleanupRoad::CardClose,
        mode: Box::new(|| GcMode::Saved),
        held: Box::new(|| None),
        db: Some(Db::new(Some(b.base.join("topics.db")), [SOLE_WRITER.to_string()])),
        trash: Some(Arc::new(move |path: &Path| fs::rename(path, &trash).map_err(|e| e.to_string()))),
        given_back: Box::new(|_| None),
        read_processes: Box::new(move || match asked.fetch_add(1, Ordering::SeqCst) {
            0 => Ok(Vec::new()),
            _ => Ok(vec![ProcessCwd { command: "zsh".into(), cwd: inside.clone() }]),
        }),
        own_ignored: Box::new(|_, _| topics_server_worktrees::ports::OwnIgnored::None),
        clock: topics_server_core::js::now_ms,
        report_dir: None,
    });
    let folder = CleanupFolder { path: wt, repo: text(&b.repo), branch: Some("work".into()), id: Some("w".into()), closed_card: Some("t".into()) };
    assert_eq!(gate.unsaved(&folder, false), None);
    assert_eq!(gate.remove(&folder).as_deref(), Some("processo nella cartella: zsh"));
    b.intact();
}

#[test]
fn a_land_that_still_runs_is_waited_for_and_an_open_card_is_left_alone() {
    let b = Bench::new();
    assert_eq!(b.close(b.host(json!({ "landsAhead": 3 }))), "");
    assert!(!b.wt.exists() && !b.evidence.exists());

    let b = Bench::new();
    b.sql("UPDATE tasks SET status = 'review'");
    let host = Arc::new(b.host(json!({})));
    let closer = b.closer(&host);
    closer.close("t");
    closer.close_leftovers();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(host.taken(), Vec::<String>::new());
    b.intact();
}

/// Closed while the server was down: the next round finds the folder by itself.
#[test]
fn the_evidence_left_by_a_server_that_was_down_goes_at_the_next_round() {
    let b = Bench::new();
    let host = Arc::new(b.host(json!({})));
    b.closer(&host).close_leftovers();
    let end = Instant::now() + Duration::from_secs(60);
    // The two go one after the other: on Windows the folder is still there when the evidence is not.
    while !(gone(&b.evidence) && gone(&b.wt)) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!b.evidence.exists() && !b.wt.exists());
}

/// An archived chat's folder goes by the same closer (WORKTREE-23): not while a
/// terminal works in it, and at the next round when the server was down.
#[test]
fn an_archived_chat_loses_its_folder_at_the_next_round_and_an_open_one_keeps_it() {
    let b = Bench::new();
    b.sql(
        "ALTER TABLE subagents ADD COLUMN parent_session_key TEXT;
         ALTER TABLE subagents ADD COLUMN adopted_at TEXT;
         INSERT INTO topics VALUES ('gone', NULL, NULL, 1, 'kg'), ('open', NULL, NULL, 0, 'ko');
         UPDATE tasks SET status = 'review';",
    );
    let folder = |id: &str| b.base.join("data/media/chat-evidence").join(id);
    write(&folder("gone").join("frame.png"), "png");
    write(&folder("open").join("frame.png"), "png");

    let host = Arc::new(b.host(json!({ "liveCwds": [text(&folder("gone"))] })));
    b.closer(&host).close_chat("gone");
    std::thread::sleep(Duration::from_millis(300));
    assert!(folder("gone").exists());

    let host = Arc::new(b.host(json!({})));
    b.closer(&host).close_leftovers();
    let end = Instant::now() + Duration::from_secs(60);
    while !gone(&folder("gone")) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!folder("gone").exists() && folder("open").exists());
}

/// @covers WORKTREE-22
#[test]
fn a_dispatcher_that_does_not_answer_is_not_a_turn_and_is_asked_again() {
    let b = Bench::new();
    git(&b.repo, &["merge", "-q", "--no-ff", "--no-edit", "work"]);
    git(&b.repo, &["push", "-q", "origin", "main", ":work"]);
    let host = b.host(json!({}));
    // Silent for more questions than the closer has attempts.
    host.silent.store(5, Ordering::SeqCst);
    assert_eq!(b.close(host), "");
    assert!(!b.wt.exists() && !b.evidence.exists());
}

/// @covers WORKTREE-22
#[test]
fn a_card_whose_dispatcher_never_answers_says_that_and_nothing_more() {
    let b = Bench::new();
    let host = b.host(json!({}));
    host.silent.store(u32::MAX, Ordering::SeqCst);
    let note = b.close(host);
    assert!(note.contains("il dispatcher non ha risposto"), "{note}");
    assert!(!note.contains("ancora in corso"), "{note}");
    b.intact();
}

/// A folder a person has just taken back from Topics' own Trash: the answer comes before
/// its processes are read, its name is tried or a line is written for it.
///
/// @covers WORKTREE-09
#[test]
fn a_checkout_given_back_is_left_alone_before_anything_is_tried() {
    let b = Bench::new();
    let (wt, reports, trash) = (text(&b.wt), b.base.join("reports"), b.base.join("trash"));
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (given, read) = (wt.clone(), asked.clone());
    let gate = CleanupGate::new(GateOptions {
        road: CleanupRoad::Gc,
        mode: Box::new(|| GcMode::Saved),
        held: Box::new(|| None),
        db: Some(Db::new(Some(b.base.join("topics.db")), [SOLE_WRITER.to_string()])),
        trash: Some(Arc::new(move |path: &Path| fs::rename(path, &trash).map_err(|e| e.to_string()))),
        given_back: Box::new(move |path| (text(path) == given).then(|| "a person has it".to_owned())),
        read_processes: Box::new(move || {
            read.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
        }),
        own_ignored: Box::new(|_, _| topics_server_worktrees::ports::OwnIgnored::None),
        clock: topics_server_core::js::now_ms,
        report_dir: Some(reports.clone()),
    });
    let folder = CleanupFolder { path: wt, repo: text(&b.repo), branch: Some("work".into()), id: Some("w".into()), closed_card: Some("t".into()) };
    for preview in [true, false] {
        assert_eq!(gate.unsaved(&folder, preview).as_deref(), Some("a person has it"), "preview: {preview}");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 0, "nobody was looked for");
    assert!(!reports.join("removals.jsonl").exists() && b.wt.exists());
}

const CHATS: &str = "ALTER TABLE subagents ADD COLUMN parent_session_key TEXT;
     ALTER TABLE subagents ADD COLUMN adopted_at TEXT;
     UPDATE tasks SET status = 'review';
     INSERT INTO topics VALUES ('gone', NULL, NULL, 1, 'kg'), ('last', NULL, NULL, 1, 'kl');";

fn until_gone(folders: &[&Path]) {
    let end = Instant::now() + Duration::from_secs(60);
    while !folders.iter().all(|folder| gone(folder)) && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(folders.iter().all(|folder| gone(folder)), "{folders:?}");
}

/// @covers WORKTREE-23
///
/// What is still to run or to be sent keeps its files: they go to the attachments of the
/// chat, and the job, the wait, the bar and the queued message name them there.
#[test]
fn what_is_still_to_run_or_to_be_sent_keeps_its_files_when_the_chat_is_archived() {
    let b = Bench::new();
    b.sql(CHATS);
    b.sql(
        "ALTER TABLE tasks ADD COLUMN bar TEXT;
         CREATE TABLE scheduled_jobs (action_json TEXT);
         CREATE TABLE local_waits (target TEXT);
         CREATE TABLE waiting_messages (text TEXT, body TEXT);",
    );
    let media = b.base.join("data").join("media");
    let folder = media.join("chat-evidence").join("gone");
    let named = ["prompted.png", "watched.bin", "bar.png", "queued.png", "queued.mp4"];
    for file in named.iter().chain(&["frame.png"]) {
        write(&folder.join(file), file);
    }
    let at = |n: usize| text(&folder.join(named[n]));
    let db = Connection::open(b.base.join("topics.db")).expect("db");
    db.execute("INSERT INTO scheduled_jobs VALUES (?1)", [json!({ "kind": "agent", "prompt": format!("Compare with {}", at(0)) }).to_string()]).expect("job");
    db.execute("INSERT INTO local_waits VALUES (?1)", [at(1)]).expect("wait");
    db.execute("UPDATE tasks SET bar = ?1", [format!("Matches {}", at(2))]).expect("bar");
    db.execute("INSERT INTO waiting_messages VALUES (?1, ?2)", [at(3), json!({ "media": [at(4)] }).to_string()]).expect("queued");

    b.closer(&Arc::new(b.host(json!({})))).close_chat("gone");
    until_gone(&[&folder]);

    let kept = media.join("chat-attachments").join("gone");
    for (file, stored) in named.into_iter().zip([
        "SELECT json_extract(action_json, '$.prompt') FROM scheduled_jobs",
        "SELECT target FROM local_waits",
        "SELECT bar FROM tasks",
        "SELECT text FROM waiting_messages",
        "SELECT json_extract(body, '$.media[0]') FROM waiting_messages",
    ]) {
        assert_eq!(fs::read_to_string(kept.join(file)).expect(file), file);
        assert!(b.one(stored).ends_with(&text(&kept.join(file))), "{file}: {}", b.one(stored));
    }
    assert!(!kept.join("frame.png").exists());
}

/// @covers WORKTREE-22
/// @covers WORKTREE-23
///
/// The server looks for what was left over at every start: a folder that a person took out
/// of the Trash is not, until the chat or the card closes again.
#[test]
fn a_folder_taken_out_of_the_trash_is_not_taken_again_at_the_next_start() {
    let b = Bench::new();
    b.sql(CHATS);
    b.sql("UPDATE tasks SET status = 'done'");
    let folder = |id: &str| b.base.join("data/media/chat-evidence").join(id);
    write(&folder("gone").join("frame.png"), "png");
    let closer = b.closer(&Arc::new(b.host(json!({}))));
    closer.close_leftovers();
    until_gone(&[&folder("gone"), &b.evidence, &b.wt]);

    fs::rename(b.base.join("trash/gone"), folder("gone")).expect("the chat's, taken back");
    fs::rename(b.base.join("trash/t"), &b.evidence).expect("the card's, taken back");
    closer.close_leftovers();
    // One at a time and in order: once this one is gone the two before it were judged.
    write(&folder("last").join("frame.png"), "png");
    closer.close_chat("last");
    until_gone(&[&folder("last")]);
    assert!(folder("gone").join("frame.png").exists() && b.evidence.join("frame.png").exists());

    closer.close_chat("gone");
    until_gone(&[&folder("gone")]);
}
