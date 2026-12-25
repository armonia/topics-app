//! Mail: the receiving round, its rules, the waits for a mail and the send of one.
//!
//! In the registry, for the neighbours: `MailWaits`, `MailSender` (the send and
//! its register), `Staging` (the frozen attachments), `MailRules`, `Inbox`.

mod rules_api;
mod send;

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{
    current_mailboxes, mail_waits, start_mail_rules, ChatWakeTarget, Inbox, MailRules, MailWaits, RulesPorts, ServerMail, Wake, WaitOwnerKind,
};
use topics_server_attention::ports::inbox::{AdapterCall, AdapterResult, Boot, BoxFuture, Commands, MailSettings, RuleEffects};
use topics_server_attention::ports::{CardWrites, SqlAccess, WaitWiringPorts};
use topics_server_attention::post::waits::store::{MailWait, WaitMailbox};
use topics_server_attention::post::waits::wake::CardRequeued;
use topics_server_attention::wiring::{wait_mailbox, PostLedger, PostWords, RoundHooks};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{js, Caller, Ctx, Role};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_system_around::security::services::OutboundConfig;
use topics_server_tasks::ports::{Clock, WritePorts};
use topics_server_tasks::{AddCommentArgs, CreateTaskInput, TaskError};

use super::notices::{open_connection, owner_alert, quiet_skip};
use crate::wire::tasks::Board;
use crate::App;

/// The name Bun gives to every wake at `whenResumeAllowed`.
const WAKES: &str = "chat wakes (owed answers, process exits, mail, sub-agents, card outcomes, goals)";

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The board's writes block on the runtime: a thread of their own can do that
/// whether the caller is async or not.
fn off_runtime<T: Send>(step: impl FnOnce() -> T + Send) -> T {
    let runtime = tokio::runtime::Handle::current();
    std::thread::scope(|scope| {
        scope
            .spawn(move || {
                let _in = runtime.enter();
                step()
            })
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

fn chat_open(db: &Mutex<Connection>, session_key: &str) -> bool {
    let row = locked(db).query_row("SELECT archived FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, Option<i64>>(0)).optional();
    row.ok().flatten().is_some_and(|archived| archived.unwrap_or(0) == 0)
}

/// What this file keeps between calls.
struct Mail {
    app: Weak<App>,
    db: Arc<Mutex<Connection>>,
    /// Every area's routes, for the in-process chat wake.
    routes: OnceLock<Router<Ctx>>,
}

impl Mail {
    fn board(&self) -> Option<Arc<Board>> {
        self.app.upgrade().and_then(|app| app.services.find::<Board>())
    }

    /// One turn in a chat, only where Bun allows a resume: not on a quiet copy, only on the primary.
    async fn wake_chat(&self, target: ChatWakeTarget) -> Wake {
        let Some(app) = self.app.upgrade() else { return Wake::Retry };
        if quiet_skip(WAKES) || app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary()) {
            return Wake::Retry;
        }
        let routes = self.routes.get_or_init(|| app.router()).clone();
        let owner = Caller { role: Some(Role::Owner), address: std::net::Ipv4Addr::LOCALHOST.into(), via_tunnel: false, ..Caller::unknown() };
        let db = self.db.clone();
        let open = Arc::new(move |key: &str| chat_open(&db, key));
        // Over the machine ceiling the wake stays owed, its place in line kept.
        if open(&target.owner_id) && !crate::wire::turn_ceiling::take_place(&app, &target.owner_id) {
            return Wake::Retry;
        }
        topics_server_attention::post::chat_door::wake_through_router(routes, app.ctx.clone(), owner, open, &target).await
    }
}

/// The settings and environment that declare mailboxes.
struct Settings {
    db: Arc<Mutex<Connection>>,
}

impl MailSettings for Settings {
    fn mailboxes_setting(&self) -> Option<String> {
        let row = locked(&self.db).query_row("SELECT mailboxes_json FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional();
        row.map_err(|error| eprintln!("[mail] mailboxes not read: {error}")).ok().flatten().flatten()
    }

    fn env_accounts(&self) -> Vec<(String, String)> {
        // A broken or absent send environment declares no mailbox.
        OutboundConfig.mail().map(|c| c.accounts.into_iter().map(|a| (a.name, a.address)).collect()).unwrap_or_default()
    }
}

/// Spawns a mailbox's adapter or model command.
struct Spawner;

impl Commands for Spawner {
    fn base_env(&self) -> Vec<(String, String)> {
        std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY")
            .collect()
    }

    fn which(&self, name: &str) -> Option<String> {
        if name.contains('/') {
            return std::path::Path::new(name).is_file().then(|| name.to_string());
        }
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path).map(|dir| dir.join(name)).find(|p| p.is_file()).map(|p| p.display().to_string())
    }

    fn run(&self, call: AdapterCall, timeout_ms: u64) -> BoxFuture<'_, Result<AdapterResult, String>> {
        Box::pin(async move {
            use tokio::io::AsyncWriteExt;
            let (program, args) = call.argv.split_first().ok_or("no command")?;
            let mut child = tokio::process::Command::new(program)
                .args(args)
                .env_clear()
                .envs(call.env)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| e.to_string())?;
            let stdin = child.stdin.take();
            let request = call.stdin;
            // Written while the output is read: a large request cannot block both sides.
            let feed = async move {
                if let Some(mut stdin) = stdin {
                    let _ = stdin.write_all(request.as_bytes()).await;
                }
            };
            let run = async { tokio::join!(feed, child.wait_with_output()).1 };
            match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), run).await {
                Ok(Ok(out)) => Ok(AdapterResult { exit_code: out.status.code().map_or(-1, i64::from), timed_out: false, stdout: String::from_utf8_lossy(&out.stdout).into_owned() }),
                Ok(Err(e)) => Err(e.to_string()),
                Err(_) => Ok(AdapterResult { exit_code: -1, timed_out: true, stdout: String::new() }),
            }
        })
    }
}

/// What the rules do to the rest of the server.
struct Effects {
    mail: Arc<Mail>,
}

impl RuleEffects for Effects {
    fn create_card(&self, input: Value) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move {
            let board = self.mail.board().ok_or("not wired: server-tasks::TaskService::create")?;
            let input: CreateTaskInput = serde_json::from_value(input).map_err(|e| e.to_string())?;
            let written = tokio::task::spawn_blocking(move || board.write(move |svc| svc.create(&input))).await.map_err(|e| e.to_string())?;
            written.map(|task| task.id).map_err(|e: TaskError| e.message)
        })
    }

    fn card_created(&self, task_id: &str, project_id: &str) {
        let (Some(app), Some(board)) = (self.mail.app.upgrade(), self.mail.board()) else { return };
        match board.read(|svc| svc.get(task_id, None)) {
            Ok(Some(found)) => app.ctx.events.publish(json!({ "type": "task:created", "projectId": project_id, "task": found.task })),
            Ok(None) => {}
            Err(error) => eprintln!("[mail-rules] card {task_id} not read back: {}", error.message),
        }
    }

    fn alert(&self, subject: &str, scope: &str, title: &str, body: &str) -> BoxFuture<'_, String> {
        let [subject, scope, title, body] = [subject, scope, title, body].map(str::to_string);
        Box::pin(async move {
            match self.mail.app.upgrade() {
                Some(app) => owner_alert(&app, &subject, &scope, &title, &body).await,
                None => "quiet".into(),
            }
        })
    }

    fn wake_chat(&self, id: &str, session_key: &str, text: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        let target = ChatWakeTarget { id: id.into(), owner_id: session_key.into(), wake_text: Some(text.into()) };
        Box::pin(async move {
            Ok(Some(
                match self.mail.wake_chat(target).await {
                    Wake::Done => "done",
                    Wake::Retry => "retry",
                    Wake::Gone => "gone",
                }
                .into(),
            ))
        })
    }
}

/// The waits on the app's own parts.
struct Waits {
    mail: Arc<Mail>,
    settings: Arc<Settings>,
}

impl CardWrites for Waits {
    fn add_wake_comment(&self, task_id: &str, content: &str) -> rusqlite::Result<()> {
        let Some(board) = self.mail.board() else { return Err(failed("not wired: server-tasks::TaskService::add_comment")) };
        let note = AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            kind: Some("service".into()),
            content: content.into(),
            once: Some(true),
            ..Default::default()
        };
        off_runtime(move || board.write(move |svc| svc.add_comment(&note))).map(drop).map_err(|e| failed(&e.message))
    }

    fn requeue_waiting_card(&self, task_id: &str, wait_reason: &str, at: &str) -> rusqlite::Result<bool> {
        let changed = locked(&self.mail.db).execute(
            "UPDATE tasks SET dispatch_deferred_until = NULL, dispatch_state = 'queued', dispatch_error = NULL, wait_reason = NULL, wait_streak = 0,
                wait_since = NULL, updated_at = ?
             WHERE id = ? AND status = 'todo' AND wait_reason = ?",
            params![at, task_id, wait_reason],
        )?;
        Ok(changed == 1)
    }
}

fn failed(why: &str) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(why.into())
}

impl WaitWiringPorts for Waits {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
    fn new_id(&self) -> String {
        // `crypto.randomUUID()`, on the board's generator.
        self.mail.board().map(|board| board.uuid()).unwrap_or_default()
    }
    fn mailboxes(&self) -> Vec<WaitMailbox> {
        current_mailboxes(&*self.settings).iter().map(wait_mailbox).collect()
    }
    fn quiet(&self) -> bool {
        quiet_skip("mail waits (chat and card wakes)")
    }
    fn changed(&self, wait_id: &str) {
        self.broadcast(json!({ "type": "mail-wait:changed", "waitId": wait_id }));
    }
    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.mail.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }
    fn chat_open(&self, session_key: &str) -> bool {
        chat_open(&self.mail.db, session_key)
    }
    fn on_card_requeued(&self, card: &CardRequeued) {
        let (Some(board), Some(app)) = (self.mail.board(), self.mail.app.upgrade()) else { return };
        let Some(project) = card.project_id.as_deref().filter(|p| !p.is_empty()) else { return };
        match board.read(|svc| svc.get(&card.task_id, None)) {
            Ok(Some(found)) => app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project, "task": found.task })),
            Ok(None) => {}
            Err(error) => eprintln!("[mail-wait] card {} not read back: {}", card.task_id, error.message),
        }
        board.on_enter_todo(project, &card.task_id);
    }
    fn wake_chat<'a>(&'a self, wait: &'a MailWait) -> topics_server_attention::ports::BoxFuture<'a, Wake> {
        debug_assert!(wait.owner_kind == WaitOwnerKind::Chat);
        let target = ChatWakeTarget { id: wait.id.clone(), owner_id: wait.owner_id.clone(), wake_text: wait.wake_text.clone() };
        Box::pin(self.mail.wake_chat(target))
    }
}

/// The boot's gate and its repeating round.
struct Beats;

impl Boot for Beats {
    fn quiet_skip(&self, what: &str) -> bool {
        quiet_skip(what)
    }

    fn beat(&self, _label: &str, every_ms: u64, round: Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>) {
        // One task: a beat never overlaps itself.
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(every_ms)).await;
                round().await;
            }
        });
    }
}

pub fn install(app: &Arc<App>) {
    let (Some(waits_db), Some(own_db), Some(settings_db)) = (open_connection(app), open_connection(app), open_connection(app)) else { return };
    let mail = Arc::new(Mail { app: Arc::downgrade(app), db: Arc::new(Mutex::new(own_db)), routes: OnceLock::new() });
    let settings = Arc::new(Settings { db: Arc::new(Mutex::new(settings_db)) });

    let waits_db: Arc<dyn SqlAccess> = Arc::new(Mutex::new(waits_db));
    let waits = mail_waits(waits_db, Arc::new(Waits { mail: mail.clone(), settings: settings.clone() }));
    app.services.put(Arc::new(waits.clone()));

    let commands: Arc<dyn Commands> = Arc::new(Spawner);
    let effects: Arc<dyn RuleEffects> = Arc::new(Effects { mail: mail.clone() });
    let world = Arc::new(ServerMail { settings, commands: commands.clone(), effects: effects.clone(), hooks: Some(Arc::new(RoundHooks { waits })) });
    let rules = RulesPorts { world: world.clone(), commands, words: Arc::new(PostWords), sent: Arc::new(PostLedger), effects };
    app.services.put(Arc::new(MailRules::new(app.ctx.db.clone(), rules)));
    app.services.put(Arc::new(Inbox::new(app.ctx.db.clone(), world, None)));

    send::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    rules_api::router(app)
}

pub fn start(app: &Arc<App>) {
    send::start(app);
    let (Some(waits), Some(rules), Some(inbox)) = (app.services.find::<MailWaits>(), app.services.find::<MailRules>(), app.services.find::<Inbox>()) else {
        return;
    };
    // Quiet mode builds the services (routes read them) but arms no round.
    tokio::spawn(async move { waits.run().await });
    start_mail_rules((*rules).clone(), &Beats);
    if !quiet_skip("mail inbox polling") {
        inbox.start();
    }
}
