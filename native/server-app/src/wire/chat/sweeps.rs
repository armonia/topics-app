//! Two sweeps on a timer: the chats that said they are done are archived, and
//! the idle checkouts of native chats are removed.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::Method;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_chat::api::{declared_wait, open_questions, TurnLedger};
use topics_server_chat::external::finished_session_archive::{finished_session_keys, has_open_todos, session_is_live, sweep_finished_sessions, LiveProbes};
use topics_server_chat::external::request_audit::{ChatRequestAudit, Judged};
use topics_server_metering::review::api as review;
use topics_server_chat::ports::{Checkouts, GitOut};
use topics_server_chat::api::ResumeRefusal;
use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_chat::resume::native_chat_sweep::{NativeChatSweeper, SweepGate, SweepOptions, NATIVE_CHAT_SWEEP_EVERY_MS};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_fleet::api::commands::{Commands, Status};
use topics_server_shared::server::subagent_store::parent_has_pending_results;
use topics_server_shared::shared::sha1::sha1_hex;
use topics_server_shared::shared::direct_endpoints::is_direct_provider_name;
use topics_server_worktrees::api as wt;

use super::git::{read_git, Changes};
use super::ports::Role;
use super::resume::open_connection;
use super::route;
use super::state::lock;
use crate::wire::chat_around::close_state::{finished_phrases, Closing};
use crate::wire::chat_around::AskPictures;
use crate::wire::review::reviewer_tools::{Machine, Policy};
use crate::wire::worktrees::cleanup_gate;
use crate::App;
use topics_server_chat::ports::ResumeRole;

const FINISHED_EVERY: Duration = Duration::from_secs(5 * 60);
const CHECKOUTS_FIRST_AFTER: Duration = Duration::from_secs(5 * 60);
const CHECKOUTS_TICK: Duration = Duration::from_secs(10 * 60);

/// The sessions with a turn open or a stream running.
pub(crate) fn busy_sessions(app: &App) -> Vec<String> {
    app.services
        .find::<Mutex<TurnLedger>>()
        .map(|l| lock(&l).snapshot().open.into_iter().map(|s| s.session_key).collect())
        .unwrap_or_default()
}

struct Probes<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
}

impl LiveProbes for Probes<'_> {
    fn turn_running(&self, session_key: &str) -> bool {
        busy_sessions(self.app).iter().any(|s| s == session_key)
            || self.app.services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    /// A CLI may hold background work of its own. When nobody here can say its
    /// process is gone, the chat counts as live: it is not archived on a guess.
    fn cli_background(&self, session_key: &str) -> bool {
        let provider: Option<String> = self
            .db
            .query_row("SELECT provider FROM topics WHERE session_key = ?", [session_key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
            .flatten();
        if provider.as_deref().is_some_and(is_direct_provider_name) {
            return false;
        }
        match self.app.services.find::<Registry>() {
            Some(registry) => registry.child_alive_for_sweep(session_key) == Some(true),
            None => true,
        }
    }

    fn child_agent(&self, session_key: &str) -> bool {
        let found: Result<i64, _> = self.db.query_row("SELECT COUNT(*) FROM subagents WHERE parent_session_key = ? AND state = 'running'", [session_key], |r| r.get(0));
        found.map_or(true, |n| n > 0) || parent_has_pending_results(self.db, session_key)
    }

    fn command_running(&self, session_key: &str) -> bool {
        let rows = self.app.services.find::<Commands>().map(|c| c.running_rows()).unwrap_or_default();
        rows.iter().any(|r| r.status == Status::Running && r.cmd.as_ref().is_some_and(|c| c.session_key == session_key))
    }

    fn open_todos(&self, session_key: &str) -> bool {
        has_open_todos(self.db, session_key, &Changes::new(self.app.clone())).unwrap_or(true)
    }
}

/// The sessions, among the chats about to be archived, whose own checkout still
/// holds uncommitted work. A git that does not answer counts as unsaved; a chat
/// with no checkout of its own is not read.
fn sessions_with_unsaved_work(db: &Connection, archivable: &HashSet<String>) -> Result<HashSet<String>, String> {
    let list = || -> topics_server_core::rusqlite::Result<Vec<(String, String, String)>> {
        let mut query = db.prepare("SELECT t.id, t.session_key, w.abs_path FROM topics t JOIN worktrees w ON w.id = t.worktree_id WHERE t.archived = 0")?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect();
        rows
    };
    let mut unsaved = HashSet::new();
    for (topic, session_key, path) in list().map_err(|e| e.to_string())? {
        // A folder that is gone holds nothing to lose.
        if !archivable.contains(&topic) || !Path::new(&path).exists() {
            continue;
        }
        let (code, stdout) = read_git(&path, &["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"]);
        if code != 0 || !wt::real_dirt_paths(&stdout).is_empty() {
            unsaved.insert(session_key);
        }
    }
    Ok(unsaved)
}

/// The one line of the request check, as an assistant row carrying its machine
/// mark: the chat no longer reads as closable.
fn say_missing(app: &Arc<App>, handle: &Handle, session_key: &str, line: &str) -> Result<(), String> {
    let prompt = app.services.find::<PromptService>().ok_or("server-prompt::service::PromptService")?;
    let db = open_connection(app)?;
    let topic: String = db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).map_err(|e| e.to_string())?;
    let (at, said) = (session_key.to_string(), line.to_string());
    let blocks = json!([{ "kind": "request-audit", "text": line }]);
    let stored = handle
        .block_on(app.ctx.db.write(move |db| Ok(prompt.thread(db).append_local_message(&at, "assistant", &said, &Default::default(), Some(&blocks), None))))
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let message = json!({ "id": stored.get("id"), "role": "assistant", "content": line, "timestamp": stored.get("timestamp") });
    app.ctx.events.publish(json!({ "type": "message", "sessionKey": session_key, "message": message }));
    app.ctx.events.publish(json!({
        "type": "message:new", "topicId": topic, "sessionKey": session_key, "role": "assistant", "messageId": stored.get("id"), "content": line, "preview": line,
    }));
    Ok(())
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

/// The model that reads this chat before its archive: the one that reviews the cards of its project, and only where
/// the person turned the automatic review on. `None`: nobody reads it, and nobody finds a bill they did not ask for.
fn reader_of(db: &Connection, session_key: &str) -> Option<String> {
    let path: Option<String> = db.query_row("SELECT project_path FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).ok()?;
    let board = topics_server_usage::projects::project_id_for_path(&path.filter(|p| !p.is_empty())?);
    let rules = topics_server_tasks::side::cards::workflow::read_workflow_rules(db, &board).ok()?;
    if rules.scheduled_review_minutes <= 0 {
        return None;
    }
    let models: review::SenseModels = serde_json::from_value(serde_json::to_value(&rules.reviewer_models).ok()?).ok()?;
    Some(review::sense_model_for(None, &models, &Policy))
}

/// One reviewer session, with no tools, asked whether every request has an answer.
fn judge_chat(app: &Arc<App>, handle: &Handle, model: &str, prompt: &str, nonce: &str) -> Judged {
    let run = || -> Result<Judged, String> {
        let dir = app.ctx.home.join("tmp").join(format!("request-audit-{nonce}"));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let verdict = review::run_sense(prompt, model, &dir, nonce, &Machine::of(app, handle.clone()));
        let _ = std::fs::remove_dir_all(&dir);
        Ok(match serde_json::to_value(verdict).map_err(|e| e.to_string())? {
            v if v["kind"] == "ok" => Judged::Ok(strings(&v["requests"])),
            v if v["kind"] == "reject" => Judged::Missing {
                why: v["why"].as_str().unwrap_or_default().to_string(),
                missing: strings(&v["missing"]),
                requests: strings(&v["requests"]),
            },
            v => Judged::Unmeasured(v["why"].as_str().unwrap_or("no verdict").to_string()),
        })
    };
    run().unwrap_or_else(Judged::Unmeasured)
}

fn finished_pass(app: &Arc<App>, handle: &Handle, audit: &mut ChatRequestAudit) -> Result<(), String> {
    let db = open_connection(app)?;
    let phrases = finished_phrases(&db);
    if phrases.is_empty() {
        return Ok(());
    }
    let closing = app.services.get::<Closing>();
    // Read first: the sweep then judges turns and verdicts as they are after git answered.
    let unsaved = sessions_with_unsaved_work(&db, &closing.archivable()?)?;
    let archivable = closing.archivable()?;
    let probes = Probes { app, db: &db };
    let archive = |id: &str| {
        let answer = handle.block_on(route::send(app, Method::DELETE, &format!("/api/topics/{id}"), json!({ "archived": true }).to_string()))?;
        if answer.status().is_success() {
            return Ok(());
        }
        let status = answer.status();
        let body = handle.block_on(axum::body::to_bytes(answer.into_body(), 4096)).unwrap_or_default();
        Err(format!("DELETE answered {status}: {}", String::from_utf8_lossy(&body)))
    };
    let busy = |key: &str| unsaved.contains(key) || session_is_live(&probes, key);
    let mut asked = finished_session_keys(&db, &archivable, now_ms()).map_err(|e| e.to_string())?;
    asked.retain(|key| !busy(key));
    let say = |key: &str, line: &str| {
        if let Err(error) = say_missing(app, handle, key, line) {
            eprintln!("[request-audit] {key}: the line was not written: {error}");
        }
    };
    let log = |line: String| eprintln!("{line}");
    let mut readers: HashMap<String, Vec<String>> = HashMap::new();
    for key in &asked {
        if let Some(model) = reader_of(&db, key) {
            readers.entry(model).or_default().push(key.clone());
        }
    }
    let mut held = HashSet::new();
    for (model, chats) in &readers {
        held.extend(audit.held(&db, chats, &review::new_sense_nonce, &|prompt, nonce| judge_chat(app, handle, model, prompt, nonce), &say, &log));
    }
    // Judging takes time: verdicts and probes are read again, and only a chat that was asked about goes.
    let archivable = closing.archivable()?;
    let keep = |key: &str| held.contains(key) || !asked.iter().any(|a| a == key) || busy(key);
    let done = sweep_finished_sessions(&db, &phrases, &archivable, now_ms(), &keep, &archive, &|line| eprintln!("{line}")).map_err(|e| e.to_string())?;
    if !done.is_empty() {
        eprintln!("[finished-session] {} chat(s) archived", done.len());
    }
    Ok(())
}

struct Folders {
    scratch: PathBuf,
}

impl Checkouts for Folders {
    fn salvage(&self, path: &Path, repo: &Path) -> Option<String> {
        topics_server_worktrees::api::salvage_checkout(path, repo)
    }
    fn git(&self, cwd: &Path, args: &[&str]) -> GitOut {
        // `worktree remove` and the salvage write: not the read-only door.
        if args.iter().any(|a| matches!(*a, "worktree" | "commit-tree" | "update-ref")) {
            return match std::process::Command::new("git").arg("-C").arg(cwd).args(args).output() {
                Ok(out) => GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into_owned() },
                Err(error) => GitOut { code: -1, stdout: error.to_string() },
            };
        }
        let (code, stdout) = read_git(&cwd.to_string_lossy(), args);
        GitOut { code, stdout }
    }
    fn scratch_dir(&self) -> PathBuf {
        self.scratch.clone()
    }
    fn scratch_id(&self, session_key: &str) -> String {
        sha1_hex(session_key.as_bytes())[..16].to_string()
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        topics_server_tasks::side::cards::worktree_discard::worktree_repo_of(path)
    }
}

/// `scratchDir("native-chat")` under the worktree root: the environment, then
/// the setting, then `<topics home>/worktrees`.
fn scratch_dir(db: &Connection) -> PathBuf {
    let from_env = std::env::var("TOPICS_WORKTREES_DIR").ok().filter(|d| !d.is_empty()).map(PathBuf::from);
    let chosen = || {
        let raw: Option<String> = db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get(0)).ok().flatten();
        raw.map(|r| PathBuf::from(r.trim())).filter(|p| p.is_absolute())
    };
    from_env.or_else(chosen).unwrap_or_else(|| topics_server_core::dirs::topics_home().join("worktrees")).join("_scratch").join("native-chat")
}

pub(super) fn start(app: Arc<App>, handle: Handle) {
    let finished = app.clone();
    std::thread::Builder::new().name("finished-chats".into()).spawn(move || {
        let mut audit = ChatRequestAudit::default();
        loop {
            std::thread::sleep(FINISHED_EVERY);
            if let Err(error) = finished_pass(&finished, &handle, &mut audit) {
                eprintln!("[finished-session] sweep failed: {error}");
            }
        }
    }).expect("a thread starts");
    // A quiet copy shares the folders with the real server: it removes none.
    if Role(&app).refusal() == Some(ResumeRefusal::Quiet) {
        Role(&app).quiet_skip("native-chat checkout sweep");
        Role(&app).quiet_skip("pinning missed waits (open questions)");
        return;
    }
    let restarted = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = pin_missed(&restarted) {
            eprintln!("[open-questions] the missed waits were not pinned: {error}");
        }
    });
    std::thread::Builder::new().name("chat-checkouts".into()).spawn(move || {
        let sweeper = NativeChatSweeper::new(NATIVE_CHAT_SWEEP_EVERY_MS);
        let gate = Arc::new(NativeChatGate(cleanup_gate(&app.ctx.db, wt::CleanupRoad::NativeChat)));
        std::thread::sleep(CHECKOUTS_FIRST_AFTER);
        loop {
            let locks = app.services.get::<NativeChatLocks>();
            match open_connection(&app) {
                Ok(db) => {
                    let folders = Folders { scratch: scratch_dir(&db) };
                    let live = || busy_sessions(&app);
                    let listed = gate.clone();
                    let options = SweepOptions { list_only: Arc::new(move || listed.0.list_only()), gate: Some(gate.clone()), ..SweepOptions::default() };
                    if let Some(report) = sweeper.maybe_sweep(&folders, &locks, &live, options) {
                        eprintln!("[native-chat-sweep] {report:?}");
                    }
                }
                Err(error) => eprintln!("[native-chat-sweep] no database: {error}"),
            }
            std::thread::sleep(CHECKOUTS_TICK);
        }
    }).expect("a thread starts");
}

/// A restart cuts turn ends: the reports already saved are read again (OPENQ-14).
fn pin_missed(app: &Arc<App>) -> Result<(), String> {
    let text = |e: topics_server_core::rusqlite::Error| e.to_string();
    let db = open_connection(app).map_err(|e| e.to_string())?;
    for topic in declared_wait::pin_missed_waits(&db, &AskPictures, now_ms()).map_err(text)? {
        let questions = open_questions::list_open_questions(&db, &AskPictures, &topic).map_err(text)?;
        app.ctx.events.publish(json!({ "type": "open-questions:updated", "topicId": topic, "questions": questions }));
    }
    Ok(())
}

/// The native-chat road's gate: the mode in force, the rule and the Trash.
struct NativeChatGate(wt::CleanupGate);

impl NativeChatGate {
    fn folder(path: &Path, repo: &Path, branch: Option<&str>) -> wt::CleanupFolder {
        let text = |p: &Path| p.to_string_lossy().into_owned();
        wt::CleanupFolder { path: text(path), repo: text(repo), branch: branch.map(str::to_owned), id: None, closed_card: None }
    }
}

impl SweepGate for NativeChatGate {
    fn begin(&self) {
        self.0.begin();
    }
    fn unsaved(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String> {
        self.0.unsaved(&Self::folder(path, repo, branch), false)
    }
    fn remove(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String> {
        self.0.remove(&Self::folder(path, repo, branch))
    }
    fn report(&self, kept: &[(PathBuf, Cow<'static, str>)]) {
        let mut reasons: Vec<(String, usize)> = Vec::new();
        for (_, why) in kept {
            match reasons.iter_mut().find(|(known, _)| known == why) {
                Some(entry) => entry.1 += 1,
                None => reasons.push((why.to_string(), 1)),
            }
        }
        let folders: Vec<wt::KeptFolder> =
            kept.iter().map(|(path, why)| wt::KeptFolder { path: path.to_string_lossy().into_owned(), reason: why.to_string() }).collect();
        self.0.report(&reasons, &folders);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No project, or a project whose automatic review is off: nobody asked for a reading, so no model is paid for one.
    ///
    /// @covers KANBAN-REVIEW-REQUESTS-03
    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_is_read_only_where_the_review_is_on_and_by_its_model() {
        let app = crate::wire::nodes::test_app("finished-reader");
        let board = topics_server_usage::projects::project_id_for_path("/p/on");
        app.ctx
            .db
            .write(move |db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES
                       ('on','on','on','s:on','/p/on','x','x'), ('off','off','off','s:off','/p/off','x','x'), ('none','none','none','s:none',NULL,'x','x');
                     INSERT INTO board_workflow_rules (scope, reviewer_models, updated_at) VALUES ('*', '{\"primary\":\"claude-opus-9\"}', 'x');",
                )?;
                db.execute("INSERT INTO board_workflow_rules (scope, scheduled_review_minutes, updated_at) VALUES (?1, 120, 'x')", [board])
            })
            .await
            .expect("chats");
        let db = open_connection(&app).expect("database");
        let read = ["s:on", "s:off", "s:none"].map(|key| reader_of(&db, key));
        assert_eq!(read, [Some("claude-opus-9".to_string()), None, None]);
    }

    /// The archive follows the close verdict, not the words: a chat that only
    /// declared itself done goes, one still waiting stays whatever it said.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_sweep_archives_what_the_close_verdict_calls_archivable() {
        let app = crate::wire::nodes::test_app("finished-verdict");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('d','d','d','s:d','x','x'), ('w','w','w','s:w','x','x');
                     INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES
                       ('md','s:d','assistant','Finished.','2026-01-01T10:00:00.000Z',0),
                       ('mw','s:w','assistant','You can close this.','2026-01-01T10:00:00.000Z',0);
                     INSERT INTO chat_close_declarations (topic_id, state, waits_json, declared_at) VALUES
                       ('d','closable','[]','2026-01-01T10:00:01.000Z'),
                       ('w','waiting','[{\"key\":\"person:someone\",\"kind\":\"person\",\"label\":\"someone\"}]','2026-01-01T10:00:01.000Z');",
                )
            })
            .await
            .expect("chats");

        let (inside, handle) = (app.clone(), tokio::runtime::Handle::current());
        std::thread::spawn(move || finished_pass(&inside, &handle, &mut ChatRequestAudit::default())).join().expect("thread").expect("pass");

        let archived: Vec<String> = app
            .ctx
            .db
            .read(|db| db.prepare("SELECT id FROM topics WHERE archived = 1")?.query_map([], |r| r.get(0))?.collect())
            .await
            .expect("read");
        assert_eq!(archived, vec!["d".to_string()]);
    }

    /// A checkout with uncommitted work, and one that git cannot read, keep their chat open.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_whose_checkout_holds_uncommitted_work_is_not_archived() {
        let app = crate::wire::nodes::test_app("unsaved");
        let folder = |name: &str| app.ctx.home.join(name);
        for name in ["clean", "dirty", "broken"] {
            std::fs::create_dir_all(folder(name)).unwrap();
            if name != "broken" {
                assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(folder(name)).status().unwrap().success());
            }
        }
        std::fs::write(folder("dirty").join("work.txt"), "half done").unwrap();
        let db = open_connection(&app).unwrap();
        db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        for name in ["clean", "dirty", "broken", "gone"] {
            let path = folder(name).to_string_lossy().into_owned();
            db.execute("INSERT INTO worktrees (id, project_id, name, mode, abs_path, created_at, updated_at) VALUES (?1, 'p', ?1, 'branch', ?2, 'x', 'x')", [name, &path]).unwrap();
            db.execute("INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES (?1, ?1, ?1, 'sk-' || ?1, ?1, 'x', 'x')", [name]).unwrap();
        }
        let all: HashSet<String> = ["clean", "dirty", "broken", "gone"].map(String::from).into();
        let unsaved = sessions_with_unsaved_work(&db, &all).unwrap();
        assert_eq!(unsaved, ["sk-dirty", "sk-broken"].map(String::from).into());
        assert!(sessions_with_unsaved_work(&db, &HashSet::new()).unwrap().is_empty());
    }

    #[test]
    fn the_folder_of_a_chat_is_named_with_sha1() {
        assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(sha1_hex(&[b'a'; 64]), "0098ba824b5c16427bd7a1122a5a442a25ec644d");
    }
}
