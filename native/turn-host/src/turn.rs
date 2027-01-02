//! One turn: request, stream, tool rounds, retry, journal (port of
//! `runAgentTurn` in `agent-loop.ts`). The loop over the rounds is here, with
//! the resume of a round cut by the output cap or a dropped connection, the verdict on how a round
//! ended, steer at a round boundary and the order of permission, hook and tool.
//!
//! Its pieces: one round with its retries (`round.rs`, `sse.rs`, `retry.rs`,
//! `partial_args.rs`), the credential, the plan's windows and the switch to the
//! next account (`auth.rs`, `keychain.rs`, `usage.rs`, `engine.rs`), compaction
//! (`compaction.rs`), images (`images.rs`), the prompt-cache marks (`cache.rs`),
//! the schemas deferred behind `tool_search` (`deferral.rs`), the delegation
//! counter (`delegation.rs`), the lifecycle hooks (`hooks.rs`), the guards
//! (`guards.rs`) and the tools: files (`tools.rs`), `bash` (`bash.rs`, with the line of heavy commands in `heavy.rs`), `grep`
//! and `glob` (`search.rs`), `web_fetch` (`web.rs`), and through the server the
//! MCP and Topics tools and `skill` (`mcp.rs`).

use crate::auth;
use crate::compaction::{self, Calibration, Recovery};
use crate::user_words::{self, PersonWord, DROPPED_RESUME_PROMPT, MAX_TOKENS_RESUME_PROMPT};
use crate::retry::Failure;
use crate::round::{model_max_output_tokens, round_with_retry, wait_after_drop, RoundErr, DEFAULT_MAX_TOKENS};
use crate::sse::Round;
use crate::hooks;
use crate::tools;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
use std::future::Future;
use std::path::Path;
use tokio::sync::{mpsc, watch};

pub const IDENTITY: &str = "You are Claude Code, Anthropic's official CLI for Claude.";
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
    Thaw(u64, u64, String),
}

/// The journal sink of one turn: gets each event whole.
pub type Emit<'a> = &'a mut (dyn FnMut(Value) + Send);

/// `MAX_ITERATIONS`: the tool rounds one turn may take.
fn max_iterations() -> usize {
    std::env::var("TOPICS_MAX_TOOL_ROUNDS").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(300)
}

/// `MAX_TOKENS_RETRIES`: resumes after a round cut by the output cap, per turn.
const MAX_TOKENS_RETRIES: u32 = 3;
/// The result of a call the cap cut while the model was writing it.
const CUT_CALL: &str = "Tool call discarded: the output token limit cut it off; asking again.";
const DROPPED_CALL: &str = "Tool call discarded: the connection dropped before it was complete; asking again.";

/// Closes a round cut short. Its calls never ran and never will: closed on screen with
/// `note`, or they would look done. Its prose was already streamed: it stays, and the model
/// goes on from it after `resume` instead of writing it twice. Reasoning is left out: one
/// cut in half has no signature, and the API refuses it. Returns the prose kept.
fn keep_the_prose(round: &Round, note: &str, resume: &str, history: &mut Vec<Value>, emit: Emit<'_>) -> String {
    for t in round.tool_uses() {
        emit(json!({"e":"tool_result","id":t["id"],"r":note,"err":true}));
    }
    let kept: Vec<Value> = round.for_api().into_iter().filter(|b| b["text"].as_str().is_some_and(|t| !crate::js_text::is_blank_for_api(t))).collect();
    let prose = kept.iter().filter_map(|b| b["text"].as_str()).collect();
    if !kept.is_empty() {
        history.push(json!({"role":"assistant","content":kept}));
        history.push(json!({"role":"user","content":resume}));
    }
    prose
}

/// The directory a `bash` call runs in: its `cwd` under the workspace, else the workspace.
fn bash_cwd(input: &Value, workspace: &Path) -> std::path::PathBuf {
    match input["cwd"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => tools::absolute_in(workspace, c),
        None => tools::absolute_in(workspace, "."),
    }
}

/// The controls of a turn: a Stop and steered messages, folded as they arrive.
pub struct Ctl {
    rx: mpsc::UnboundedReceiver<Control>,
    pub abort_tx: watch::Sender<Option<String>>,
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
            Control::Thaw(pid, ms, why) => {
                if let Some(tx) = &self.cmd_tx {
                    let _ = tx.send(crate::bash::CmdControl::Thaw(pid, ms, why));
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

    pub fn aborted(&mut self) -> Option<String> {
        self.drain();
        self.abort_cause.clone()
    }

    /// The controls of a turn nobody stops or steers.
    #[cfg(test)]
    pub fn idle() -> Ctl {
        Self::piped().1
    }

    /// The controls of a turn and the pipe that drives them.
    #[cfg(test)]
    pub fn piped() -> (mpsc::UnboundedSender<Control>, Ctl) {
        let (pipe, rx) = mpsc::unbounded_channel();
        let (abort_tx, _) = watch::channel::<Option<String>>(None);
        (pipe, Ctl { rx, abort_tx, abort_cause: None, steer: Vec::new(), cmd_tx: None })
    }

    /// Runs `fut` while still listening to the pipe.
    pub async fn pumped<T>(&mut self, fut: impl Future<Output = T>) -> T {
        tokio::pin!(fut);
        loop {
            tokio::select! {
                out = &mut fut => return out,
                Some(c) = self.rx.recv() => self.apply(c),
            }
        }
    }
}

/// `wroteByPerson` of `turn-steer.ts`: a channel's person, or no route (another chat or
/// channel), no agent, not the board's envelope.
fn wrote_by_person(meta: &Value) -> bool {
    if meta["replay"]["byPerson"] == true {
        return true;
    }
    meta["route"].is_null() && meta["dispatched"] != true && meta["replay"]["fromAgent"] != true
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
    /// `usage`: what the finished rounds cost, absent when the Stop cut a round short.
    Aborted { text: String, cause: String, usage: Option<Value> },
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

/// A line for the server's own log: it files there what starts with `[native] `
/// (`forwardHostLog`), and `scripts/token-audit.ts` reads rounds and compactions from it.
pub fn log(msg: &str) {
    eprintln!("[native] {msg}");
}

/// The window bookkeeping of one turn: the calibration it hands back and the recoveries it spent.
struct Window {
    tokens: f64,
    cal: Calibration,
    /// Recompactions spent on "prompt is too long" (`RecoveryState`).
    recoveries: u32,
    images_stripped: bool,
    /// What the person wrote in this chat, as the spec said plus what was steered in.
    person_words: Option<Vec<PersonWord>>,
}

impl Window {
    /// `compactIfNeeded`: journaled and logged as the server's loop (`agent-loop.ts`) does.
    /// True when it compacted.
    fn before_round(&mut self, history: &mut Vec<Value>, overhead: usize, cap: Option<f64>, session: &str, emit: Emit<'_>) -> bool {
        if let Some((pre, post, capped)) = compaction::compact_if_needed(history, self.tokens, overhead, self.cal, cap, self.person_words.as_deref()) {
            let cap_note = match cap.filter(|_| capped) {
                Some(c) => format!(" cap={c}"),
                None => String::new(),
            };
            log(&format!(
                "contesto compattato: at={} session_key={session} pre_tokens={pre} post_tokens={post}{cap_note} (~{pre} → ~{post} token stimati)",
                compaction::iso_now(now_ms())
            ));
            emit(json!({"e":"compaction","m":{"trigger":"auto","preTokens":pre,"postTokens":post}}));
            return true;
        }
        false
    }

    /// A failed round that a lighter history can save: true = redo it.
    fn recover(&mut self, f: &Failure, history: &mut Vec<Value>, overhead: usize, sent: usize, session: &str, emit: Emit<'_>) -> Result<(), String> {
        match compaction::recover_from_full_context(f.message(), history, self.tokens, overhead, sent, &mut self.cal, &mut self.recoveries, self.person_words.as_deref()) {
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
    // A `session-start` hook speaks once, on the first turn of a session. A call
    // sent once is no session: a judge or a title would run it at every call,
    // with the hook's words added to its prompt.
    if !crate::cache::one_shot(spec) && hooks::declares(&hooks::Event::SessionStart) && !history.iter().any(|m| m["role"] == "assistant") {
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
    let mut max_tokens = spec["maxTokens"].as_u64().unwrap_or(DEFAULT_MAX_TOKENS);
    let mut max_tokens_retries = 0;
    // Compacted since the last answer, for the round's line in the log.
    let mut compacted = false;
    // Connections dropped in a row halfway through an answer.
    let mut drops = 0;
    // Prose of rounds cut short and resumed: the turn's text is all of it, not the last piece.
    let mut resumed_text = String::new();
    let cap = spec["compactAtTokens"].as_f64();
    let mut delegation = crate::delegation::Tracker::from_spec(spec);
    let mut estimate = crate::estimate::Check::from_spec(spec);
    let mut window = Window {
        tokens: compaction::window_for(spec["model"].as_str().unwrap_or("")),
        cal: Calibration::from_spec(&spec["calibration"]),
        recoveries: 0,
        images_stripped: false,
        person_words: user_words::person_words(&spec["personWords"]),
    };

    let ending = 'turn: {
        let mut i = 0;
        while i < limit {
            if let Some(cause) = ctl.aborted() {
                break 'turn Ending::Aborted { text: final_text, cause, usage: Some(total.provider_usage()) };
            }
            // Per round, as `overheadCharsFor`: a refreshed MCP list, a schema the
            // history loaded, and the tool mark the previous round left, count
            // from the round after; a deferred schema never does.
            let overhead = compaction::overhead_chars(IDENTITY, spec["system"].as_str(), &crate::deferral::offer(spec, &history));
            // Compacted BEFORE asking; the agent's ceiling only when the turn starts.
            let oldest_image = crate::images::oldest_message(&history);
            crate::images::enforce_budget(&mut history);
            compacted |= window.before_round(&mut history, overhead, if i == 0 { cap } else { None }, &session, &mut *emit);
            let sent = compaction::estimate_chars(&history, overhead);
            // After the estimate, as `buildRoundRequest` runs after it.
            crate::cache::mark_tools(spec, &history);
            if !crate::cache::one_shot(spec) {
                crate::cache::mark_history(&mut history);
                crate::cache::mark_before(&mut history, oldest_image);
            }
            let round = match round_with_retry(client, spec, &history, max_tokens, &mut token, ctl, emit).await {
                Ok(r) => r,
                Err(RoundErr::Aborted(cause)) => break 'turn Ending::Aborted { text: final_text, cause, usage: None },
                Err(RoundErr::Failed(f)) => {
                    if let Some(cause) = ctl.aborted() {
                        break 'turn Ending::Aborted { text: final_text, cause, usage: None };
                    }
                    match window.recover(&f, &mut history, overhead, sent, &session, &mut *emit) {
                        Ok(()) => {
                            compacted |= compaction::prompt_too_long(f.message()).is_some();
                            continue; // the same round, with a lighter history
                        }
                        Err(msg) => break 'turn Ending::Failed(msg),
                    }
                }
            };
            crate::usage::round_answered(client, &token);
            total.add(&round.usage);
            let u = round.usage;
            compaction::calibrate_from(&mut window.cal, sent, u.input + u.cache_read + u.cache_write, &history);
            log(&format!(
                "round: at={} session_key={session} round={} input={} cache_read={} cache_write={} output={} compacted={}",
                compaction::iso_now(now_ms()),
                i + 1,
                u.input,
                u.cache_read,
                u.cache_write,
                u.output,
                if std::mem::take(&mut compacted) { "yes" } else { "no" }
            ));
            emit(json!({"e":"api_ok","at":now_ms()}));
            emit(json!({"e":"usage","u":{"input":u.input,"output":u.output,"cacheRead":u.cache_read,"cacheWrite":u.cache_write,"cacheWrite1h":u.cache_write_1h}}));
            if let Some(why) = &round.dropped {
                drops += 1;
                if drops >= crate::retry::MAX_DROPS {
                    break 'turn Ending::Failed(why.clone());
                }
                resumed_text.push_str(&keep_the_prose(&round, DROPPED_CALL, DROPPED_RESUME_PROMPT, &mut history, &mut *emit));
                if !resumed_text.is_empty() {
                    final_text.clone_from(&resumed_text);
                }
                if let Err(cause) = wait_after_drop(drops, ctl, &mut *emit).await {
                    break 'turn Ending::Aborted { text: final_text, cause, usage: Some(total.provider_usage()) };
                }
                continue; // the same round, from where it was cut
            }
            drops = 0;
            history.push(json!({"role":"assistant","content":round.for_api()}));
            let prose = round.text();
            if let Some(check) = estimate.as_mut() {
                check.heard(&prose);
            }
            if !prose.trim().is_empty() {
                final_text = prose.clone();
            }
            let tool_uses = round.tool_uses();
            if round.stop_reason.as_deref() == Some("max_tokens") && max_tokens_retries < MAX_TOKENS_RETRIES {
                // Cut inside a tool call: its arguments cannot run, and a call with no
                // result is refused by the API. The round is dropped and asked again
                // with a doubled cap, up to the model's ceiling.
                let raised = model_max_output_tokens(spec["model"].as_str().unwrap_or("")).min(max_tokens * 2);
                if !tool_uses.is_empty() && raised > max_tokens {
                    max_tokens_retries += 1;
                    history.pop();
                    resumed_text.push_str(&keep_the_prose(&round, CUT_CALL, MAX_TOKENS_RESUME_PROMPT, &mut history, &mut *emit));
                    max_tokens = raised;
                    continue; // the same round, with a higher cap
                }
                if tool_uses.is_empty() && !round.blocks().is_empty() {
                    max_tokens_retries += 1;
                    resumed_text.push_str(&prose);
                    history.push(json!({"role":"user","content":MAX_TOKENS_RESUME_PROMPT}));
                    i += 1;
                    continue;
                }
            }
            if round.stop_reason.as_deref() != Some("tool_use") || tool_uses.is_empty() {
                final_text = resumed_text + &prose;
                break 'turn match round_end(&round, tool_uses.len()) {
                    Ok(end) => Ending::Done { text: final_text, end },
                    Err(detail) => Ending::Failed(detail),
                };
            }

            // After a resume the reply spans several rounds: the prose said before a tool call belongs to it too.
            if !resumed_text.is_empty() {
                resumed_text.push_str(&prose);
            }

            // The round's own names, for the delegation counter once every call has run.
            let names: Vec<String> = tool_uses.iter().map(|t| t["name"].as_str().unwrap_or("").to_string()).collect();
            let mut results: Vec<Value> = Vec::new();
            for t in tool_uses {
                let (id, name) = (t["id"].as_str().unwrap_or(""), t["name"].as_str().unwrap_or(""));
                emit(json!({"e":"tool_exec","id":id}));
                // A tool that asks the person needs its form on screen before the call blocks; a sub-agent's chat is never watched.
                if crate::mcp::asks_the_person(spec, name, &t["input"]) {
                    emit(json!({"e":"ask","id":id,"name":name,"input":t["input"]}));
                }
                // The verdict comes first: a hook speaks after the permission, never instead of it.
                // `tool_search` loads schemas and runs nothing: the profile already filtered what it searches.
                let search = name == crate::deferral::TOOL_SEARCH_NAME;
                let mut denied: Option<String> = (!search && !crate::mcp::tool_allowed(spec, name)).then(|| format!("tool not available to this sub-agent: {name}")).or_else(|| tools::denied_by_autonomy(name, &autonomy).map(str::to_string));
                if denied.is_none() && name == "bash" {
                    denied = match ctl.pumped(gate.bash(&t["input"], &autonomy, bash_cwd(&t["input"], Path::new(&workspace)), &created)).await {
                        Ok(None) => None,
                        Ok(Some(refusal)) => ctl.pumped(crate::permit::settle(spec, &t["input"], refusal)).await,
                        Err(e) => Some(e.to_string()),
                    };
                }
                if denied.is_none() && matches!(name, "write_file" | "edit_file") {
                    denied = gate.file_write(&t["input"], Path::new(&workspace));
                }
                let hooked = denied.is_none() && !hooks::is_route_hooked(name);
                let pre = if hooked {
                    ctl.pumped(hooks::run(hooks::Event::PreTool, &session, &workspace.to_string_lossy(), Some((name, &t["input"])))).await
                } else {
                    hooks::Outcome::default()
                };
                let input = pre.updated_input.clone().unwrap_or_else(|| t["input"].clone());
                // Looked at before the call: only what is not there yet can become the turn's own.
                let absent = if denied.is_none() && pre.veto.is_none() {
                    crate::guards::absent_creations(name, &input, Path::new(&workspace), &bash_cwd(&input, Path::new(&workspace)))
                } else {
                    Vec::new()
                };
                let mut out = match (&denied, &pre.veto) {
                    (Some(reason), _) => tools::ToolOut::new(reason.clone(), true),
                    (None, Some(reason)) => tools::ToolOut::new(reason.clone(), true),
                    // The model's own input, as the server's loop passes it: a hook's rewrite reaches only the machine tools.
                    (None, None) if search => crate::deferral::search(spec, &t["input"]),
                    (None, None) if name == "bash" => {
                        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
                        ctl.cmd_tx = Some(cmd_tx);
                        let work = crate::bash::run(id, &input, Path::new(&workspace), &home, spec, ctl.abort_tx.subscribe(), cmd_rx, &mut *emit);
                        let out = ctl.pumped(work).await;
                        ctl.cmd_tx = None;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) if crate::mcp::is_mcp(name) => {
                        let mut say = |text: String| emit(json!({"e":"tool_update","id":id,"r":text}));
                        let work = crate::mcp::call(spec, name, &t["input"], ctl.abort_tx.subscribe(), &mut say);
                        let out = ctl.pumped(work).await;
                        if let Some(specs) = out.specs {
                            spec["mcpTools"] = specs;
                        }
                        tools::ToolOut { images: out.images, ..tools::ToolOut::new(out.content, out.is_error) }
                    }
                    (None, None) if crate::mcp::is_topics_tool(spec, name) => {
                        let work = crate::mcp::call_topics(spec, name, &t["input"], ctl.abort_tx.subscribe());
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
                        let mut say = |text: String| emit(json!({"e":"tool_update","id":id,"r":text}));
                        let work = crate::web::fetch(&input, ctl.abort_tx.subscribe(), &mut say);
                        let out = ctl.pumped(work).await;
                        tools::ToolOut::new(out.content, out.is_error)
                    }
                    (None, None) => tools::execute(name, &input, Path::new(&workspace), &home, gate.write_roots_file.as_deref()),
                };
                // Too many looks at the same image in a chat are refused (`image-views.ts`).
                if name == "read_file" {
                    if let Some(image) = out.images.first() {
                        let seen_id = crate::images::content_id(&image.bytes);
                        let views = crate::images::count_views(&history, &results, &seen_id);
                        if views >= crate::images::MAX_IMAGE_VIEWS {
                            out = tools::ToolOut::new(crate::images::refusal(&image.label), true);
                        } else {
                            out.content = format!("{}\n{}", out.content, crate::images::view_note(&seen_id, views));
                        }
                    }
                }
                // A `post-tool` hook can add a note to the result the model reads.
                if hooked && pre.veto.is_none() {
                    let post = ctl.pumped(hooks::run(hooks::Event::PostTool, &session, &workspace.to_string_lossy(), Some((name, &t["input"])))).await;
                    if let Some(c) = post.additional_context {
                        out.content = format!("{}\n\n{c}", out.content);
                    }
                }
                if !out.is_error {
                    crate::guards::record_created(&mut created, absent);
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
                    break 'turn Ending::Aborted { text: final_text, cause, usage: Some(total.provider_usage()) };
                }
            }

            // What the person wrote meanwhile goes in now, after the results the API wants first.
            ctl.drain();
            let mut content = results;
            if i + 1 < limit && !ctl.steer.is_empty() {
                let taken: Vec<Value> = std::mem::take(&mut ctl.steer);
                log(&format!("steer: session_key={session} round={} messages={}", i + 1, taken.len()));
                emit(json!({"e":"steered","items":taken}));
                if let Some(words) = window.person_words.as_mut() {
                    words.extend(taken.iter().filter(|m| wrote_by_person(&m["meta"])).filter_map(|m| {
                        Some(PersonWord { at: Some(compaction::iso_now(now_ms())), text: m["text"].as_str()?.trim().to_string(), files: Vec::new() })
                    }));
                }
                // `prompt`, when sent, is the text with what its mentions refer to.
                content.extend(taken.iter().map(|m| json!({"type":"text","text":m.get("prompt").unwrap_or(&m["text"])})));
            }
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            if let Some(nudge) = delegation.as_mut().and_then(|d| d.observe(&names, u.input + u.cache_read + u.cache_write)) {
                content.push(json!({"type":"text","text":nudge}));
            }
            if let Some(note) = estimate.as_mut().and_then(|c| c.due()) {
                log(&format!("estimate: asked at={} session_key={session} round={}", compaction::iso_now(now_ms()), i + 1));
                content.push(json!({"type":"text","text":note}));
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

/// Runs the turn to its `end` line. Every line goes through `journal`.
pub async fn run(
    client: &reqwest::Client,
    mut spec: Value,
    controls: mpsc::UnboundedReceiver<Control>,
    journal: crate::usage::Journal,
) {
    let mut write = |ev: Value| journal(&ev);
    let emit: Emit<'_> = &mut write;
    let model = spec.get("model").cloned().unwrap_or(Value::Null);
    emit(json!({"e":"start","v":1,"pid":std::process::id(),"at":now_ms(),"model":model}));

    let (abort_tx, _) = watch::channel::<Option<String>>(None);
    let mut ctl = Ctl { rx: controls, abort_tx, abort_cause: None, steer: Vec::new(), cmd_tx: None };
    crate::usage::seed(&spec["hold"]);
    let listening = crate::usage::listen(journal.clone());

    let token = match ctl.pumped(auth::access_token(client)).await {
        Ok(Some(t)) => Some(t),
        Ok(None) => {
            emit(json!({"e":"error","msg":NO_CREDENTIAL}));
            None
        }
        Err(auth::NoToken::Spent(msg)) => {
            emit(json!({"e":"error","msg":msg}));
            None
        }
        // A renewal that fails is a dead refresh token, not a transient one: say what to do.
        Err(auth::NoToken::Renewal(detail)) => {
            emit(json!({"e":"error","msg":format!("sessione Claude scaduta: {detail}. Fai `claude` → /login, poi riprova")}));
            None
        }
    };

    // A keep-alive is one request: no rounds, no history handed back.
    if spec["keepAlive"] == true {
        if let Some(token) = token {
            match ctl.pumped(crate::round::keep_alive(client, &spec, &token)).await {
                Ok(u) => {
                    emit(json!({"e":"usage","u":{"input":u.input,"output":u.output,"cacheRead":u.cache_read,"cacheWrite":u.cache_write,"cacheWrite1h":u.cache_write_1h}}));
                    emit(json!({"e":"done"}));
                }
                Err(msg) => emit(json!({"e":"error","msg":msg})),
            }
        }
        drop(listening);
        emit(json!({"e":"end"}));
        return;
    }

    if let Some(token) = token {
        let ending = agent_loop(client, &mut spec, token, &mut ctl, &mut *emit).await;
        match ending {
            Ending::Done { text, end } => {
                let usage = spec["__usage"].take();
                emit(json!({"e":"done","m":{"result":text,"turnEnd":end,"usage":usage}}));
            }
            Ending::Aborted { text, cause, usage } => {
                let mut m = json!({"result":text,"turnEnd":{"end":"cancelled","cause":cause}});
                if let Some(usage) = usage {
                    m["usage"] = usage;
                }
                emit(json!({"e":"aborted","m":m}));
            }
            // A cut or empty round is a failure with a cause the server reads; the others carry the message alone.
            Ending::Failed(msg) => emit(json!({"e":"error","msg":msg})),
        }
    }
    // Nothing may follow `end`.
    drop(listening);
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
