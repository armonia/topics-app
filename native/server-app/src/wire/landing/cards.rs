//! The flows' doors on cards (`ports::flow`): the store, the card service, the
//! attempts and the rules of a thread. Reads go through [`Board`], writes
//! through its one writer.

use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_landing::ports::flow::*;
use topics_server_landing::ports::{ThreadComment, ThreadRules};
use topics_server_review::api::checks::is_held_by_bounce_cap;
use topics_server_tasks::ports::QueryPorts as _;
use topics_server_tasks::pure::{board_contract, board_questions, comment_author, task_labels};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::side::runs::attempts::{self, FinishAttemptPatch};
use topics_server_tasks::{AddCommentArgs, ListTasksInput, ReviewDecisionArgs, TaskService, UpdateArgs};

use super::super::review::{on_board, ChecksGate};
use super::super::shared::SharedPorts;
use super::super::tasks::Board;
use super::{records, LandingHost};

/// The only tables the flows write through [`FlowStore`].
const STORE_TABLES: [&str; 3] = ["pending_deliveries", "scheduled_review_judgments", "scheduled_review_outcomes"];
const STORE_BUSY: Duration = Duration::from_secs(5);

pub(super) struct CardPorts {
    host: LandingHost,
    store: Mutex<Option<Connection>>,
}

/// A connection that can write [`STORE_TABLES`] and nothing else.
fn open_store(host: &LandingHost) -> Result<Connection, String> {
    let file: String = host
        .ctx
        .db
        .read_blocking(|c| c.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get(0)))
        .map_err(|e| e.to_string())?;
    if file.is_empty() {
        return Err("the database has no file".into());
    }
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(STORE_BUSY).map_err(|e| e.to_string())?;
    db.authorizer(Some(|context: AuthContext<'_>| {
        if context.accessor.is_some() {
            return Authorization::Allow;
        }
        let table = match context.action {
            AuthAction::Insert { table_name } | AuthAction::Delete { table_name } => table_name,
            AuthAction::Update { table_name, .. } => table_name,
            AuthAction::Read { .. }
            | AuthAction::Select
            | AuthAction::Function { .. }
            | AuthAction::Transaction { .. }
            | AuthAction::Savepoint { .. }
            | AuthAction::Recursive => return Authorization::Allow,
            AuthAction::Pragma { pragma_value: None, .. } | AuthAction::Pragma { pragma_name: "table_info", .. } => return Authorization::Allow,
            _ => return Authorization::Deny,
        };
        if STORE_TABLES.contains(&table) {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }));
    Ok(db)
}

impl CardPorts {
    pub(super) fn new(host: LandingHost) -> Self {
        Self { host, store: Mutex::new(None) }
    }

    fn board(&self) -> Result<Arc<Board>, String> {
        self.host.find::<Board>("server-tasks::TaskService")
    }

    fn read<T>(&self, query: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T>) -> Result<T, String> {
        self.board()?.read(query).map_err(|e| e.message)
    }

    fn write<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        let board = self.board()?;
        self.host.within(|| on_board(board, change))
    }

    /// The turn of the board's one writer, held until the guard is dropped, so
    /// the store never writes beside it. `None`: this thread holds it already,
    /// or there is no runtime, and SQLite's own lock is what serialises.
    fn writer_turn(&self) -> Option<mpsc::Sender<()>> {
        if Board::writing() {
            return None;
        }
        let runtime = self.host.runtime.clone()?;
        let db = self.host.ctx.db.clone();
        let (ready, is_ready) = mpsc::channel();
        let (done, is_done) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            let held = runtime.block_on(db.write(move |_| {
                let _ = ready.send(());
                // Ends when the guard is dropped.
                let _ = is_done.recv();
                Ok(())
            }));
            if let Err(error) = held {
                eprintln!("[landing] writer turn: {error}");
            }
        });
        is_ready.recv().ok()?;
        Some(done)
    }
}

impl FlowStore for CardPorts {
    fn with(&self, work: &mut dyn FnMut(&Connection)) {
        let _turn = self.writer_turn();
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        if store.is_none() {
            *store = open_store(&self.host).map_err(|e| eprintln!("[landing] flow store: {e}")).ok();
        }
        if let Some(db) = store.as_ref() {
            work(db);
        }
    }
}

impl FlowCards for CardPorts {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Option<CardBundle> {
        let found = self.read(|svc| svc.get(task_id, project_id)).map_err(|e| eprintln!("[landing] card: {e}")).ok()??;
        reshape!(found).map_err(|e| eprintln!("[landing] card: {e}")).ok()
    }

    fn retract(&self, change: &Retraction<'_>) -> Result<Value, String> {
        let args: UpdateArgs = reshape!(json!({
            "taskId": change.task_id, "actor": "human", "by": "system", "projectId": change.project_id,
            "patch": { "status": change.status }, "statusReason": change.status_reason,
        }))?;
        reshape!(self.write(move |svc| svc.update(&args))?)
    }

    fn add_comment(&self, note: &FlowNote<'_>) -> Result<(), String> {
        let args = AddCommentArgs {
            task_id: note.task_id.into(),
            author: note.author.into(),
            content: note.content.into(),
            kind: note.kind.map(Into::into),
            replaces: note.replaces.map(Value::from),
            once: note.once.then_some(true),
            ..Default::default()
        };
        self.write(move |svc| svc.add_comment(&args).map(drop))
    }

    fn set_land_intent(&self, task_id: &str, who: Option<&str>) -> Result<(), String> {
        let board = self.board()?;
        self.host.within(|| records::set_land_intent(&board, task_id, who, false)).map(drop)
    }

    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Value, String> {
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "humanAsk": human_ask },
        }))?;
        reshape!(self.write(move |svc| svc.update(&args))?)
    }

    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
        let board = self.board()?;
        self.host.within(|| records::settle_landed(&board, task_id, reason))
    }

    fn approve(&self, task_id: &str, project_id: &str, by: &str) -> Result<Value, String> {
        let args = ReviewDecisionArgs {
            task_id: task_id.into(),
            by: by.into(),
            decision: "approve".into(),
            project_id: Some(project_id.into()),
            ..Default::default()
        };
        reshape!(self.write(move |svc| svc.review_decision(&args))?)
    }

    fn clear_checks_commit(&self, task_id: &str) -> Result<(), String> {
        let id = task_id.to_string();
        self.write(move |svc| svc.clear_checks_commit(&id).map(drop))
    }

    fn record_checks(&self, record: &ChecksRecord<'_>) -> Result<Value, String> {
        let args = serde_json::to_value(record).map_err(|e| e.to_string())?;
        reshape!(self.write(move |svc| svc.record_checks(&args))?)
    }

    fn board_settings(&self, project_id: &str) -> Result<BoardSettings, String> {
        reshape!(self.read(|svc| svc.get_board_settings(project_id))?)
    }

    /// `reviewer_models` travels as `[primary, fallback]`, `""` for the one not
    /// set; empty when the board sets neither.
    fn workflow_rules(&self, project_id: &str) -> Result<WorkflowRules, String> {
        let rules = self.read(|svc| read_workflow_rules(svc.db, project_id))?;
        let model = |name: &str| rules.reviewer_models.get(name).and_then(Value::as_str).unwrap_or("").to_string();
        let models = if rules.reviewer_models.is_empty() { Vec::new() } else { vec![model("primary"), model("fallback")] };
        Ok(WorkflowRules {
            person_paths: reshape!(&rules.person_paths)?,
            reviewer_covers: rules.reviewer_covers.clone(),
            reviewer_models: models,
            scheduled_review_minutes: rules.scheduled_review_minutes,
        })
    }

    fn list_review(&self) -> Vec<Value> {
        let input = ListTasksInput { scope: "all".into(), status: Some("review".into()), roots_only: Some(true), ..Default::default() };
        let listed = self.read(|svc| svc.list(&input)).and_then(|tasks| tasks.iter().map(|t| serde_json::to_value(t).map_err(|e| e.to_string())).collect());
        listed.unwrap_or_else(|e: String| {
            eprintln!("[landing] review list: {e}");
            Vec::new()
        })
    }

    /// Never without the gate: a light it knows belongs to a live round.
    fn clear_stale_checks_runs(&self) -> Result<Vec<String>, String> {
        let gate = self.host.find::<ChecksGate>("server-review::ChecksGate")?;
        self.write(move |svc| svc.clear_stale_checks_runs(&|id| gate.is_running(id)))
    }

    fn mark_review_person(&self, task_id: &str, commit: &str) -> Result<(), String> {
        let (id, commit) = (task_id.to_string(), commit.to_string());
        self.write(move |svc| {
            svc.db.execute("UPDATE tasks SET ai_review_person_commit = ? WHERE id = ?", [&commit, &id])?;
            Ok(())
        })
    }

    fn stamp_review_pass(&self, task_id: &str, at: &str) -> Result<(), String> {
        let (id, at) = (task_id.to_string(), at.to_string());
        self.write(move |svc| {
            svc.db.execute("UPDATE tasks SET ai_review_reminded_at = ? WHERE id = ?", [&at, &id])?;
            Ok(())
        })
    }
}

impl FlowAttempts for CardPorts {
    fn list(&self, task_id: &str) -> Result<Vec<Attempt>, String> {
        let rows = self.read(|svc| attempts::list(svc.db, task_id))?;
        Ok(rows.into_iter().map(|a| Attempt { id: a.id, state: a.state, topic_id: a.topic_id }).collect())
    }

    fn finish(&self, id: &str, state: &str, commit: Option<&str>, error: &str) -> Result<(), String> {
        let board = self.board()?;
        let id = id.to_string();
        let patch = FinishAttemptPatch { state: state.into(), commit: commit.map(Into::into), error: Some(error.into()), ..Default::default() };
        self.write(move |svc| attempts::finish(svc.db, &*board, &id, &patch).map(drop))
    }
}

impl ThreadRules for CardPorts {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        topics_server_shared::shared::workflow::ask_needs_person(&SharedPorts, text, class)
    }
    /// Without the board nothing can read the question: the card is held.
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool {
        let (Ok(board), Ok(comments)) = (self.board(), serde_json::to_value(thread)) else { return true };
        board.agent_ask_in_thread(&comments).is_some()
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        is_held_by_bounce_cap(description)
    }
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool {
        task_labels::who_closes(labels, checks_state) == "conductor"
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), comment.quiet)
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.to_string()
    }
}

/// `None`: the server without Bun launches no card, so a land that sends one
/// back has nobody to hand it to.
pub(super) fn dispatcher(_host: &LandingHost) -> Option<Arc<dyn FlowDispatcher>> {
    None
}

pub(super) fn missing(host: &LandingHost) -> Option<String> {
    if let Err(error) = host.find::<Board>("server-tasks::TaskService") {
        return Some(error.trim_start_matches("not wired: ").to_string());
    }
    // The store has no error to give: an unread flag would read as "not archived".
    open_store(host).err().map(|e| format!("server-core::Db (flow store: {e})"))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use topics_server_landing::ports::{BoardWrite, TaskBoard as _};
    use topics_server_tasks::side::runs::attempts::list as attempts_of;

    use super::*;
    use crate::App;

    struct Folder(std::path::PathBuf);

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn folder(name: &str) -> Folder {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-cards-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).unwrap();
        Folder(path)
    }

    /// An app on a database with the real schema, with one card in review.
    fn app(folder: &Folder) -> (Arc<App>, CardPorts) {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = topics_server_core::Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
            data_dir: data,
            home: folder.0.join("home"),
            caller: topics_server_core::Caller::unknown(),
        };
        let app = Arc::new(App { ctx: ctx.clone(), root: folder.0.clone(), port: 1, services: crate::Registry::default() });
        app.services.put(Arc::new(Board::new(app.clone())));
        let host = LandingHost { ctx, app: Arc::downgrade(&app), runner: Arc::default(), runtime: tokio::runtime::Handle::try_current().ok() };
        sql(&app, "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t1', 'p1', 'A card', 'review', '2026-01-01', '2026-01-01')");
        (app, CardPorts::new(host))
    }

    fn sql(app: &App, statement: &str) {
        let db = Connection::open(app.ctx.data_dir.join("topics.db")).unwrap();
        db.execute_batch(statement).unwrap();
    }

    fn value(app: &App, query: &str) -> Option<String> {
        app.ctx.db.read_blocking(|c| c.query_row(query, [], |r| r.get::<_, Option<String>>(0))).unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_note_and_the_land_intent_reach_the_card() {
        let dir = folder("note");
        let (app, ports) = app(&dir);
        ports.add_comment(&FlowNote { task_id: "t1", author: "system", content: "said once", once: true, ..Default::default() }).unwrap();
        ports.add_comment(&FlowNote { task_id: "t1", author: "system", content: "said once", once: true, ..Default::default() }).unwrap();
        assert_eq!(value(&app, "SELECT CAST(COUNT(*) AS TEXT) FROM task_comments WHERE content = 'said once'").as_deref(), Some("1"));
        ports.set_land_intent("t1", Some("human")).unwrap();
        assert_eq!(value(&app, "SELECT land_intent FROM tasks WHERE id = 't1'").as_deref(), Some("human"));
        assert_eq!(ports.get("t1", Some("p1")).unwrap().comments.len(), 1);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_conditional_write_holds_and_the_bounce_cap_keeps_the_card() {
        let dir = folder("cap");
        let (app, _) = app(&dir);
        let board = app.services.find::<Board>().unwrap();
        let cards = records::test_cards(board);
        let claim = |from: &str| BoardWrite::Card { id: "t1", set: vec![("priority", json!(4))], only_if: vec![("status", json!(from))] };
        assert_eq!(cards.write(&[claim("todo"), claim("review")]).unwrap(), vec![0, 1]);
        // Nobody bounced it yet: the description comes back as it is.
        assert_eq!(cards.cap_review_bounce("t1", "in_progress", "system").unwrap().description, None);
        for n in 0..3 {
            sql(&app, &format!("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('s{n}', 't1', 'dispatcher', 'review→in_progress', 'status', '2026-01-0{}')", n + 2));
        }
        let held = cards.cap_review_bounce("t1", "in_progress", "system").unwrap();
        assert!(held.held && held.description.unwrap().contains("3 volte"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_landed_card_is_closed_and_its_attempt_finished() {
        let dir = folder("landed");
        let (app, ports) = app(&dir);
        sql(&app, "INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1', 't1', 1, 'running', '2026-01-01')");
        ports.finish("a1", "delivered", Some("abc"), "closed").unwrap();
        let found = app.ctx.db.read_blocking(|c| Ok(attempts_of(c, "t1"))).unwrap().unwrap();
        assert_eq!((found[0].state.as_str(), found[0].commit.as_deref()), ("delivered", Some("abc")));
        let closed = ports.settle_landed("t1", "landed: on main").unwrap().unwrap();
        assert_eq!(closed["status"], "done");
        assert!(ports.settle_landed("nobody", "x").unwrap().is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_store_writes_its_tables_only() {
        let dir = folder("store");
        let (app, ports) = app(&dir);
        let mut ran = (false, false);
        ports.with(&mut |db| {
            ran.0 = db.execute("INSERT INTO scheduled_review_judgments (at) VALUES (1)", []).is_ok();
            ran.1 = db.execute("UPDATE tasks SET status = 'done' WHERE id = 't1'", []).is_err();
        });
        assert_eq!(ran, (true, true));
        assert_eq!(value(&app, "SELECT status FROM tasks WHERE id = 't1'").as_deref(), Some("review"));
    }
}
