//! `agent-loop.ts`: ask, run, send back, repeat, until the model asks for no
//! more tools. Tools run one after another: two edits of one file started
//! together would overwrite each other.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::{js, paths};

use super::user_words::{PersonWord, MAX_TOKENS_RESUME_PROMPT};
use super::compaction::{clip_tool_result, enforce_image_history_budget, estimate_chars, window_for, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS};
use super::context_window::{
    calibrate_from, compact_if_needed, overhead_chars_for, recover_from_full_context, recover_from_image_failure,
    Calibration, RecoveryState, WindowContext,
};
use super::deps::{AuthError, NormalizedImage, TOOL_SEARCH_NAME};
use super::request::{build_round_request, stream_once, RoundCall, RoundSpec, API_HEADERS_TIMEOUT_MS, CLAUDE_CODE_IDENTITY};
use super::retry::{retry_round, ApiError, RetryHooks, RetryNotice, RetryPolicy, Round};
use super::sse::{RoundResult, RoundUsage, StopDetails};
use super::text::{string_of, trim};
use super::wire::text_block;
use super::Engine;
use crate::image_views;
use crate::api::{
    is_blank_for_api, AbortSignal, AgentMessage, AutonomyLevel, Block, ChatRole, Content, ProviderUsage, StopCause,
    OnOutput, StreamHandler, ToolContext, ToolResult, ToolSpec, TurnEnd, TurnEndInfo,
};
use crate::guard::{ToolDecision, TurnScope};
use crate::ports::{DelegationTracker, HookOutcome, HookRunner};

/// Resumes after a round cut by the output cap, per turn.
pub const MAX_TOKENS_RETRIES: u32 = 3;
fn rounds_from(value: Option<&str>) -> f64 {
    let number = value.map(trim).and_then(|v| match v.strip_prefix("0x").or_else(|| v.strip_prefix("0X")) {
        Some(hex) => u64::from_str_radix(hex, 16).ok().map(|n| n as f64),
        None => v.parse::<f64>().ok(),
    });
    number.filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(300.0)
}

/// How many tool rounds a turn may take (`TOPICS_MAX_TOOL_ROUNDS`). It counts
/// work, it does not detect a loop.
pub fn max_iterations() -> f64 {
    rounds_from(std::env::var("TOPICS_MAX_TOOL_ROUNDS").ok().as_deref())
}

/// The lines typed while the turn runs; `Err` when the queue cannot be read.
pub type TakeSteer = Arc<dyn Fn() -> Result<Vec<String>, String> + Send + Sync>;

pub type ToolList = Arc<dyn Fn() -> Vec<ToolSpec> + Send + Sync>;
pub type AllowTool = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// `AgentTurnOptions`, without what the caller keeps across turns (history,
/// calibration, delegation counter), which are arguments of the turn.
#[derive(Clone, Default)]
pub struct AgentTurnOptions {
    pub model: String,
    pub max_tokens: Option<u64>,
    pub system: Option<String>,
    pub effort: Option<String>,
    /// Read once per round: a server's tool list is alive.
    pub tools: Option<ToolList>,
    /// A sub-agent is also refused at execution what its profile denies.
    pub allow_tool: Option<AllowTool>,
    pub on_request_start: Option<Arc<dyn Fn() + Send + Sync>>,
    pub tool_context: ToolContext,
    /// `cacheMode: "oneShot"`.
    pub one_shot: bool,
    pub autonomy: Option<AutonomyLevel>,
    pub hooks: Option<Arc<dyn HookRunner>>,
    pub session_id: Option<String>,
    /// `TopicsToolContext`, passed through to the Topics tools.
    pub topics: Option<Value>,
    pub signal: Option<AbortSignal>,
    /// Each round's tally as it ends, turns that end badly included.
    pub on_round_usage: Option<Arc<dyn Fn(RoundUsage) + Send + Sync>>,
    pub retry_policy: Option<RetryPolicy>,
    pub headers_timeout_ms: Option<u64>,
    /// The agent's ceiling, checked when the turn starts.
    pub compact_at_tokens: Option<f64>,
    /// Appended to the person's message and to every round of results.
    pub reminder: Option<String>,
    pub take_steer: Option<TakeSteer>,
    /// What the person wrote in this chat (`person_words_of_rows`).
    pub person_words: Option<Vec<PersonWord>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TurnOutcome {
    pub turn_end: TurnEndInfo,
    pub text: String,
    pub usage: RoundUsage,
}

/// The loop's tally in the shape consumers read: `input_tokens` is the whole
/// prompt, cache included.
pub fn to_provider_usage(total: RoundUsage) -> ProviderUsage {
    ProviderUsage {
        input_tokens: Some(total.input + total.cache_read + total.cache_write),
        output_tokens: Some(total.output),
        cache_read: Some(total.cache_read),
        cache_creation: Some(total.cache_write),
        cache_creation_1h: Some(total.cache_write_1h),
        reasoning_tokens: None,
    }
}

/// The audit line of one round.
pub fn format_native_round_log(at: &str, session_id: Option<&str>, round: u64, usage: RoundUsage, compacted: bool) -> String {
    format!(
        "[native] round: at={at} session_key={} round={round} input={} cache_read={} cache_write={} output={} compacted={}",
        session_id.unwrap_or("unknown"),
        usage.input,
        usage.cache_read,
        usage.cache_write,
        usage.output,
        if compacted { "yes" } else { "no" }
    )
}

/// Each block type with exactly the fields it admits: what the stream added
/// around them would be refused on the next round.
pub fn for_api(blocks: &[Block]) -> Vec<Block> {
    blocks
        .iter()
        .map(|b| {
            let kind = b.kind.clone();
            match b.kind.as_str() {
                "text" => text_block(b.text.clone().unwrap_or_default()),
                "tool_use" => Block {
                    kind,
                    id: b.id.clone(),
                    name: b.name.clone(),
                    input: Some(b.input.clone().unwrap_or_default()),
                    ..Block::default()
                },
                "thinking" => Block {
                    kind,
                    thinking: Some(b.thinking.clone().unwrap_or_default()),
                    signature: b.signature.clone().filter(|s| !s.is_empty()),
                    ..Block::default()
                },
                "redacted_thinking" => Block { kind, data: b.data.clone(), ..Block::default() },
                _ => b.clone(),
            }
        })
        .collect()
}

/// How a round that did not ask for tools ended. A round carrying a call that
/// did not close with `tool_use` was cut while the call was being written.
pub fn round_end(stop_reason: Option<&str>, tool_uses: usize, blocks: usize, details: Option<&StopDetails>) -> TurnEndInfo {
    let end = |end, cause, detail| TurnEndInfo { end, cause, detail, turn_id: None };
    let reason = stop_reason.unwrap_or("null");
    if stop_reason == Some("max_tokens") {
        return end(TurnEnd::MaxTokens, None, None);
    }
    // A refusal is an answer: it says so, with its cause, or the banner stays away.
    if stop_reason == Some("refusal") {
        return end(TurnEnd::Refusal, Some(StopCause::Refusal), Some(refusal_detail(details)));
    }
    if tool_uses > 0 {
        let detail = format!(
            "il giro portava {tool_uses} chiamata/e a strumenti ma si e' chiuso con \
             stop_reason={reason}: lo stream si e' interrotto mentre il modello \
             scriveva la chiamata, il turno non e' finito da solo" // allow-italian: the notice the chat shows
        );
        return end(TurnEnd::Error, Some(StopCause::ProviderError), Some(detail));
    }
    // Not one block and no `end_turn`: a dead stream, not a natural end.
    if blocks == 0 && stop_reason != Some("end_turn") {
        let detail = format!("il giro si e' chiuso con stop_reason={reason} senza produrre nemmeno un blocco"); // allow-italian: the notice the chat shows
        return end(TurnEnd::Error, Some(StopCause::ProviderError), Some(detail));
    }
    end(TurnEnd::EndTurn, None, None)
}

fn refusal_detail(details: Option<&StopDetails>) -> String {
    let field = |value: Option<&String>| value.map(|v| trim(v).to_string()).filter(|v| !v.is_empty());
    if let Some(explanation) = field(details.and_then(|d| d.explanation.as_ref())) {
        return explanation;
    }
    match field(details.and_then(|d| d.category.as_ref())) {
        Some(category) => format!("rifiuto dell'API ({category}), senza spiegazione"), // allow-italian: the notice the chat shows
        None => "rifiuto dell'API, senza spiegazione".into(), // allow-italian: the notice the chat shows
    }
}

/// The `tool_result.content` of one call: clipped here whichever family produced
/// it, images normalized here and nowhere else, never clipped.
pub async fn tool_result_content(engine: &Engine, out: &ToolResult) -> Value {
    // The API refuses a `tool_reference` next to a text block.
    if let Some(references) = out.references.as_ref().filter(|r| !r.is_empty()) {
        return references.iter().map(|name| json!({ "type": "tool_reference", "tool_name": name })).collect();
    }
    let clip = |text: &str| clip_tool_result(text, RESULT_HEAD_CHARS, RESULT_TAIL_CHARS);
    let images = out.images.as_deref().unwrap_or_default();
    if images.is_empty() {
        return clip(&out.content).into();
    }
    let mut blocks = Vec::new();
    let mut notes = Vec::new();
    for image in images {
        match engine.deps.normalize_image(&image.data, &image.label).await {
            NormalizedImage::Image { media_type, data } => blocks.push(json!({
                "type": "image",
                "source": { "type": "base64", "media_type": media_type, "data": data },
            })),
            NormalizedImage::Text(note) => notes.push(note),
        }
    }
    let text = if notes.is_empty() { clip(&out.content) } else { clip(&format!("{}\n\n{}", out.content, notes.join("\n"))) };
    if blocks.is_empty() {
        return text.into();
    }
    blocks.insert(0, json!({ "type": "text", "text": text }));
    blocks.into()
}

/// Puts `text` at the end of the last message when the person wrote it.
fn append_reminder(history: &mut [AgentMessage], text: &str) {
    let Some(last) = history.last_mut().filter(|m| m.role == ChatRole::User) else { return };
    let block = text_block(text);
    match &mut last.content {
        Content::Text(first) => last.content = Content::Blocks(vec![text_block(std::mem::take(first)), block]),
        Content::Blocks(blocks) => blocks.push(block),
    }
}

/// The text of the text blocks of a round.
fn text_of(blocks: &[Block]) -> String {
    blocks.iter().filter(|b| b.kind == "text").filter_map(|b| b.text.as_deref()).collect()
}

struct Turn<'a> {
    engine: &'a Engine,
    options: &'a AgentTurnOptions,
    handler: &'a Arc<dyn StreamHandler>,
}

impl Turn<'_> {
    fn emit(&self, event: &str, args: Vec<Value>) {
        self.handler.event(event, args);
    }

    /// The offered list as the request carries it.
    fn offered(&self, history: &[AgentMessage]) -> Vec<Value> {
        let tools = self.options.tools.as_ref().map_or_else(|| self.engine.deps.coding_tools(), |tools| tools());
        self.engine.deps.with_deferred_mcp(tools, history)
    }

    fn stopped(&self) -> Option<&AbortSignal> {
        self.options.signal.as_ref().filter(|s| s.aborted())
    }

    /// The exit of a stopped turn: it speaks too, or the stream stays open.
    fn cancelled(&self, text: String, usage: RoundUsage) -> TurnOutcome {
        let cause = self.stopped().and_then(AbortSignal::cause);
        let turn_end = TurnEndInfo { end: TurnEnd::Cancelled, cause, detail: None, turn_id: None };
        self.done("onAborted", turn_end, text, usage)
    }

    fn done(&self, event: &str, turn_end: TurnEndInfo, text: String, usage: RoundUsage) -> TurnOutcome {
        let info = json!({ "result": text, "turnEnd": turn_end, "usage": to_provider_usage(usage) });
        self.emit(event, vec![info]);
        TurnOutcome { turn_end, text, usage }
    }

    fn failed(&self, cause: StopCause, detail: String, text: String, usage: RoundUsage) -> TurnOutcome {
        self.emit("onError", vec![detail.clone().into()]);
        let turn_end = TurnEndInfo { end: TurnEnd::Error, cause: Some(cause), detail: Some(detail), turn_id: None };
        TurnOutcome { turn_end, text, usage }
    }

    async fn hook(&self, event: &str, extra: Value) -> Option<HookOutcome> {
        let hooks = self.options.hooks.as_ref()?;
        let mut payload = Map::new();
        payload.insert("hook_event_name".into(), event.into());
        payload.insert("session_id".into(), self.options.session_id.clone().unwrap_or_default().into());
        payload.insert("cwd".into(), self.options.tool_context.workspace.clone().into());
        payload.extend(extra.as_object().cloned().unwrap_or_default());
        Some(hooks.run(event, Value::Object(payload)).await)
    }

    /// One call: permission, the user's hook, then the family that runs it.
    async fn run_tool(&self, call: &Block, scope: &mut TurnScope, viewed: Vec<String>) -> ToolResult {
        let options = self.options;
        let deps = &self.engine.deps;
        let id = call.id.clone().unwrap_or_default();
        let name = call.name.clone().unwrap_or_default();
        let input = call.input.clone().unwrap_or_default();
        // From here the tool is running: the announcement went out while the
        // model was still writing the call.
        self.emit("onToolExecStart", vec![call.id.clone().into()]);
        // The question's form goes up before the call, which is what blocks. A
        // child's chat is watched by nobody.
        if options.allow_tool.is_none() {
            if let Some(schema) = self.engine.host.detect_user_input_request(&name, &Value::Object(input.clone())) {
                self.emit("onUserInputRequired", vec![call.id.clone().into(), name.clone().into(), schema]);
            }
        }
        let workspace = options.tool_context.workspace.as_str();
        scope.cwd = Some({
            let cwd = match input.get("cwd").filter(|_| name == "bash") {
                None | Some(Value::Null) => workspace.to_string(),
                value => string_of(value),
            };
            paths::text(&paths::resolve(Path::new(workspace).join(cwd)))
        });
        let verdict = deps.decide(&name, &input, options.autonomy.unwrap_or_default(), scope);
        let allowed = matches!(verdict, ToolDecision::Allow);
        let route_hooked = options.hooks.as_ref().is_some_and(|h| h.route_hooked(&name));
        // The hook speaks after the permission, and can only take away.
        let tool = json!({ "tool_name": name, "tool_input": input });
        let veto = if allowed && !route_hooked { self.hook("pre-tool", tool.clone()).await } else { None };
        let child_denied =
            name != TOOL_SEARCH_NAME && options.allow_tool.as_ref().is_some_and(|allow| !allow(&name));
        // Read what the call would create BEFORE it runs: what is already there is not the turn's.
        let ran = veto.as_ref().filter(|v| v.ok).and_then(|v| v.updated_input.as_ref()).unwrap_or(&input);
        let absent = if allowed { deps.watch_turn_creations(&name, ran, workspace) } else { Vec::new() };
        // What the call says while it runs goes out under its own id.
        let on_output: OnOutput = {
            let (handler, tool_id) = (Arc::clone(self.handler), call.id.clone());
            Arc::new(move |tail: &str| handler.event("onToolUpdate", vec![tool_id.clone().into(), tail.into()]))
        };
        let mut out = if child_denied {
            ToolResult::error(format!("tool not available to this sub-agent: {name}"))
        } else if let ToolDecision::Deny { reason } = verdict {
            ToolResult::error(reason)
        } else if let Some(veto) = veto.as_ref().filter(|v| !v.ok) {
            ToolResult::error(veto.reason.clone())
        } else if name == TOOL_SEARCH_NAME {
            let mut catalog = options.tools.as_ref().map(|tools| tools()).unwrap_or_default();
            catalog.retain(|t| deps.is_deferrable_tool(&t.name));
            deps.run_tool_search(&input, &catalog)
        } else if deps.is_mcp_tool(&name) {
            deps.execute_mcp_tool(&name, &input, Some(&on_output)).await
        } else if let Some(topics) = options.topics.as_ref().filter(|_| deps.is_topics_tool(&name)) {
            deps.execute_topics_tool(&name, &input, topics, options.signal.as_ref()).await
        } else {
            let mut context = options.tool_context.clone();
            context.on_output = Some(on_output);
            context.image_views = Some(Arc::new(move |id: &str| viewed.iter().filter(|v| *v == id).count()));
            let rewritten = veto.as_ref().filter(|v| v.ok).and_then(|v| v.updated_input.as_ref());
            deps.execute_tool(&name, rewritten.unwrap_or(&input), &context).await
        };
        if allowed && veto.as_ref().is_none_or(|v| v.ok) && !route_hooked {
            if let Some(after) = self.hook("post-tool", tool).await {
                if let Some(note) = after.additional_context.filter(|n| after.ok && !n.is_empty()) {
                    out.content = format!("{}\n\n{note}", out.content);
                }
            }
        }
        if out.is_error != Some(true) {
            deps.record_turn_created_paths(&mut scope.created_paths, absent);
        }
        self.emit("onToolResult", vec![id.into(), out.content.clone().into(), out.is_error.into()]);
        out
    }
}

/// The request of one round, as `retry_round` sends it.
struct Attempt<'a, 'b> {
    turn: &'a Turn<'b>,
    spec: &'a RoundSpec,
    history: &'a mut Vec<AgentMessage>,
}

#[async_trait::async_trait]
impl Round for Attempt<'_, '_> {
    type Output = RoundResult;

    async fn run(&mut self, token: &str) -> Result<RoundResult, ApiError> {
        let Turn { engine, options, handler } = self.turn;
        if let Some(started) = &options.on_request_start {
            started();
        }
        let tools = self.turn.offered(self.history);
        let (body, long_window) = build_round_request(engine, self.spec, self.history, tools);
        let call = RoundCall {
            body,
            long_window,
            model: &self.spec.model,
            workspace: &options.tool_context.workspace,
            session_id: options.session_id.as_deref(),
            signal: options.signal.as_ref(),
            headers_timeout_ms: options.headers_timeout_ms.unwrap_or(API_HEADERS_TIMEOUT_MS),
        };
        stream_once(engine, token, call, handler.as_ref()).await
    }
}

struct Hooks<'a> {
    engine: &'a Engine,
    handler: &'a Arc<dyn StreamHandler>,
}

#[async_trait::async_trait]
impl RetryHooks for Hooks<'_> {
    async fn renew_token(&self, stale: &str) -> Result<Option<String>, ApiError> {
        self.engine.deps.recover_after_401(stale).await.map_err(ApiError::Other)
    }

    fn on_retry(&self, notice: RetryNotice) {
        self.handler.event("onRetry", vec![serde_json::to_value(notice).unwrap_or(Value::Null)]);
    }

    async fn on_saturated(&self, token: &str, _retry_after_ms: Option<i64>) -> Option<i64> {
        self.engine.deps.saturation_hold(token).await
    }

    async fn on_account_exhausted(&self, stale: &str, until_ms: Option<i64>) -> Result<Option<String>, ApiError> {
        self.engine.deps.switch_account_after_exhaustion(stale, until_ms).await.map_err(ApiError::Other)
    }

    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool {
        self.engine.host.is_credit_exhausted(status, body)
    }
}

/// The whole turn. `history` is the session's memory and is extended in place.
/// `Err` is what the TypeScript throws: an API failure nothing recovered from.
pub async fn run_agent_turn(
    engine: &Engine,
    options: AgentTurnOptions,
    history: &mut Vec<AgentMessage>,
    calibration: &mut Calibration,
    mut delegation: Option<&mut dyn DelegationTracker>,
    handler: Arc<dyn StreamHandler>,
) -> Result<TurnOutcome, ApiError> {
    let mut total = RoundUsage::default();
    let turn = Turn { engine, options: &options, handler: &handler };
    let token = match engine.deps.get_access_token().await {
        Ok(token) => token.filter(|t| !t.is_empty()),
        Err(AuthError::AllAccountsExhausted(detail)) => {
            return Ok(turn.failed(StopCause::RateLimit, detail, String::new(), total));
        }
        Err(AuthError::Other(detail)) => {
            let message = format!("sessione Claude scaduta: {detail}. Fai `claude` → /login, poi riprova"); // allow-italian: chat notice
            return Ok(turn.failed(StopCause::ProviderError, message, String::new(), total));
        }
    };
    // Mutable: a 401 mid-turn renews it for every later round.
    let Some(mut token) = token else {
        let message = "nessuna credenziale Claude: fai `claude` → /login una volta, poi riprova"; // allow-italian: chat notice
        return Ok(turn.failed(StopCause::ProviderError, message.into(), String::new(), total));
    };

    let mut spec = RoundSpec {
        model: options.model.clone(),
        effort: options.effort.clone(),
        max_tokens: options.max_tokens,
        system: options.system.clone(),
        one_shot: options.one_shot,
    };
    let mut final_text = String::new();
    let mut recovery = RecoveryState::default();
    let reminder = options.reminder.as_deref().filter(|r| !r.is_empty());
    if let Some(reminder) = reminder {
        append_reminder(history, reminder);
    }
    // A `session-start` hook speaks once, on the first turn of a session.
    let first_turn = history.iter().all(|m| m.role != ChatRole::Assistant);
    if options.hooks.as_ref().is_some_and(|h| h.declares_session_start()) && first_turn {
        if let Some(start) = turn.hook("session-start", json!({})).await {
            if let Some(context) = start.additional_context.filter(|c| start.ok && !c.is_empty()) {
                append_reminder(history, &context);
            }
        }
    }

    // What this turn may remove beyond the temp exception, grown as it creates.
    let mut scope = engine.deps.turn_scope();
    let mut compacted_for_next = false;
    let mut max_tokens_retries = 0;
    // Prose of rounds cut by the cap and resumed.
    let mut resumed_text = String::new();
    let max_rounds = max_iterations();
    let mut round_index: u64 = 0;

    while (round_index as f64) < max_rounds {
        if turn.stopped().is_some() {
            return Ok(turn.cancelled(final_text, total));
        }

        // Compacted before asking: after a 400 the turn is dead.
        let mut compacted = compacted_for_next;
        compacted_for_next = false;
        let window_tokens = window_for(&spec.model, engine.host.as_ref()) as f64;
        let overhead = overhead_chars_for(&turn.offered(history), spec.system.as_deref(), CLAUDE_CODE_IDENTITY);
        // Images have a byte ceiling of their own, far below the token window.
        if let Some(budgeted) = enforce_image_history_budget(history, engine) {
            *history = budgeted;
        }
        let context = WindowContext {
            window_tokens,
            overhead_chars: overhead,
            session_id: options.session_id.as_deref(),
            person_words: options.person_words.as_deref(),
            notes: engine,
            handler: handler.as_ref(),
        };
        // The agent's ceiling is checked when the turn starts, never mid-turn:
        // later the tail is the turn's own work and every round would compact.
        let cap = if round_index == 0 { options.compact_at_tokens } else { None };
        compacted |= compact_if_needed(history, *calibration, cap, &context);

        // Taken before the request: with the API's count they give the ratio.
        let sent_chars = estimate_chars(history, overhead);

        let policy = options.retry_policy.clone().unwrap_or_default();
        let hooks = Hooks { engine, handler: &handler };
        let mut attempt = Attempt { turn: &turn, spec: &spec, history };
        let answered = retry_round(&mut attempt, &mut token, &policy, options.signal.as_ref(), &hooks).await;
        let round = match answered {
            Ok(round) => round,
            Err(error) => {
                let aborted = turn.stopped().is_some();
                // A full context is a measurement; an image refused is stripped.
                let full = recover_from_full_context(error, history, sent_chars, calibration, &mut recovery, aborted, &context);
                let recovered = full.is_ok();
                if let Err(error) = full {
                    recover_from_image_failure(error, history, &mut recovery, aborted, &context)?;
                }
                compacted_for_next = compacted || recovered;
                continue; // the same round, with a lighter history
            }
        };
        // The API answered: an outage hold is over.
        engine.host.lift_api_down_hold();
        if engine.host.provider_held() {
            engine.deps.release_hold_if_freed(&token).await;
        }
        total.input += round.usage.input;
        total.output += round.usage.output;
        total.cache_read += round.usage.cache_read;
        total.cache_write += round.usage.cache_write;
        total.cache_write_1h += round.usage.cache_write_1h;

        let prompt_tokens = round.usage.input + round.usage.cache_read + round.usage.cache_write;
        calibrate_from(calibration, sent_chars, prompt_tokens, history, engine);
        if let Some(session) = options.session_id.as_deref().filter(|s| !s.is_empty()) {
            println!("{}", format_native_round_log(&js::iso_time(js::now_ms()), Some(session), round_index + 1, round.usage, compacted));
        }
        // Deposited now: the board's counter grows during the turn.
        if let Some(on_usage) = &options.on_round_usage {
            on_usage(round.usage);
        }

        // The answer enters the history before the results: that is the protocol.
        history.push(AgentMessage { role: ChatRole::Assistant, content: Content::Blocks(for_api(&round.blocks)) });
        // Every round's prose is kept, for an exit that comes early.
        let prose = text_of(&round.blocks);
        if !trim(&prose).is_empty() {
            final_text.clone_from(&prose);
        }

        let tool_uses: Vec<&Block> = round.blocks.iter().filter(|b| b.kind == "tool_use").collect();
        let stop_reason = round.stop_reason.as_deref();
        if stop_reason == Some("max_tokens") && max_tokens_retries < MAX_TOKENS_RETRIES {
            // The output cap cut the round: resume. A call cut in half cannot
            // run, so that round is dropped and asked again with a higher cap.
            if !tool_uses.is_empty() {
                let current = spec.max_tokens.unwrap_or_else(|| engine.host.default_max_tokens());
                let raised = engine.host.model_max_output_tokens(&spec.model).min(current.saturating_mul(2));
                if raised > current {
                    max_tokens_retries += 1;
                    for call in &tool_uses {
                        let note = "Tool call discarded: the output token limit cut it off; asking again.";
                        turn.emit("onToolResult", vec![call.id.clone().into(), note.into(), true.into()]);
                    }
                    // The prose was already streamed: keep it and go on from it.
                    let kept: Vec<Block> = round
                        .blocks
                        .iter()
                        .filter(|b| b.kind == "text" && !is_blank_for_api(b.text.as_deref().unwrap_or_default()))
                        .cloned()
                        .collect();
                    history.pop();
                    if !kept.is_empty() {
                        resumed_text.push_str(&text_of(&kept));
                        history.push(AgentMessage { role: ChatRole::Assistant, content: Content::Blocks(for_api(&kept)) });
                        history.push(AgentMessage { role: ChatRole::User, content: Content::Text(MAX_TOKENS_RESUME_PROMPT.into()) });
                    }
                    spec.max_tokens = Some(raised);
                    continue;
                }
            } else if !round.blocks.is_empty() {
                max_tokens_retries += 1;
                resumed_text.push_str(&prose);
                history.push(AgentMessage { role: ChatRole::User, content: Content::Text(MAX_TOKENS_RESUME_PROMPT.into()) });
                round_index += 1;
                continue;
            }
        }
        if stop_reason != Some("tool_use") || tool_uses.is_empty() {
            final_text = resumed_text + &text_of(&round.blocks);
            let end = round_end(stop_reason, tool_uses.len(), round.blocks.len(), round.stop_details.as_ref());
            if end.end == TurnEnd::Refusal {
                eprintln!("[agent-loop] rifiuto dell'API: {}", end.detail.as_deref().unwrap_or("senza spiegazione")); // allow-italian: server log
            }
            // A cut round is not a finished turn: it leaves through `onError`.
            if end.end == TurnEnd::Error {
                let detail = end.detail.clone().unwrap_or_else(|| "il giro si e' interrotto a meta'".into()); // allow-italian: chat notice
                turn.emit("onError", vec![detail.into()]);
                return Ok(TurnOutcome { turn_end: end, text: final_text, usage: total });
            }
            return Ok(turn.done("onDone", end, final_text, total));
        }
        if !resumed_text.is_empty() {
            resumed_text.push_str(&prose);
        }

        let mut results = Vec::new();
        for call in &tool_uses {
            // This round's results are not in the history yet: both count.
            let viewed = image_views::viewed_ids(history, &results);
            let out = turn.run_tool(call, &mut scope, viewed).await;
            results.push(Block {
                kind: "tool_result".into(),
                tool_use_id: call.id.clone(),
                content: Some(tool_result_content(engine, &out).await),
                is_error: out.is_error.filter(|&e| e),
                ..Block::default()
            });
            // Stopped while the tool ran. What ran is a fact a Stop does not undo:
            // its results join the history, or the model would do it all again.
            if turn.stopped().is_some() {
                history.push(AgentMessage { role: ChatRole::User, content: Content::Blocks(results) });
                return Ok(turn.cancelled(final_text, total));
            }
        }
        // What the person wrote meanwhile goes after the results. Not on the
        // last round: no call would follow, and it would be marked read.
        let mut steered = Vec::new();
        if let Some(take) = options.take_steer.as_ref().filter(|_| (round_index as f64) < max_rounds - 1.0) {
            match take() {
                Ok(lines) => steered = lines,
                Err(error) => eprintln!("[native] steer: could not read the waiting messages: {error}"),
            }
        }
        if !steered.is_empty() {
            println!(
                "[native] steer: session_key={} round={} messages={}",
                options.session_id.as_deref().unwrap_or("unknown"),
                round_index + 1,
                steered.len()
            );
        }
        let names: Vec<String> = tool_uses.iter().map(|c| c.name.clone().unwrap_or_default()).collect();
        let nudge = delegation.as_mut().and_then(|d| d.observe(&names, prompt_tokens));
        results.extend(steered.into_iter().map(text_block));
        results.extend(nudge.filter(|n| !n.is_empty()).map(text_block));
        results.extend(reminder.map(text_block));
        history.push(AgentMessage { role: ChatRole::User, content: Content::Blocks(results) });
        round_index += 1;
    }

    // Our ceiling, not a fault: `tool-budget` is what lets the resume tell them apart.
    let detail = format!(
        "il turno ha esaurito i {} giri di tool a disposizione (non è un guasto: \
         il lavoro resta nella sessione e il server lo riprende da solo, una volta; se anche la ripresa \
         esaurisce i giri si ferma e lo scrive qui). Se questo compito ne serve di più, alza TOPICS_MAX_TOOL_ROUNDS", // allow-italian: chat notice
        js::number(max_rounds)
    );
    Ok(turn.failed(StopCause::ToolBudget, detail, final_text, total))
}

#[cfg(test)]
mod tests {
    use super::rounds_from;

    #[test]
    fn the_round_ceiling_reads_as_number_or_default() {
        for (value, rounds) in [(None, 300.0), (Some(""), 300.0), (Some("0"), 300.0), (Some("x"), 300.0), (Some(" 12 "), 12.0), (Some("0x10"), 16.0)] {
            assert_eq!(rounds_from(value), rounds, "{value:?}");
        }
    }
}
