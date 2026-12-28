//! Drives the engine from `parity-engine.test.ts`. One JSON command per line on
//! stdin. While it runs, the driver asks the test for every function that lives
//! outside the engine (`{"call":..}` answered by `{"ret":..}`), so the parity
//! test compares the engine alone. It listens on nothing.

use std::io::{BufRead, Write};
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_native_agent::api::{
    AbortSignal, AgentMessage, AutonomyLevel, OnOutput, StopCause, StreamHandler, ToolContext, ToolImage, ToolResult, ToolSpec,
};
use topics_server_native_agent::engine::agent_loop::*;
use topics_server_native_agent::engine::compaction::*;
use topics_server_native_agent::engine::context_window::*;
use topics_server_native_agent::engine::deps::{AgentDeps, AuthError, NormalizedImage};
use topics_server_native_agent::engine::history_rehydrate::*;
use topics_server_native_agent::engine::request::*;
use topics_server_native_agent::engine::retry::*;
use topics_server_native_agent::engine::sse::{RoundUsage, StopDetails};
use topics_server_native_agent::engine::{history_source, long_window, repair, user_words, wire, Engine};
use topics_server_native_agent::guard::{ToolDecision, TurnScope};
use topics_server_native_agent::ports::*;

fn say(line: &Value) {
    let mut out = std::io::stdout().lock();
    // A closed pipe ends the driver at the next read.
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

fn read() -> Value {
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(n) if n > 0 => serde_json::from_str(&line).unwrap_or(Value::Null),
        _ => std::process::exit(0),
    }
}

fn call(name: &str, args: Value) -> Value {
    say(&json!({ "call": name, "args": args }));
    read()["ret"].take()
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn person_words(v: &Value) -> Option<Vec<user_words::PersonWord>> {
    serde_json::from_value(v.clone()).ok()
}

fn messages(v: &Value) -> Vec<AgentMessage> {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn specs(v: Value) -> Vec<ToolSpec> {
    serde_json::from_value(v).unwrap_or_default()
}

fn result_of(v: &Value) -> ToolResult {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

struct Rpc;

impl EngineHost for Rpc {
    fn thinking_config(&self, model: &str, effort: Option<&str>) -> ThinkingConfig {
        let v = call("thinkingConfig", json!([model, effort]));
        let field = |key: &str| v.get(key).filter(|x| !x.is_null()).cloned();
        ThinkingConfig {
            thinking: field("thinking"),
            output_config: field("output_config"),
            min_max_tokens: v["minMaxTokens"].as_u64().unwrap_or(0),
        }
    }
    fn model_max_output_tokens(&self, model: &str) -> u64 {
        call("modelMaxOutputTokens", json!([model])).as_u64().unwrap_or(0)
    }
    fn apply_prompt_cache(&self, body: &mut Value, one_shot: bool) {
        // As a string both ways: the order of the keys is what is under test.
        let marked = call("applyPromptCache", json!([js::stringify(body), one_shot]));
        if let Some(parsed) = marked.as_str().and_then(|s| serde_json::from_str(s).ok()) {
            *body = parsed;
        }
    }
    fn context_window_for(&self, model: &str) -> Option<u64> {
        call("contextWindowFor", json!([model])).as_u64()
    }
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)> {
        use base64::Engine as _;
        let v = call("imageSize", json!([base64::engine::general_purpose::STANDARD.encode(head)]));
        Some((v[0].as_u64()?, v[1].as_u64()?))
    }
    fn redact_secrets(&self, t: &str) -> String {
        text(&call("redactSecrets", json!([t]))).unwrap_or_default()
    }
    fn redact_deep(&self, value: Value) -> Value {
        call("redactDeep", json!([value]))
    }
    fn tool_call_result_text(&self, c: &Value) -> Option<String> {
        text(&call("toolCallResultText", json!([c])))
    }
    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool {
        call("isCreditExhausted", json!([status, body])) == true
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        Some(call("detectUserInputRequest", json!([name, input]))).filter(|v| !v.is_null())
    }
    fn extract_partial_tool_args(&self, name: &str, buffer: &str) -> Option<serde_json::Map<String, Value>> {
        call("extractPartialToolArgs", json!([name, buffer])).as_object().cloned()
    }
    fn partial_args_emit_ms(&self) -> u64 {
        // Zero: the throttle depends on the clock, and the test must not.
        call("partialArgsEmitMs", json!([])).as_u64().unwrap_or(50)
    }
    fn provider_held(&self) -> bool {
        call("providerHeld", json!([])) == true
    }
    fn lift_api_down_hold(&self) {
        call("liftApiDownHold", json!([]));
    }
}

#[async_trait::async_trait]
impl AgentDeps for Rpc {
    async fn get_access_token(&self) -> Result<Option<String>, AuthError> {
        let v = call("getAccessToken", json!([]));
        if let Some(error) = text(&v["throws"]) {
            return Err(if v["exhausted"] == true { AuthError::AllAccountsExhausted(error) } else { AuthError::Other(error) });
        }
        Ok(text(&v))
    }
    async fn recover_after_401(&self, stale: &str) -> Result<Option<String>, String> {
        Ok(text(&call("recoverAfter401", json!([stale]))))
    }
    async fn switch_account_after_exhaustion(&self, stale: &str, until: Option<i64>) -> Result<Option<String>, String> {
        Ok(text(&call("switchAccount", json!([stale, until]))))
    }
    fn user_agent(&self) -> String {
        text(&call("userAgent", json!([]))).unwrap_or_default()
    }
    fn messages_url(&self) -> String {
        text(&call("messagesUrl", json!([]))).unwrap_or_default()
    }
    fn working_directory_header(&self, workspace: Option<&str>) -> Vec<(String, String)> {
        let v = call("workingDirectoryHeader", json!([workspace]));
        v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), text(v)?))).collect()
    }
    async fn engine_hold_until(&self, since: i64) -> i64 {
        call("engineHoldUntil", json!([since])).as_i64().unwrap_or(0)
    }
    async fn engine_just_gave_up(&self, started: i64, answered: i64) -> bool {
        call("engineJustGaveUp", json!([started, answered])) == true
    }
    async fn saturation_hold(&self, token: &str) -> Option<i64> {
        call("saturationHold", json!([token])).as_i64()
    }
    async fn release_hold_if_freed(&self, token: &str) {
        call("releaseHoldIfFreed", json!([token]));
    }
    fn coding_tools(&self) -> Vec<ToolSpec> {
        specs(call("codingTools", json!([])))
    }
    fn with_deferred_mcp(&self, tools: Vec<ToolSpec>, history: &[AgentMessage]) -> Vec<Value> {
        let v = call("withDeferredMcp", json!([tools, wire::messages(history)]));
        v.as_array().cloned().unwrap_or_default()
    }
    fn is_deferrable_tool(&self, name: &str) -> bool {
        call("isDeferrableTool", json!([name])) == true
    }
    fn run_tool_search(&self, input: &Map<String, Value>, catalog: &[ToolSpec]) -> ToolResult {
        result_of(&call("runToolSearch", json!([input, catalog])))
    }
    async fn execute_tool(&self, name: &str, input: &Map<String, Value>, context: &ToolContext) -> ToolResult {
        let v = call("executeTool", json!([name, input, context.workspace]));
        if let (Some(tail), Some(on_output)) = (v["output"].as_str(), &context.on_output) {
            on_output(tail);
        }
        if v["abort"] == true {
            if let Some(signal) = &context.signal {
                signal.abort(Some(StopCause::User));
            }
        }
        result_of(&v)
    }
    fn is_topics_tool(&self, name: &str) -> bool {
        call("isTopicsTool", json!([name])) == true
    }
    async fn execute_topics_tool(&self, name: &str, input: &Map<String, Value>, topics: &Value, _: Option<&AbortSignal>) -> ToolResult {
        result_of(&call("executeTopicsTool", json!([name, input, topics])))
    }
    async fn normalize_image(&self, data: &str, label: &str) -> NormalizedImage {
        let v = call("normalizeImage", json!([data, label]));
        match text(&v["text"]) {
            Some(note) => NormalizedImage::Text(note),
            None => NormalizedImage::Image {
                media_type: text(&v["image"]["mediaType"]).unwrap_or_default(),
                data: text(&v["image"]["data"]).unwrap_or_default(),
            },
        }
    }
    fn image_caption_path(&self, t: &str) -> Option<String> {
        text(&call("pathFromImageCaption", json!([t])))
    }
    fn is_mcp_tool(&self, name: &str) -> bool {
        call("isMcpTool", json!([name])) == true
    }
    async fn execute_mcp_tool(&self, name: &str, input: &Map<String, Value>, on_output: Option<&OnOutput>) -> ToolResult {
        let v = call("executeMcpTool", json!([name, input]));
        if let (Some(tail), Some(on_output)) = (v["output"].as_str(), on_output) {
            on_output(tail);
        }
        result_of(&v)
    }
    fn decide(&self, tool: &str, input: &Map<String, Value>, level: AutonomyLevel, scope: &TurnScope) -> ToolDecision {
        let v = call("decide", json!([tool, input, level, scope.cwd]));
        match text(&v["reason"]).filter(|_| v["allow"] != true) {
            Some(reason) => ToolDecision::Deny { reason },
            None if v["allow"] == true => ToolDecision::Allow,
            None => ToolDecision::Deny { reason: "no verdict".into() },
        }
    }
}

impl ThreadStore for Rpc {
    fn load_active_thread(&self, key: &str) -> Result<Vec<Value>, String> {
        let v = call("loadActiveThread", json!([key]));
        match text(&v["throws"]) {
            Some(error) => Err(error),
            None => Ok(v.as_array().cloned().unwrap_or_default()),
        }
    }
}

struct Events {
    abort_on: Option<String>,
    signal: AbortSignal,
}

impl StreamHandler for Events {
    fn event(&self, event: &str, args: Vec<Value>) {
        say(&json!({ "event": event, "args": args }));
        if self.abort_on.as_deref() == Some(event) {
            self.signal.abort(Some(StopCause::User));
        }
    }
}

#[async_trait::async_trait]
impl HookRunner for Rpc {
    fn declares_session_start(&self) -> bool {
        true
    }
    async fn run(&self, event: &str, payload: Value) -> HookOutcome {
        let v = call("hook", json!([event, payload]));
        HookOutcome {
            ok: v["ok"] == true,
            reason: text(&v["reason"]).unwrap_or_default(),
            additional_context: text(&v["additionalContext"]),
            updated_input: v["updatedInput"].as_object().cloned(),
        }
    }
}

impl DelegationTracker for Rpc {
    fn observe(&mut self, names: &[String], tokens: u64) -> Option<String> {
        text(&call("observe", json!([names, tokens])))
    }
}

fn error_value(e: &ApiError) -> Value {
    let mut v = json!({ "name": e.name(), "message": e.message() });
    match e {
        ApiError::Http { status, retry_after_ms, body, .. } => {
            v["status"] = (*status).into();
            v["retryAfterMs"] = json!(retry_after_ms);
            v["body"] = body.clone().into();
        }
        ApiError::Stream { error_type, emitted, .. } => {
            v["errorType"] = error_type.clone().into();
            v["emitted"] = (*emitted).into();
        }
        ApiError::Transport { emitted, .. } => v["emitted"] = (*emitted).into(),
        _ => {}
    }
    v
}

fn error_from(v: &Value) -> ApiError {
    let message = text(&v["message"]).unwrap_or_default();
    let emitted = v["emitted"] == true;
    match v["name"].as_str().unwrap_or_default() {
        "ApiHttpError" => ApiError::Http {
            message,
            status: v["status"].as_u64().unwrap_or(0) as u16,
            retry_after_ms: v["retryAfterMs"].as_i64(),
            body: text(&v["body"]).unwrap_or_default(),
        },
        "ApiStreamError" => ApiError::Stream { message, error_type: text(&v["errorType"]).unwrap_or_default(), emitted },
        "ApiTransportError" => ApiError::Transport { message, emitted, headers_timeout: false },
        "ApiHeadersTimeoutError" => ApiError::Transport { message, emitted: false, headers_timeout: true },
        _ => ApiError::Other(message),
    }
}

fn spec(v: &Value) -> RoundSpec {
    RoundSpec {
        model: text(&v["model"]).unwrap_or_default(),
        effort: text(&v["effort"]),
        max_tokens: v["maxTokens"].as_u64(),
        system: text(&v["system"]),
        one_shot: v["cacheMode"] == "oneShot",
    }
}

fn policy(v: &Value) -> Option<RetryPolicy> {
    Some(RetryPolicy {
        max_attempts: v["maxAttempts"].as_u64()? as u32,
        base_ms: v["baseMs"].as_u64()?,
        cap_ms: v["capMs"].as_u64()?,
        jitter: Arc::new(|| 1.0),
    })
}

fn usage(v: &Value) -> RoundUsage {
    let n = |key: &str| v[key].as_u64().unwrap_or(0);
    RoundUsage {
        input: n("input"),
        output: n("output"),
        cache_read: n("cacheRead"),
        cache_write: n("cacheWrite"),
        cache_write_1h: n("cacheWrite1h"),
    }
}

fn calibration(v: &Value) -> Calibration {
    Calibration { chars_per_token: v["charsPerToken"].as_f64().unwrap_or(4.0), calibrated: v["calibrated"] == true }
}

fn compaction(c: Compaction) -> Value {
    json!({
        "messages": js::stringify(&wire::messages(&c.messages)),
        "before": c.before, "after": c.after, "droppedMessages": c.dropped_messages,
    })
}

struct Scripted<'a> {
    script: &'a [Value],
    next: usize,
    tokens: Vec<String>,
}

#[async_trait::async_trait]
impl Round for Scripted<'_> {
    type Output = String;
    async fn run(&mut self, token: &str) -> Result<String, ApiError> {
        self.tokens.push(token.to_string());
        let step = self.script.get(self.next).cloned().unwrap_or(Value::Null);
        self.next += 1;
        match text(&step["ok"]) {
            Some(ok) => Ok(ok),
            None => Err(error_from(&step)),
        }
    }
}

struct ScriptedHooks<'a> {
    case: &'a Value,
    notices: std::sync::Mutex<Vec<Value>>,
}

#[async_trait::async_trait]
impl RetryHooks for ScriptedHooks<'_> {
    async fn renew_token(&self, _: &str) -> Result<Option<String>, ApiError> {
        Ok(text(&self.case["renew"]))
    }
    fn on_retry(&self, notice: RetryNotice) {
        if let Ok(mut notices) = self.notices.lock() {
            notices.push(serde_json::to_value(notice).unwrap_or(Value::Null));
        }
    }
    async fn on_saturated(&self, _: &str, _: Option<i64>) -> Option<i64> {
        self.case["saturatedUntil"].as_i64()
    }
    async fn on_account_exhausted(&self, _: &str, _: Option<i64>) -> Result<Option<String>, ApiError> {
        match text(&self.case["switchThrows"]) {
            Some(error) => Err(ApiError::Other(error)),
            None => Ok(text(&self.case["switchTo"])),
        }
    }
    fn is_credit_exhausted(&self, status: u16, body: &str) -> bool {
        Rpc.is_credit_exhausted(status, body)
    }
}

async fn run(engine: &Engine, c: &Value) -> Value {
    let a = &c["args"];
    let s = |i: usize| a[i].as_str().unwrap_or_default();
    let n = |i: usize| a[i].as_u64().unwrap_or(0) as usize;
    let f = |i: usize| a[i].as_f64().unwrap_or(0.0);
    let handler = Events { abort_on: None, signal: AbortSignal::default() };
    match c["op"].as_str().unwrap_or_default() {
        "splitLongWindow" => {
            let (model, long) = long_window::split_long_window(s(0));
            json!({ "model": model, "longWindow": long })
        }
        "betaHeader" => long_window::beta_header(a[0] == true).into(),
        "spiegaErrore" => long_window::explain_error(n(0) as u16, s(1), s(2)).into(),
        "droppedNotice" => {
            user_words::dropped_notice(n(0), &person_words(&a[1]).unwrap_or_default(), n(2)).into()
        }
        "wordsInHistory" => json!(user_words::words_in_history(&messages(&a[0]))),
        "wordsNotIn" => {
            let kept = messages(&a[1]);
            json!(user_words::words_not_in(&person_words(&a[0]).unwrap_or_default(), &kept.iter().collect::<Vec<_>>()))
        }
        "personWordsOfThread" => json!(history_source::person_words(a[0].as_array().map_or(&[], Vec::as_slice))),
        "orphanToolUseIds" => json!(repair::orphan_tool_use_ids(&messages(&a[0]))),
        "pruneDanglingToolUses" => {
            let mut history = messages(&a[0]);
            repair::prune_dangling_tool_uses(&mut history);
            js::stringify(&wire::messages(&history)).into()
        }
        "compactionThresholds" => {
            let (at, to) = compaction_thresholds(f(0), a[1] == true, a[2].as_f64());
            json!({ "compactAt": at, "compactTo": to })
        }
        "charsPerTokenFrom" => chars_per_token_from(f(0), f(1)).into(),
        "promptTooLong" => prompt_too_long(s(0)).map_or(Value::Null, |(t, m)| json!({ "tokens": t, "max": m })),
        "clipToolResult" => clip_tool_result(s(0), n(1), n(2)).into(),
        "estimateChars" => estimate_chars(&messages(&a[0]), n(1)).into(),
        "estimateTokens" => estimate_tokens_with(&messages(&a[0]), n(1), f(2), engine).into(),
        "compact" => {
            let o = &a[1];
            let options = CompactOptions {
                window_tokens: o["windowTokens"].as_f64(),
                overhead_chars: o["overheadChars"].as_u64().unwrap_or(0) as usize,
                chars_per_token: o["charsPerToken"].as_f64(),
                compact_at: o["compactAt"].as_f64(),
                compact_to: o["compactTo"].as_f64(),
                clip_at: o["clipAt"].as_f64(),
            };
            compaction(compact_with_words(&messages(&a[0]), options, person_words(&o["personWords"]).as_deref(), engine))
        }
        "compactToBudget" => compaction(compact_to_budget(&messages(&a[0]), a[1].as_u64().unwrap_or(0), person_words(&a[2]).as_deref(), engine)),
        "windowFor" => window_for(s(0), engine.host.as_ref()).into(),
        "enforceImageHistoryBudget" => {
            let history = messages(&a[0]);
            let out = enforce_image_history_budget(&history, engine);
            json!({ "changed": out.is_some(), "messages": js::stringify(&wire::messages(&out.unwrap_or(history))) })
        }
        "stripAllImages" => js::stringify(&wire::messages(&strip_all_images(&messages(&a[0]), engine))).into(),
        "historyFromPersistedThread" => {
            let thread: Vec<PersistedTurn> = a[0].as_array().into_iter().flatten().map(PersistedTurn::from_value).collect();
            let out = history_from_persisted_thread(&thread, n(1), a[2].as_u64(), engine.host.as_ref(), engine);
            js::stringify(&wire::messages(&out)).into()
        }
        "rehydrateHistory" => {
            let store: Option<&dyn ThreadStore> = if a[1] == true { Some(&Rpc) } else { None };
            let out = rehydrate_history(store, s(0), 1, Some(REHYDRATE_WINDOW_TOKENS), engine.host.as_ref(), engine);
            js::stringify(&wire::messages(&out)).into()
        }
        "apiToolName" => api_tool_name(a[0].as_str()).into(),
        "apiToolId" => api_tool_id(s(0)).into(),
        "parseRetryAfter" => json!(parse_retry_after(a[0].as_str(), a[1].as_i64().unwrap_or(0))),
        "backoffMs" => policy(&a[1]).map_or(Value::Null, |p| backoff_ms(n(0) as u32, &p, a[2].as_i64()).into()),
        "exhaustedMessage" => exhausted_message(s(0), n(1) as u32, a[2].as_i64().unwrap_or(0)).into(),
        "classifyFailure" => match classify_failure(&error_from(&a[0]), &|st, b| Rpc.is_credit_exhausted(st, b)) {
            RetryVerdict::Retry { reason, retry_after_ms } => {
                json!({ "kind": "retry", "reason": reason, "retryAfterMs": retry_after_ms })
            }
            RetryVerdict::Reauth { reason } => json!({ "kind": "reauth", "reason": reason }),
            RetryVerdict::GiveUp => json!({ "kind": "give-up" }),
        },
        "retryRound" => {
            let case = &a[0];
            let script = case["script"].as_array().cloned().unwrap_or_default();
            let mut round = Scripted { script: &script, next: 0, tokens: Vec::new() };
            let hooks = ScriptedHooks { case, notices: Default::default() };
            let Some(policy) = policy(&case["policy"]) else { return Value::Null };
            let mut token = "t0".to_string();
            let outcome = retry_round(&mut round, &mut token, &policy, None, &hooks).await;
            let notices = hooks.notices.lock().map(|n| n.clone()).unwrap_or_default();
            let mut v = json!({ "tokens": round.tokens, "notices": notices, "last": token });
            match outcome {
                Ok(ok) => v["ok"] = ok.into(),
                Err(e) => v["error"] = error_value(&e),
            }
            v
        }
        "forApi" => {
            let history = messages(&json!([{ "role": "assistant", "content": a[0] }]));
            let blocks = match history.first().map(|m| &m.content) {
                Some(topics_server_native_agent::api::Content::Blocks(b)) => for_api(b),
                _ => Vec::new(),
            };
            js::stringify(&Value::Array(blocks.iter().map(wire::block).collect())).into()
        }
        "roundEnd" => {
            let details = a[3].as_object().map(|d| StopDetails {
                category: d.get("category").and_then(text),
                explanation: d.get("explanation").and_then(text),
            });
            json!(round_end(a[0].as_str(), n(1), n(2), details.as_ref()))
        }
        "toProviderUsage" => json!(to_provider_usage(usage(&a[0]))),
        "formatNativeRoundLog" => format_native_round_log(
            a[0]["at"].as_str().unwrap_or_default(),
            a[0]["sessionId"].as_str(),
            a[0]["round"].as_u64().unwrap_or(0),
            usage(&a[0]["usage"]),
            a[0]["compacted"] == true,
        )
        .into(),
        "toolResultContent" => {
            let mut out = result_of(&a[0]);
            out.images = a[0]["images"].as_array().map(|all| {
                all.iter().filter_map(|i| serde_json::from_value::<ToolImage>(i.clone()).ok()).collect()
            });
            js::stringify(&tool_result_content(engine, &out).await).into()
        }
        "contextFullMessage" => context_full_message(f(0), f(1), n(2) as u32).into(),
        "overheadCharsFor" => {
            overhead_chars_for(a[0].as_array().map_or(&[][..], Vec::as_slice), a[1].as_str(), s(2)).into()
        }
        "calibrateFrom" => {
            let mut c = calibration(&a[0]);
            let u = usage(&a[2]);
            calibrate_from(&mut c, n(1), u.input + u.cache_read + u.cache_write, &messages(&a[3]), engine);
            json!({ "charsPerToken": c.chars_per_token, "calibrated": c.calibrated })
        }
        "compactIfNeeded" | "recoverFromFullContext" | "recoverFromImageFailure" => {
            let mut history = messages(&a["history"]);
            let mut c = calibration(&a["calibration"]);
            let mut state = RecoveryState {
                attempts: a["attempts"].as_u64().unwrap_or(0) as u32,
                images_stripped: a["imagesStripped"] == true,
            };
            let words = person_words(&a["personWords"]);
            let context = WindowContext {
                person_words: words.as_deref(),
                window_tokens: a["windowTokens"].as_f64().unwrap_or(0.0),
                overhead_chars: a["overheadChars"].as_u64().unwrap_or(0) as usize,
                session_id: None,
                notes: engine,
                handler: &handler,
            };
            let aborted = a["aborted"] == true;
            let (result, error) = match a["op"].as_str().unwrap_or_default() {
                "compactIfNeeded" => (compact_if_needed(&mut history, c, a["capTokens"].as_f64(), &context), None),
                "recoverFromFullContext" => {
                    let sent = a["sentChars"].as_u64().unwrap_or(0) as usize;
                    let r = recover_from_full_context(error_from(&a["error"]), &mut history, sent, &mut c, &mut state, aborted, &context);
                    (r.is_ok(), r.err())
                }
                _ => {
                    let r = recover_from_image_failure(error_from(&a["error"]), &mut history, &mut state, aborted, &context);
                    (r.is_ok(), r.err())
                }
            };
            json!({
                "result": result,
                "error": error.map(|e| e.message().to_string()),
                "history": js::stringify(&wire::messages(&history)),
                "charsPerToken": c.chars_per_token, "calibrated": c.calibrated, "attempts": state.attempts,
            })
        }
        "buildRoundRequest" => {
            let mut history = messages(&a["history"]);
            let tools = a["tools"].as_array().cloned().unwrap_or_default();
            let (body, long) = build_round_request(engine, &spec(a), &mut history, tools);
            json!({ "body": js::stringify(&body), "longWindow": long, "history": js::stringify(&wire::messages(&history)) })
        }
        "pingPromptCache" => {
            let history = messages(&a["history"]);
            let tools = a.get("tools").map(|t| specs(t.clone()));
            match ping_prompt_cache(engine, &spec(a), &history, tools, "tok", a["workspace"].as_str()).await {
                Ok((input, read, write)) => json!({ "input": input, "cacheRead": read, "cacheWrite": write }),
                Err(e) => json!({ "error": e.message() }),
            }
        }
        "probeModel" => probe_model(engine, s(0), 5_000).await.into(),
        "turn" => turn(engine, a).await,
        other => json!({ "unknownOp": other }),
    }
}

async fn turn(engine: &Engine, a: &Value) -> Value {
    let signal = AbortSignal::default();
    let handler = Arc::new(Events { abort_on: text(&a["abortOn"]), signal: signal.clone() });
    let steer: Vec<Value> = a["steer"].as_array().cloned().unwrap_or_default();
    let steer = std::sync::Mutex::new(steer.into_iter());
    let tools = a.get("tools").map(|t| specs(t.clone()));
    let hooks: Arc<dyn HookRunner> = Arc::new(Rpc);
    let requests: Arc<std::sync::atomic::AtomicU32> = Default::default();
    let counted = Arc::clone(&requests);
    let usages: Arc<std::sync::Mutex<Vec<Value>>> = Default::default();
    let seen = Arc::clone(&usages);
    let spec = spec(a);
    let options = AgentTurnOptions {
        model: spec.model,
        effort: spec.effort,
        max_tokens: spec.max_tokens,
        system: spec.system,
        one_shot: spec.one_shot,
        tools: tools.map(|t| Arc::new(move || t.clone()) as _),
        allow_tool: a["denyTools"].as_array().cloned().map(|denied| {
            Arc::new(move |name: &str| !denied.iter().any(|d| d == name)) as _
        }),
        on_request_start: Some(Arc::new(move || {
            counted.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        })),
        tool_context: ToolContext {
            workspace: text(&a["workspace"]).unwrap_or_default(),
            signal: Some(signal.clone()),
            ..ToolContext::default()
        },
        autonomy: serde_json::from_value(a["autonomy"].clone()).ok(),
        hooks: (a["hooks"] == true).then_some(hooks),
        session_id: text(&a["sessionId"]),
        topics: a.get("topics").cloned(),
        signal: Some(signal),
        on_round_usage: Some(Arc::new(move |u| {
            if let Ok(mut all) = seen.lock() {
                all.push(json!(u));
            }
        })),
        retry_policy: policy(&a["retryPolicy"]),
        headers_timeout_ms: a["headersTimeoutMs"].as_u64(),
        person_words: person_words(&a["personWords"]),
        compact_at_tokens: a["compactAtTokens"].as_f64(),
        reminder: text(&a["reminder"]),
        take_steer: Some(Arc::new(move || {
            let next = steer.lock().ok().and_then(|mut s| s.next()).unwrap_or_else(|| json!([]));
            match text(&next["throws"]) {
                Some(error) => Err(error),
                None => Ok(serde_json::from_value(next).unwrap_or_default()),
            }
        })),
    };
    let mut history = messages(&a["history"]);
    let mut c = Calibration::default();
    let mut tracker = Rpc;
    let delegation: Option<&mut dyn DelegationTracker> = Some(&mut tracker);
    let outcome = run_agent_turn(engine, options, &mut history, &mut c, delegation, handler).await;
    let mut v = json!({
        "history": js::stringify(&wire::messages(&history)),
        "charsPerToken": c.chars_per_token,
        "requests": requests.load(std::sync::atomic::Ordering::Relaxed),
        "roundUsage": usages.lock().map(|u| u.clone()).unwrap_or_default(),
    });
    match outcome {
        Ok(o) => {
            v["turnEnd"] = json!(o.turn_end);
            v["text"] = o.text.into();
            v["usage"] = json!(o.usage);
        }
        Err(e) => v["error"] = error_value(&e),
    }
    v
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let engine = Engine { host: Arc::new(Rpc), deps: Arc::new(Rpc), client: reqwest::Client::new() };
    loop {
        let command = read();
        let out = run(&engine, &command).await;
        say(&json!({ "done": out }));
    }
}
