//! `lib/process-exit-wake.ts` on the real neighbours: the port the wake
//! delivery asks of the chat, the board and the providers.

use std::sync::mpsc::Receiver;
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_chat::api::{HeldTurns, Sweep};
use topics_server_chat::ports::{BackgroundCommand, Blobs, ConversationRow, Notices, ProviderHoldNow, RecordedEnd, ResendChain, ResumeHost, RouteHead, TopicRef};
use topics_server_chat::resume::resume_gate::ResumeRefusal;
use topics_server_chat::resume::ripresa_boot::outage_cut_unanswered;
use topics_server_chat::turn::shared_message_blob::{decode_col, encode_col};
use topics_server_chat::turn::turn_gate::project_folder_of_topic;
use topics_server_chat_around::steered_row::NOT_STEERED_ROW;
use topics_server_core::rusqlite::types::{Value as SqlValue, ValueRef};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{js, Ctx};
use topics_server_fleet::api::processes::{wake_delivered, ExitFacts, WakeDelivery, WakeRequest as Delivery, Wakes};
use topics_server_fleet::ports::commands::WakeRequest;
use topics_server_fleet::ports::processes::{BoxFuture, ChatAnswer, CutWake, ResendChain as WakeChain, Wake, WakeTopic};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_quota::project_id_of_folder;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::api::process_env;
use topics_server_shared::server::background_notice::{is_background_notice_row, rows_back};
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::wake_adoption::{self, WakeLaunch};
use topics_server_shared::server::{cancelled_notice as notice, quiet_mode, resend_count};
use topics_server_shared::services::project_pause::project_is_paused;
use topics_server_shared::shared::prompt_number;

use crate::wire::chat::route;
use crate::App;

/// The name Bun gives to every wake at `whenResumeAllowed`.
const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";

/// The queue of the wakes and the port they go out through.
pub(super) struct ExitWakes {
    queue: Arc<Wakes<ChatWake>>,
    port: Arc<ChatWake>,
    handle: Handle,
}

impl ExitWakes {
    pub fn new(app: &Arc<App>) -> Self {
        let handle = Handle::current();
        let port = Arc::new(ChatWake { app: Arc::downgrade(app), handle: handle.clone() });
        ExitWakes { queue: Arc::default(), port, handle }
    }

    /// `requestProcessExitWake`. From any thread.
    pub fn request(&self, wake: WakeRequest) {
        let facts = ExitFacts {
            process_id: wake.process_id,
            topic_id: wake.topic_id,
            label: wake.label,
            exit_code: wake.exit_code,
            timed_out_after_minutes: wake.timed_out_after_minutes.and_then(|m| i64::try_from(m).ok()),
            started_at: Some(wake.started_at).filter(|at| !at.is_empty()),
            duration_ms: wake.duration_ms.unwrap_or(0),
            lines: wake.lines,
        };
        let _runtime = self.handle.enter();
        self.queue.request(Delivery { facts, owed: Some(wake.owed), settle: Some(wake.settle), fail: Some(wake.fail) });
    }

    /// `wakeDelivered`. Blocks: only off the async threads.
    pub fn delivered(&self, session_key: &str, process_id: &str) -> bool {
        let Some(app) = self.port.app.upgrade() else { return false };
        let asked = super::host::block(&self.handle, wake_delivered(&app.ctx.db, &self.port, session_key, process_id));
        match asked {
            Some(Ok(delivered)) => delivered,
            failed => {
                eprintln!("[process-wake] {process_id}: the chat's rows were not read: {failed:?}");
                // Unknown: the wake stays owed, and is looked for again before it goes.
                true
            }
        }
    }

    /// `whenResumeAllowed(startProcessExitWakes)`: never on a quiet copy, and
    /// with the lease only once this server holds it.
    pub fn start(&self) {
        if quiet_mode::quiet_skip(WAKES, &process_env()) {
            return;
        }
        let (queue, port) = (self.queue.clone(), self.port.clone());
        self.handle.spawn(async move {
            loop {
                let Some(app) = port.app.upgrade() else { return };
                if app.services.find::<PrimaryRole>().is_none_or(|role| role.is_primary()) {
                    let db = app.ctx.db.clone();
                    queue.start(WakeDelivery::new(db, port.clone()));
                    return;
                }
                drop(app);
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }
}

/// The server as a wake sees it.
pub(super) struct ChatWake {
    app: Weak<App>,
    handle: Handle,
}

impl ChatWake {
    fn app(&self) -> Option<Arc<App>> {
        self.app.upgrade()
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
        match self.app()?.ctx.db.read_blocking(query) {
            Ok(found) => Some(found),
            Err(error) => {
                eprintln!("[process-wake] a read failed: {error}");
                None
            }
        }
    }

    fn paused(&self, topic_id: &str) -> bool {
        let Some(project) = self.project_of_topic(topic_id) else { return false };
        // Fail open, as the gate of Bun: a pause that cannot be read blocks nobody.
        self.read(|db| Ok(project_is_paused(db, Some(&project), js::now_ms()))).unwrap_or(false)
    }

    /// The resume sweep's reading of a chat, on one connection.
    fn sweep<T>(&self, db: &Connection, ask: impl FnOnce(&Sweep<'_>) -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let host = Chat(self);
        ask(&Sweep { db, host: &host, blobs: &Columns, notices: &Cuts })
    }
}

impl Wake for ChatWake {
    /// A database that cannot be read answers a topic with no session, which
    /// reads as busy: the wake waits instead of being settled as `no-topic`.
    fn topic(&self, topic_id: &str) -> Option<WakeTopic> {
        let row = self.read(|db| {
            db.query_row("SELECT session_key, archived, provider FROM topics WHERE id = ?", [topic_id], |r| {
                Ok(WakeTopic {
                    session_key: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    archived: r.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0,
                    provider: r.get(2)?,
                })
            })
            .optional()
        });
        row.unwrap_or_else(|| Some(WakeTopic { session_key: String::new(), archived: false, provider: None }))
    }

    fn default_provider(&self) -> Option<String> {
        self.app()?.services.find::<Registry>()?.default_name()
    }

    fn adopts(&self, topic_id: &str, topic: &WakeTopic, started_at: Option<&str>) -> bool {
        if topic.session_key.is_empty() {
            return true;
        }
        let launch = started_at.map(|at| WakeLaunch::StartedAt { started_at: at.to_string() });
        let seen = wake_adoption::WakeTopic { id: topic_id.to_string(), archived: Some(topic.archived), provider: None };
        self.read(|db| {
            Ok(wake_adoption::wake_verdict(
                Some(&seen),
                |id| wake_adoption::running_task_owns_topic(db, id),
                |id| wake_adoption::stopped_subagent_chat(db, id),
                Some(&|id| wake_adoption::launched_since_retired(db, id, &topic.session_key, launch.as_ref())),
            ) == "adopt")
        })
        // Unread: kept, and judged again on the next round (`topic` answers).
        .unwrap_or(true)
    }

    fn is_busy(&self, session_key: &str) -> bool {
        session_key.is_empty()
            || self.app().and_then(|app| app.services.find::<PromptService>()).is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    fn turn_allowed(&self, topic_id: &str) -> bool {
        // An automation that starts no sub-agent is stopped by the pause alone.
        !self.paused(topic_id)
    }

    fn provider_held(&self, provider: &str) -> bool {
        self.app().and_then(|app| app.services.find::<ProviderHolds>()).is_some_and(|h| h.is_provider_held(provider, h.now()))
    }

    fn outage_resend_owed(&self, session_key: &str, topic_id: &str, archived: bool) -> bool {
        self.read(|db| self.sweep(db, |s| s.outage_resend_owed(session_key, topic_id, archived, js::now_ms() as f64))).unwrap_or(false)
    }

    fn decode_column(&self, raw: &SqlValue) -> Option<String> {
        Columns.decode_col(raw)
    }

    fn outage_cut_unanswered(&self, blocks: Option<&Value>) -> bool {
        outage_cut_unanswered(&Cuts, blocks.and_then(Value::as_array).map(Vec::as_slice))
    }

    fn is_chats_last_word(&self, db: &Connection, session_key: &str, message_id: &str) -> bool {
        self.sweep(db, |s| s.is_chats_last_word(session_key, message_id)).unwrap_or(false)
    }

    fn outage_resend_attempt(&self, session_key: &str, cut: &CutWake) -> Option<WakeChain> {
        let app = self.app()?;
        // A connection of its own: the count is written before the copy goes.
        let counted = open(&app.ctx).and_then(|db| {
            let blocks = cut.blocks.as_array().map(Vec::as_slice);
            let at = cut.timestamp_ms.map_or(f64::NAN, |ms| ms as f64);
            self.sweep(&db, |s| s.outage_resend_attempt(session_key, &cut.id, &cut.wake_id, blocks, at)).map_err(|e| e.to_string())
        });
        match counted {
            Ok(chain) => chain.map(|c| WakeChain { attempts: c.attempts.max(0) as u64, message_id: c.message_id }),
            Err(error) => {
                eprintln!("[process-wake] the resend of {session_key} was not counted: {error}");
                None
            }
        }
    }

    fn wait_place<'a>(&'a self, session_key: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Some(app) = self.app() else { return false };
            crate::wire::turn_ceiling::wait_place(&app, session_key).await
        })
    }

    fn post_chat<'a>(&'a self, body: Value) -> BoxFuture<'a, Option<ChatAnswer>> {
        Box::pin(async move {
            let app = self.app()?;
            let response = match route::post(&app, "/api/chat", body.to_string()).await {
                Ok(response) => response,
                Err(error) => {
                    eprintln!("[process-wake] the chat route failed: {error}");
                    return None;
                }
            };
            let status = response.status().as_u16();
            if !response.status().is_success() {
                let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap_or_default();
                let code = serde_json::from_slice::<Value>(&bytes).ok().and_then(|said| said["code"].as_str().map(str::to_string));
                return Some(ChatAnswer { status, code, ended: None });
            }
            // A task of its own: a reader that gives up must not end the turn.
            let read = tokio::spawn(route::drain(response.into_body()));
            let ended: BoxFuture<'static, ()> = Box::pin(async move {
                let _ = read.await;
            });
            Some(ChatAnswer { status, code: None, ended: Some(ended) })
        })
    }

    fn project_of_topic(&self, topic_id: &str) -> Option<String> {
        let app = self.app()?;
        let (folder, root) = self.read(|db| {
            let root = db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional();
            Ok((project_folder_of_topic(db, Some(topic_id)), root.ok().flatten().flatten()))
        })?;
        let folder = folder?;
        let workspace = Arc::new(Folders { ctx: app.ctx.clone(), worktrees_root: root });
        self.read(|db| project_id_of_folder(db, workspace, &app.ctx.home, &folder))
    }

    fn hold_until_resumed(&self, project_id: &str, key: &str, again: Box<dyn FnOnce() + Send>) {
        let Some(held) = self.app().and_then(|app| app.services.find::<HeldTurns>()) else {
            eprintln!("[process-wake] not wired: server-chat::HeldTurns, {key} stays owed to the next boot");
            return;
        };
        let handle = self.handle.clone();
        held.hold_until_resumed(project_id, key, move || {
            let _runtime = handle.enter();
            again();
            Ok(())
        });
    }

    fn log(&self, line: &str) {
        println!("[process-exit] {line}");
    }
}

fn open(ctx: &Ctx) -> Result<Connection, String> {
    let path = ctx.db.read_blocking(|db| Ok(db.path().map(str::to_string))).map_err(|e| e.to_string())?;
    let db = Connection::open(path.filter(|p| !p.is_empty()).ok_or("the database has no file")?).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

/// What the folder resolver of `projectIdOfFolder` asks.
struct Folders {
    ctx: Ctx,
    /// The Settings value of the worktrees' folder.
    worktrees_root: Option<String>,
}

impl Workspace for Folders {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
    fn board_project_for_session(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
        Ok(topics_server_shared::services::agent_census::board_task_for_session(db, session_key)?.map(|t| t.project_id))
    }
    fn channel_only_people(&self, db: &Connection) -> rusqlite::Result<std::collections::HashSet<String>> {
        topics_server_system_around::security::identities::channel_only_people(db)
    }
    fn is_channel_icon(&self, icon: &str) -> bool {
        topics_server_shared::shared::channel_origin::channel_kind_of_icon(Some(icon)).is_some()
    }
    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<std::path::PathBuf> {
        topics_server_chat::external::claude_transcript_path::find_claude_transcript(&self.ctx.home, cwd, claude_session_id)
    }
    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> std::path::PathBuf {
        topics_server_chat::external::claude_transcript_path::claude_transcript_path(&self.ctx.home, cwd, claude_session_id)
    }
    fn newest_claude_opus(&self) -> String {
        topics_server_shared::shared::claude_model_id::CLAUDE_NEWEST.opus.to_string()
    }
    fn worktrees_root(&self) -> std::path::PathBuf {
        if let Some(dir) = std::env::var_os("TOPICS_WORKTREES_DIR").filter(|d| !d.is_empty()) {
            return dir.into();
        }
        let set = self.worktrees_root.as_deref().map(std::path::PathBuf::from).filter(|p| p.is_absolute());
        set.unwrap_or_else(|| topics_server_core::dirs::topics_home().join("worktrees"))
    }
}

/// The heavy columns of `messages` (`shared/message-blob.ts`).
struct Columns;

impl Blobs for Columns {
    fn decode_col(&self, value: &SqlValue) -> Option<String> {
        decode_col(ValueRef::from(value)).unwrap_or_else(|error| {
            eprintln!("[process-wake] a message column does not decompress: {error}");
            None
        })
    }
    fn encode_col(&self, text: &str) -> SqlValue {
        encode_col(Some(text))
    }
}

impl topics_server_shared::ports::MessageBlob for Columns {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String> {
        decode_col(value)
    }
}

/// `lib/cancelled-notice.ts`.
struct Cuts;

fn cause_of(cause: Option<&Value>) -> &Value {
    cause.unwrap_or(&Value::Null)
}

impl Notices for Cuts {
    fn is_interruption_text(&self, text: &str) -> bool {
        notice::e_cartello_di_interruzione(Some(text))
    }
    fn is_restart_notice(&self, text: Option<&str>) -> bool {
        notice::is_restart_notice(text)
    }
    fn is_resumable_cause(&self, cause: Option<&Value>) -> bool {
        notice::is_resumable_cause(cause_of(cause))
    }
    fn is_outage(&self, cause: Option<&Value>) -> bool {
        notice::is_outage(cause_of(cause))
    }
    fn is_outside_cause(&self, cause: Option<&Value>) -> bool {
        notice::is_outside_cause(cause_of(cause))
    }
    fn outage_cut_not_resent(&self, cause: Option<&Value>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        notice::outage_cut_not_resent(cause_of(cause), Some(blocks), direct_answer)
    }
    fn cancelled_notice(&self, end: &Value) -> Option<String> {
        let info: notice::TurnEndInfo = serde_json::from_str(&end.to_string()).ok()?;
        notice::cancelled_notice(&info).map(str::to_string)
    }
    fn stop_log_titles(&self) -> (String, String) {
        (notice::USER_ABORT_LOG_TITLE.to_string(), notice::STOP_PRESSED_LOG_TITLE.to_string())
    }
}

/// The part of the sweep's host that the three questions above read: the rows
/// of a chat and the counts of its resends. The rest belongs to a sweep pass,
/// which is never run here.
struct Chat<'a>(&'a ChatWake);

fn unreached(what: &str) {
    eprintln!("[process-wake] not wired: server-chat::ResumeHost::{what}");
}

impl ResumeHost for Chat<'_> {
    fn last_conversation_row(&self, db: &Connection, session_key: &str, below_rowid: Option<i64>) -> rusqlite::Result<Option<ConversationRow>> {
        for row in rows_back(db, &Columns, session_key, below_rowid) {
            let row = row?;
            if !is_background_notice_row(row.decoded.as_ref()) {
                return Ok(Some(ConversationRow { id: row.id, role: row.role, blocks: row.blocks, timestamp: row.timestamp }));
            }
        }
        Ok(None)
    }
    fn not_steered_row(&self) -> String {
        NOT_STEERED_ROW.to_string()
    }
    fn machine_row_sql(&self) -> String {
        prompt_number::machine_row_sql()
    }
    fn last_api_answer_ms(&self) -> f64 {
        self.0.app().and_then(|app| app.services.find::<ProviderHolds>()).map_or(0.0, |h| h.last_api_answer_ms())
    }
    fn resend_chain_of(&self, db: &Connection, session_key: &str, message_id: &str) -> rusqlite::Result<Option<ResendChain>> {
        Ok(resend_count::resend_chain_of(db, session_key, message_id)?.map(|c| ResendChain { message_id: c.message_id, attempts: c.attempts as i64, free_probes: c.free_probes as i64 }))
    }
    fn chat_has_counts(&self, db: &Connection, session_key: &str) -> rusqlite::Result<bool> {
        resend_count::chat_has_counts(db, session_key)
    }
    fn attempts_on_row(&self, blocks: &[Value]) -> i64 {
        resend_count::attempts_on_row(&Value::Array(blocks.to_vec())) as i64
    }
    fn attempts_in_chain(&self, db: &Connection, session_key: &str, row_id: &str) -> rusqlite::Result<i64> {
        Ok(resend_count::attempts_in_chain(db, &Columns, session_key, row_id)? as i64)
    }
    fn record_resend(&self, db: &Connection, session_key: &str, chain: &ResendChain) -> rusqlite::Result<()> {
        let chain = resend_count::ResendChain { message_id: chain.message_id.clone(), attempts: chain.attempts as f64, free_probes: chain.free_probes as f64 };
        resend_count::record_resend(db, session_key, &chain)
    }

    fn topic_by_session_key(&self, _session_key: &str) -> Option<TopicRef> {
        unreached("topic_by_session_key");
        None
    }
    fn default_provider(&self) -> Option<String> {
        self.0.default_provider()
    }
    fn is_streaming(&self, session_key: &str) -> bool {
        self.0.is_busy(session_key)
    }
    fn turn_open(&self, _session_key: &str) -> bool {
        unreached("turn_open");
        true
    }
    fn provider_busy(&self, _session_key: &str) -> bool {
        unreached("provider_busy");
        true
    }
    fn last_turn_end(&self, _session_key: &str) -> Option<RecordedEnd> {
        unreached("last_turn_end");
        None
    }
    fn booted_at_ms(&self) -> f64 {
        unreached("booted_at_ms");
        0.0
    }
    fn broadcast(&self, _frame: Value) {
        unreached("broadcast");
    }
    fn decided(&self, _resuming: &[String]) {
        unreached("decided");
    }
    fn resend_started(&self, _session_key: &str) {
        unreached("resend_started");
    }
    fn background_commands(&self, _session_key: &str) -> Vec<BackgroundCommand> {
        unreached("background_commands");
        Vec::new()
    }
    fn abandon_cut(&self, _session_key: &str, _failure: Option<&str>) {
        unreached("abandon_cut");
    }
    fn rate_limit_free(&self) -> Option<bool> {
        None
    }
    fn may_resume(&self) -> Option<ResumeRefusal> {
        unreached("may_resume");
        Some(ResumeRefusal::Quiet)
    }
    fn send(&self, _session_key: &str, _body: String) -> Receiver<RouteHead> {
        unreached("send");
        // Nobody sends on it: the caller reads a closed channel.
        std::sync::mpsc::channel().1
    }
    fn provider_hold_key(&self, provider: &str) -> Option<String> {
        topics_server_shared::shared::provider_hold::provider_hold_key(provider).map(str::to_string)
    }
    fn provider_hold(&self, _now_ms: f64, _key: &str) -> Option<ProviderHoldNow> {
        unreached("provider_hold");
        None
    }
    fn has_waiting_ask(&self, _tool_calls: Option<&str>, _blocks: Option<&str>) -> bool {
        unreached("has_waiting_ask");
        true
    }
    fn orphan_error_texts(&self) -> Vec<String> {
        unreached("orphan_error_texts");
        Vec::new()
    }
    fn subagent_cut_not_owed(&self, _db: &Connection, _session_key: &str) -> bool {
        unreached("subagent_cut_not_owed");
        true
    }
    fn hold_if_paused(&self, _db: &Connection, _topic_id: Option<&str>, _session_key: &str) -> bool {
        unreached("hold_if_paused");
        true
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// On a real schema: what the port reads of a chat, and a wake asked from a
    /// plain thread of a topic that is gone is settled by the queue.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_wake_reads_the_chat_and_settles_when_the_topic_is_gone() {
        let app = crate::wire::nodes::test_app("process-wake");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, project_path) VALUES ('t','a','a','s','x','x','/nowhere/proj');
                    INSERT INTO messages (id, session_key, role, content, timestamp, blocks) VALUES ('w','s','user','x','2026-01-02T03:04:05.000Z','[{"kind":"process-exit","processId":"p1"}]');"#,
                )?;
                Ok(())
            })
            .await
            .expect("rows");
        let wakes = Arc::new(ExitWakes::new(&app));
        let port = wakes.port.clone();
        let asked = wakes.clone();
        tokio::task::spawn_blocking(move || {
            assert!(asked.delivered("s", "p1"));
            assert!(!asked.delivered("s", "p2"));
            let topic = port.topic("t").expect("topic");
            assert_eq!((topic.session_key.as_str(), topic.archived), ("s", false));
            assert!(port.adopts("t", &topic, None));
            assert!(port.project_of_topic("t").is_some());
            assert!(port.turn_allowed("t"));
            assert!(port.topic("gone").is_none());
        })
        .await
        .expect("thread");

        let settled = Arc::new(AtomicUsize::new(0));
        let count = settled.clone();
        let asked = wakes.clone();
        std::thread::spawn(move || {
            asked.request(WakeRequest {
                process_id: "p3".into(),
                topic_id: "gone".into(),
                label: "l".into(),
                exit_code: Some(0),
                timed_out_after_minutes: None,
                started_at: String::new(),
                duration_ms: None,
                lines: Vec::new(),
                settle: Box::new(move || {
                    count.fetch_add(1, Ordering::SeqCst);
                }),
                owed: Box::new(|| true),
                fail: Box::new(|| {}),
            });
        })
        .join()
        .expect("asked");
        // Before the start the wake waits.
        wakes.queue.idle().await;
        assert_eq!(settled.load(Ordering::SeqCst), 0);
        wakes.queue.start(WakeDelivery::new(app.ctx.db.clone(), wakes.port.clone()));
        wakes.queue.idle().await;
        assert_eq!(settled.load(Ordering::SeqCst), 1);
    }
}
