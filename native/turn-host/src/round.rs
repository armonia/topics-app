//! One round of the turn: the request, its stream folded into blocks, and the
//! attempts it takes (port of `buildRoundRequest`, `streamOnce` and
//! `retryRound`). The loop over the rounds is in `turn.rs`, the decisions on a
//! failure in `retry.rs`.

use crate::auth;
use crate::compaction;
use crate::retry::{self, Action, Attempts, Failure};
use crate::sse::{Frames, Round, Step};
use crate::thinking;
use crate::turn::{log, now_ms, Ctl, Emit, IDENTITY};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::watch;

const API_VERSION: &str = "2023-06-01";
const LONG_WINDOW_SUFFIX: &str = "[1m]";
const BETA_OAUTH: &str = "oauth-2025-04-20";
const BETA_1M: &str = "context-1m-2025-08-07";
pub const DEFAULT_MAX_TOKENS: u64 = 64_000;

/// `modelMaxOutputTokens` of the server (`lib/native-parity.ts`): the models that take less than 128k.
pub fn model_max_output_tokens(model: &str) -> u64 {
    static SMALLER: std::sync::LazyLock<[(regex::Regex, u64); 3]> = std::sync::LazyLock::new(|| {
        [
            (r"(?:opus|sonnet|haiku)-4-5(?:\D|$)|sonnet-4(?:-0)?(?:-\d{8})?$|3-7-sonnet", 64_000),
            (r"opus-4(?:-[01])?(?:-\d{8})?$", 32_000),
            (r"3-5-haiku", 8_192),
        ]
        .map(|(re, max)| (regex::Regex::new(re).expect("a literal pattern"), max))
    });
    let lower = model.trim().to_lowercase();
    let bare = lower.split('[').next().unwrap_or("");
    SMALLER.iter().find(|(re, _)| re.is_match(bare)).map_or(128_000, |(_, max)| *max)
}

/// Did the API, or a gateway in front of it, refuse `eager_input_streaming`? From
/// then on this process asks without it: a command shows whole, and the turn runs.
static EAGER_INPUT_REFUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const EAGER_INPUT: &str = "eager_input_streaming";

fn without_eager_input(tools: &mut [Value]) {
    for tool in tools.iter_mut().filter_map(Value::as_object_mut) {
        tool.shift_remove(EAGER_INPUT);
    }
}

/// Is this failure that refusal, seen for the first time?
fn refused_eager_input(failure: &Failure) -> bool {
    matches!(failure, Failure::Http { status: 400, body, .. } if body.contains(EAGER_INPUT)) && !EAGER_INPUT_REFUSED.swap(true, std::sync::atomic::Ordering::Relaxed)
}

/// The request body of one round (`buildRoundRequest`): the keys in its order,
/// the system and tool marks set here, the message mark already in place
/// (`cache::mark_history`). The tools are this history's deferred list.
/// `max_tokens` is the turn's cap now, which a cut round can have raised.
pub fn build_body(spec: &Value, history: &[Value], max_tokens: u64) -> (Value, bool) {
    let model = spec["model"].as_str().unwrap_or("");
    let (bare, long_window) = match model.strip_suffix(LONG_WINDOW_SUFFIX) {
        Some(b) => (b, true),
        None => (model, false),
    };
    let cfg = thinking::config_for(bare, spec["effort"].as_str());
    let mut system = vec![json!({"type":"text","text":IDENTITY})];
    if let Some(extra) = spec["system"].as_str().filter(|s| !s.is_empty()) {
        system.push(json!({"type":"text","text":extra}));
    }
    crate::cache::mark_system(&mut system, crate::cache::mark_for(spec));
    let mut body = json!({
        "model": bare,
        "max_tokens": max_tokens.max(u64::from(cfg.min_max_tokens)).min(model_max_output_tokens(bare)),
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
    if EAGER_INPUT_REFUSED.load(std::sync::atomic::Ordering::Relaxed) {
        without_eager_input(&mut tools);
    }
    crate::cache::mark_list(&mut tools, crate::cache::mark_for(spec));
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    (body, long_window)
}

/// Why a round did not produce a `Round`.
pub enum RoundErr {
    Aborted(String),
    Failed(Failure),
}

/// Whole seconds since `sent_at`, rounded as the server's loop rounds them.
fn held_secs(sent_at: u64) -> u64 {
    (now_ms().saturating_sub(sent_at) + 500) / 1000
}

/// `spiegaErrore`: the API's words, but for the long window a subscription does
/// not serve: that one says what to pick instead, since the turn has already started.
fn explained(status: u16, detail: &str, model: &str) -> String {
    let first = |n: usize| detail.chars().take(n).collect::<String>();
    if status != 400 || !detail.to_lowercase().contains("long context beta") {
        return format!("API {status}: {}", first(300));
    }
    let bare = model.strip_suffix(LONG_WINDOW_SUFFIX).unwrap_or(model);
    format!(
        "API 400: questo abbonamento non serve la finestra lunga per {bare}. Scegli lo stesso modello senza la variante 1M, oppure una famiglia che la regge (opus-5 e sonnet-5 la reggono, haiku no). Risposta dell'API: {}",
        first(200)
    )
}

/// How a request's wait for headers ended.
enum Sent {
    Answered(reqwest::Response),
    Unreachable(reqwest::Error),
    /// No headers in time: the socket is dropped, the round tries again on a new one.
    Silent,
    Aborted,
}

/// Waits for the headers up to `bound`. When it runs out the account engine is
/// asked once: a hold it logged since the request left extends the wait on the
/// same socket to the end of that hold plus the same bound, once.
async fn send_bounded(client: &reqwest::Client, req: reqwest::RequestBuilder, dashboard: Option<&str>, bound: std::time::Duration, abort: &mut watch::Receiver<Option<String>>) -> Sent {
    let sent_at = now_ms();
    let send = req.send();
    tokio::pin!(send);
    let cut = async {
        tokio::time::sleep(bound).await;
        let until = crate::engine::hold_until(client, dashboard, sent_at).await;
        let left = (until + bound.as_millis() as u64).saturating_sub(now_ms());
        if until > 0 && left > 0 {
            log(&format!("no response headers after {}s: the account engine holds requests until {}: waiting on the same socket", held_secs(sent_at), compaction::iso_now(until)));
            tokio::time::sleep(std::time::Duration::from_millis(left)).await;
        }
    };
    tokio::select! {
        r = &mut send => match r {
            Ok(res) => Sent::Answered(res),
            Err(e) => Sent::Unreachable(e),
        },
        _ = abort.changed() => Sent::Aborted,
        _ = cut => Sent::Silent,
    }
}

/// The line the keep-alive puts after the history. Nobody answers it: the request is dropped at `message_start`.
const KEEP_ALIVE_PROMPT: &str = "(prompt cache keep-alive, no answer needed)";
/// How long a keep-alive may take: it is a refresh, never worth a stuck socket.
const KEEP_ALIVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The request of one body, with the headers every call to the API carries.
fn request(client: &reqwest::Client, spec: &Value, base: &str, token: &str, body: &Value, long_window: bool) -> reqwest::RequestBuilder {
    let req = client
        .post(format!("{base}/v1/messages"))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {token}"))
        .header("anthropic-version", API_VERSION)
        .header("anthropic-beta", if long_window { format!("{BETA_OAUTH},{BETA_1M}") } else { BETA_OAUTH.to_string() })
        .header("user-agent", auth::user_agent(&auth::home()))
        .body(body.to_string());
    match auth::cwd_header(spec["workspace"].as_str().unwrap_or(""), base) {
        Some(v) => req.header("x-topics-cwd", v),
        None => req,
    }
}

/// `pingPromptCache`: the turn's own prefix sent again with one short user line
/// after it, so the API reads it from the cache and its lifetime starts over.
/// The breakpoints stay where the turn's rounds put them. The stream is dropped at
/// `message_start`, which carries the usage: the model writes nothing.
pub async fn keep_alive(client: &reqwest::Client, spec: &Value, token: &str) -> Result<crate::sse::Usage, String> {
    let mut history: Vec<Value> = spec["history"].as_array().cloned().unwrap_or_default();
    let oldest_image = crate::images::oldest_message(&history);
    crate::cache::mark_history(&mut history);
    crate::cache::mark_before(&mut history, oldest_image);
    let (mut body, long_window) = build_body(spec, &history, 1);
    if let Some(messages) = body["messages"].as_array_mut() {
        messages.push(json!({"role":"user","content":KEEP_ALIVE_PROMPT}));
    }
    let base = auth::base_url(&auth::home());
    let ping = async {
        let res = request(client, spec, &base, token, &body, long_window).send().await.map_err(|e| format!("API unreachable at {base}: {e}"))?;
        if !res.status().is_success() {
            let status = res.status().as_u16();
            let detail: String = res.text().await.unwrap_or_default().chars().take(300).collect();
            return Err(format!("keep-alive answered {status} from {base}: {detail}"));
        }
        let (mut frames, mut round, mut stream) = (Frames::default(), Round::default(), res.bytes_stream());
        while let Some(chunk) = stream.next().await {
            for ev in frames.push(&chunk.map_err(|e| format!("stream dropped: {e}"))?) {
                round.fold(&ev);
                if ev["type"] == "message_start" {
                    return Ok(round.usage);
                }
            }
        }
        Err("keep-alive stream ended before message_start".to_string())
    };
    tokio::time::timeout(KEEP_ALIVE_TIMEOUT, ping).await.unwrap_or_else(|_| Err(format!("keep-alive got no answer in {}s", KEEP_ALIVE_TIMEOUT.as_secs())))
}

/// One request and its stream. Everything the stream says goes out through `emit`.
async fn stream_round(
    client: &reqwest::Client,
    spec: &Value,
    history: &[Value],
    max_tokens: u64,
    token: &str,
    mut abort: watch::Receiver<Option<String>>,
    emit: Emit<'_>,
) -> Result<Round, RoundErr> {
    let aborted = |a: &watch::Receiver<Option<String>>| RoundErr::Aborted(a.borrow().clone().unwrap_or_default());
    let base = auth::base_url(&auth::home());
    let url = format!("{base}/v1/messages");
    let (body, long_window) = build_body(spec, history, max_tokens);
    let req = request(client, spec, &base, token, &body, long_window);
    emit(json!({"e":"req","at":now_ms()}));
    let mut round = Round::default();
    let dashboard = crate::engine::dashboard(&base);
    let sent_at = now_ms();
    let res = match send_bounded(client, req, dashboard.as_deref(), retry::HEADERS_TIMEOUT, &mut abort).await {
        Sent::Answered(r) => r,
        Sent::Aborted => return Err(aborted(&abort)),
        Sent::Silent => {
            return Err(RoundErr::Failed(Failure::Transport {
                headers_timeout: true,
                message: format!("API did not answer at {url}: no response headers within {}s", held_secs(sent_at)),
            }))
        }
        Sent::Unreachable(e) => {
            return Err(RoundErr::Failed(Failure::Transport { headers_timeout: false, message: format!("API unreachable at {url}: {e}") }))
        }
    };
    if !res.status().is_success() {
        let (status, answered_at) = (res.status().as_u16(), now_ms());
        let retry_after = retry::parse_retry_after(res.headers().get("retry-after").and_then(|v| v.to_str().ok()), answered_at);
        let detail = res.text().await.unwrap_or_default();
        let shown: String = detail.chars().take(300).collect();
        // Host only, never the token: tells whether the account engine answered.
        let host = base.split_once("://").map_or(base.as_str(), |(_, rest)| rest).split('/').next().unwrap_or("");
        log(&format!("API {status} from {host}: {}", shown.chars().take(200).collect::<String>()));
        // A hold that ran out with no account free: another attempt would park for another hold.
        // Any other 429 is a passing limit upstream, retried as usual.
        if status == 429 && crate::engine::just_gave_up(client, dashboard.as_deref(), sent_at, answered_at).await {
            return Err(RoundErr::Failed(Failure::Final { message: format!("The account engine held this request {}s and no account freed up: {shown}", held_secs(sent_at)) }));
        }
        return Err(RoundErr::Failed(Failure::Http { status, retry_after_ms: retry_after, message: explained(status, &detail, spec["model"].as_str().unwrap_or("")), body: detail }));
    }
    let mut frames = Frames::default();
    let mut stream = res.bytes_stream();
    let mut being_written = crate::partial_args::BeingWritten::default();
    loop {
        tokio::select! {
            _ = abort.changed() => return Err(aborted(&abort)),
            chunk = stream.next() => {
                let Some(chunk) = chunk else { break };
                let chunk = match chunk {
                    Ok(c) => c,
                    Err(e) => {
                        let message = format!("stream dropped: {e}");
                        if !round.emitted {
                            return Err(RoundErr::Failed(Failure::Transport { headers_timeout: false, message }));
                        }
                        // With its stop reason the answer is whole: only the goodbye was lost.
                        if round.stop_reason.is_none() {
                            round.dropped = Some(message);
                        }
                        break;
                    }
                };
                for ev in frames.push(&chunk) {
                    for step in round.fold(&ev) {
                        match step {
                            Step::Text(d) => emit(json!({"e":"text","d":d})),
                            Step::Thinking(d) => emit(json!({"e":"think","d":d})),
                            Step::ThinkingStart => emit(json!({"e":"think_start"})),
                            Step::ThinkingEnd => emit(json!({"e":"think_end"})),
                            Step::ToolStart { id, name } => emit(json!({"e":"tool_start","id":id,"name":name,"args":{}})),
                            Step::ToolActivity(id) => being_written.fragment(&id, round.name_at(&ev["index"]), round.input_so_far(&ev["index"]), std::time::Instant::now()).into_iter().for_each(&mut *emit),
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
    if round.cut_open_thinking() {
        emit(json!({"e":"think_end"}));
    }
    let owed = round.pending_text();
    if !owed.is_empty() {
        emit(json!({"e":"text","d":owed}));
    }
    Ok(round)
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

/// The wait before going on after `drops` connections dropped in a row; the cause of a Stop ends it.
pub async fn wait_after_drop(drops: u32, ctl: &mut Ctl, emit: Emit<'_>) -> Result<(), String> {
    let (reason, max) = (retry::REASON_NETWORK, retry::MAX_DROPS);
    let delay_ms = retry::backoff_ms(drops, None, jitter());
    log(&format!("{reason}: stream dropped halfway, going on in {delay_ms}ms (attempt {}/{max})", drops + 1));
    emit(json!({"e":"retry","info":{"attempt":drops,"maxAttempts":max,"delayMs":delay_ms,"reason":reason}}));
    if ctl.pumped(sleep_unless_aborted(delay_ms, ctl.abort_tx.subscribe())).await {
        return Ok(());
    }
    Err(ctl.aborted().unwrap_or_default())
}

/// One round, tried again when the failure is the API's and not ours (`retryRound`).
pub async fn round_with_retry(
    client: &reqwest::Client,
    spec: &Value,
    history: &[Value],
    max_tokens: u64,
    token: &mut String,
    ctl: &mut Ctl,
    emit: Emit<'_>,
) -> Result<Round, RoundErr> {
    let started = std::time::Instant::now();
    let mut attempts = Attempts::new();
    loop {
        // A Stop that came while the credential or the plan was being read.
        if let Some(cause) = ctl.aborted() {
            return Err(RoundErr::Aborted(cause));
        }
        let work = stream_round(client, spec, history, max_tokens, token, ctl.abort_tx.subscribe(), &mut *emit);
        let failure = match ctl.pumped(work).await {
            Ok(round) => return Ok(round),
            Err(RoundErr::Aborted(c)) => return Err(RoundErr::Aborted(c)),
            Err(RoundErr::Failed(f)) => f,
        };
        if let Some(cause) = ctl.aborted() {
            return Err(RoundErr::Aborted(cause));
        }
        if refused_eager_input(&failure) {
            log(&format!("{EAGER_INPUT} refused: asking again without it, commands will show whole"));
            continue;
        }
        let max = retry::MAX_ATTEMPTS;
        match attempts.on_failure(&failure, started.elapsed().as_millis() as u64, jitter()) {
            Action::Fail { message } => return Err(RoundErr::Failed(with_message(failure, message))),
            Action::Reauth { attempt, reason } => {
                // A different token on disk is the renewal (the CLI rotated it); else renew this one.
                let renewed = ctl.pumped(auth::recover_after_401(client, token)).await.map_err(|message| RoundErr::Failed(Failure::Final { message }))?;
                match renewed {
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
                // Said before the plan's windows are read (up to 10 s): a caller whose time ends meanwhile has the reason.
                emit(json!({"e":"refused","reason":reason}));
                if let Some(next) = next_account(client, token, &reason, ctl).await.map_err(RoundErr::Failed)? {
                    *token = next;
                    log(&format!("{reason}: account spent, switching to the next one (attempt {}/{max})", attempt + 1));
                    emit(json!({"e":"retry","info":{"attempt":attempt,"maxAttempts":max,"delayMs":0,"reason":reason}}));
                    continue;
                }
                log(&format!("{reason}: retrying in {delay_ms}ms (attempt {}/{max})", attempt + 1));
                emit(json!({"e":"retry","info":{"attempt":attempt,"maxAttempts":max,"delayMs":delay_ms,"reason":reason}}));
                if !ctl.pumped(sleep_unless_aborted(delay_ms, ctl.abort_tx.subscribe())).await {
                    return Err(RoundErr::Aborted(ctl.aborted().unwrap_or_default()));
                }
            }
        }
    }
}

/// Is the account behind this failure spent, and who takes the round then?
/// `None` = not spent, or nobody to switch to on a credit refusal: wait and try
/// again. A 429 with a published end is a clock, not a backoff: with no account
/// to switch to the round ends now, with the hour in the message.
async fn next_account(client: &reqwest::Client, token: &str, reason: &str, ctl: &mut Ctl) -> Result<Option<String>, Failure> {
    let mut spent_until = None;
    if reason == retry::REASON_429 {
        let until = ctl.pumped(crate::usage::saturation_hold(client, token)).await;
        spent_until = until.filter(|u| *u > now_ms() + retry::CAP_MS);
    }
    if spent_until.is_none() && reason != retry::REASON_CREDIT {
        return Ok(None);
    }
    let next = ctl.pumped(auth::switch_account(client, token, spent_until)).await.map_err(|message| Failure::Final { message })?;
    match (next, spent_until) {
        (None, Some(until)) => Err(Failure::Final { message: format!("API 429: usage window exhausted, resets at {}", compaction::iso_now(until)) }),
        (next, _) => Ok(next),
    }
}

fn with_message(f: Failure, message: String) -> Failure {
    match f {
        Failure::Final { .. } => Failure::Final { message },
        Failure::Http { status, retry_after_ms, body, .. } => Failure::Http { status, retry_after_ms, body, message },
        Failure::Stream { error_type, emitted, .. } => Failure::Stream { error_type, emitted, message },
        Failure::Transport { headers_timeout, .. } => Failure::Transport { headers_timeout, message },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CHAT-CACHE-01, NATIVE-EFFORT-01, NATIVE-SHAPE-01, RT-05
    #[test]
    fn body_matches_the_bun_builder_for_a_5_family_model() {
        let spec = json!({"model":"claude-sonnet-5-5[1m]","effort":"high","system":"S","history":[{"role":"user","content":"hi"}]});
        let (body, long) = build_body(&spec, spec["history"].as_array().unwrap(), DEFAULT_MAX_TOKENS);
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
        let (body, _) = build_body(&json!({"model":"claude-haiku-4-5","effort":"medium"}), &[], 2_000);
        assert_eq!(body["max_tokens"], 8_096);
    }

    /// A dashboard whose engine logged a hold ending `hold_ms` from now, or none; and an API that answers after `delay_ms`.
    async fn headers_wait(hold_ms: Option<u64>, delay_ms: u64) -> &'static str {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let until = hold_ms.map(|ms| now_ms() + ms);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let events = until.map(|u| json!([{"type":"cap-hold","ts":now_ms(),"until":u}])).unwrap_or(json!([]));
                    let body = json!({ "recentEvents": events }).to_string();
                    if buf[..n].starts_with(b"POST") {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    }
                    let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                });
            }
        });
        let client = reqwest::Client::new();
        let (_tx, mut abort) = watch::channel(None);
        let bound = std::time::Duration::from_millis(300);
        match send_bounded(&client, client.post(&base).body("x"), Some(&base), bound, &mut abort).await {
            Sent::Answered(_) => "answered",
            Sent::Silent => "silent",
            _ => "other",
        }
    }

    #[test]
    fn headers_that_do_not_come_are_waited_past_the_bound_only_while_the_engine_holds_requests() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            assert_eq!(headers_wait(None, 900).await, "silent");
            // The hold outlasts the answer by seconds: a loaded runner that answers late is still inside it.
            assert_eq!(headers_wait(Some(5_000), 900).await, "answered");
            // Extended once, to the end of the hold plus one bound.
            assert_eq!(headers_wait(Some(400), 3_000).await, "silent");
        });
    }

    /// @covers STREAMDROP-01
    #[test]
    fn a_stop_during_the_wait_after_a_drop_ends_it_at_once() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let began = std::time::Instant::now();
            assert_eq!(wait_after_drop(1, &mut Ctl::idle(), &mut |_| {}).await, Ok(()));
            assert!(began.elapsed().as_millis() >= 375, "{:?}", began.elapsed());

            let (pipe, mut ctl) = Ctl::piped();
            let began = std::time::Instant::now();
            // The person presses Stop as soon as the wait is on screen.
            let mut emit = |_: Value| pipe.send(crate::turn::Control::Abort("user".into())).unwrap();
            assert_eq!(wait_after_drop(2, &mut ctl, &mut emit).await, Err("user".to_string()));
            assert!(began.elapsed().as_millis() < 750, "the second wait is 750 ms at least: {:?}", began.elapsed());
        });
    }

    /// What a turn has said when, after a refusal with `status`, it either asks for the plan's windows (never answered here) or announces its wait.
    async fn said_after(status: u16) -> Vec<Value> {
        use std::sync::{Arc, Mutex};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::env::set_var("ANTHROPIC_BASE_URL", &base);
        std::env::set_var("OAUTH_USAGE_URL_OVERRIDE", format!("{base}/usage"));
        let moment = Arc::new(tokio::sync::Notify::new());
        let asked = moment.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let asked = asked.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if buf[..n].starts_with(b"GET /usage") {
                        asked.notify_one();
                        std::future::pending::<()>().await;
                    }
                    let _ = socket.write_all(format!("HTTP/1.1 {status} Refused\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}").as_bytes()).await;
                });
            }
        });
        let said = Arc::new(Mutex::new(Vec::new()));
        let (heard, waits) = (said.clone(), moment.clone());
        let mut emit = move |e: Value| {
            if e["e"] == "retry" {
                waits.notify_one();
            }
            heard.lock().unwrap().push(e);
        };
        let spec = json!({"model":"claude-sonnet-5-5","history":[{"role":"user","content":"hi"}]});
        let (client, mut token, mut ctl) = (reqwest::Client::new(), "t".to_string(), Ctl::idle());
        let round = round_with_retry(&client, &spec, spec["history"].as_array().unwrap(), 100, &mut token, &mut ctl, &mut emit);
        tokio::select! {
            _ = round => panic!("the round ended"),
            _ = moment.notified() => {}
        }
        let events = said.lock().unwrap().clone();
        events.into_iter().filter(|e| e["e"] == "refused" || e["e"] == "retry").collect()
    }

    #[test]
    fn a_refusal_is_said_before_the_windows_are_read_and_an_overload_is_not_the_plans_limit() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            assert_eq!(said_after(429).await, [json!({"e":"refused","reason":"API 429"})]);
            let overloaded = said_after(529).await;
            assert_eq!(overloaded[0], json!({"e":"refused","reason":"API 529"}));
            assert_eq!(overloaded[1]["info"]["reason"], "API 529");
        });
    }
}
