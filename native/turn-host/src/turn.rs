//! One text-only turn: request, stream, journal. The agent loop proper (tool
//! rounds, compaction, hooks, retry) is NOT ported: a stream that asks for a
//! tool ends the turn with an error, and the server only routes here a turn
//! that carries no tools (`hostChoice` in `detached-turn.ts`).

use crate::auth::{self, Credential};
use crate::sse::{Frames, Round, Step};
use crate::thinking;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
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
}

/// The journal sink of one turn: gets each event whole.
pub type Emit<'a> = &'a mut (dyn FnMut(Value) + Send);

/// The request body of one round (`buildRoundRequest`, without cache marks and tools).
pub fn build_body(spec: &Value) -> (Value, bool) {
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
    let mut body = json!({
        "model": bare,
        "max_tokens": asked.max(cfg.min_max_tokens),
        "stream": true,
        "messages": spec.get("history").cloned().unwrap_or_else(|| json!([])),
        "system": system,
    });
    if let Some(t) = cfg.thinking {
        body["thinking"] = t;
    }
    if let Some(o) = cfg.output_config {
        body["output_config"] = o;
    }
    (body, long_window)
}

enum Outcome {
    Done { round: Round },
    Aborted { text: String, cause: String },
    Failed(String),
}

async fn stream_round(
    client: &reqwest::Client,
    spec: &Value,
    token: &str,
    mut abort: watch::Receiver<Option<String>>,
    emit: Emit<'_>,
) -> Outcome {
    let home = auth::home();
    let base = auth::base_url(&home);
    let (body, long_window) = build_body(spec);
    let mut req = client
        .post(format!("{base}/v1/messages"))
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
    let send = req.send();
    tokio::pin!(send);
    let res = tokio::select! {
        r = &mut send => r,
        _ = abort.changed() => return Outcome::Aborted { text: String::new(), cause: abort.borrow().clone().unwrap_or_default() },
    };
    let res = match res {
        Ok(r) => r,
        Err(e) => return Outcome::Failed(format!("API request to {base} failed: {e}")),
    };
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Outcome::Failed(format!("API error {status}: {}", text.chars().take(500).collect::<String>()));
    }
    let mut frames = Frames::default();
    let mut stream = res.bytes_stream();
    loop {
        tokio::select! {
            _ = abort.changed() => {
                return Outcome::Aborted { text: round.text.clone(), cause: abort.borrow().clone().unwrap_or_default() };
            }
            chunk = stream.next() => {
                let Some(chunk) = chunk else { break };
                let chunk = match chunk { Ok(c) => c, Err(e) => return Outcome::Failed(format!("stream cut: {e}")) };
                for ev in frames.push(&chunk) {
                    match round.fold(&ev) {
                        Step::Text(d) => emit(json!({"e":"text","d":d})),
                        Step::Thinking(d) => emit(json!({"e":"think","d":d})),
                        Step::ThinkingStart => emit(json!({"e":"think_start"})),
                        Step::ThinkingEnd => emit(json!({"e":"think_end"})),
                        Step::Unsupported(what) => return Outcome::Failed(format!("the Rust turn host does not run {what} yet")),
                        Step::Error(m) => return Outcome::Failed(m),
                        Step::Nothing => {}
                    }
                }
            }
        }
    }
    Outcome::Done { round }
}

/// Runs the turn to its `end` line. Every line goes through `emit`.
pub async fn run(
    client: &reqwest::Client,
    mut spec: Value,
    mut controls: mpsc::UnboundedReceiver<Control>,
    emit: Emit<'_>,
) {
    let model = spec.get("model").cloned().unwrap_or(Value::Null);
    emit(json!({"e":"start","v":1,"pid":std::process::id(),"at":now_ms(),"model":model}));

    // Controls fold into one abort channel and the steer the turn never takes.
    let (abort_tx, abort_rx) = watch::channel::<Option<String>>(None);
    let mut steer_left: Vec<Value> = Vec::new();
    let mut abort_cause: Option<String> = None;

    let token = match auth::credential(&auth::home(), now_ms()) {
        Credential::Token(t) => Some(t),
        Credential::Missing => {
            emit(json!({"e":"error","msg":NO_CREDENTIAL}));
            None
        }
        Credential::Expired => {
            emit(json!({"e":"error","msg":"the Claude token is expired and the Rust turn host does not refresh it: use the Bun host"}));
            None
        }
    };

    if let Some(token) = token {
        let outcome = {
            let work = stream_round(client, &spec, &token, abort_rx, emit);
            tokio::pin!(work);
            loop {
                tokio::select! {
                    out = &mut work => break out,
                    Some(c) = controls.recv() => match c {
                        Control::Abort(cause) => { abort_cause.get_or_insert(cause.clone()); let _ = abort_tx.send(Some(cause)); }
                        Control::Steer(item) => steer_left.push(item),
                    },
                }
            }
        };
        match outcome {
            Outcome::Done { round } => {
                emit(json!({"e":"api_ok","at":now_ms()}));
                let u = round.usage;
                emit(json!({"e":"usage","u":{"input":u.input,"output":u.output,"cacheRead":u.cache_read,"cacheWrite":u.cache_write,"cacheWrite1h":u.cache_write_1h}}));
                if let Some(history) = spec.get_mut("history").and_then(Value::as_array_mut) {
                    history.push(json!({"role":"assistant","content":[{"type":"text","text":round.text}]}));
                }
                let end = match round.stop_reason.as_deref() {
                    Some("max_tokens") => "max_tokens",
                    _ => "end_turn",
                };
                emit(json!({"e":"done","m":{"result":round.text,"turnEnd":{"end":end},"usage":{
                    "inputTokens":u.input+u.cache_read+u.cache_write,"outputTokens":u.output,
                    "cacheRead":u.cache_read,"cacheCreation":u.cache_write,"cacheCreation1h":u.cache_write_1h}}}));
            }
            Outcome::Aborted { text, cause } => {
                emit(json!({"e":"aborted","m":{"result":text,"turnEnd":{"end":"cancelled","cause":cause}}}));
            }
            Outcome::Failed(msg) => emit(json!({"e":"error","msg":msg})),
        }
    }
    // A steer or abort that arrived while the last events were written.
    while let Ok(c) = controls.try_recv() {
        match c {
            Control::Abort(cause) => {
                abort_cause.get_or_insert(cause);
            }
            Control::Steer(item) => steer_left.push(item),
        }
    }

    let history = spec.get("history").cloned().unwrap_or_else(|| json!([]));
    let mut end = json!({
        "e":"end","history":history,
        "warm":{"model":model,"effort":spec.get("effort").cloned().unwrap_or(Value::Null),"tools":[]},
    });
    if !steer_left.is_empty() {
        end["steerLeft"] = Value::Array(steer_left);
    }
    if abort_cause.as_deref() == Some("user") {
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
        let (body, long) = build_body(&spec);
        assert!(long);
        assert_eq!(body["model"], "claude-sonnet-5-5");
        assert_eq!(body["max_tokens"], 64_000);
        assert_eq!(body["thinking"]["type"], "adaptive");
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["system"][1]["text"], "S");
        assert_eq!(body["messages"][0]["content"], "hi");
    }

    #[test]
    fn legacy_budget_lifts_a_small_cap() {
        let (body, _) = build_body(&json!({"model":"claude-haiku-4-5","effort":"medium","maxTokens":2000,"history":[]}));
        assert_eq!(body["max_tokens"], 8_096);
    }
}
