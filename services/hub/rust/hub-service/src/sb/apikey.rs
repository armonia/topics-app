//! API-key accounts as the last resort (routeApiFallback of api-accounts.mjs): when no OAuth account can serve a
//! `/v1/messages` request, the request goes out with an Anthropic API key, highest priority first. A key that is
//! refused for eligibility (401/402/403, or a 400 about billing/auth/workspace) moves to the next one, and rests
//! for `KEY_REST_MS`. When no key serves, the request goes back to the OAuth path, whose answer is the 429 with
//! the reset time: the key's own refusal ("credit balance is too low") is a 400 that no client reads as a quota,
//! so every session and sub-agent stopped dead on it until a person typed "resume" (cards d65fdf70, 072acb1b).
//! The accounts are `api-accounts.json`; the secrets stay in the Keychain (`cred::api_key`).
use super::Sb;
use super::proxy::HeaderVec;
use axum::body::Body;
use axum::http::Response;
use bytes::Bytes;
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct ApiAccount {
    pub name: String,
    pub service: String,
    pub account: String,
    pub workspace_id: Option<String>,
    pub priority: i64,
    pub disabled: bool,
}

pub fn is_api_route(url: &str) -> bool {
    let p = url.split('?').next().unwrap_or("");
    p == "/v1/messages" || p == "/v1/messages/count_tokens"
}

/// buildApiHeaders: no OAuth, the key in x-api-key, the oauth- betas dropped.
pub fn api_headers(orig: &HeaderVec, a: &ApiAccount, key: &str) -> HeaderVec {
    let mut h: HeaderVec = orig.iter().filter(|(k, _)| !matches!(k.as_str(), "authorization" | "x-api-key" | "anthropic-workspace-id" | "host" | "content-length")).cloned().collect();
    h.retain(|(k, _)| k != "anthropic-beta");
    if let Some((_, b)) = orig.iter().find(|(k, _)| k == "anthropic-beta") {
        let kept: Vec<&str> = b.split(',').map(|x| x.trim()).filter(|x| !x.is_empty() && !x.starts_with("oauth-")).collect();
        if !kept.is_empty() {
            h.push(("anthropic-beta".into(), kept.join(",")));
        }
    }
    h.push(("x-api-key".into(), key.into()));
    if let Some(w) = &a.workspace_id {
        h.push(("anthropic-workspace-id".into(), w.clone()));
    }
    h
}

fn eligibility_error(status: u16, body: &str) -> bool {
    if matches!(status, 401..=403) {
        return true;
    }
    if status != 400 {
        return false;
    }
    let l = body.to_lowercase();
    ["billing", "payment", "authentication", "invalid api key", "invalid_api_key", "invalid-api-key", "invalidapikey", "workspace", "organization", "permission", "credit", "spend limit", "spend_limit", "spendlimit", "rate limit", "rate_limit", "ratelimit"].iter().any(|w| l.contains(w))
}

/// How long a key refused for eligibility is not tried again: credit does not come back within a request, and
/// asking again on every request only adds a round trip before the 429.
pub const KEY_REST_MS: u64 = 30 * 60_000;

fn key_rest_ms() -> u64 {
    std::env::var("HUB_SERVICE_KEY_REST_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(KEY_REST_MS)
}

/// The `error.message` of an Anthropic error body, or the body itself when it is not one.
fn error_message(body: &str) -> String {
    serde_json::from_str::<Value>(body).ok().and_then(|v| v["error"]["message"].as_str().map(String::from)).unwrap_or_else(|| body.to_string())
}

/// At most one spend notice per window, so a busy night does not rewrite the entry every request.
pub const NOTICE_WINDOW_MS: u64 = 30 * 60_000;

/// The window, overridable by env so a test can expire it without waiting half an hour.
fn notice_window_ms() -> u64 {
    std::env::var("HUB_SERVICE_NOTICE_WINDOW_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(NOTICE_WINDOW_MS)
}

/// The "Ti aspetta" body: one entry (`key` makes the hub replace it, never duplicate it) naming the key and the caller.
pub fn spend_notice(key_name: &str, caller: &str) -> Value {
    serde_json::json!({
        "tipo": "spesa",
        "key": "api-key-fallback",
        "from": "hub-service",
        "title": "Il proxy dei modelli sta spendendo con la chiave API",
        "why": format!("Nessun abbonamento poteva servire la richiesta: risposta data dalla chiave API a pagamento \"{key_name}\". Chiamante: {caller}. Se il credito finisce le sessioni si fermano."),
    })
}

impl Sb {
    /// Tells "Ti aspetta" about the paid fallback, first time in each window. Never fails or delays the request:
    /// the POST runs on its own task and a failure only goes to the log.
    fn notify_api_spend(&self, key_name: &str, url: &str, headers: &HeaderVec) {
        use std::sync::atomic::Ordering;
        let Some(target) = self.cfg.attesa_url.clone() else { return };
        let now = super::acct::now_ms() as u64;
        let last = self.api_notice_at.load(Ordering::Relaxed);
        if last != 0 && now.saturating_sub(last) < notice_window_ms() {
            return;
        }
        // One POST at a time; the window only starts once the hub accepted the entry, so an outage retries.
        if self.api_notice_busy.swap(true, Ordering::AcqRel) {
            return;
        }
        let h = |k: &str| headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        let who = ["x-session-account", "x-account", "user-agent"].iter().find_map(|k| h(k)).unwrap_or("sconosciuto");
        let path = url.split('?').next().unwrap_or(url);
        let body = spend_notice(key_name, &format!("{who} su {path}")).to_string();
        let client = self.http.clone();
        let (at, busy) = (self.api_notice_at.clone(), self.api_notice_busy.clone());
        tokio::spawn(async move {
            let r = client.post(&target).header("content-type", "application/json").body(body).timeout(std::time::Duration::from_secs(5)).send().await;
            let err = match r {
                Ok(x) if x.status().is_success() => {
                    at.store(now, Ordering::Relaxed);
                    busy.store(false, Ordering::Release);
                    return;
                }
                Ok(x) => format!("status {}", x.status()),
                Err(e) => e.to_string(),
            };
            busy.store(false, Ordering::Release);
            eprintln!("[{}] api-key: attesa non scritta: {err}", super::acct::now_ms() as i64);
        });
    }

    pub fn read_api_accounts(&self) -> Vec<ApiAccount> {
        // Nodo a soli abbonamenti: il file non si apre nemmeno, così nessun elenco (api-profiles) né ripiego lo vede.
        if self.cfg.subscription_only {
            return vec![];
        }
        let Some(Value::Array(a)) = super::read_json(&self.cfg.state.join("api-accounts.json")) else { return vec![] };
        let name_ok = |n: &str| !n.is_empty() && n.len() <= 48 && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
        a.iter()
            .filter_map(|x| {
                let name = x.get("name")?.as_str().filter(|n| name_ok(n))?.to_string();
                let p = x.get("priority")?.as_f64().filter(|p| p.fract() == 0.0)?;
                Some(ApiAccount {
                    name,
                    service: x.get("service")?.as_str()?.into(),
                    account: x.get("account")?.as_str()?.into(),
                    workspace_id: x.get("workspaceId").and_then(|w| w.as_str()).filter(|w| !w.is_empty()).map(String::from),
                    priority: p as i64,
                    disabled: x.get("disabled").and_then(|d| d.as_bool()).unwrap_or(false),
                })
            })
            .collect()
    }

    /// PATCH /api/api-profiles: only priority and disabled change; the file keeps its own fields.
    pub fn patch_api_account(&self, name: &str, priority: Option<i64>, disabled: Option<bool>) -> bool {
        let path = self.cfg.state.join("api-accounts.json");
        let Some(Value::Array(mut a)) = super::read_json(&path) else { return false };
        let Some(x) = a.iter_mut().find(|x| x.get("name").and_then(|n| n.as_str()) == Some(name)) else { return false };
        if let Some(p) = priority {
            x["priority"] = serde_json::json!(p);
        }
        if let Some(d) = disabled {
            x["disabled"] = serde_json::json!(d);
        }
        super::write_atomic(&path, serde_json::to_string_pretty(&Value::Array(a)).unwrap_or_default().as_bytes()).is_ok()
    }

    fn key_resting(&self, name: &str) -> bool {
        let now = super::acct::now_ms() as u64;
        let mut rest = self.api_key_rest.lock().unwrap_or_else(|e| e.into_inner());
        rest.retain(|_, until| *until > now);
        rest.contains_key(name)
    }

    fn rest_key(&self, name: &str, why: &str) {
        let until = super::acct::now_ms() as u64 + key_rest_ms();
        self.api_key_rest.lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_string(), until);
        self.log("api-key", &format!("{name}: refused ({why}), resting until {}", super::acct::hhmm_local(until as f64 / 1000.0)));
    }

    /// Some(response) when an API key answered (or failed for a reason that is the caller's own, like a malformed
    /// body); None when no key could serve, so the caller goes on with OAuth and its 429 tells when to come back.
    pub async fn api_fallback(&self, method: &axum::http::Method, url: &str, headers: &HeaderVec, body: &Bytes) -> Option<Response<Body>> {
        if self.cfg.subscription_only || method != axum::http::Method::POST || !is_api_route(url) {
            return None;
        }
        let mut cands: Vec<ApiAccount> = self.read_api_accounts().into_iter().filter(|a| !a.disabled && !self.key_resting(&a.name)).collect();
        if cands.is_empty() {
            return None;
        }
        cands.sort_by(|a, b| b.priority.cmp(&a.priority));
        for a in &cands {
            let Some(key) = super::cred::api_key(&self.cfg.state, self.cfg.keychain, &a.service, &a.account) else {
                self.rest_key(&a.name, "Keychain credential unavailable");
                continue;
            };
            let h = api_headers(headers, a, &key);
            let res = match self.forward_raw(method, url, &h, body).await {
                Ok(r) => r,
                Err(e) => {
                    self.log("api-key", &format!("{}: upstream error {e}", a.name));
                    continue;
                }
            };
            let status = res.status().as_u16();
            if status >= 400 {
                let rh = res.headers().clone();
                let b = res.bytes().await.unwrap_or_default();
                if eligibility_error(status, &String::from_utf8_lossy(&b)) {
                    let safe = String::from_utf8_lossy(&b).replace(&key, "[redacted]");
                    let why: String = format!("{status} {}", error_message(&safe)).chars().take(120).collect();
                    self.rest_key(&a.name, &why);
                    continue;
                }
                return Some(super::proxy::buffered_pub(status, &rh, b));
            }
            self.log("api-key", &format!("served by API key {}", a.name));
            self.log_event("api-key-fallback", serde_json::json!({"account": a.name}));
            self.notify_api_spend(&a.name, url, headers);
            let rh = res.headers().clone();
            return Some(super::proxy::stream_plain(status, &rh, res));
        }
        self.log("api-key", "no API key could serve: back to the subscriptions");
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_swap_oauth_for_key() {
        let a = ApiAccount { name: "k".into(), service: "s".into(), account: "a".into(), workspace_id: Some("w".into()), priority: 0, disabled: false };
        let orig: HeaderVec = vec![("authorization".into(), "Bearer x".into()), ("anthropic-beta".into(), "oauth-2025-04-20, ctx-1".into()), ("content-type".into(), "application/json".into())];
        let h = api_headers(&orig, &a, "KEY");
        let get = |k: &str| h.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("authorization"), None);
        assert_eq!(get("x-api-key"), Some("KEY"));
        assert_eq!(get("anthropic-beta"), Some("ctx-1"));
        assert_eq!(get("anthropic-workspace-id"), Some("w"));
        assert!(is_api_route("/v1/messages?beta=true"));
        assert!(!is_api_route("/v1/models"));
        assert!(eligibility_error(400, "credit balance too low"));
        assert!(!eligibility_error(400, "messages: field required"));
    }
}
