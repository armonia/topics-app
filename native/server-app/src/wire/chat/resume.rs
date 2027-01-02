//! The resume of the turns a restart cut: the boot sweep of the half-written
//! rows, the server as `resume_interrupted_turns` sees it, and its clock.

use std::collections::HashSet;
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::{Handle, RuntimeFlavor};
use topics_server_chat::api::{HeldTurns, KeptPartials, TurnLedger, TurnSource};
use topics_server_chat::ports::{BackgroundCommand, ConversationRow, ProviderHoldNow, RecordedEnd, ResendChain, ResumeHost, ResumeRole, RouteHead, TopicRef};
use topics_server_chat::resume::boot_native_turns::{classify_native_boot_sessions, NativeBrokerSession};
use topics_server_chat::resume::resume_gate::{ResumeGate, ResumeRefusal};
use topics_server_chat::resume::resume_sweep_clock::{register_resume_nudge, ResumeSweepClock, RESUME_NUDGE, RESUME_SWEEP};
use topics_server_chat::resume::ripresa_boot::{resume_interrupted_turns, Ceilings, ResumeSweeper, Sweep};
use topics_server_chat::turn::turn_gate::project_folder_of_topic;
use topics_server_chat_around::steered_row::NOT_STEERED_ROW;

const HELD_ROW_IDS_SQL: &str = "SELECT row_id FROM waiting_messages WHERE row_id IS NOT NULL AND json_extract(body, '$.pausedProject') IS NOT NULL";
use topics_server_chat_around::utils::topics::topic_by_session_key;
use topics_server_chat_around::waiting_ask::waiting_ask_started_at;
use topics_server_claude_code::bridge::client::AiBridgeClient;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_native_agent::session::detached::{native_detached_enabled, session_key_of_broker_id};
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::background_notice::{is_background_notice_row, rows_back};
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::resend_count;
use topics_server_shared::server::subagent_store::{get_subagent_by_session_key, is_adopted_subagent};
use topics_server_shared::services::project_pause::project_is_paused;
use topics_server_shared::shared::{prompt_number, provider_hold};
use topics_server_usage::projects::project_id_for_path;

use super::ports::{CutNotices, MessageColumns, Role, Topics};
use super::reattach::{self, Kind, Survivor};
use super::route;
use super::state::{lock, set_turn, TurnEnds};
use crate::App;

/// How long one question to the daemon is waited for at boot.
const BROKER_ANSWER: Duration = Duration::from_secs(5);

/// How long a resume waits at boot for the providers to be registered.
pub(crate) const PROVIDERS_BOOT: Duration = Duration::from_secs(60);

/// The texts the boot writes on the tools it finds orphaned (`lib/orphan-tool-sweep.ts`).
const ORPHAN_ERRORS: [&str; 2] = [
    "Interrotto: la sessione è terminata prima del risultato", // allow-italian: text Bun stores
    "Interrotto: la sessione si è chiusa mentre il permesso era a schermo", // allow-italian: text Bun stores
];

/// A connection for a sweep. `Db::write` cannot serve it: a sweep waits for the
/// turns it resends, and those write through the same door.
pub(crate) fn open_connection(app: &App) -> Result<Connection, String> {
    let path = app
        .ctx
        .db
        .read_blocking(|db| Ok(db.path().map(str::to_string)))
        .map_err(|e| e.to_string())?
        .filter(|p| !p.is_empty())
        .ok_or("the database has no file")?;
    let mut db = Connection::open(path).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    // As the writer of `server-core`: a transaction that reads first must still write.
    db.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
    Ok(db)
}

/// `openRowSince`: when the session's half-written row was started.
fn open_row_since(db: &Connection, session_key: &str) -> Option<f64> {
    db.query_row(
        "SELECT COALESCE((julianday(timestamp) - 2440587.5) * 86400000.0, 0.0) FROM messages WHERE session_key = ? AND partial = 1 ORDER BY sort_order DESC LIMIT 1",
        [session_key],
        |r| r.get(0),
    )
    .ok()
}

/// What the passes keep between them, and who they speak for.
pub(crate) struct Resume {
    app: Arc<App>,
    handle: Handle,
    sweeper: ResumeSweeper,
    booted_at_ms: f64,
    /// Sessions held in the ledger since boot, until the sweep has decided about them.
    boot_holds: Mutex<HashSet<String>>,
    /// The chats whose resume waits under the machine ceiling.
    in_line: Mutex<HashSet<String>>,
    /// The turns that outlived the restart, until they are picked up.
    survivors: Mutex<Vec<Survivor>>,
    /// Their sessions, until each turn is over: no pass decides about them.
    reattaching: Mutex<HashSet<String>>,
    /// Every session the broker still held at boot, those of the cards included.
    outlived: Mutex<HashSet<String>>,
    /// Run once, when the first pass has given up what it gives up.
    after_decision: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Resume {
    pub(crate) fn new(app: Arc<App>, handle: Handle) -> Arc<Self> {
        Arc::new(Self { app, handle, sweeper: ResumeSweeper::default(), booted_at_ms: now_ms() as f64, boot_holds: Mutex::default(), in_line: Mutex::default(), survivors: Mutex::default(), reattaching: Mutex::default(), outlived: Mutex::default(), after_decision: Mutex::default() })
    }

    pub(super) fn app(&self) -> &Arc<App> {
        &self.app
    }

    pub(super) fn handle(&self) -> &Handle {
        &self.handle
    }

    /// A turn the last restart left in the broker and this server has not taken up yet, or is following.
    /// Those of the cards are taken up by the dispatcher: until then only the boot hold stands for them.
    pub(crate) fn is_kept_by_broker(&self, session_key: &str) -> bool {
        lock(&self.reattaching).contains(session_key) || (lock(&self.boot_holds).contains(session_key) && lock(&self.outlived).contains(session_key))
    }

    fn hold_at_boot(&self, session_key: &str) {
        lock(&self.boot_holds).insert(session_key.to_string());
        set_turn(&self.app, session_key, TurnSource::Boot, true);
    }

    fn decision_taken(&self) {
        let after = lock(&self.after_decision).take();
        if let Some(after) = after {
            let _runtime = self.handle.enter();
            after();
        }
    }

    /// The providers are registered in the background: a turn sent again before its own is there is
    /// refused, and given up for ever.
    fn wait_for_providers(&self) {
        if !self.app.services.find::<Registry>().is_none_or(|registry| registry.wait_booted(PROVIDERS_BOOT)) {
            eprintln!("[ripresa] the providers are still being registered after {} s: going on without them", PROVIDERS_BOOT.as_secs());
        }
    }

    /// Picks up the turns that outlived the restart, each on a thread of its
    /// own. Its boot hold stays until its turn is over. Call it once every
    /// service has started: the chat route needs the providers.
    pub(crate) fn reattach_survivors(self: &Arc<Self>) {
        for survivor in std::mem::take(&mut *lock(&self.survivors)) {
            let me = self.clone();
            std::thread::spawn(move || {
                me.wait_for_providers();
                reattach::follow(&me, &survivor);
                lock(&me.reattaching).remove(&survivor.session_key);
                me.release_boot_hold(&survivor.session_key);
            });
        }
    }

    /// One pass, on the calling thread (never a runtime one). `only` limits it
    /// to one session.
    pub(crate) fn pass(self: &Arc<Self>, only: Option<&str>) {
        let db = match open_connection(&self.app) {
            Ok(db) => db,
            Err(error) => {
                eprintln!("[ripresa] no database: {error}");
                return;
            }
        };
        let sweep = Sweep { db: &db, host: &Host(self.clone()), blobs: &MessageColumns, notices: &CutNotices };
        resume_interrupted_turns(&self.sweeper, &sweep, Ceilings::default(), only);
    }

    /// The resume's own verdict on a chat a restart cut (SUBAGENT-19): can a pass still send
    /// its last turn again? Like [`Self::pass`], never on a runtime thread.
    pub(crate) fn cut_turn_resumable(self: &Arc<Self>, session_key: &str) -> Result<bool, String> {
        let db = open_connection(&self.app)?;
        let sweep = Sweep { db: &db, host: &Host(self.clone()), blobs: &MessageColumns, notices: &CutNotices };
        sweep.cut_turn_resumable(session_key, now_ms() as f64).map_err(|e| e.to_string())
    }

    /// Will the cut an outage left on this row be picked up without the person? Read when its notice is
    /// written, on the turn's own connection: it asks nothing of the runtime.
    pub(crate) fn outage_cut_picked_up(self: &Arc<Self>, db: &Connection, session_key: &str, row_id: &str, topic_id: Option<&str>) -> rusqlite::Result<bool> {
        let sweep = Sweep { db, host: &Host(self.clone()), blobs: &MessageColumns, notices: &CutNotices };
        sweep.outage_cut_picked_up(session_key, row_id, topic_id)
    }

    fn release_boot_hold(&self, session_key: &str) {
        if lock(&self.boot_holds).remove(session_key) {
            set_turn(&self.app, session_key, TurnSource::Boot, false);
        }
    }

    /// The first thing after a restart: every half-written row of a turn that
    /// cannot have survived is closed, with its text, and its chat is told. A
    /// turn a provider process may still hold is left alone until the chat
    /// takes a new one. Returns (rows closed, chats kept).
    pub(crate) fn boot_partial_sweep(&self) -> Result<(usize, usize), String> {
        let db = open_connection(&self.app)?;
        let sessions: Vec<(String, Option<String>)> = db
            .prepare("SELECT DISTINCT m.session_key, t.provider FROM messages m LEFT JOIN topics t ON t.session_key = m.session_key WHERE m.partial = 1")
            .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
            .map_err(|e: rusqlite::Error| e.to_string())?;
        for (session, _) in &sessions {
            self.hold_at_boot(session);
        }
        // Only a turn the broker confirms dead is closed; with no confirmed
        // list every half-written row is kept (`boot/boot-sweeps.ts`).
        let half_written: HashSet<String> = sessions.into_iter().map(|(session, _)| session).collect();
        let (confirmed, may_live) = self.broker_sessions(&db, &half_written);
        lock(&self.outlived).clone_from(&may_live);
        let kept = self.app.services.get::<KeptPartials>();
        let swept = kept.run_boot_partial_sweep(&db, confirmed, &may_live).map_err(|e| e.to_string())?;
        // Not without the list: a tool of a turn still running would read as interrupted.
        if confirmed {
            let owed = super::orphans::close_open_tools(db, &may_live, half_written);
            if owed > 0 {
                eprintln!("[ripresa] boot: {owed} answer(s) nobody collected go out as the next message");
            }
        }
        Ok((swept.cleared, swept.kept))
    }

    /// The sessions whose turn the ai-bridge daemon still holds, and whether it
    /// said so. A native turn that ended while no server listened counts: its
    /// ending is in the store for the reattach. Other native stores are dropped.
    fn broker_sessions(&self, db: &Connection, half_written: &HashSet<String>) -> (bool, HashSet<String>) {
        let mut live = HashSet::new();
        // No daemon to ask: no detached turn can have survived.
        let Some(broker) = self.app.services.find::<AiBridgeClient>() else { return (true, live) };
        // Called from inside the runtime, before the first request.
        if self.handle.runtime_flavor() != RuntimeFlavor::MultiThread {
            return (false, live);
        }
        let listed = tokio::task::block_in_place(|| {
            self.handle.block_on(async {
                for _ in 0..4 {
                    let ask = async {
                        broker.ensure_connected().await?;
                        broker.list_sessions().await
                    };
                    if let Ok(Ok(sessions)) = tokio::time::timeout(BROKER_ANSWER, ask).await {
                        return Some(sessions);
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                None
            })
        });
        let Some(sessions) = listed else {
            eprintln!("[ripresa] ai-bridge list() unavailable: every half-written row is kept");
            return (false, live);
        };
        live.extend(sessions.iter().filter(|s| s.alive && s.id.starts_with("topic:")).map(|s| s.id.clone()));
        let native: Vec<NativeBrokerSession> = sessions
            .iter()
            .filter_map(|s| {
                let session_key = session_key_of_broker_id(&s.id)?.to_string();
                Some(NativeBrokerSession { id: s.id.clone(), session_key, alive: s.alive, end_offset: s.end_offset as f64, created_at: Some(s.created_at as f64) })
            })
            .collect();
        let env = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
        let boot = classify_native_boot_sessions(&native, native_detached_enabled(&env), |session| open_row_since(db, session));
        let mut found: Vec<Survivor> = boot
            .alive
            .iter()
            .chain(&boot.ended_while_down)
            .map(|session| {
                let broker_id = native.iter().find(|s| &s.session_key == session).map(|s| s.id.clone()).unwrap_or_default();
                Survivor { session_key: session.clone(), kind: Kind::Native { broker_id } }
            })
            .collect();
        found.extend(sessions.iter().filter(|s| s.alive && s.id.starts_with("topic:")).map(|s| {
            Survivor { session_key: s.id.clone(), kind: Kind::ClaudeCode { mid_turn: half_written.contains(&s.id), closed: None } }
        }));
        let chosen = reattach::choose(db, &broker, found);
        for survivor in &chosen {
            lock(&self.reattaching).insert(survivor.session_key.clone());
            self.hold_at_boot(&survivor.session_key);
        }
        *lock(&self.survivors) = chosen;
        live.extend(boot.alive);
        live.extend(boot.ended_while_down);
        for id in boot.kill {
            eprintln!("[ripresa] forgetting native turn {id}");
            broker.kill_session(&id);
        }
        (true, live)
    }

    /// Arms the periodic sweep and the early one, and runs the pass of the boot.
    /// `after_decision` runs when the first pass has decided which cut turns it
    /// gives up.
    pub(crate) fn start(self: &Arc<Self>, after_decision: impl FnOnce() + Send + 'static) -> ResumeSweepClock {
        *lock(&self.after_decision) = Some(Box::new(after_decision));
        let me = self.clone();
        let clock = ResumeSweepClock::new(RESUME_SWEEP, RESUME_NUDGE, move || me.pass(None));
        register_resume_nudge(Some(clock.clone()));
        let me = self.clone();
        let started = clock.clone();
        std::thread::spawn(move || {
            me.wait_for_providers();
            me.pass(None);
            // A pass that may not resume decides nothing.
            me.decision_taken();
            started.start();
            // The messages the last run left in line, only where a resume is allowed.
            let gate = me.app.services.get::<ResumeGate>();
            let line = me.clone();
            gate.when_resume_allowed(&Role(&me.app), "the messages left in line", move || {
                let _runtime = line.handle.enter();
                crate::wire::chat_api::turn::send_stored_line(&line.app);
                crate::wire::turn_ceiling::restore_held(&line.app);
            });
        });
        clock
    }
}

struct Host(Arc<Resume>);

impl Host {
    fn app(&self) -> &App {
        &self.0.app
    }
}

impl ResumeHost for Host {
    fn topic_by_session_key(&self, session_key: &str) -> Option<TopicRef> {
        let key = session_key.to_string();
        let topic = self.app().ctx.db.read_blocking(|db| topic_by_session_key(db, &Topics, &key)).ok().flatten()?;
        Some(TopicRef {
            id: topic["id"].as_str().map(str::to_string),
            archived: topic["archived"].as_bool().unwrap_or(false),
            provider: topic["provider"].as_str().map(str::to_string),
            json: topic,
        })
    }

    fn default_provider(&self) -> Option<String> {
        self.app().services.find::<Registry>().and_then(|r| r.default_name())
    }

    fn is_streaming(&self, session_key: &str) -> bool {
        self.app().services.find::<PromptService>().is_some_and(|p| p.streams().is_streaming(session_key).is_some())
    }

    fn turn_open(&self, session_key: &str) -> bool {
        lock(&self.0.reattaching).contains(session_key)
            || self.app().services.find::<Mutex<TurnLedger>>().is_some_and(|l| lock(&l).is_open(session_key, &[TurnSource::Boot]))
    }

    fn provider_busy(&self, session_key: &str) -> bool {
        // With no provider installed, no send of this process can be queued.
        let Some(registry) = self.app().services.find::<Registry>() else { return false };
        self.0.handle.block_on(registry.session_has_pending_send(session_key))
    }

    fn last_turn_end(&self, session_key: &str) -> Option<RecordedEnd> {
        let (info, at) = self.app().services.find::<TurnEnds>()?.read(session_key)?;
        Some(RecordedEnd { info, at_ms: at as f64 })
    }

    fn booted_at_ms(&self) -> f64 {
        self.0.booted_at_ms
    }

    fn broadcast(&self, frame: Value) {
        self.app().ctx.events.publish(frame);
    }

    fn decided(&self, resuming: &[String]) {
        let reattaching = lock(&self.0.reattaching).clone();
        let done: Vec<String> = lock(&self.0.boot_holds).iter().filter(|k| !resuming.contains(k) && !reattaching.contains(*k)).cloned().collect();
        for session in done {
            self.0.release_boot_hold(&session);
        }
        self.0.decision_taken();
    }

    fn resend_started(&self, session_key: &str) {
        self.0.release_boot_hold(session_key);
    }

    fn background_commands(&self, _session_key: &str) -> Vec<BackgroundCommand> {
        // `run_command` processes do not outlive the server that started them here.
        Vec::new()
    }

    fn abandon_cut(&self, session_key: &str, failure: Option<&str>) {
        // Being picked up: its end is the turn's own.
        if lock(&self.0.reattaching).contains(session_key) {
            return;
        }
        if let Some(natives) = self.app().services.find::<NativeSubagents>() {
            // The report to the parent is a task of the runtime.
            let _inside = self.0.handle.enter();
            natives.abandon_cut_turn(session_key, failure);
            return;
        }
        let child = self.app().ctx.db.read_blocking(|db| Ok(get_subagent_by_session_key(db, session_key).is_some())).unwrap_or(false);
        if child {
            eprintln!("[solo] not wired: server-native-agent::NativeSubagents, the parent of {session_key} is not told its turn is lost");
        }
    }

    fn rate_limit_free(&self) -> Option<bool> {
        self.0.handle.block_on(crate::wire::providers::engine_has_room(self.app()))
    }

    fn may_resume(&self) -> Option<ResumeRefusal> {
        Role(self.app()).refusal()
    }

    fn take_place(&self, session_key: &str) -> bool {
        if crate::wire::turn_ceiling::has_place(self.app(), session_key) {
            return true;
        }
        // The boot hold goes now, or it would refuse a person's message.
        self.0.release_boot_hold(session_key);
        if lock(&self.0.in_line).insert(session_key.to_string()) {
            let (resume, session) = (self.0.clone(), session_key.to_string());
            self.0.handle.spawn(async move {
                crate::wire::turn_ceiling::wait_place(&resume.app, &session).await;
                lock(&resume.in_line).remove(&session);
                // Judged again: somebody may have written in the chat meanwhile.
                std::thread::spawn(move || resume.pass(Some(&session)));
            });
        }
        false
    }

    fn send(&self, session_key: &str, body: String) -> Receiver<RouteHead> {
        let (head, answered) = channel();
        let app = self.0.app.clone();
        let session = session_key.to_string();
        self.0.handle.spawn(async move {
            match route::post(&app, "/api/chat", body).await {
                Err(error) => drop(head.send(RouteHead::Failed(error))),
                Ok(response) => {
                    let status = response.status().as_u16();
                    if !response.status().is_success() {
                        let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024).await.unwrap_or_default();
                        let said: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                        let field = |name: &str| said[name].as_str().map(str::to_string);
                        eprintln!("[ripresa] {session}: the chat route answered {status}");
                        drop(head.send(RouteHead::Refused { status, error: field("error"), code: field("code") }));
                        return;
                    }
                    let (drained, end) = channel();
                    drop(head.send(RouteHead::Accepted { status, drained: Some(end) }));
                    // Read to the end even when the sweep stopped listening.
                    drop(drained.send(route::drain(response.into_body()).await));
                }
            }
        });
        answered
    }

    fn provider_hold_key(&self, provider: &str) -> Option<String> {
        provider_hold::provider_hold_key(provider).map(str::to_string)
    }

    fn provider_hold(&self, now_ms: f64, key: &str) -> Option<ProviderHoldNow> {
        let hold = self.app().services.find::<ProviderHolds>()?.provider_hold(now_ms, Some(key))?;
        let window = serde_json::to_value(&hold.window).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
        Some(ProviderHoldNow { window, reason: hold.reason })
    }

    fn last_api_answer_ms(&self) -> f64 {
        self.app().services.find::<ProviderHolds>().map_or(0.0, |h| h.last_api_answer_ms())
    }

    fn has_waiting_ask(&self, tool_calls: Option<&str>, blocks: Option<&str>) -> bool {
        waiting_ask_started_at(tool_calls, blocks, Some(0.0), false).is_some()
    }

    fn last_conversation_row(&self, db: &Connection, session_key: &str, below_rowid: Option<i64>) -> rusqlite::Result<Option<ConversationRow>> {
        for row in rows_back(db, &MessageColumns, session_key, below_rowid) {
            let row = row?;
            if !is_background_notice_row(row.decoded.as_ref()) {
                return Ok(Some(ConversationRow { id: row.id, role: row.role, blocks: row.blocks, timestamp: row.timestamp }));
            }
        }
        Ok(None)
    }

    /// Nor one the project pause holds: it waits in line, not for a resume.
    fn not_steered_row(&self) -> String {
        format!("{NOT_STEERED_ROW} AND id NOT IN ({HELD_ROW_IDS_SQL})")
    }

    fn machine_row_sql(&self) -> String {
        prompt_number::machine_row_sql()
    }

    fn orphan_error_texts(&self) -> Vec<String> {
        ORPHAN_ERRORS.map(str::to_string).to_vec()
    }

    fn subagent_cut_not_owed(&self, db: &Connection, session_key: &str) -> bool {
        get_subagent_by_session_key(db, session_key)
            .is_some_and(|child| child.runtime == "topics" && child.state != "running" && !is_adopted_subagent(db, &child.id))
    }

    fn hold_if_paused(&self, db: &Connection, topic_id: Option<&str>, session_key: &str) -> bool {
        let Some(folder) = project_folder_of_topic(db, topic_id) else { return false };
        let project = project_id_for_path(&folder);
        if !project_is_paused(db, Some(&project), now_ms()) {
            return false;
        }
        if let Some(held) = self.app().services.find::<HeldTurns>() {
            let resume = self.0.clone();
            let session = session_key.to_string();
            held.hold_until_resumed(&project, &format!("boot-resume:{session_key}"), move || {
                std::thread::spawn(move || resume.pass(Some(&session)));
                Ok(())
            });
        }
        true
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
        Ok(resend_count::attempts_in_chain(db, &MessageColumns, session_key, row_id)? as i64)
    }

    fn record_resend(&self, db: &Connection, session_key: &str, chain: &ResendChain) -> rusqlite::Result<()> {
        let chain = resend_count::ResendChain { message_id: chain.message_id.clone(), attempts: chain.attempts as f64, free_probes: chain.free_probes as f64 };
        resend_count::record_resend(db, session_key, &chain)
    }
}

