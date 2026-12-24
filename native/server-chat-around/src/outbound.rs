//! The two doors that leave the machine: one message, one Google call
//! (`server/routes/outbound.ts`). The confirmation, the send register, the
//! staging of attachments and the CLIs are behind the port; what is decided
//! here is what is asked, in which words, and what is traced on the card.

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use topics_server_core::js::stringify;
use topics_server_core::paths;

use crate::command_routing::{js_trim, utf16_head};
use crate::ports::{decode_uri_component, match_route, truthy, ConfigError, ConfirmOutcome, ConfirmRequest, CliRun, OutboundHost, Request, RouteAnswer, Thrown};

pub const CLI_TIMEOUT_MS: u64 = 120_000;
const DEFAULT_LEG_MS: f64 = 25_000.0;
/// How much of the body the person reads before deciding.
const BODY_PREVIEW_CHARS: usize = 1500;
const READ_METHOD_PREFIXES: [&str; 7] = ["list", "get", "search", "export", "download", "read", "schema"];

/// Anything not known to be a read is a write and asks.
pub fn google_call_writes(method: &str) -> bool {
    let verb = js_trim(method).to_lowercase();
    verb.is_empty() || !READ_METHOD_PREFIXES.iter().any(|p| verb.starts_with(p))
}

/// The identity of one message: the first 8 hex digits of the SHA-256 of its JSON.
pub fn payload_digest(parts: &Value) -> String {
    Sha256::digest(stringify(parts).as_bytes()).iter().take(4).map(|b| format!("{b:02x}")).collect()
}

/// A name of an API path, never a flag or a `+helper`.
fn is_api_identifier(part: &str) -> bool {
    part.starts_with(|c: char| c.is_ascii_alphabetic()) && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}

fn clamp_leg(value: &Value) -> Value {
    let ms = value.as_f64().filter(|v| v.is_finite()).map_or(DEFAULT_LEG_MS, |v| v.clamp(100.0, 60_000.0));
    json!(ms)
}

fn hold_token(value: &Value) -> Option<String> {
    value.as_str().map(js_trim).filter(|v| !v.is_empty()).map(str::to_string)
}

/// A size a person reads at a glance, rounded as `Math.round` and `toFixed` do.
pub fn human_bytes(bytes: u64) -> String {
    const MB: u64 = 1024 * 1024;
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < MB {
        format!("{} KB", (bytes + 512) / 1024)
    } else {
        let tenths = (u128::from(bytes) * 10 + u128::from(MB) / 2) / u128::from(MB);
        format!("{}.{} MB", tenths / 10, tenths % 10)
    }
}

/// Attachment paths resolved inside the workspace of the session, on real paths:
/// a link inside pointing outside is refused. The outer error is for the agent.
fn resolve_attachments(host: &impl OutboundHost, session_key: &str, raw: &Value) -> Result<Vec<(PathBuf, String)>, String> {
    if raw.is_null() {
        return Ok(Vec::new());
    }
    let Some(list) = raw.as_array() else { return Err("attachments must be an array of paths".into()) };
    let wanted: Vec<&str> = list.iter().filter_map(Value::as_str).map(js_trim).filter(|p| !p.is_empty()).collect();
    if wanted.is_empty() {
        return Ok(Vec::new());
    }
    let workspace = host.topic_by_session_key(session_key).and_then(|t| t["projectPath"].as_str().map(js_trim).map(str::to_string)).filter(|p| !p.is_empty());
    let Some(workspace) = workspace else { return Err("this session has no workspace directory: attachments can only be sent from a card or a project session".into()) };
    let root = paths::real_for_new_entry(Path::new(&workspace)).unwrap_or_else(|| paths::resolve(&workspace));
    wanted
        .into_iter()
        .map(|candidate| {
            let full = if Path::new(candidate).is_absolute() { paths::resolve(candidate) } else { paths::resolve(root.join(candidate)) };
            let Some(real) = paths::real_for_new_entry(&full) else { return Err(format!("attachment \"{candidate}\" cannot be resolved: a broken link, or a path this server cannot read")) };
            if !paths::is_inside(&real, &root) {
                return Err(format!("attachment \"{candidate}\" resolves outside this session workspace"));
            }
            if !real.exists() {
                return Err(format!("attachment \"{candidate}\" does not exist in this session workspace"));
            }
            let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            Ok((real, name))
        })
        .collect()
}

/// The comment on a card, and the `task:updated` it causes. `None` on any failure.
pub fn add_comment(host: &impl OutboundHost, comment: CardComment) -> Option<String> {
    let message_id = comment.session_key.as_deref().filter(|k| !k.is_empty()).and_then(|k| host.streaming(k)).and_then(|s| s["messageId"].as_str().map(str::to_string));
    let written = host.write_comment(&comment, message_id.as_deref()).ok()?;
    if let Some(task) = host.task(&comment.task_id, &comment.project_id).ok()? {
        host.broadcast(json!({ "type": "task:updated", "projectId": comment.project_id, "task": task }));
    }
    written
}

#[derive(Debug, Clone, PartialEq)]
pub struct CardComment {
    pub task_id: String,
    pub project_id: String,
    pub content: String,
    pub options: Vec<String>,
    pub session_key: Option<String>,
    /// A trace, not an answer: it does not silence an open question.
    pub quiet: bool,
}

/// What left the machine (or was stopped), written on the session's card.
pub fn trace(host: &impl OutboundHost, session_key: &str, line: &str) -> bool {
    let Some((task_id, project_id)) = host.card_of_session(session_key) else { return false };
    let comment = CardComment { task_id, project_id, content: line.to_string(), options: Vec::new(), session_key: Some(session_key.to_string()), quiet: true };
    add_comment(host, comment).is_some_and(|id| !id.is_empty())
}

/// The gate's `unattended`.
pub fn gate_unattended(host: &impl OutboundHost, session_key: &str) -> bool {
    host.streaming(session_key).is_some_and(|s| s["unattended"] == Value::Bool(true))
}

/// The gate's `lastToolRow`: the newest of the last rows that waits on `tool_name`.
pub fn gate_last_tool_row(host: &impl OutboundHost, session_key: &str, tool_name: &str) -> Option<Value> {
    // The row is written late: what the turn still owes is asked for first.
    host.flush_turn_body(session_key);
    let rows = host.recent_message_rows(session_key, 20).ok()?;
    rows.into_iter().find(|row| host.is_waiting_tool_row(row, tool_name))
}

/// The gate's `paint`: the question on the row it was found on, and on the screens.
pub fn gate_paint(host: &impl OutboundHost, session_key: &str, tool_call_id: &str, schema: &Value, row_id: Option<&str>) {
    let topic = host.topic_by_session_key(session_key);
    if let Some(row) = row_id.filter(|r| !r.is_empty()) {
        host.update_tool_call(session_key, tool_call_id, json!({ "status": "waiting_for_input", "userInputSchema": schema }), row);
    }
    let mut frame = Map::new();
    frame.insert("type".into(), "stream:tool_user_input_required".into());
    frame.insert("sessionKey".into(), session_key.into());
    if let Some(id) = topic.as_ref().and_then(|t| t.get("id")) {
        frame.insert("topicId".into(), id.clone());
    }
    frame.insert("toolCallId".into(), tool_call_id.into());
    frame.insert("schema".into(), schema.clone());
    host.broadcast(Value::Object(frame));
}

fn done(status: u16, body: Value) -> Result<Option<RouteAnswer>, Thrown> {
    Ok(Some(RouteAnswer { status, body }))
}

fn coded(status: u16, error: &str, code: &str) -> Result<Option<RouteAnswer>, Thrown> {
    done(status, json!({ "error": error, "code": code }))
}

fn not_configured(error: ConfigError) -> Result<Option<RouteAnswer>, Thrown> {
    match error {
        ConfigError::Config { message, variable } => {
            let mut body = json!({ "error": message, "code": "outbound_not_configured" });
            if let Some(variable) = variable {
                body["variable"] = variable.into();
            }
            done(400, body)
        }
        ConfigError::Thrown(message) => Err(Thrown(message)),
    }
}

fn refuse(host: &impl OutboundHost, session_key: &str, line: &str, reason: &str) -> Result<Option<RouteAnswer>, Thrown> {
    trace(host, session_key, line);
    done(200, json!({ "refused": true, "reason": reason }))
}

/// `None` when no route of this module matches.
pub async fn handle_outbound(request: &Request, host: &impl OutboundHost) -> Result<Option<RouteAnswer>, Thrown> {
    for (pattern, google) in [("/api/sessions/:sessionKey/outbound/mail", false), ("/api/sessions/:sessionKey/outbound/google", true)] {
        let Some(params) = match_route(&request.path, pattern)? else { continue };
        if request.method != "POST" {
            continue;
        }
        // Bun decodes a second time what `matchRoute` already decoded.
        let session_key = decode_uri_component(params.first().map(String::as_str).unwrap_or_default())?;
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        return if google { google_call(host, &session_key, &body).await } else { mail(host, &session_key, &body).await };
    }
    Ok(None)
}

async fn mail(host: &impl OutboundHost, session_key: &str, body: &Value) -> Result<Option<RouteAnswer>, Thrown> {
    if host.is_orchestrator_session(session_key) {
        return coded(403, "the global coordinator does not send mail", "orchestrator_topic_invariant");
    }
    let text = |key: &str| body[key].as_str().unwrap_or_default();
    let to = js_trim(text("to"));
    let subject = text("subject");
    let content = text("body");
    let cc = Some(js_trim(text("cc"))).filter(|c| !c.is_empty());
    if to.is_empty() || js_trim(subject).is_empty() || js_trim(content).is_empty() {
        return coded(400, "to, subject and body are required", "invalid_message");
    }
    let hold = hold_token(&body["hold"]);
    // A key already decided is answered from the register before anything else.
    let key = host.delivery_key(body.get("key"));
    let state = |key: &str| host.ledger_state(key);
    let known_answer = |key: &str| Ok(Some(host.answer_known(key, hold.as_deref())));
    if let Some(key) = &key {
        if state(key).is_some_and(|s| s != "pending") {
            return known_answer(key);
        }
    }
    let roster = match host.mail_roster() {
        Ok(roster) => roster,
        Err(error) => return not_configured(error),
    };
    let account = match host.pick_account(&roster, body["account"].as_str()) {
        Ok(account) => account,
        Err(ConfigError::Config { message, .. }) => return coded(400, &message, "unknown_account"),
        Err(ConfigError::Thrown(message)) => return Err(Thrown(message)),
    };
    let account_name = account["name"].as_str().unwrap_or_default().to_string();
    let attachments = match resolve_attachments(host, session_key, &body["attachments"]) {
        Ok(files) => files,
        Err(error) => return coded(400, &error, "attachment_refused"),
    };
    // The bytes are frozen before anybody is asked.
    let frozen = match host.freeze_attachments(session_key, &attachments) {
        Ok(frozen) => frozen,
        Err(ConfigError::Config { message, .. }) => return coded(400, &message, "attachment_refused"),
        Err(ConfigError::Thrown(message)) => return Err(Thrown(message)),
    };
    let files = frozen["files"].as_array().cloned().unwrap_or_default();
    // Swapped bytes are a different message: the digest carries every fingerprint.
    let fingerprints: Vec<Value> = files.iter().map(|f| json!([f["name"], f["bytes"], f["sha256"]])).collect();
    let digest = payload_digest(&json!([account_name, to, subject, content, cc.unwrap_or_default(), fingerprints]));
    let quoted = host.short_subject(subject);
    let preview = host.announced_cut(js_trim(content), BODY_PREVIEW_CHARS);
    let attachment_line = if files.is_empty() {
        "Nessun allegato".to_string()
    } else {
        let named: Vec<String> = files
            .iter()
            .map(|f| format!("{} ({}, sha256 {})", f["name"].as_str().unwrap_or_default(), human_bytes(f["bytes"].as_u64().unwrap_or(0)), f["shortSha"].as_str().unwrap_or_default()))
            .collect();
        format!("Allegati ({}): {}", files.len(), named.join(", "))
    };
    let cc_line = cc.map(|c| format!(" (cc {c})")).unwrap_or_default();
    let summary = [format!("Invio una mail dall'account {account_name}."), format!("A: {to}{cc_line}"), format!("Oggetto: {quoted}"), attachment_line, String::new(), preview].join("\n");

    // The register holds the message before the person is asked.
    let mut payload = Map::new();
    for (name, value) in [("sessionKey", session_key), ("account", account_name.as_str()), ("to", to), ("subject", subject), ("body", content)] {
        payload.insert(name.into(), value.into());
    }
    if let Some(cc) = cc {
        payload.insert("cc".into(), cc.into());
    }
    payload.insert("frozen".into(), frozen.clone());
    payload.insert("digest".into(), digest.clone().into());
    if let Some(key) = &key {
        let known = host.ledger_payload(key);
        if !host.ledger_hold(key, &Value::Object(payload.clone())) {
            if let Some(known) = known {
                for name in ["askId", "toolCallId"] {
                    if let Some(value) = known.get(name) {
                        payload.insert(name.into(), value.clone());
                    }
                }
            }
        }
    }
    let staging = frozen["dir"].as_str().unwrap_or_default().to_string();
    let not_sent = |reason: &str| format!("Invio NON partito ({account_name} a {to}, oggetto \"{quoted}\"): {reason}");
    let outcome = host
        .confirm(ConfirmRequest { session_key: session_key.into(), tool_name: "mcp__topics__send_mail", header: "Posta", summary, digest, leg_ms: clamp_leg(&body["legMs"]), hold: hold.clone() })
        .await;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(reason) => {
            host.discard_staging(&staging);
            if let Some(key) = &key {
                host.ledger_drop(key, &reason);
            }
            return refuse(host, session_key, &not_sent(&reason), &reason);
        }
    };
    match outcome {
        // The copies stay: the next leg asks the same question about the same bytes.
        ConfirmOutcome::Pending { hold: held, ask_id, tool_call_id } => {
            if let Some(key) = &key {
                let fresh = |id: &Option<String>, name: &str| id.as_deref().filter(|id| !id.is_empty()).is_some_and(|id| payload.get(name).and_then(Value::as_str) != Some(id));
                if fresh(&ask_id, "askId") || fresh(&tool_call_id, "toolCallId") {
                    for (name, id) in [("askId", ask_id), ("toolCallId", tool_call_id)] {
                        if let Some(id) = id.filter(|id| !id.is_empty()) {
                            payload.insert(name.into(), id.into());
                        }
                    }
                    host.ledger_update_payload(key, &Value::Object(payload.clone()));
                }
                // A click after a restart may have sent it from the row meanwhile.
                if state(key).as_deref() != Some("pending") {
                    return known_answer(key);
                }
            }
            done(200, pending(held))
        }
        ConfirmOutcome::Refused { reason } => {
            host.discard_staging(&staging);
            if let Some(key) = &key {
                if !host.ledger_drop(key, &reason) {
                    return known_answer(key);
                }
            }
            refuse(host, session_key, &not_sent(&reason), &reason)
        }
        ConfirmOutcome::Confirmed => {
            // One yes, one send.
            if let Some(key) = &key {
                if !host.ledger_start(key) {
                    return known_answer(key);
                }
            }
            Ok(Some(host.send_confirmed(&Value::Object(payload), &account, key.as_deref()).await))
        }
    }
}

fn pending(hold: Option<String>) -> Value {
    match hold {
        Some(hold) => json!({ "pending": true, "hold": hold }),
        None => json!({ "pending": true }),
    }
}

async fn google_call(host: &impl OutboundHost, session_key: &str, body: &Value) -> Result<Option<RouteAnswer>, Thrown> {
    if host.is_orchestrator_session(session_key) {
        return coded(403, "the global coordinator does not call Google", "orchestrator_topic_invariant");
    }
    let text = |key: &str| js_trim(body[key].as_str().unwrap_or_default());
    let (service, resource, subresource, method) = (text("service"), text("resource"), text("subresource"), text("method"));
    if service.is_empty() || resource.is_empty() || method.is_empty() {
        return coded(400, "service, resource and method are required", "invalid_call");
    }
    // The other mail door is closed here: `send_mail` shows the message to a person.
    if host.gmail_sends_mail(service, resource, subresource, method) {
        return coded(400, "this call sends mail: use send_mail, which shows the message to a person before anything leaves and traces it on the card", "use_send_mail");
    }
    // The four fields become argv verbatim: names only, never flags.
    let parts: Vec<&str> = [service, resource, subresource, method].into_iter().filter(|p| !p.is_empty()).collect();
    if !parts.iter().all(|p| is_api_identifier(p)) {
        return coded(400, "service, resource, subresource and method are API names (letters, digits, dot, underscore): this door is not a command line, and a `+helper` or a `--flag` is refused here", "invalid_call");
    }
    // Serialised again, so a string that is not JSON cannot become a flag.
    let as_json = |key: &str| body.get(key).filter(|v| !v.is_null()).map(stringify);
    let (params, request_body) = (as_json("params"), as_json("body"));
    let config = match host.google_config() {
        Ok(config) => config,
        Err(error) => return not_configured(error),
    };
    let client = match host.google_client(&config.client_secret_file) {
        Ok(client) => client,
        Err(error) => return not_configured(error),
    };
    let call = parts.join(" ");
    let carried = host.decode_raw_mail(body.get("body"));
    let writes = google_call_writes(method);
    if writes {
        let digest = payload_digest(&json!([service, resource, subresource, method, params, request_body]));
        let summary = host.google_write_summary(&call, params.as_deref(), request_body.as_deref(), body.get("body"), BODY_PREVIEW_CHARS);
        let outcome = host
            .confirm(ConfirmRequest { session_key: session_key.into(), tool_name: "mcp__topics__google_call", header: "Google", summary, digest, leg_ms: clamp_leg(&body["legMs"]), hold: hold_token(&body["hold"]) })
            .await;
        let not_done = |reason: &str| format!("Scrittura Google NON eseguita ({call}): {reason}");
        match outcome {
            Err(reason) => return refuse(host, session_key, &not_done(&reason), &reason),
            Ok(ConfirmOutcome::Pending { hold, .. }) => return done(200, pending(hold)),
            Ok(ConfirmOutcome::Refused { reason }) => return refuse(host, session_key, &not_done(&reason), &reason),
            Ok(ConfirmOutcome::Confirmed) => {}
        }
    }
    let file = match host.resolve_google_cli(config.cli.as_deref()) {
        Ok(file) => file,
        Err(error) => {
            // A write the person approved and that never ran is a fact of the card.
            if let ConfigError::Config { message, .. } = &error {
                if writes {
                    trace(host, session_key, &format!("Scrittura Google FALLITA ({call}): {message}"));
                }
            }
            return not_configured(error);
        }
    };
    let mut argv: Vec<String> = parts.iter().map(|p| p.to_string()).collect();
    for (flag, value) in [("--params", params), ("--json", request_body)] {
        if let Some(value) = value.filter(|v| !v.is_empty()) {
            argv.extend([flag.to_string(), value]);
        }
    }
    argv.extend(["--format".into(), "json".into()]);
    let env = vec![
        ("GOOGLE_WORKSPACE_CLI_CONFIG_DIR".to_string(), config.config_dir),
        ("GOOGLE_WORKSPACE_CLI_CLIENT_ID".to_string(), client.client_id),
        ("GOOGLE_WORKSPACE_CLI_CLIENT_SECRET".to_string(), client.client_secret),
    ];
    let CliRun { timed_out, exit_code, stdout, stderr } = host.run_cli(&file, &argv, env, CLI_TIMEOUT_MS).await?;
    let failure = if timed_out {
        Some(format!("the CLI did not answer within {}s", (CLI_TIMEOUT_MS + 500) / 1000))
    } else if exit_code != Some(0) {
        let said = if stderr.is_empty() { &stdout } else { &stderr };
        let exit = exit_code.map_or("null".to_string(), |c| c.to_string());
        Some(format!("the CLI exited {exit}: {}", utf16_head(js_trim(said), 400)))
    } else {
        None
    };
    if let Some(failure) = failure {
        if writes {
            trace(host, session_key, &format!("Scrittura Google FALLITA ({call}): {failure}"));
        }
        return coded(502, &failure, "google_call_failed");
    }
    // Who and what, when the call carried a message.
    let addressed = carried
        .filter(truthy)
        .map(|c| {
            let to = c["to"].as_str().filter(|t| !t.is_empty()).unwrap_or("?").to_string();
            format!(" (a {to}, oggetto \"{}\")", host.short_subject(c["subject"].as_str().unwrap_or_default()))
        })
        .unwrap_or_default();
    let traced = writes && trace(host, session_key, &format!("Scrittura Google eseguita: {call}{addressed} - riuscita"));
    done(200, json!({ "ok": true, "call": call, "output": stdout, "traced": traced }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_and_verbs_as_bun_reads_them() {
        assert_eq!(human_bytes(1023), "1023 B");
        assert_eq!(human_bytes(1536), "2 KB");
        // An exact tie goes up, as `toFixed` does.
        assert_eq!(human_bytes(1_310_720), "1.3 MB");
        assert!(!google_call_writes(" GetProfile "));
        assert!(google_call_writes(""));
        assert!(is_api_identifier("messages.list_all") && !is_api_identifier("--flag") && !is_api_identifier("+helper"));
    }

    #[test]
    fn one_field_changed_is_another_message() {
        assert_ne!(payload_digest(&json!(["a", "b"])), payload_digest(&json!(["a", "c"])));
        assert_eq!(payload_digest(&json!([])), "4f53cda1");
    }
}
