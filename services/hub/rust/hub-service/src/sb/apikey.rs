//! API-key accounts as the last resort (routeApiFallback of api-accounts.mjs): when no OAuth account can serve a
//! `/v1/messages` request, the request goes out with an Anthropic API key, highest priority first. A key that is
//! refused for eligibility (401/402/403, or a 400 about billing/auth/workspace) moves to the next one, and rests
//! for `KEY_REST_MS`. When no key serves, the request goes back to the OAuth path, whose answer is the 429 with
//! the reset time: the key's own refusal ("credit balance is too low") is a 400 that no client reads as a quota,
//! so every session and sub-agent stopped dead on it until a person typed "resume" (cards d65fdf70, 072acb1b).
//! The accounts are `api-accounts.json`; the secrets stay in the Keychain (`cred::api_key`).
use super::Sb;
use super::proxy::{CLAUDE_CODE_SYSTEM_PROMPT, HeaderVec, TOPICS_CWD_HEADER};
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

/// User-agent del motore di Topics quando esce su una chiave API.
pub const TOPICS_ENGINE_UA: &str = "topics-engine/1.0";
const CLAUDE_CODE_BETA: &str = "claude-code-20250219";

/// Il motore di Topics si annuncia con `x-topics-cwd`; la vera CLI Claude Code quell'header non lo manda.
pub fn is_topics_engine(orig: &HeaderVec) -> bool {
    orig.iter().any(|(k, _)| k == TOPICS_CWD_HEADER)
}

/// buildApiHeaders: no OAuth, the key in x-api-key, the oauth- betas dropped. `x-topics-cwd` non esce mai.
/// Per il motore di Topics anche UA e beta di Claude Code spariscono: i crediti promozionali coprono API e Agent
/// SDK ma non Claude Code, e con quell'identità la chiave risponde "credit balance is too low" (misurato l'8/12).
/// La vera CLI resta identica: non la mascheriamo.
pub fn api_headers(orig: &HeaderVec, a: &ApiAccount, key: &str) -> HeaderVec {
    let topics = is_topics_engine(orig);
    let mut h: HeaderVec = orig.iter().filter(|(k, _)| !matches!(k.as_str(), "authorization" | "x-api-key" | "anthropic-workspace-id" | "host" | "content-length" | TOPICS_CWD_HEADER)).cloned().collect();
    h.retain(|(k, _)| k != "anthropic-beta");
    if topics {
        h.retain(|(k, _)| k != "user-agent");
        h.push(("user-agent".into(), TOPICS_ENGINE_UA.into()));
    }
    if let Some((_, b)) = orig.iter().find(|(k, _)| k == "anthropic-beta") {
        let kept: Vec<&str> = b.split(',').map(|x| x.trim()).filter(|x| !(x.is_empty() || x.starts_with("oauth-") || (topics && *x == CLAUDE_CODE_BETA))).collect();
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

/// Il corpo per la chiave API: per il motore di Topics toglie l'identità Claude Code dal system (blocco a sé, o
/// prefisso di un testo); per chiunque altro, o se il corpo non è JSON, resta byte per byte com'era.
pub fn api_body(orig: &HeaderVec, body: &Bytes) -> Bytes {
    if !is_topics_engine(orig) {
        return body.clone();
    }
    let Ok(Value::Object(mut parsed)) = serde_json::from_slice::<Value>(body) else { return body.clone() };
    let changed = match parsed.get_mut("system") {
        Some(Value::String(s)) => strip_identity_text(s),
        Some(Value::Array(blocks)) => {
            let before = blocks.len();
            blocks.retain(|b| b.get("text").and_then(|t| t.as_str()) != Some(CLAUDE_CODE_SYSTEM_PROMPT));
            let mut changed = blocks.len() != before;
            for b in blocks.iter_mut() {
                if let Some(Value::String(t)) = b.get_mut("text") {
                    changed |= strip_identity_text(t);
                }
            }
            changed
        }
        _ => false,
    };
    // Le firme dei blocchi thinking sono legate all'organizzazione che li ha generati: passando da una chiave
    // all'altra (o dall'abbonamento alla chiave) la storia di una chat ha blocchi "bound to a different
    // conversation" e l'API rifiuta tutto (09/12). Con drop_block l'API scarta quei blocchi e va avanti.
    let changed = changed | allow_thinking_drop(&mut parsed);
    if !changed {
        return body.clone();
    }
    if parsed.get("system").is_some_and(|s| s.as_str() == Some("") || s.as_array().is_some_and(|a| a.is_empty())) {
        parsed.remove("system");
    }
    Bytes::from(serde_json::to_vec(&Value::Object(parsed)).unwrap_or_default())
}

/// Beta che abilita `thinking.block_binding` (documentazione Anthropic, «bound to a different conversation»).
pub const THINKING_BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";

/// Mette `block_binding.prefix_mismatch_behavior = drop_block` dentro `thinking`, se c'è un thinking attivo.
fn allow_thinking_drop(parsed: &mut serde_json::Map<String, Value>) -> bool {
    let Some(Value::Object(t)) = parsed.get_mut("thinking") else { return false };
    if t.get("type").and_then(|x| x.as_str()) == Some("disabled") {
        return false;
    }
    t.insert("block_binding".into(), serde_json::json!({"prefix_mismatch_behavior": "drop_block"}));
    true
}

/// Il corpo che `api_body` produce ha bisogno della beta di thinking binding?
pub fn needs_binding_beta(body: &Bytes) -> bool {
    serde_json::from_slice::<Value>(body).ok().and_then(|v| v.get("thinking")?.get("block_binding").cloned()).is_some()
}

/// La richiesta si presenta come Claude Code (user-agent della CLI, beta claude-code o identità nel system)?
fn looks_like_claude_code(h: &HeaderVec, body: &Bytes) -> bool {
    let get = |k: &str| h.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str()).unwrap_or("");
    if get("user-agent").starts_with("claude-cli") || get("anthropic-beta").split(',').any(|x| x.trim() == CLAUDE_CODE_BETA) {
        return true;
    }
    let Ok(v) = serde_json::from_slice::<Value>(body) else { return false };
    match v.get("system") {
        Some(Value::String(s)) => s.starts_with(CLAUDE_CODE_SYSTEM_PROMPT),
        Some(Value::Array(a)) => a.iter().any(|b| b.get("text").and_then(|t| t.as_str()).is_some_and(|t| t.starts_with(CLAUDE_CODE_SYSTEM_PROMPT))),
        _ => false,
    }
}

/// Toglie l'identità quando apre il testo, con lo spazio che la separava dal resto.
fn strip_identity_text(t: &mut String) -> bool {
    let Some(rest) = t.strip_prefix(CLAUDE_CODE_SYSTEM_PROMPT) else { return false };
    *t = rest.trim_start().to_string();
    true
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
        // Una richiesta della vera CLI Claude Code sui crediti promozionali viene sempre rifiutata («credit
        // balance is too low»), e quel rifiuto metteva a riposo la chiave per 30 minuti anche per tutti gli
        // altri: il 09/12 alle 03:00 una card su claude-code ha spento le due chiavi buone. Non si prova nemmeno.
        if !is_topics_engine(headers) && looks_like_claude_code(headers, body) {
            return None;
        }
        cands.sort_by(|a, b| b.priority.cmp(&a.priority));
        for a in &cands {
            let Some(key) = super::cred::api_key(&self.cfg.state, self.cfg.keychain, &a.service, &a.account) else {
                self.rest_key(&a.name, "Keychain credential unavailable");
                continue;
            };
            let out_body = api_body(headers, body);
            let mut h = api_headers(headers, a, &key);
            if needs_binding_beta(&out_body) {
                match h.iter_mut().find(|(k, _)| k == "anthropic-beta") {
                    Some((_, v)) if !v.split(',').any(|x| x.trim() == THINKING_BINDING_BETA) => v.push_str(&format!(",{THINKING_BINDING_BETA}")),
                    Some(_) => {}
                    None => h.push(("anthropic-beta".into(), THINKING_BINDING_BETA.into())),
                }
            }
            let res = match self.forward_raw(method, url, &h, &out_body).await {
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

    #[test]
    fn claude_code_cli_is_recognised_jcode_is_not() {
        let cli: HeaderVec = vec![("user-agent".into(), "claude-cli/2.1.0 (external, cli)".into())];
        assert!(looks_like_claude_code(&cli, &Bytes::from_static(b"{}")));
        let jcode: HeaderVec = vec![("user-agent".into(), "jcode/1.4".into())];
        assert!(!looks_like_claude_code(&jcode, &Bytes::from_static(b"{\"system\":\"altro\"}")));
        let body = serde_json::json!({"system": [{"type": "text", "text": CLAUDE_CODE_SYSTEM_PROMPT}]}).to_string();
        assert!(looks_like_claude_code(&jcode, &Bytes::from(body)));
    }

    fn acct() -> ApiAccount {
        ApiAccount { name: "k".into(), service: "s".into(), account: "a".into(), workspace_id: Some("wrk".into()), priority: 0, disabled: false }
    }

    fn cli_headers() -> HeaderVec {
        vec![("authorization".into(), "Bearer x".into()), ("user-agent".into(), "claude-cli/2.1.0 (external, cli)".into()), ("anthropic-beta".into(), "oauth-2025-04-20,claude-code-20250219,ctx-1".into())]
    }

    fn topics_headers() -> HeaderVec {
        let mut h = cli_headers();
        h.push((TOPICS_CWD_HEADER.into(), "%2Ftmp".into()));
        h
    }

    #[test]
    fn topics_request_loses_claude_code_identity() {
        let h = api_headers(&topics_headers(), &acct(), "KEY");
        let get = |k: &str| h.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("user-agent"), Some(TOPICS_ENGINE_UA));
        assert_eq!(get("anthropic-beta"), Some("ctx-1"));
        assert_eq!(get("anthropic-workspace-id"), Some("wrk"));
        assert_eq!(get(TOPICS_CWD_HEADER), None);
        assert_eq!(h.iter().filter(|(n, _)| n == "user-agent").count(), 1);
        let body = serde_json::json!({"messages": [], "system": [
            {"type": "text", "text": CLAUDE_CODE_SYSTEM_PROMPT, "cache_control": {"type": "ephemeral"}},
            {"type": "text", "text": "altro", "cache_control": {"type": "ephemeral"}}
        ]});
        let out: Value = serde_json::from_slice(&api_body(&topics_headers(), &Bytes::from(body.to_string()))).unwrap();
        assert_eq!(out["system"], serde_json::json!([{"type": "text", "text": "altro", "cache_control": {"type": "ephemeral"}}]));
        // identità come prefisso di un testo più lungo: va via solo il prefisso
        let body = serde_json::json!({"messages": [], "system": [{"type": "text", "text": format!("{CLAUDE_CODE_SYSTEM_PROMPT}\n\nResto.")}]});
        let out: Value = serde_json::from_slice(&api_body(&topics_headers(), &Bytes::from(body.to_string()))).unwrap();
        assert_eq!(out["system"][0]["text"], "Resto.");
    }

    #[test]
    fn cli_request_is_unchanged() {
        let h = api_headers(&cli_headers(), &acct(), "KEY");
        let get = |k: &str| h.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("user-agent"), Some("claude-cli/2.1.0 (external, cli)"));
        assert_eq!(get("anthropic-beta"), Some("claude-code-20250219,ctx-1"));
        let body = Bytes::from(serde_json::json!({"messages": [], "system": [{"type": "text", "text": CLAUDE_CODE_SYSTEM_PROMPT}]}).to_string());
        assert_eq!(api_body(&cli_headers(), &body), body);
    }

    #[test]
    fn topics_system_as_string() {
        let body = Bytes::from(serde_json::json!({"messages": [], "system": format!("{CLAUDE_CODE_SYSTEM_PROMPT} Sii breve.")}).to_string());
        let out: Value = serde_json::from_slice(&api_body(&topics_headers(), &body)).unwrap();
        assert_eq!(out["system"], "Sii breve.");
        let body = Bytes::from(serde_json::json!({"messages": [], "system": CLAUDE_CODE_SYSTEM_PROMPT}).to_string());
        let out: Value = serde_json::from_slice(&api_body(&topics_headers(), &body)).unwrap();
        assert!(out.get("system").is_none());
    }

    #[test]
    fn topics_beta_keeps_the_rest() {
        let mut orig = topics_headers();
        orig.retain(|(k, _)| k != "anthropic-beta");
        orig.push(("anthropic-beta".into(), "claude-code-20250219, interleaved-thinking-2025-05-14, oauth-2025-04-20, context-1m-2025-08-07".into()));
        let h = api_headers(&orig, &acct(), "KEY");
        let beta = h.iter().find(|(n, _)| n == "anthropic-beta").map(|(_, v)| v.as_str());
        assert_eq!(beta, Some("interleaved-thinking-2025-05-14,context-1m-2025-08-07"));
    }
}
