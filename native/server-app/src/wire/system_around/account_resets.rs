//! Quota resets per account (`server/routes/account-resets.ts`, HUBBR-23): the
//! hub's `resetCredits` of `/api/overview`, where the tray reads them too, and
//! the one command that spends a reset (`POST <hub>/api/reset-credits/use`).

use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_system_around::api::sender_allowed;

use super::bridge::{client, Upstream};
use crate::wire::chat_around::person::Person;
use crate::App;

const READ_TIMEOUT: Duration = Duration::from_secs(20);
const USE_TIMEOUT: Duration = Duration::from_secs(30);

/// The hub's overview read into the accounts that have resets at all; `None`
/// when it is not an overview.
fn read_account_resets(overview: &Value, now: i64) -> Option<Vec<Value>> {
    let mut out = Vec::new();
    for p in overview.get("providers")?.as_array()? {
        if p["menuOnly"] == true {
            continue;
        }
        let (Some(id), Some(accounts)) = (p["id"].as_str(), p["accounts"].as_array()) else { continue };
        for a in accounts {
            let credits = &a["resetCredits"];
            let available = credits["available"].as_f64().filter(|n| *n >= 0.0 && n.fract() == 0.0);
            let (Some(label), Some(available)) = (a["label"].as_str(), available) else { continue };
            let first = credits["credits"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["expiresAt"].as_i64())
                .map(|s| s.saturating_mul(1000))
                .filter(|ms| *ms > now)
                .min()
                .filter(|_| available > 0.0);
            out.push(json!({ "provider": id, "account": label, "available": available as u64, "expiresAt": first }));
        }
    }
    Some(out)
}

fn refused(status: u16, code: &str, error: impl Into<String>) -> Response {
    Reply::json_status(status, json!({ "error": error.into(), "code": code }))
}

async fn read(base: &str) -> Result<Vec<Value>, String> {
    let client = client().ok_or("no HTTP client")?;
    let unreachable = |e: reqwest::Error| format!("hub not reachable: {e}");
    let response = client.get(format!("{base}/api/overview")).timeout(READ_TIMEOUT).send().await.map_err(unreachable)?;
    if !response.status().is_success() {
        return Err(format!("hub answered {}", response.status().as_u16()));
    }
    let text = response.text().await.map_err(unreachable)?;
    let overview: Value = serde_json::from_str(&text).map_err(|_| "hub answered no overview")?;
    read_account_resets(&overview, now_ms()).ok_or_else(|| "hub answered no overview".into())
}

/// The accounts a reset is being used on right now; freed when dropped.
struct InFlight(String);

impl InFlight {
    fn set() -> std::sync::MutexGuard<'static, HashSet<String>> {
        static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
        SET.get_or_init(Mutex::default).lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn take(key: String) -> Option<Self> {
        let fresh = Self::set().insert(key.clone());
        fresh.then(|| Self(key))
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        Self::set().remove(&self.0);
    }
}

/// Spends one reset, after a fresh reading says there is one. An answer that
/// did not arrive is unknown, never a plain failure that invites a second try.
async fn spend(base: &str, body: &[u8], timeout: Duration) -> Response {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let text = |k: &str| body[k].as_str().filter(|v| !v.is_empty());
    let (Some(provider), Some(account)) = (text("provider"), text("account")) else {
        return Reply::json_status(400, json!({ "error": "provider and account required" }));
    };
    let Some(_held) = InFlight::take(format!("{base}\n{provider}\n{account}")) else {
        return refused(409, "busy", "a reset is already being used on this account");
    };
    let accounts = match read(base).await {
        Ok(accounts) => accounts,
        Err(why) => return refused(502, "failed", why),
    };
    match accounts.iter().find(|a| a["provider"] == provider && a["account"] == account) {
        None => return refused(404, "unsupported", "this account has no resets"),
        Some(found) if found["available"] == 0 => return refused(409, "none", "no reset left on this account"),
        Some(_) => {}
    }
    let Some(client) = client() else { return refused(502, "failed", "no HTTP client") };
    let request = client
        .post(format!("{base}/api/reset-credits/use"))
        .header("content-type", "application/json")
        .body(json!({ "provider": provider, "account": account }).to_string())
        .timeout(timeout);
    let answered = match request.send().await {
        Ok(answered) => answered,
        Err(e) => return refused(504, "unknown", format!("no answer from the hub: {e}")),
    };
    let status = answered.status().as_u16();
    // A hub without the command answers «not found» or «not ported»: nothing was spent.
    if status == 404 || status == 501 {
        return refused(501, "hub-cannot", "this hub cannot use a reset");
    }
    let ok = answered.status().is_success();
    let said: Value = serde_json::from_str(&answered.text().await.unwrap_or_default()).unwrap_or(Value::Null);
    if !ok || said["ok"] == false {
        let why = said["error"].as_str().map_or_else(|| format!("hub answered {status}"), ToString::to_string);
        return refused(502, "failed", why);
    }
    // Only the hub's own yes counts as used: any other 200 leaves it unknown.
    if said["ok"] != true {
        return refused(504, "unknown", "the hub did not say whether the reset was used");
    }
    Reply::json(json!({ "ok": true }))
}

fn no_hub() -> Response {
    Reply::json_status(503, json!({ "error": "hub not available on this server" }))
}

async fn list() -> Response {
    let Some(base) = Upstream::Hub.base() else { return no_hub() };
    match read(&base).await {
        Ok(accounts) => Reply::json(json!({ "accounts": accounts })),
        Err(why) => Reply::json_status(502, json!({ "error": why })),
    }
}

async fn use_one(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let role = ctx.caller.role.map(|_| if ctx.caller.is_owner() { "owner" } else { "guest" });
    if !sender_allowed(role, None) {
        return Reply::json_status(403, json!({ "error": "owner only" }));
    }
    let target = uri.path_and_query().map(|p| p.as_str()).unwrap_or_default();
    if !tokio::task::block_in_place(|| Person::new(&app, &ctx).own_setting(method.as_str(), target, &headers, &body)) {
        return Reply::json_status(403, Person::only_body("using a quota reset"));
    }
    let Some(base) = Upstream::Hub.base() else { return no_hub() };
    spend(&base, &body, USE_TIMEOUT).await
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    Router::new().route("/api/account-resets", get(list)).route(
        "/api/account-resets/use",
        post(move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| use_one(app.clone(), ctx, method, uri, headers, body)),
    )
}

/// The same cases as `server/routes/account-resets.test.ts`.
///
/// @covers HUBBR-23
#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post as on_post;

    const LATER: i64 = 1_900_000_000;

    fn overview() -> Value {
        json!({ "providers": [
            { "id": "codex", "accounts": [
                { "label": "two@example.test", "resetCredits": { "available": 2, "credits": [{ "expiresAt": LATER + 100 }, { "expiresAt": LATER }] } },
                { "label": "zero@example.test", "resetCredits": { "available": 0, "credits": [] } },
            ] },
            { "id": "claude", "accounts": [{ "label": "plain@example.test", "resetCredits": null }] },
            { "id": "hidden", "menuOnly": true, "accounts": [{ "label": "x", "resetCredits": { "available": 1 } }] },
        ] })
    }

    /// A hub on the loopback: it answers `use` with the given status and body,
    /// after `wait`, and keeps what it was asked to spend.
    async fn hub(status: u16, say: Value, wait: Duration) -> (String, Arc<Mutex<Vec<Value>>>) {
        let spent: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = spent.clone();
        let router = Router::new().route("/api/overview", get(|| async { overview().to_string() })).route(
            "/api/reset-credits/use",
            on_post(move |body: Bytes| {
                let (seen, say) = (seen.clone(), say.clone());
                async move {
                    seen.lock().unwrap().push(serde_json::from_slice(&body).unwrap());
                    tokio::time::sleep(wait).await;
                    (axum::http::StatusCode::from_u16(status).unwrap(), say.to_string())
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (base, spent)
    }

    async fn said(response: Response) -> (u16, Value) {
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    async fn ask(base: &str, provider: &str, account: &str, timeout: Duration) -> (u16, Value) {
        said(spend(base, json!({ "provider": provider, "account": account }).to_string().as_bytes(), timeout).await).await
    }

    #[test]
    fn lists_the_accounts_that_have_resets_at_all_with_the_first_expiry() {
        assert_eq!(
            read_account_resets(&overview(), 0).unwrap(),
            vec![
                json!({ "provider": "codex", "account": "two@example.test", "available": 2, "expiresAt": LATER * 1000 }),
                json!({ "provider": "codex", "account": "zero@example.test", "available": 0, "expiresAt": null }),
            ]
        );
        assert!(read_account_resets(&json!({ "ok": false }), 0).is_none());
    }

    #[tokio::test]
    async fn one_reset_is_spent_and_only_where_there_is_one() {
        let (base, spent) = hub(200, json!({ "ok": true }), Duration::ZERO).await;
        assert_eq!(ask(&base, "codex", "zero@example.test", USE_TIMEOUT).await.1["code"], "none");
        assert_eq!(ask(&base, "claude", "plain@example.test", USE_TIMEOUT).await.1["code"], "unsupported");
        assert!(spent.lock().unwrap().is_empty());
        assert_eq!(ask(&base, "codex", "two@example.test", USE_TIMEOUT).await.0, 200);
        assert_eq!(*spent.lock().unwrap(), vec![json!({ "provider": "codex", "account": "two@example.test" })]);
    }

    #[tokio::test]
    async fn a_second_use_while_the_first_runs_is_refused() {
        let (base, spent) = hub(200, json!({ "ok": true }), Duration::from_millis(400)).await;
        let first = tokio::spawn({
            let base = base.clone();
            async move { ask(&base, "codex", "two@example.test", USE_TIMEOUT).await }
        });
        while spent.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(ask(&base, "codex", "two@example.test", USE_TIMEOUT).await.1["code"], "busy");
        assert_eq!(first.await.unwrap().0, 200);
        assert_eq!(spent.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_hub_without_the_command_a_refusal_and_a_lost_answer_are_told_apart() {
        let (base, _) = hub(404, json!({ "error": "not found" }), Duration::ZERO).await;
        assert_eq!(ask(&base, "codex", "two@example.test", USE_TIMEOUT).await.1["code"], "hub-cannot");
        let (base, _) = hub(200, json!({ "ok": false, "error": "too early" }), Duration::ZERO).await;
        assert_eq!(ask(&base, "codex", "two@example.test", USE_TIMEOUT).await.1, json!({ "error": "too early", "code": "failed" }));
        let (base, _) = hub(200, json!({}), Duration::ZERO).await;
        assert_eq!(ask(&base, "codex", "two@example.test", USE_TIMEOUT).await.1["code"], "unknown");
        let (base, _) = hub(200, json!({ "ok": true }), Duration::from_secs(2)).await;
        assert_eq!(ask(&base, "codex", "two@example.test", Duration::from_millis(100)).await.1["code"], "unknown");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_the_person_reaches_the_command() {
        use tower::ServiceExt;
        use topics_server_core::{Caller, Role};

        let app = crate::wire::nodes::test_app("account-resets-person");
        // No interface header and no signature: an agent's call. Refused before any hub is asked.
        for (role, expected) in [(Role::Owner, "person_only"), (Role::Guest, "owner only")] {
            let mut caller = Caller::unknown();
            caller.role = Some(role);
            let mut request = axum::http::Request::post("/api/account-resets/use")
                .body(axum::body::Body::from(json!({ "provider": "codex", "account": "two@example.test" }).to_string()))
                .unwrap();
            request.extensions_mut().insert(caller);
            let (status, body) = said(router(&app).with_state(app.ctx.clone()).oneshot(request).await.unwrap()).await;
            assert_eq!(status, 403);
            assert!(body["code"] == expected || body["error"] == expected, "{body}");
        }
    }
}
