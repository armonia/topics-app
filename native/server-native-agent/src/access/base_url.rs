//! Where the engine sends its requests (`base-url.ts`), and what the local
//! account engine behind that address says about itself.

use std::time::Duration;

use serde_json::Value;

use super::auth::{http_client, is_loopback};
use super::env::Env;

pub const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";
const TOPICS_CWD_HEADER: &str = "x-topics-cwd";
const SWITCHBOARD_DASHBOARD_URL: &str = "http://127.0.0.1:3335";
const ENGINE_STATUS_TIMEOUT: Duration = Duration::from_secs(3);
const HOLD_CLOCK_SLACK_MS: f64 = 2_000.0;
const CAP_EXHAUSTED_FRESH_MS: f64 = 5_000.0;

fn from_settings(env: &Env) -> Option<String> {
    let bytes = std::fs::read(env.home().join(".claude").join("settings.json")).ok()?;
    let parsed: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    let value = parsed.get("env")?.get("ANTHROPIC_BASE_URL")?.as_str()?.trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// The CLI's own order: the variable, `~/.claude/settings.json`, the API. Read
/// at every call, with no silent fallback when the address does not answer.
pub fn base_url(env: &Env) -> String {
    let from_env = env.var("ANTHROPIC_BASE_URL").map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let url = from_env.or_else(|| from_settings(env)).unwrap_or_else(|| DEFAULT_ANTHROPIC_BASE_URL.to_string());
    url.trim_end_matches('/').to_string()
}

pub fn messages_url(env: &Env) -> String {
    format!("{}/v1/messages", base_url(env))
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The header the account switcher files a request's budget under. Never sent to
/// api.anthropic.com: a local path is nobody's business there.
pub fn working_directory_header(workspace: Option<&str>, base: &str) -> Option<(&'static str, String)> {
    let workspace = workspace.filter(|w| !w.is_empty())?;
    (base != DEFAULT_ANTHROPIC_BASE_URL).then(|| (TOPICS_CWD_HEADER, encode_component(workspace)))
}

/// A page of the account engine's dashboard; `None` off this machine or unread.
async fn engine_get(env: &Env, path: &str) -> Option<Value> {
    let url = reqwest::Url::parse(&base_url(env)).ok()?;
    let host = url.host_str()?;
    if !is_loopback(host) {
        return None;
    }
    let dashboard = env.truthy("TOPICS_SWITCHBOARD_URL");
    if env.var("TOPICS_E2E").as_deref() == Some("1") && dashboard.is_none() {
        return None;
    }
    let base = env
        .var("TOPICS_SWITCHBOARD_URL")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| SWITCHBOARD_DASHBOARD_URL.to_string());
    let url = format!("{}{path}", base.trim_end_matches('/'));
    let res = http_client(&url).get(&url).timeout(ENGINE_STATUS_TIMEOUT).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    res.json::<Value>().await.ok()
}

/// The last events the engine logged, as `(type, ts, until)`.
async fn engine_events(env: &Env) -> Vec<Value> {
    engine_get(env, "/api/proxy-status")
        .await
        .and_then(|v| v.get("recentEvents").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

/// Whether the engine would pick an account right now; `None` when unknown.
pub async fn engine_has_free_account(env: &Env) -> Option<bool> {
    let page = engine_get(env, "/api/profiles").await?;
    let profiles = page.get("profiles")?.as_array().filter(|p| !p.is_empty())?;
    let yes = Some(&Value::Bool(true));
    Some(profiles.iter().any(|p| {
        p.get("limited") == Some(&Value::Bool(false))
            && p.get("disabled") != yes
            && p.get("expired") != yes
            && p.get("cap").and_then(|c| c.get("over")) != yes
    }))
}

/// Until when the engine is holding requests on purpose (a `cap-hold` logged
/// since our request left); 0 when it says nothing.
pub async fn engine_hold_until(env: &Env, since_ms: f64) -> f64 {
    let mut until = 0.0_f64;
    for e in engine_events(env).await {
        let (Some(ts), Some(end)) = (e.get("ts").and_then(Value::as_f64), e.get("until").and_then(Value::as_f64)) else {
            continue;
        };
        if e.get("type").and_then(Value::as_str) == Some("cap-hold") && ts >= since_ms - HOLD_CLOCK_SLACK_MS {
            until = until.max(end);
        }
    }
    until
}

/// Whether the 429 that arrived at `answered_at` is the engine giving up on a hold.
pub async fn engine_just_gave_up(env: &Env, since_ms: f64, answered_at: f64) -> bool {
    let from = since_ms.max(answered_at - CAP_EXHAUSTED_FRESH_MS) - HOLD_CLOCK_SLACK_MS;
    let to = answered_at + HOLD_CLOCK_SLACK_MS / 2.0;
    engine_events(env).await.iter().any(|e| {
        e.get("type").and_then(Value::as_str) == Some("cap-exhausted")
            && e.get("ts").and_then(Value::as_f64).is_some_and(|ts| ts >= from && ts <= to)
    })
}
