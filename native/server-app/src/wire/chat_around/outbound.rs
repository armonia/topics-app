//! `server/routes/outbound.ts`, the two doors that leave the machine, on the
//! neighbours' parts: the gate of `server-shared`, the send and its register of
//! `server-attention`, the configuration, staging and CLI of
//! `server-system-around`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_attention::api::{child_env, mail_delivery_key, short_subject, MailPayload, MailSender};
use topics_server_attention::ports::MailAccount;
use topics_server_chat::api::TurnBodyFlushers;
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_chat::turn::shared_message_blob;
use topics_server_chat_around::outbound::{gate_last_tool_row, gate_paint, gate_unattended, handle_outbound, CardComment};
use topics_server_chat_around::ports::{CliRun, ConfigError, ConfirmOutcome, ConfirmRequest, GoogleClient, GoogleConfig, OutboundHost, Request, RouteAnswer, Thrown};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_core::{Ctx, Reply};
use topics_server_metering::schedule::deliver::registry;
use topics_server_prompt::service::PromptService;
use topics_server_shared::ports::{OutboundGatePort, RoutedAsk};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::outbound_gate::{self, ToolRowColumns};
use topics_server_system_around::api::{decode_raw_mail, google_write_summary, pick_account, read_google_client, resolve_cli_path, run_cli, Staging};
use topics_server_system_around::security::outbound_cli::CLI_SEARCH_DIRS;
use topics_server_system_around::security::{outbound_config, outbound_summary, services::OutboundConfig};
use topics_server_tasks::ports::RunPorts;
use topics_server_tasks::side::runs::ask_routing::{self, RoutedAskOutcome, RoutedAsks};
use topics_server_tasks::AddCommentArgs;

use super::http::topic_by_session_key;
use crate::wire::tasks::Board;
use crate::App;

struct Host {
    app: Arc<App>,
    ctx: Ctx,
    /// What the call needed and is not installed: the route answers 501 with it.
    stopped: AtomicBool,
    missing: Mutex<&'static str>,
}

impl Host {
    fn stop(&self, what: &'static str) -> String {
        self.stopped.store(true, Ordering::Relaxed);
        *self.missing.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = what;
        what.to_string()
    }

    fn sender(&self) -> Option<Arc<MailSender>> {
        let found = self.app.services.find::<MailSender>();
        if found.is_none() {
            self.stop("not wired: server-attention::MailSend");
        }
        found
    }

    /// One write on the one writer of the database.
    fn write<T: Send + 'static>(&self, work: impl FnOnce(&Connection) -> T + Send + 'static) -> Option<T> {
        let db = self.ctx.db.clone();
        block_in_place(|| tokio::runtime::Handle::current().block_on(db.write(move |db| Ok(work(db))))).map_err(|e| eprintln!("[outbound] write: {e}")).ok()
    }
}

/// `routeAskToTaskThread` from a request's thread.
pub(crate) fn route_on_card(ctx: &Ctx, board: &Board, asks: &RoutedAsks, session_key: &str, questions: Vec<Value>) -> Result<Option<RoutedAskOutcome>, String> {
    let (db, session) = (thread_reader(ctx)?, session_key.to_string());
    Ok(off_runtime(move || asks.route(&db, board, &session, &questions)))
}

/// A question of the session's card was answered in its chat, and nobody is left to say so there.
pub(crate) fn answered_on_card(ctx: &Ctx, board: &Board, asks: &RoutedAsks, session_key: &str, questions: Vec<Value>) -> Result<bool, String> {
    let (db, session) = (thread_reader(ctx)?, session_key.to_string());
    Ok(off_runtime(move || asks.answered_without_asker(&db, board, &session, &questions)))
}

/// A connection of its own: the comment reads the board again, and holding
/// one of the pool's readers across that can exhaust it.
fn thread_reader(ctx: &Ctx) -> Result<Connection, String> {
    let path = block_in_place(|| ctx.db.read_blocking(|db| db.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get::<_, String>(0))))
        .map_err(|e| e.to_string())?;
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())
}

/// A chat answered questions that are also on the card: the card says so, and
/// a reply pressed there for the same ones is no longer owed to anybody.
pub(crate) fn chat_answered_on_card(ctx: &Ctx, board: &Board, asks: &RoutedAsks, session_key: &str, questions: Vec<Value>) -> Result<(), String> {
    let db = thread_reader(ctx)?;
    off_runtime(move || {
        let Some(card) = asks.asked_on_card(&db, board, session_key, &questions) else { return Ok(()) };
        asks.say_answered_in_chat(board, &card);
        let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
        ctx.db.write_blocking(|db| ask_routing::mark_reply_read(db, &card.ask_id, &now)).map_err(|e| e.to_string())
    })
}

/// The board's writes block on the runtime: a thread of their own can do that.
pub(crate) fn off_runtime<T: Send>(step: impl FnOnce() -> T + Send) -> T {
    let runtime = tokio::runtime::Handle::current();
    block_in_place(|| {
        std::thread::scope(|scope| {
            scope
                .spawn(move || {
                    let _in = runtime.enter();
                    step()
                })
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        })
    })
}

fn config_error(error: outbound_config::ConfigError) -> ConfigError {
    ConfigError::Config { message: error.message, variable: Some(error.variable) }
}

/// The gate of one confirmation: the card's thread and the chat row.
struct Gate<'a>(&'a Host);

impl OutboundGatePort for Gate<'_> {
    fn route_ask_to_task_thread(&self, session_key: &str, question: &Value) -> Result<Option<RoutedAsk>, String> {
        let Some(board) = self.0.app.services.find::<Board>() else { return Ok(None) };
        let Some(asks) = self.0.app.services.find::<RoutedAsks>() else {
            eprintln!("[outbound] not wired: server-tasks::RoutedAsks (the question stays in the chat)");
            return Ok(None);
        };
        let routed = route_on_card(&self.0.ctx, &board, &asks, session_key, vec![question.clone()])?;
        Ok(routed.map(|r| RoutedAsk { shown: r.shown, ask_id: r.ask_id, created: r.created == Some(true), busy: r.busy.is_some() }))
    }

    fn close_routed_ask(&self, ask_id: &str, line: &str) {
        let (Some(board), Some(asks)) = (self.0.app.services.find::<Board>(), self.0.app.services.find::<RoutedAsks>()) else { return };
        off_runtime(move || asks.close(&*board, Some(ask_id), line));
    }

    fn last_tool_row(&self, session_key: &str, tool_name: &str) -> Result<Option<ToolRowColumns>, String> {
        let row = gate_last_tool_row(self.0, session_key, tool_name);
        Ok(row.map(|row| columns(&row)))
    }

    fn paint(&self, session_key: &str, tool_call_id: &str, schema: &Value, row_id: Option<&str>) -> Result<(), String> {
        gate_paint(self.0, session_key, tool_call_id, schema, row_id);
        Ok(())
    }

    fn unattended(&self, session_key: &str) -> bool {
        gate_unattended(self.0, session_key)
    }
}

fn columns(row: &Value) -> ToolRowColumns {
    let text = |key: &str| row[key].as_str().map(str::to_string);
    ToolRowColumns { id: text("id"), tool_calls: text("tool_calls"), blocks: text("blocks") }
}

impl OutboundHost for Host {
    fn is_orchestrator_session(&self, session_key: &str) -> bool {
        block_in_place(|| self.ctx.db.read_blocking(|db| Ok(is_global_orchestrator_session(db, session_key))).unwrap_or(false))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        block_in_place(|| self.ctx.db.read_blocking(|db| topic_by_session_key(db, session_key)).ok().flatten())
    }
    fn streaming(&self, session_key: &str) -> Option<Value> {
        let prompt = self.app.services.find::<PromptService>()?;
        let stream = prompt.streams().is_streaming(session_key).map(|s| json!({ "messageId": s.message_id, "unattended": s.unattended }));
        stream
    }
    fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }
    fn update_tool_call(&self, session_key: &str, tool_call_id: &str, fields: Value, row_id: &str) {
        let Value::Object(patch) = fields else { return };
        let Some(prompt) = self.app.services.find::<PromptService>() else { return };
        let (session, tool, row) = (session_key.to_string(), tool_call_id.to_string(), row_id.to_string());
        self.write(move |db| {
            let row = Some(row.as_str()).filter(|r| !r.is_empty());
            if let Err(error) = prompt.thread(db).update_tool_call_fields(&session, &tool, &patch, row) {
                eprintln!("[outbound] question not painted on its row: {error}");
            }
        });
    }
    fn flush_turn_body(&self, session_key: &str) {
        if let Some(flushers) = self.app.services.find::<TurnBodyFlushers>() {
            block_in_place(|| flushers.flush(session_key));
        }
    }
    fn recent_message_rows(&self, session_key: &str, limit: usize) -> Result<Vec<Value>, Thrown> {
        let rows = block_in_place(|| {
            self.ctx.db.read_blocking(|db| {
                db.prepare("SELECT id, tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT ?")?
                    .query_map((session_key, limit as i64), |r| {
                        let column = |i: usize| Ok::<_, topics_server_core::rusqlite::Error>(shared_message_blob::decode_col(r.get_ref(i)?).ok().flatten());
                        Ok(json!({ "id": r.get::<_, String>(0)?, "tool_calls": column(1)?, "blocks": column(2)? }))
                    })?
                    .collect::<Result<Vec<_>, _>>()
            })
        });
        rows.map_err(|e| Thrown(e.to_string()))
    }
    fn is_waiting_tool_row(&self, row: &Value, tool_name: &str) -> bool {
        outbound_gate::find_waiting_tool_row(Some(&columns(row)), tool_name).is_some()
    }
    fn card_of_session(&self, session_key: &str) -> Option<(String, String)> {
        let board = self.app.services.find::<Board>()?;
        let owner = block_in_place(|| self.ctx.db.read_blocking(|db| Ok(board.board_task_for_session(db, session_key))).ok().flatten())?;
        Some((owner.task_id, owner.project_id))
    }
    fn write_comment(&self, comment: &CardComment, message_id: Option<&str>) -> Result<Option<String>, Thrown> {
        let Some(board) = self.app.services.find::<Board>() else {
            eprintln!("[outbound] not wired: server-tasks::TaskService::add_comment (the card gets no trace)");
            return Ok(None);
        };
        let args = AddCommentArgs {
            task_id: comment.task_id.clone(),
            author: "agent".into(),
            content: comment.content.clone(),
            project_id: Some(comment.project_id.clone()),
            question_options: Some(comment.options.clone()),
            message_id: message_id.map(str::to_string),
            quiet: comment.quiet.then_some(true),
            ..Default::default()
        };
        let written = off_runtime(move || board.write(move |svc| svc.add_comment(&args)));
        written.map(|c| Some(c.id)).map_err(|e| Thrown(e.message))
    }
    fn task(&self, task_id: &str, project_id: &str) -> Result<Option<Value>, Thrown> {
        let Some(board) = self.app.services.find::<Board>() else { return Ok(None) };
        let found = block_in_place(|| board.read(|svc| svc.get(task_id, Some(project_id)))).map_err(|e| Thrown(e.message))?;
        Ok(found.map(|detail| json!(detail.task)))
    }
    async fn confirm(&self, request: ConfirmRequest) -> Result<ConfirmOutcome, String> {
        let Some(asks) = self.app.services.find::<AskUserBridge>() else { return Err(self.stop("not wired: server-shared::AskUserBridge")) };
        let request = outbound_gate::ConfirmRequest {
            session_key: request.session_key,
            tool_name: request.tool_name.into(),
            header: request.header.into(),
            summary: request.summary,
            digest: request.digest,
            leg_ms: request.leg_ms.as_f64().unwrap_or(25_000.0),
            hold: request.hold,
        };
        let gate = Gate(self);
        let mut leg = std::pin::pin!(outbound_gate::confirm_outbound(&gate, &asks, &self.ctx.db, &request));
        // The bridge owns no timer: whoever waits runs what is due.
        let outcome = loop {
            tokio::select! {
                outcome = &mut leg => break outcome?,
                () = tokio::time::sleep(Duration::from_millis(100)) => asks.run_due(),
            }
        };
        Ok(match outcome {
            outbound_gate::ConfirmOutcome::Granted => ConfirmOutcome::Confirmed,
            outbound_gate::ConfirmOutcome::Pending { hold, ask_id, tool_call_id } => ConfirmOutcome::Pending { hold: Some(hold), ask_id, tool_call_id },
            outbound_gate::ConfirmOutcome::Refused { reason } => ConfirmOutcome::Refused { reason },
        })
    }
    fn delivery_key(&self, raw: Option<&Value>) -> Option<String> {
        mail_delivery_key(raw.unwrap_or(&Value::Null))
    }
    fn ledger_state(&self, key: &str) -> Option<String> {
        let sender = self.sender()?;
        let row = block_in_place(|| sender.ledger.registry.get(key)).map_err(|e| eprintln!("[outbound] register: {e}")).ok()?;
        row.map(|r| r.state)
    }
    fn ledger_payload(&self, key: &str) -> Option<Value> {
        let sender = self.sender()?;
        let text = block_in_place(|| sender.ledger.registry.payload_of(key)).map_err(|e| eprintln!("[outbound] register: {e}")).ok()??;
        serde_json::from_str(&text).ok()
    }
    fn ledger_hold(&self, key: &str, payload: &Value) -> bool {
        let (key, payload) = (key.to_string(), payload.clone());
        // A row not written is never started: nothing leaves without it.
        self.write(move |db| registry::hold(db, &key, topics_server_attention::api::MAIL_DELIVERY_KIND, &payload, now_ms()).map_err(|e| eprintln!("[outbound] register: {e}")).unwrap_or(false))
            .unwrap_or(false)
    }
    fn ledger_update_payload(&self, key: &str, payload: &Value) {
        let (key, payload) = (key.to_string(), payload.clone());
        self.write(move |db| {
            if let Err(error) = registry::update_payload(db, &key, &payload, now_ms()) {
                eprintln!("[outbound] register: {error}");
            }
        });
    }
    fn ledger_drop(&self, key: &str, reason: &str) -> bool {
        let Some(sender) = self.sender() else { return false };
        block_in_place(|| sender.ledger.registry.drop_pending(key, reason)).map_err(|e| eprintln!("[outbound] register: {e}")).unwrap_or(false)
    }
    fn ledger_start(&self, key: &str) -> bool {
        let Some(sender) = self.sender() else { return false };
        block_in_place(|| sender.ledger.registry.start(key)).map_err(|e| eprintln!("[outbound] register: {e}")).unwrap_or(false)
    }
    fn answer_known(&self, key: &str, hold: Option<&str>) -> RouteAnswer {
        let Some(sender) = self.sender() else { return RouteAnswer { status: 501, body: Value::Null } };
        match block_in_place(|| sender.answer_known(key, hold)) {
            Ok(answer) => RouteAnswer { status: answer.status, body: answer.body },
            Err(error) => RouteAnswer { status: 500, body: json!({ "error": error }) },
        }
    }
    async fn send_confirmed(&self, payload: &Value, account: &Value, key: Option<&str>) -> RouteAnswer {
        let failed = |error: String| RouteAnswer { status: 500, body: json!({ "error": error }) };
        let Some(sender) = self.sender() else { return RouteAnswer { status: 501, body: Value::Null } };
        let message: MailPayload = match serde_json::from_value(payload.clone()) {
            Ok(message) => message,
            Err(error) => return failed(format!("unreadable mail payload: {error}")),
        };
        let text = |name: &str| account[name].as_str().unwrap_or_default().to_string();
        let account = MailAccount { name: text("name"), address: text("address"), transport: text("transport"), cli: text("cli") };
        let key = key.map(str::to_string);
        // Off the workers: the send writes the board and waits for a CLI.
        let runtime = tokio::runtime::Handle::current();
        let sent = tokio::task::spawn_blocking(move || runtime.block_on(sender.send_confirmed(&message, &account, key.as_deref()))).await;
        match sent {
            Ok(Ok(answer)) => RouteAnswer { status: answer.status, body: answer.body },
            Ok(Err(error)) => failed(error),
            Err(error) => failed(error.to_string()),
        }
    }
    fn mail_roster(&self) -> Result<Value, ConfigError> {
        OutboundConfig.mail().map(|_| Value::Null).map_err(config_error)
    }
    fn pick_account(&self, _roster: &Value, requested: Option<&str>) -> Result<Value, ConfigError> {
        let config = OutboundConfig.mail().map_err(config_error)?;
        let found = pick_account(&config, requested).map_err(config_error)?;
        Ok(json!({ "name": found.name, "address": found.address, "transport": found.transport, "cli": found.cli }))
    }
    fn freeze_attachments(&self, session_key: &str, files: &[(PathBuf, String)]) -> Result<Value, ConfigError> {
        // The one map of the copies in flight, installed by the mail wiring.
        let Some(staging) = self.app.services.find::<Staging>() else { return Err(ConfigError::Thrown(self.stop("not wired: server-system-around::Staging"))) };
        let frozen = block_in_place(|| staging.freeze(session_key, files, None)).map_err(|e| ConfigError::Config { message: e.0, variable: None })?;
        let files: Vec<Value> = frozen
            .files
            .iter()
            .map(|f| json!({ "path": f.path.display().to_string(), "name": f.name, "bytes": f.bytes, "sha256": f.sha256, "shortSha": f.short_sha }))
            .collect();
        Ok(json!({ "dir": frozen.dir.display().to_string(), "files": files }))
    }
    fn discard_staging(&self, dir: &str) {
        if let Some(staging) = self.app.services.find::<Staging>().filter(|_| !dir.is_empty()) {
            block_in_place(|| staging.discard(Path::new(dir)));
        }
    }
    fn short_subject(&self, subject: &str) -> String {
        short_subject(subject)
    }
    fn announced_cut(&self, text: &str, max_chars: usize) -> String {
        outbound_summary::announced_cut(text, max_chars)
    }
    fn gmail_sends_mail(&self, service: &str, resource: &str, subresource: &str, method: &str) -> bool {
        outbound_summary::gmail_sends_mail(service, resource, Some(subresource).filter(|s| !s.is_empty()), method)
    }
    fn decode_raw_mail(&self, body: Option<&Value>) -> Option<Value> {
        decode_raw_mail(body?).map(|m| json!({ "from": m.from, "to": m.to, "cc": m.cc, "subject": m.subject, "body": m.body }))
    }
    fn google_write_summary(&self, call: &str, params: Option<&str>, body: Option<&str>, body_value: Option<&Value>, max_chars: usize) -> String {
        google_write_summary(call, params, body, body_value.unwrap_or(&Value::Null), max_chars)
    }
    fn google_config(&self) -> Result<GoogleConfig, ConfigError> {
        let config = OutboundConfig.google().map_err(config_error)?;
        Ok(GoogleConfig { config_dir: config.config_dir, client_secret_file: config.client_secret_file, cli: Some(config.cli) })
    }
    fn google_client(&self, client_secret_file: &str) -> Result<GoogleClient, ConfigError> {
        let client = block_in_place(|| read_google_client(client_secret_file, |path| std::fs::read_to_string(path))).map_err(config_error)?;
        Ok(GoogleClient { client_id: client.client_id, client_secret: client.client_secret })
    }
    fn resolve_google_cli(&self, cli: Option<&str>) -> Result<String, ConfigError> {
        let home = self.ctx.home.display().to_string();
        resolve_cli_path(cli.unwrap_or_default(), "TOPICS_GOOGLE_CLI", &home, None, None).map(|p| p.display().to_string()).map_err(config_error)
    }
    async fn run_cli(&self, file: &str, argv: &[String], extra_env: Vec<(String, String)>, timeout_ms: u64) -> Result<CliRun, Thrown> {
        let dirs: Vec<String> = CLI_SEARCH_DIRS.iter().map(|d| d.to_string()).collect();
        let var = |name: &str| std::env::var(name).unwrap_or_default();
        let env: HashMap<String, String> = child_env(&dirs, &var("HOME"), &var("USER"), &extra_env).into_iter().collect();
        let (file, argv) = (file.to_string(), argv.to_vec());
        let run = tokio::task::spawn_blocking(move || run_cli(&file, &argv, &env, None, Duration::from_millis(timeout_ms), None)).await.map_err(|e| Thrown(e.to_string()))?;
        Ok(CliRun { timed_out: run.timed_out, exit_code: run.exit_code.map(i64::from), stdout: run.stdout, stderr: run.stderr })
    }
}

async fn route(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    };
    let host = Host { app, ctx, stopped: AtomicBool::new(false), missing: Mutex::new("") };
    let answered = handle_outbound(&request, &host).await;
    if host.stopped.load(Ordering::Relaxed) {
        let what = *host.missing.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        eprintln!("[solo] {what}");
        return Reply::error(501, what);
    }
    match answered {
        Ok(Some(answer)) => Reply::json_status(answer.status, answer.body),
        Ok(None) => Reply::error(404, "Not Found"),
        Err(Thrown(why)) => super::http::failed("outbound", why),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    let serve = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| route(app.clone(), ctx, method, uri, headers, body);
    Router::new()
        .route("/api/sessions/{sessionKey}/outbound/mail", post(serve.clone()))
        .route("/api/sessions/{sessionKey}/outbound/google", post(serve))
}

#[cfg(test)]
mod tests {
    use topics_server_shared::server::outbound_gate::UNATTENDED_REASON;

    use super::*;

    /// A turn a wake opened has nobody to confirm: refused at once. A person's turn is not refused for that.
    /// @covers SUBAGENT-34
    #[tokio::test(flavor = "multi_thread")]
    async fn a_turn_nobody_opened_sends_nothing_and_asks_nobody() {
        let app = crate::wire::nodes::test_app("outbound-unattended");
        crate::wire::prompt::start(&app);
        let prompt = app.services.get::<PromptService>();
        for (key, unattended) in [("topic:woken", true), ("topic:person", false)] {
            let writer = prompt.clone();
            app.ctx.db.write(move |db| Ok(writer.streams().start_stream(&writer.thread(db), key, "m1", None, false, false))).await.expect("open turn");
            prompt.streams().entry_mut(key).expect("stream").unattended = unattended;
            let host = Host { app: app.clone(), ctx: app.ctx.clone(), stopped: AtomicBool::new(false), missing: Mutex::new("") };
            let request = ConfirmRequest {
                session_key: key.into(),
                tool_name: "send_mail",
                header: "Mail",
                summary: "to a person".into(),
                digest: "d".into(),
                leg_ms: json!(200),
                hold: None,
            };
            let outcome = host.confirm(request).await.expect("an outcome");
            assert!(!matches!(outcome, ConfirmOutcome::Confirmed), "{key}: nothing leaves without a yes");
            let refused = matches!(&outcome, ConfirmOutcome::Refused { reason } if reason == UNATTENDED_REASON);
            assert_eq!(refused, unattended, "{key}: {outcome:?}");
        }
    }
}
