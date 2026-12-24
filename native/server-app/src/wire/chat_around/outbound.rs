//! `server/routes/outbound.ts`, the two doors that leave the machine. The
//! checks and refusals are answered; with a configured mailbox or Google client
//! the route answers 501, because the send register and the confirmation are not wired.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::Value;
use tokio::task::block_in_place;
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_chat_around::outbound::{handle_outbound, CardComment};
use topics_server_chat_around::ports::{CliRun, ConfigError, ConfirmOutcome, ConfirmRequest, GoogleClient, GoogleConfig, OutboundHost, Request, RouteAnswer, Thrown};
use topics_server_core::{Ctx, Reply};
use topics_server_system_around::security::{outbound_config, outbound_summary};

use super::http::topic_by_session_key;
use crate::App;

const NOT_WIRED: &str = "not wired: server-system-around::outboundLedger";

struct Host {
    ctx: Ctx,
    /// The call got past its checks and would need what is not there.
    stopped: AtomicBool,
}

impl Host {
    fn stop(&self) -> String {
        self.stopped.store(true, Ordering::Relaxed);
        NOT_WIRED.to_string()
    }
}

fn environment() -> HashMap<String, String> {
    std::env::vars().collect()
}

impl OutboundHost for Host {
    fn is_orchestrator_session(&self, session_key: &str) -> bool {
        block_in_place(|| self.ctx.db.read_blocking(|db| Ok(is_global_orchestrator_session(db, session_key))).unwrap_or(false))
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        block_in_place(|| self.ctx.db.read_blocking(|db| topic_by_session_key(db, session_key)).ok().flatten())
    }
    fn streaming(&self, _session_key: &str) -> Option<Value> {
        None
    }
    fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }
    fn update_tool_call(&self, _session_key: &str, _tool_call_id: &str, _fields: Value, _row_id: &str) {
        self.stop();
    }
    fn flush_turn_body(&self, _session_key: &str) {}
    fn recent_message_rows(&self, _session_key: &str, _limit: usize) -> Result<Vec<Value>, Thrown> {
        Err(Thrown(self.stop()))
    }
    fn is_waiting_tool_row(&self, _row: &Value, _tool_name: &str) -> bool {
        false
    }
    fn card_of_session(&self, _session_key: &str) -> Option<(String, String)> {
        None
    }
    fn write_comment(&self, _comment: &CardComment, _message_id: Option<&str>) -> Result<Option<String>, Thrown> {
        Err(Thrown(self.stop()))
    }
    fn task(&self, _task_id: &str, _project_id: &str) -> Result<Option<Value>, Thrown> {
        Err(Thrown(self.stop()))
    }
    async fn confirm(&self, _request: ConfirmRequest) -> Result<ConfirmOutcome, String> {
        Err(self.stop())
    }
    fn delivery_key(&self, raw: Option<&Value>) -> Option<String> {
        // Without the register no key can be looked up.
        if raw.and_then(Value::as_str).is_some_and(|k| !k.is_empty()) {
            self.stop();
        }
        None
    }
    fn ledger_state(&self, _key: &str) -> Option<String> {
        None
    }
    fn ledger_payload(&self, _key: &str) -> Option<Value> {
        None
    }
    fn ledger_hold(&self, _key: &str, _payload: &Value) -> bool {
        self.stop();
        false
    }
    fn ledger_update_payload(&self, _key: &str, _payload: &Value) {}
    fn ledger_drop(&self, _key: &str, _reason: &str) -> bool {
        false
    }
    fn ledger_start(&self, _key: &str) -> bool {
        self.stop();
        false
    }
    fn answer_known(&self, _key: &str, _hold: Option<&str>) -> RouteAnswer {
        RouteAnswer { status: 501, body: serde_json::json!({ "error": self.stop() }) }
    }
    async fn send_confirmed(&self, _payload: &Value, _account: &Value, _key: Option<&str>) -> RouteAnswer {
        RouteAnswer { status: 501, body: serde_json::json!({ "error": self.stop() }) }
    }
    fn mail_roster(&self) -> Result<Value, ConfigError> {
        match outbound_config::read_mail_config(&environment().into_iter().collect()) {
            Ok(_) => Err(ConfigError::Thrown(self.stop())),
            Err(error) => Err(ConfigError::Config { message: error.message, variable: Some(error.variable) }),
        }
    }
    fn pick_account(&self, _roster: &Value, _requested: Option<&str>) -> Result<Value, ConfigError> {
        Err(ConfigError::Thrown(self.stop()))
    }
    fn freeze_attachments(&self, _session_key: &str, _files: &[(PathBuf, String)]) -> Result<Value, ConfigError> {
        Err(ConfigError::Thrown(self.stop()))
    }
    fn discard_staging(&self, _dir: &str) {}
    fn short_subject(&self, subject: &str) -> String {
        subject.to_string()
    }
    fn announced_cut(&self, text: &str, _max_chars: usize) -> String {
        text.to_string()
    }
    fn gmail_sends_mail(&self, service: &str, resource: &str, subresource: &str, method: &str) -> bool {
        outbound_summary::gmail_sends_mail(service, resource, Some(subresource).filter(|s| !s.is_empty()), method)
    }
    fn decode_raw_mail(&self, _body: Option<&Value>) -> Option<Value> {
        None
    }
    fn google_write_summary(&self, call: &str, _params: Option<&str>, _body: Option<&str>, _body_value: Option<&Value>, _max_chars: usize) -> String {
        call.to_string()
    }
    fn google_config(&self) -> Result<GoogleConfig, ConfigError> {
        match outbound_config::read_google_config(&environment().into_iter().collect()) {
            Ok(_) => Err(ConfigError::Thrown(self.stop())),
            Err(error) => Err(ConfigError::Config { message: error.message, variable: Some(error.variable) }),
        }
    }
    fn google_client(&self, _client_secret_file: &str) -> Result<GoogleClient, ConfigError> {
        Err(ConfigError::Thrown(self.stop()))
    }
    fn resolve_google_cli(&self, _cli: Option<&str>) -> Result<String, ConfigError> {
        Err(ConfigError::Thrown(self.stop()))
    }
    async fn run_cli(&self, _file: &str, _argv: &[String], _extra_env: Vec<(String, String)>, _timeout_ms: u64) -> Result<CliRun, Thrown> {
        Err(Thrown(self.stop()))
    }
}

async fn route(ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    };
    let host = Host { ctx, stopped: AtomicBool::new(false) };
    let answered = handle_outbound(&request, &host).await;
    if host.stopped.load(Ordering::Relaxed) {
        eprintln!("[solo] {NOT_WIRED}");
        return Reply::error(501, NOT_WIRED);
    }
    match answered {
        Ok(Some(answer)) => Reply::json_status(answer.status, answer.body),
        Ok(None) => Reply::error(404, "Not Found"),
        Err(Thrown(why)) => super::http::failed("outbound", why),
    }
}

pub(super) fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .route("/api/sessions/{sessionKey}/outbound/mail", post(route))
        .route("/api/sessions/{sessionKey}/outbound/google", post(route))
}
