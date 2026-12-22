//! One turn: request, stream, tool rounds, retry, journal (port of
//! `runAgentTurn` in `agent-loop.ts`). Ported: the round loop, the file tools
//! (`tools.rs`), the permission gate for `ask` mode, steer at a round
//! boundary, retry with backoff (`retry.rs`), refusal and cut-stream verdicts,
//! compaction before each round with the calibrated ratio and the recovery
//! from "prompt is too long" (`compaction.rs`), and the OAuth renewal before
//! the turn and after a 401 (`auth.rs`, `keychain.rs`), `bash` (`bash.rs`,
//! `guards.rs`), `grep`, `glob` (`search.rs`) and `web_fetch` (`web.rs`), the
//! lifecycle hooks (`hooks.rs`), MCP calls, the Topics tools and `skill` through the
//! server and the sub-agent tool profile (`mcp.rs`), `todo_write`, images (`images.rs`:
//! read_file, the history budget, the strip after a 413), the delegation counter with
//! its nudge (`delegation.rs`), the prompt-cache marks (`cache.rs`) and the deferral
//! of MCP schemas behind `tool_search` (`deferral.rs`), the full rm guard, the
//! live-checkout branch guard and the extra write roots (`guards.rs`). NOT ported:
//! history repair, the image share of the token estimate, resuming a round cut by
//! `max_tokens`, and the throttled partial `tool_args`. Every detached turn runs
//! here (`turnHostBinary` in `detached-turn.ts`); there is no other host.

use crate::auth;
use crate::compaction::{self, Calibration, Recovery};
use crate::retry::{self, Action, Attempts, Failure};
use crate::sse::{Frames, Round, Step};
use crate::hooks;
use crate::tools;
use crate::thinking;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
use std::future::Future;
use std::path::Path;
use tokio::sync::{mpsc, watch};

const API_VERSION: &str = "2023-06-01";
const LONG_WINDOW_SUFFIX: &str = "[1m]";
const BETA_OAUTH: &str = "oauth-2025-04-20";
const BETA_1M: &str = "context-1m-2025-08-07";
const IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
const DEFAULT_MAX_TOKENS: u32 = 64_000;
const NO_CREDENTIAL: &str = "nessuna credenziale Claude: fai `claude` → /login una volta, poi riprova";

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A line of the pipe to a turn, after the spec.
#[derive(Debug)]
pub enum Control {
    Abort(String),
    Steer(Value),
    /// The swap freezer stopped the command with this pid: hold its deadline.
    Freeze(u64),
    Thaw(u64, u64),
}

/// The journal sink of one turn: gets each event whole.
pub type Emit<'a> = &'a mut (dyn FnMut(Value) + Send);

/// The request body of one round (`buildRoundRequest`): the keys in its order,
/// the system and tool marks set here, the message mark already in place
/// (`cache::mark_history`). The tools are this history's deferred list.
pub fn build_body(spec: &Value, history: &[Value]) -> (Value, bool) {
    let model = spec["model"].as_str().unwrap_or("");
    let (bare, long_window) = match model.strip_suffix(LONG_WINDOW_SUFFIX) {
        Some(b) => (b, true),
        None => (model, false),
    };
    let cfg = thinking::config_for(bare, spec["effort"].as_str());
    let asked = spec["maxTokens"].as_u64().map(|n| n as u32).unwrap_or(DEFAULT_MAX_TOKENS);
    let mut system = vec![json!({"type":"text","text":IDENTITY})];
    if let Some(extra) = spec["system"].as_str().filter(|s| !s.is_empty()) {
        system.push(json!({"type":"text","text":extra}));
    }
    crate::cache::mark_system(&mut system);
    let mut body = json!({
        "model": bare,
        "max_tokens": asked.max(cfg.min_max_tokens),
        "stream": true,
        "messages": history,
        "system": system,
    });
    if let Some(t) = cfg.thinking {
        body["thinking"] = t;
    }
    if let Some(o) = cfg.output_config {
        body["output_config"] = o;
    }
    let mut tools = crate::deferral::offer(spec, history);
    crate::cache::mark_list(&mut tools);
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    (body, long_window)
}


/// Why a round did not produce a `Round`.
enum RoundErr {
    Aborted(String),
    Failed(Failure),
}

/// `MAX_ITERATIONS`: the tool rounds one turn may take.
fn max_iterations() -> usize {
    std::env::var("TOPICS_MAX_TOOL_ROUNDS").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(300)
}

/// One request and its stream. Everything the stream says goes out through `emit`.
async fn stream_round(
    client: &reqwest::Client,
    spec: &Value,
    history: &[Value],
    token: &str,
    mut abort: watch::Receiver<Option<String>>,
    emit: Emit<'_>,
) -> Result<Round, RoundErr> {
    let aborted = |a: &watch::Receiver<Option<String>>| RoundErr::Aborted(a.borrow().clone().unwrap_or_default());
    let home = auth::home();
    let base = auth::base_url(&home);
    let url = format!("{base}/v1/messages");
    let (body, long_window) = build_body(spec, history);
    let mut req = client
        .post(&url)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
        .header("anthropic-version", API_VERSION)
        .header("anthropic-beta", if long_window { format!("{BETA_OAUTH},{BETA_1M}") } else { BETA_OAUTH.to_string() })
        .header("user-agent", auth::user_agent(&home))
        .body(body.to_string());
    if let Some(v) = auth::cwd_header(spec["workspace"].as_str().unwrap_or(""), &base) {
        req = req.header("x-topics-cwd", v);
    }
    emit(json!({"e":"req","at":now_ms()}));
    let mut round = Round::default();
    let started = std::time::Instant::now();
    let send = tokio::time::timeout(retry::HEADERS_TIMEOUT, req.send());
    tokio::pin!(send);
    let res = tokio::select! {
        r = &mut send => r,
        _ = abort.changed() => return Err(aborted(&abort)),
    };
    let res = match res {
        Err(_) => {
            return Err(RoundErr::Failed(Failure::Transport {
                emitted: false,
                headers_timeout: true,
                message: format!("API did not answer at {url}: no response headers within {}s", started.elapsed().as_secs()),
            }))
        }
        Ok(Err(e)) => {
            return Err(RoundErr::Failed(Failure::Transport { emitted: false, headers_timeout: false, message: format!("API unreachable at {url}: {e}") }))
        }
        Ok(Ok(r)) => r,
    };
    if !res.status().is_success() {
        let status = res.status().as_u16();
        let retry_after = retry::parse_retry_after(res.headers().get("retry-after").and_then(|v| v.to_str().ok()));
        let detail = res.text().await.unwrap_or_default();
        let shown: String = detail.chars().take(300).collect();
        return Err(RoundErr::Failed(Failure::Http { status, retry_after_ms: retry_after, body: detail, message: format!("API {status}: {shown}") }));
    }
    let mut frames = Frames::default();
    let mut stream = res.bytes_stream();
    loop {
        tokio::select! {
            _ = abort.changed() => return Err(aborted(&abort)),
            chunk = stream.next() => {
                let Some(chunk) = chunk else { break };
                let chunk = match chunk {
                    Ok(c) => c,
                    Err(e) => return Err(RoundErr::Failed(Failure::Transport { emitted: round.emitted, headers_timeout: false, message: format!("stream dropped: {e}") })),
                };
                for ev in frames.push(&chunk) {
                    for step in round.fold(&ev) {
                        match step {
                            Step::Text(d) => emit(json!({"e":"text","d":d})),
                            Step::Thinking(d) => emit(json!({"e":"think","d":d})),
                            Step::ThinkingStart => emit(json!({"e":"think_start"})),
                            Step::ThinkingEnd => emit(json!({"e":"think_end"})),
                            Step::ToolStart { id, name } => emit(json!({"e":"tool_start","id":id,"name":name,"args":{}})),
                            Step::ToolActivity(id) => emit(json!({"e":"tool_activity","id":id})),
                            Step::ToolArgs { id, input } => emit(json!({"e":"tool_args","id":id,"args":input})),
                            Step::Error { error_type, message } => {
                                return Err(RoundErr::Failed(Failure::Stream { error_type, emitted: round.emitted, message }));
                            }
                        }
                    }
                }
            }
        }
    }
    let owed = round.pending_text();
    if !owed.is_empty() {
        emit(json!({"e":"text","d":owed}));
    }
    Ok(round)
}

/// The directory a `bash` call runs in: its `cwd` under the workspace, else the workspace.
/// `detectUserInputRequest`'s names: the server builds the form's schema from the raw input.
fn asks_the_person(spec: &Value, name: &str, input: &Value) -> bool {
    if spec["policy"].is_object() {
        return false;
    }
    name == "AskUserQuestion"
        || name == "ask_user_question"
        || name.ends_with("__ask_user_question")
        || (crate::mcp::is_mcp(name) && input.get("requestedSchema").is_some())
}

fn bash_cwd(input: &Value, workspace: &Path) -> std::path::PathBuf {
    match input["cwd"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => tools::absolute_in(workspace, c),
        None => tools::absolute_in(workspace, "."),
    }
}

/// The controls of a turn: a Stop and steered messages, folded as they arrive.
struct Ctl {
    rx: mpsc::UnboundedReceiver<Control>,
    abort_tx: watch::Sender<Option<String>>,
    abort_cause: Option<String>,
    /// Steered messages waiting for a round boundary.
    steer: Vec<Value>,
    /// Where freeze and thaw lines go while a command runs.
    cmd_tx: Option<mpsc::UnboundedSender<crate::bash::CmdControl>>,
}

impl Ctl {
    fn apply(&mut self, c: Control) {
        match c {
            Control::Abort(cause) => {
                self.abort_cause.get_or_insert(cause.clone());
                let _ = self.abort_tx.send(Some(cause));
            }
            Control::Steer(item) => self.steer.push(item),
            Control::Freeze(pid) => {
                if let Some(tx) = &self.cmd_tx {
                    let _ = tx.send(crate::bash::CmdControl::Freeze(pid));
                }
            }
            Control::Thaw(pid, ms) => {
                if let Some(tx) = &self.cmd_tx {
                    let _ = tx.send(crate::bash::CmdControl::Thaw(pid, ms));
                }
            }
        }
    }

    /// Takes what is already queued, without waiting.
    fn drain(&mut self) {
        while let Ok(c) = self.rx.try_recv() {
            self.apply(c);
        }
    }

    fn aborted(&mut self) -> Option<String> {
        self.drain();
        self.abort_cause.clone()
    }

    /// Runs `fut` while still listening to the pipe.
    async fn pumped<T>(&mut self, fut: impl Future<Output = T>) -> T {
        tokio::pin!(fut);
        loop {
            tokio::select! {
                out = &mut fut => return out,
                Some(c) = self.rx.recv() => self.apply(c),
            }
        }
    }
}

/// A wait a Stop can end: true when it ran to the end.
async fn sleep_unless_aborted(ms: u64, mut abort: watch::Receiver<Option<String>>) -> bool {
    if abort.borrow().is_some() {
        return false;
    }
    tokio::select! {
        _ = tokio::time::sleep(std::time::Duration::from_millis(ms)) => true,
        _ = abort.changed() => false,
    }
}

fn jitter() -> f64 {
    0.75 + (now_ms() % 1000) as f64 / 1000.0 * 0.25
}

/// One round, tried again when the failure is the API's and not ours (`retryRound`).
async fn round_with_retry(
    client: &reqwest::Client,
    spec: &Value,
    history: &[Value],
    token: &mut String,
    ctl: &mut Ctl,
    emit: Emit<'_>,
) -> Result<Round, RoundErr> {
    let started = std::time::Instant::now();
    let mut attempts = Attempts::new();
    loop {
        let work = stream_round(client, spec, history, token, ctl.abort_tx.subscribe(), &mut *emit);
        let failure = match ctl.pumped(work).await {
            Ok(round) => return Ok(round),
            Err(RoundErr::Aborted(c)) => return Err(RoundErr::Aborted(c)),
            Err(RoundErr::Failed(f)) => f,
        };
        if let Some(cause) = ctl.aborted() {
            return Err(RoundErr::Aborted(cause));
        }
        let max = retry::MAX_ATTEMPTS;
        match attempts.on_failure(&failure, started.elapsed().as_millis() as u64, jitter()) {
            Action::Fail { message } => return Err(RoundErr::Failed(with_message(failure, message))),
            Action::Reauth { attempt, reason } => {
                // A different token on disk is the renewal (the CLI rotated it); else renew this one.
                match ctl.pumped(auth::recover_after_401(client, token)).await {
                    Some(fresh) => {
                        *token = fresh;
                        log(&format!("{reason}: token renewed, retrying at once (attempt {}/{max})", attempt + 1));
                        emit(json!({"e":"retry","info":{"attempt":attempt,"maxAttempts":max,"delayMs":0,"reason":reason}}));
                    }
                    None => {
                        let m = format!("{}. The token could not be renewed either: run `claude` → /login once, then retry.", failure.message());
                        return Err(RoundErr::Failed(with_message(failure, m)));
                    }
                }
            }
            Action::Wait { attempt, delay_ms, reason } => {
                emit(json!({"e":"retry","info":{"attempt":attempt,"maxAttempts":max,"delayMs":delay_ms,"reason":reason}}));
                if !ctl.pumped(sleep_unless_aborted(delay_ms, ctl.abort_tx.subscribe())).await {
                    return Err(RoundErr::Aborted(ctl.aborted().unwrap_or_default()));
                }
            }
        }
    }
}

fn with_message(f: Failure, message: String) -> Failure {
    match f {
        Failure::Http { status, retry_after_ms, body, .. } => Failure::Http { status, retry_after_ms, body, message },
        Failure::Stream { error_type, emitted, .. } => Failure::Stream { error_type, emitted, message },
        Failure::Transport { emitted, headers_timeout, .. } => Failure::Transport { emitted, headers_timeout, message },
    }
}

fn append_reminder(history: &mut [Value], text: &str) {
    let Some(last) = history.last_mut().filter(|m| m["role"] == "user") else { return };
    let block = json!({"type":"text","text":text});
    last["content"] = match last["content"].take() {
        Value::String(s) => json!([{"type":"text","text":s}, block]),
        Value::Array(mut a) => {
            a.push(block);
            Value::Array(a)
        }
        other => other,
    };
}

#[derive(Default)]
struct Total(crate::sse::Usage);

impl Total {
    fn add(&mut self, u: &crate::sse::Usage) {
        self.0.input += u.input;
        self.0.output += u.output;
        self.0.cache_read += u.cache_read;
        self.0.cache_write += u.cache_write;
        self.0.cache_write_1h += u.cache_write_1h;
    }

    fn provider_usage(&self) -> Value {
        let u = &self.0;
        json!({"inputTokens":u.input+u.cache_read+u.cache_write,"outputTokens":u.output,"cacheRead":u.cache_read,"cacheCreation":u.cache_write,"cacheCreation1h":u.cache_write_1h})
    }
}

/// How a turn left the loop.
enum Ending {
    Done { text: String, end: Value },
    Aborted { text: String, cause: String },
    Failed(String),
}

/// `roundEnd`: how a round that asked for no tools ended.
fn round_end(round: &Round, tool_uses: usize) -> Result<Value, String> {
    let reason = round.stop_reason.as_deref();
    if reason == Some("max_tokens") {
        return Ok(json!({"end":"max_tokens"}));
    }
    if reason == Some("refusal") {
        let d = &round.stop_details;
        let explanation = d.as_ref().and_then(|d| d["explanation"].as_str()).map(str::trim).filter(|s| !s.is_empty());
        let category = d.as_ref().and_then(|d| d["category"].as_str()).map(str::trim).filter(|s| !s.is_empty());
        let detail = match (explanation, category) {
            (Some(e), _) => e.to_string(),
            (None, Some(c)) => format!("rifiuto dell'API ({c}), senza spiegazione"),
            (None, None) => "rifiuto dell'API, senza spiegazione".to_string(),
        };
        return Ok(json!({"end":"refusal","cause":"refusal","detail":detail}));
    }
    if tool_uses > 0 {
        return Err(format!(
            "il giro portava {tool_uses} chiamata/e a strumenti ma si e' chiuso con stop_reason={}: lo stream si e' interrotto mentre il modello scriveva la chiamata, il turno non e' finito da solo",
            reason.unwrap_or("null")
        ));
    }
    if round.blocks().is_empty() && reason != Some("end_turn") {
        return Err(format!("il giro si e' chiuso con stop_reason={} senza produrre nemmeno un blocco", reason.unwrap_or("null")));
    }
    Ok(json!({"end":"end_turn"}))
}

fn log(msg: &str) {
    eprintln!("[turn-host {}] [native] {msg}", std::process::id());
}

/// The window bookkeeping of one turn: the calibration it hands back and the recoveries it spent.
struct Window {
    tokens: f64,
    cal: Calibration,
    /// Recompactions spent on "prompt is too long" (`RecoveryState`).
    recoveries: u32,
    images_stripped: bool,
}

impl Window {
    /// `compactIfNeeded`: journaled and logged as the server's loop (`agent-loop.ts`) does.
    fn before_round(&mut self, history: &mut Vec<Value>, overhead: usize, cap: Option<f64>, session: &str, emit: Emit<'_>) {
        if let Some((pre, post, capped)) = compaction::compact_if_needed(history, self.tokens, overhead, self.cal, cap) {
            let cap_note = match cap.filter(|_| capped) {
                Some(c) => format!(" cap={c}"),
                None => String::new(),
            };
            log(&format!(
                "contesto compattato: at={} session_key={session} pre_tokens={pre} post_tokens={post}{cap_note} (~{pre} → ~{post} token stimati)",
                compaction::iso_now(now_ms())
            ));
            emit(json!({"e":"compaction","m":{"trigger":"auto","preTokens":pre,"postTokens":post}}));
        }
    }

    /// A failed round that a lighter history can save: true = redo it.
    fn recover(&mut self, f: &Failure, history: &mut Vec<Value>, overhead: usize, sent: usize, session: &str, emit: Emit<'_>) -> Result<(), String> {
        match compaction::recover_from_full_context(f.message(), history, self.tokens, overhead, sent, &mut self.cal, &mut self.recoveries) {
            Recovery::Compacted { before, after, attempt, tokens, max } => {
                log(&format!(
                    "prompt troppo lungo ({tokens} > {max}): at={} session_key={session} pre_tokens={before} post_tokens={after}, ricalibrato a {:.2} char/token, compattato ~{before} → ~{after}, rifaccio il giro",
                    compaction::iso_now(now_ms()),
                    self.cal.chars_per_token
                ));
                emit(json!({"e":"compaction","m":{"trigger":"auto","preTokens":before,"postTokens":after}}));
                emit(json!({"e":"retry","info":{"attempt":attempt,"maxAttempts":compaction::MAX_COMPACT_RECOVERY_ATTEMPTS,"delayMs":0,"reason":"contesto pieno: compatto e riprovo"}}));
                Ok(())
            }
            Recovery::Exhausted(msg) => Err(msg),
            Recovery::NotFull => {
                // `recoverFromImageFailure`: this host never holds an image, so the
                // strip is empty, but the one retry it buys is kept for parity.
                let status = match f {
                    Failure::Http { status, .. } => *status,
                    _ => 0,
                };
                if self.images_stripped || !compaction::image_failure(status, f.message()) {
                    return Err(f.message().to_string());
                }
                self.images_stripped = true;
                // With nothing to strip (only an image the person attached) the conversation stays whole.
                crate::images::strip_all(history);
                log(&format!("immagine rifiutata dall'API ({status}): tolte tutte le immagini dalla storia, rifaccio il giro"));
                emit(json!({"e":"retry","info":{"attempt":1,"maxAttempts":1,"delayMs":0,"reason":"immagine rifiutata dall'API: tolgo le immagini e riprovo"}}));
                Ok(())
            }
        }
    }
}

/// The loop: rounds until the model asks for no more tools.
async fn agent_loop(
    client: &reqwest::Client,
    spec: &mut Value,
    token: String,
    ctl: &mut Ctl,
    emit: Emit<'_>,
) -> Ending {
    let mut token = token;
    let mut history: Vec<Value> = spec["history"].as_array().cloned().unwrap_or_default();
    let reminder = spec["reminder"].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(r) = &reminder {
        append_reminder(&mut history, r);
    }
    let workspace = std::path::PathBuf::from(spec["workspace"].as_str().unwrap_or("/"));
    let home = auth::home();
    // A `session-start` hook speaks once, on the first turn of a session.
    if hooks::declares(&hooks::Event::SessionStart) && !history.iter().any(|m| m["role"] == "assistant") {
        let start = ctl.pumped(hooks::run(hooks::Event::SessionStart, spec["sessionKey"].as_str().unwrap_or(""), &workspace.to_string_lossy(), None)).await;
        if let Some(c) = start.additional_context {
            append_reminder(&mut history, &c);
        }
    }
    let autonomy = spec["autonomy"].as_str().unwrap_or("auto-apply").to_string();
    let session = spec["sessionKey"].as_str().unwrap_or("unknown").to_string();
    let limit = max_iterations();
    // Paths this turn created itself: a later `rm` of them is cleaning its own work.
    let mut created: std::collections::HashSet<std::path::PathBuf> = std::collections::HashSet::new();
    let gate = crate::guards::ServerScope::from_spec(spec);
    let mut total = Total::default();
    let mut final_text = String::new();
    let cap = spec["compactAtTokens"].as_f64();
    let mut delegation = crate::delegation::Tracker::from_spec(spec);
    let mut window = Window {
        tokens: compaction::window_for(spec["model"].as_str().unwrap_or("")),
        cal: Calibration::from_spec(&spec["calibration"]),
        recoveries: 0,
        images_stripped: false,
    };

    let ending = 'turn: {
        let mut i = 0;
        while i < limit {
            if let Some(cause) = ctl.aborted() {
                break 'turn Ending::Aborted { text: final_text, cause };
            }
            // Per round, as `overheadCharsFor`: a refreshed MCP list, a schema the
            // history loaded, and the tool mark the previous round left, count
            // from the round after; a deferred schema never does.
            let overhead = compaction::overhead_chars(IDENTITY, spec["system"].as_str(), &crate::deferral::offer(spec, &history));
            // Compacted BEFORE asking; the agent's ceiling only when the turn starts.
            crate::images::enforce_budget(&mut history);
            window.before_round(&mut history, overhead, if i == 0 { cap } else { None }, &session, &mut *emit);
            let sent = compaction::estimate_chars(&history, overhead);
            // After the estimate, as `buildRoundRequest` runs after it.
            crate::cache::mark_tools(spec, &history);
            crate::cache::mark_history(&mut history);
            let round = match round_with_retry(client, spec, &history, &mut token, ctl, emit).await {
                Ok(r) => r,
                Err(RoundErr::Aborted(cause)) => break 'turn Ending::Aborted { text: final_text, cause },
                Err(RoundErr::Failed(f)) => {
                    if ctl.aborted().is_some() {
                        break 'turn Ending::Failed(f.message().to_string());
                    }
                    match window.recover(&f, &mut history, overhead, sent, &session, &mut *emit) {
                        Ok(()) => continue, // the same round, with a lighter history
                        Err(msg) => break 'turn Ending::Failed(msg),
                    }
                }
            };
            total.add(&round.usage);
            let u = round.usage;
            compaction::calibrate_from(&mut window.cal, sent, u.input + u.cache_read + u.cache_write);
            emit(json!({"e":"api_ok","at":now_ms()}));
            emit(json!({"e":"usage","u":{"input":u.input,"output":u.output,"cacheRead":u.cache_read,"cacheWrite":u.cache_write,"cacheWrite1h":u.cache_write_1h}}));
            history.push(json!({"role":"assistant","content":round.for_api()}));
            let prose = round.text();
            if !prose.trim().is_empty() {
                final_text = prose.clone();
            }
            let tool_uses = round.tool_uses();
            if round.stop_reason.as_deref() != Some("tool_use") || tool_uses.is_empty() {
                final_text = prose;
                break 'turn match round_end(&round, tool_uses.len()) {
                    Ok(end) => Ending::Done { text: final_text, end },
                    Err(detail) => Ending::Failed(detail),
                };
            }
            if round.stop_reason.as_deref() == Some("max_tokens") {
                break 'turn Ending::Failed("the Rust turn host does not resume a round cut by max_tokens yet".into());
            }

            // The round's own names, for the delegation counter once every call has run.
            let names: Vec<String> = tool_uses.iter().map(|t| t["name"].as_str().unwrap_or("").to_string()).collect();
            let mut results: Vec<Value> = Vec::new();
            for t in tool_uses {
                let (id, name) = (t["id"].as_str().unwrap_or(""), t["name"].as_str().unwrap_or(""));
                emit(json!({"e":"tool_exec","id":id}));
                // A tool that asks the person needs its form on screen before the call blocks; a sub-agent's chat is never watched.
                if asks_the_person(spec, name, &t["input"]) {
                    emit(json!({"e":"ask","id":id,"name":name,"input":t["input"]}));
                }
                // The verdict comes first: a hook speaks after the permission, never instead of it.
                // `tool_search` loads schemas and runs nothing: the profile already filtered what it searches.
                let search = name == crate::deferral::TOOL_SEARCH_NAME;
                let mut denied: Option<String> = (!search && !crate::mcp::tool_allowed(spec, name)).then(|| format!("tool not available to this sub-agent: {name}")).or_else(|| tools::denied_by_autonomy(name, &autonomy).map(str::to_string));
                if denied.is_none() && name == "bash" {
                    denied = ctl.pumped(gate.bash(&t["input"], &autonomy, bash_cwd(&t["input"], Path::new(&workspace)), &created)).await.unwrap_or_else(|e| Some(e.to_string()));
                }
                let hooked = denied.is_none() && !hooks::is_route_hooked(name);
                let pre = if hooked {
                    ctl.pumped(hooks::run(hooks::Event::PreTool, &session, &workspace.to_string_lossy(), Some((name, &t["input"])))).await
                } else {
                    hooks::Outcome::default()
                };
                let input = pre.updated_input.clone().unwrap_or_else(|| t["input"].clone());
                let mut out = match (&denied, &pre.veto) {
                    (Some(reason), _) => tools::ToolOut::new(reason.clone(), true),
                    (None, Some(reason)) => tools::ToolOut::new(reason.clone(), true),
                    // The model's own input, as the server's loop passes it: a hook's rewrite reaches only the machine tools.
                    (None, None) if search => crate::deferral::search(spec, &t["input"]),
                    (None, None) if name == "bash" => {
                        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
                        ctl.cmd_tx = Some(cmd_tx);
                        let work = crate::bash::run(&input, Path::new(&workspace), &home, &session, ctl.abort_tx.subscribe(), cmd_rx, &mut *emit);
                        let out = ctl.pumped(work).await;
                        ctl.cmd_tx = None;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) if crate::mcp::is_mcp(name) => {
                        let work = crate::mcp::call(spec, name, &input, ctl.abort_tx.subscribe());
                        let out = ctl.pumped(work).await;
                        if let Some(specs) = out.specs {
                            spec["mcpTools"] = specs;
                        }
                        tools::ToolOut { images: out.images, ..tools::ToolOut::new(out.content, out.is_error) }
                    }
                    (None, None) if crate::mcp::is_topics_tool(spec, name) => {
                        let work = crate::mcp::call_topics(spec, name, &input, ctl.abort_tx.subscribe());
                        let out = ctl.pumped(work).await;
                        tools::ToolOut { images: out.images, ..tools::ToolOut::new(out.content, out.is_error) }
                    }
                    (None, None) if name == "skill" => {
                        let out = ctl.pumped(crate::mcp::load_skill(spec, &input, ctl.abort_tx.subscribe())).await;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) if name == "grep" => {
                        let work = crate::search::grep(&input, Path::new(&workspace), &home, ctl.abort_tx.subscribe());
                        let out = ctl.pumped(work).await;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) if name == "glob" => {
                        // The walk is blocking file-system work: off the reactor, so the other turns keep streaming.
                        let (input, ws, home, abort) = (input.clone(), workspace.clone(), home.clone(), ctl.abort_tx.subscribe());
                        let walk = tokio::task::spawn_blocking(move || crate::search::glob(&input, Path::new(&ws), &home, &abort));
                        match ctl.pumped(walk).await {
                            Ok(out) => tools::ToolOut::new(out.content, out.is_error),
                            Err(e) => tools::ToolOut::new(e.to_string(), true),
                        }
                    }
                    (None, None) if name == "web_fetch" => {
                        let work = crate::web::fetch(&input, ctl.abort_tx.subscribe());
                        let out = ctl.pumped(work).await;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) => tools::execute(name, &input, Path::new(&workspace), &home, gate.write_roots_file.as_deref()),
                };
                // A `post-tool` hook can add a note to the result the model reads.
                if hooked && pre.veto.is_none() {
                    let post = ctl.pumped(hooks::run(hooks::Event::PostTool, &session, &workspace.to_string_lossy(), Some((name, &t["input"])))).await;
                    if let Some(c) = post.additional_context {
                        out.content = format!("{}\n\n{c}", out.content);
                    }
                }
                if !out.is_error {
                    crate::guards::record_created(&mut created, name, &t["input"], Path::new(&workspace), &bash_cwd(&t["input"], Path::new(&workspace)));
                }
                emit(if out.is_error {
                    json!({"e":"tool_result","id":id,"r":out.content,"err":true})
                } else {
                    json!({"e":"tool_result","id":id,"r":out.content})
                });
                let content = if !out.references.is_empty() {
                    crate::deferral::reference_blocks(&out.references)
                } else if out.images.is_empty() {
                    Value::String(tools::clip_result(&out.content))
                } else {
                    crate::images::tool_result_content(&out.content, &out.images).await
                };
                let mut block = json!({"type":"tool_result","tool_use_id":id,"content":content});
                if out.is_error {
                    block["is_error"] = json!(true);
                }
                results.push(block);
                // The turn can be dead by now; what already ran is a fact a Stop does not undo.
                if let Some(cause) = ctl.aborted() {
                    history.push(json!({"role":"user","content":results}));
                    break 'turn Ending::Aborted { text: final_text, cause };
                }
            }

            // What the person wrote meanwhile goes in now, after the results the API wants first.
            ctl.drain();
            let mut content = results;
            if i + 1 < limit && !ctl.steer.is_empty() {
                let taken: Vec<Value> = std::mem::take(&mut ctl.steer);
                emit(json!({"e":"steered","items":taken}));
                content.extend(taken.iter().map(|m| json!({"type":"text","text":m["text"]})));
            }
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            if let Some(nudge) = delegation.as_mut().and_then(|d| d.observe(&names, u.input + u.cache_read + u.cache_write)) {
                content.push(json!({"type":"text","text":nudge}));
            }
            if let Some(r) = &reminder {
                content.push(json!({"type":"text","text":r}));
            }
            history.push(json!({"role":"user","content":content}));
            i += 1;
        }
        Ending::Failed(format!(
            "il turno ha esaurito i {limit} giri di tool a disposizione (non è un guasto: il lavoro resta nella sessione e il server lo riprende da solo, una volta; se anche la ripresa esaurisce i giri si ferma e lo scrive qui). Se questo compito ne serve di più, alza TOPICS_MAX_TOOL_ROUNDS"
        ))
    };
    spec["history"] = Value::Array(history);
    if let Some(d) = &delegation {
        spec["delegation"] = d.state();
    }
    // Handed back only to a caller that keeps one, as the server's loop (`agent-loop.ts`) does: it spans turns.
    if spec.get("calibration").is_some_and(Value::is_object) {
        spec["calibration"] = window.cal.to_json();
    }
    if let Ending::Done { .. } = &ending {
        // The usage of the whole turn rides on `done`.
        spec["__usage"] = total.provider_usage();
    }
    ending
}

/// Runs the turn to its `end` line. Every line goes through `emit`.
pub async fn run(
    client: &reqwest::Client,
    mut spec: Value,
    controls: mpsc::UnboundedReceiver<Control>,
    emit: Emit<'_>,
) {
    let model = spec.get("model").cloned().unwrap_or(Value::Null);
    emit(json!({"e":"start","v":1,"pid":std::process::id(),"at":now_ms(),"model":model}));

    let (abort_tx, _) = watch::channel::<Option<String>>(None);
    let mut ctl = Ctl { rx: controls, abort_tx, abort_cause: None, steer: Vec::new(), cmd_tx: None };

    let token = match ctl.pumped(auth::access_token(client)).await {
        Ok(Some(t)) => Some(t),
        Ok(None) => {
            emit(json!({"e":"error","msg":NO_CREDENTIAL}));
            None
        }
        // A renewal that fails is a dead refresh token, not a transient one: say what to do.
        Err(detail) => {
            emit(json!({"e":"error","msg":format!("sessione Claude scaduta: {detail}. Fai `claude` → /login, poi riprova")}));
            None
        }
    };

    if let Some(token) = token {
        match agent_loop(client, &mut spec, token, &mut ctl, emit).await {
            Ending::Done { text, end } => {
                let usage = spec["__usage"].take();
                emit(json!({"e":"done","m":{"result":text,"turnEnd":end,"usage":usage}}));
            }
            Ending::Aborted { text, cause } => {
                emit(json!({"e":"aborted","m":{"result":text,"turnEnd":{"end":"cancelled","cause":cause}}}));
            }
            // A cut or empty round is a failure with a cause the server reads; the others carry the message alone.
            Ending::Failed(msg) => emit(json!({"e":"error","msg":msg})),
        }
    }
    // A steer or abort that arrived while the last events were written.
    ctl.drain();

    let history = spec.get("history").cloned().unwrap_or_else(|| json!([]));
    // What the last request offered: the next turn starts warm with it.
    let tools = Value::Array(crate::mcp::offered_tools(&spec));
    // The keep-alive's prefix (`TurnWarmPrefix`): without the system prompt its
    // ping would not match this turn's cached prefix and would write it again.
    let mut warm = json!({"model":model,"effort":spec.get("effort").cloned().unwrap_or(Value::Null)});
    for key in ["maxTokens", "system"] {
        if let Some(v) = spec.get(key) {
            warm[key] = v.clone();
        }
    }
    warm["tools"] = tools;
    let mut end = json!({"e":"end","history":history,"warm":warm});
    if let Some(cal) = spec.get("calibration").filter(|c| c.is_object()) {
        end["calibration"] = cal.clone();
    }
    // The counter spans turns: handed back whenever the spec carried one, a turn with no credential included.
    if let Some(d) = crate::delegation::Tracker::from_spec(&spec) {
        end["delegation"] = d.state();
    }
    if !ctl.steer.is_empty() {
        end["steerLeft"] = Value::Array(std::mem::take(&mut ctl.steer));
    }
    if ctl.abort_cause.as_deref() == Some("user") {
        end["stoppedByPerson"] = json!(true);
    }
    emit(end);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_matches_the_bun_builder_for_a_5_family_model() {
        let spec = json!({"model":"claude-sonnet-5-5[1m]","effort":"high","system":"S","history":[{"role":"user","content":"hi"}]});
        let (body, long) = build_body(&spec, spec["history"].as_array().unwrap());
        assert!(long);
        assert_eq!(body["model"], "claude-sonnet-5-5");
        assert_eq!(body["max_tokens"], 64_000);
        assert_eq!(body["thinking"]["type"], "adaptive");
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["system"][1]["text"], "S");
        assert_eq!(body["messages"][0]["content"], "hi");
        assert_eq!(body["system"][1]["cache_control"], crate::cache::mark());
        // The key order of `buildRoundRequest`.
        let keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, ["model", "max_tokens", "stream", "messages", "system", "thinking", "output_config"]);
    }

    #[test]
    fn legacy_budget_lifts_a_small_cap() {
        let (body, _) = build_body(&json!({"model":"claude-haiku-4-5","effort":"medium","maxTokens":2000}), &[]);
        assert_eq!(body["max_tokens"], 8_096);
    }
}
