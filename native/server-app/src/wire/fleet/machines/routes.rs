//! `/api/machines*`, `/api/system/machine-*`, `/api/disk-space*` and the test
//! seeding of a node (`routes/machines.ts`, `machines-overview.ts`,
//! `machine-worktrees.ts`, `machine-security.ts`, `machine-health.ts`,
//! `primary-hold.ts`, `disk-space.ts`, `e2e.ts`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Extension, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::Response;
use axum::routing::{any, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::{js, Ctx, Reply, Role};
use topics_server_fleet::api::machine::{Machine, StoreError};
use topics_server_fleet::api::nodes::{Choice, NodeCallError, NodeFailureReason};
use topics_server_fleet::api::primary::PRIMARY_HOLD_RELEASE_PATH;
use topics_server_fleet::machine::inputs::{normalize_repository_key, offload_config_is_valid, parse_policy_shape, query_value, url_host};
use topics_server_fleet::machine::metrics::read_local_metrics;
use topics_server_fleet::machine::providers::{self, match_server, Whereabouts};
use topics_server_fleet::machine::{health, host};
use topics_server_fleet::nodes::client::normalize_node_base_url;
use topics_server_fleet::nodes::transport::{FetchRequest, Transport};
use topics_server_remote_agents::cloud::capacity::cloud_capacity;
use topics_server_system_around::security::model_proxy::{mint_model_token, revoke_model_token};
use topics_server_system_around::security::small::strip_ctrl;
use topics_server_worktrees::cleanup::SummarySource;

use super::ports::{self, is_cloud_base_url, not_wired};
use super::services::{Machines, Pairing};
use super::{agents, routes_delegated, routes_primary};
use crate::wire::chat_around::person::Person;
use crate::wire::tasks::Board;

pub type St = Extension<Arc<Machines>>;

const NAME_MAX: usize = 200;

/// `json(body, status)`.
pub fn answer(status: u16, body: Value) -> Response {
    Reply::json_status(status, body)
}

pub fn ok(body: Value) -> Response {
    Reply::json(body)
}

pub fn coded(status: u16, code: &str, error: &str) -> Response {
    answer(status, json!({ "error": error, "code": code }))
}

/// What the server says of a path and method nobody claims.
pub fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

/// An error Bun would throw: logged, and a 500 that says nothing of the insides.
pub fn internal(error: impl std::fmt::Display) -> Response {
    eprintln!("[fleet] request failed: {error}");
    Reply::error(500, "Internal Server Error")
}

/// `readJSON`: `None` for a body that is not JSON.
pub fn read_json(body: &Bytes) -> Option<Value> {
    serde_json::from_slice(body).ok().filter(|v: &Value| !v.is_null())
}

/// The node refused us, not the caller: a 502 (409 when the board is paused).
pub fn node_failure(error: NodeCallError) -> Response {
    let Some(node) = error.node() else { return internal(error) };
    let status = if node.reason == NodeFailureReason::Paused { 409 } else { 502 };
    answer(status, json!({ "error": node.message, "code": node.reason }))
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

/// Belt and braces: the gate already keeps a guest away from these routes. A
/// guest must never pair, mint a credential or become part of a node's wiring.
pub fn refuse_guest(ctx: &Ctx) -> Option<Response> {
    (ctx.caller.role == Some(Role::Guest)).then(|| coded(403, "guest_forbidden", "not available to a guest"))
}

/// The retired primary and the boot wait refuse writes on the routes of this
/// area. The routes of the other areas are not fenced here.
async fn fence(State(m): State<Arc<Machines>>, req: Request, next: Next) -> Response {
    let (path, method) = (req.uri().path().to_string(), req.method().as_str().to_string());
    let refusal = m.fence.retired_refusal(&path, &method).or_else(|| m.fence.boot_hold_refusal(&path, &method));
    let Some(refusal) = refusal else { return next.run(req).await };
    let mut response = Response::new(Body::from(refusal.body));
    *response.status_mut() = StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    for (name, value) in refusal.headers {
        if let Ok(value) = HeaderValue::from_str(value) {
            response.headers_mut().insert(name, value);
        }
    }
    response
}

pub fn router(machines: Arc<Machines>) -> Router<Ctx> {
    let mut router = Router::new()
        .route("/api/version", any(super::version::version))
        .route("/api/machines", any(list))
        .route("/api/machines/pair", any(pair))
        .route("/api/machines/pair/{id}", any(pair_wait))
        .route("/api/machines/{id}", any(one))
        .route("/api/machines/{id}/model-token", any(model_token))
        .route("/api/machines/worktrees", any(worktrees))
        .route("/api/machines/{id}/worktree-policy", any(worktree_policy))
        .route("/api/machines/{id}/worktree-gc", any(worktree_gc))
        .route("/api/machines/overview", any(overview))
        .route("/api/machines/providers/{id}/token", any(provider_token))
        .route("/api/machines/health", any(machines_health))
        .route("/api/machines/primary-hold", any(primary_hold))
        .route("/api/machines/primary-hold/release", any(primary_hold_release))
        .route("/api/system/machine-metrics", any(metrics))
        .route("/api/system/machine-security", any(security))
        .route("/api/disk-space", any(disk_space))
        .route("/api/disk-space/measure", any(disk_measure))
        .route("/api/disk-space/machines", any(disk_machines))
        .route("/api/disk-space/map", any(disk_map))
        .route("/api/disk-space/map/measure", any(disk_map_measure))
        .route("/api/disk-space/map/stop", any(disk_map_stop))
        .route("/api/disk-space/entries/{id}", any(disk_auto))
        .route("/api/disk-space/entries/{id}/clear", any(disk_clear))
        .merge(routes_delegated::router())
        .merge(routes_primary::router());
    // Like Bun, the seeding exists only under the test switch.
    if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
        router = router.route("/api/test/machines", post(seed_node));
    }
    router.route_layer(axum::middleware::from_fn_with_state(machines.clone(), fence)).route_layer(Extension(machines))
}

/// A new network name makes a new row, while the role keeps the id it had: the
/// row of that id is shown with today's name and life, the new one with the old
/// name. Otherwise this computer reads as another one that stopped answering.
fn show_as_itself(rows: &mut [Machine], local: &str, today: &str) {
    let at = |id: &str| rows.iter().position(|row| text(&row.id) == id);
    let (Some(own), Some(new)) = (at(local), at(today)) else { return };
    if own == new {
        return;
    }
    let live = rows[new].clone();
    let old = rows[own].clone();
    for (row, from) in [(own, live), (new, old)] {
        let row = &mut rows[row];
        (row.name, row.hostname) = (from.name, from.hostname);
        (row.status, row.last_heartbeat_at, row.last_seen_at) = (from.status, from.last_heartbeat_at, from.last_seen_at);
    }
    rows[new].status = json!("offline");
}

async fn list(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    let (mut rows, today) = match (m.store.list().await, m.store.get_local().await) {
        (Ok(rows), Ok(today)) => (rows, today),
        (Err(error), _) | (_, Err(error)) => return internal(error),
    };
    let local = m.role.local_machine_id();
    if let Some(today) = today {
        show_as_itself(&mut rows, &local, text(&today.id));
    }
    let app = m.app.upgrade();
    let machines: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let beat = topics_server_fleet::machine::calendar::parse_instant(text(&row.last_heartbeat_at)).filter(|ms| *ms != 0);
            let mut out = serde_json::to_value(&row).unwrap_or_else(|_| json!({}));
            out["lastHeartbeatMs"] = json!(beat);
            if is_cloud_base_url(text(&row.base_url)) {
                // `null` while the server has no cloud, as Bun without a registered reader.
                let input = app.as_ref().and_then(crate::wire::remote_agents::cloud_capacity_input);
                out["cloud"] = json!(input.map(|i| cloud_capacity(i, row.slots.as_i64())));
            }
            out
        })
        .collect();
    let state = m.role.state();
    let since = state.since.as_deref().and_then(topics_server_fleet::machine::calendar::parse_instant).filter(|ms| *ms != 0);
    let mut primary = serde_json::to_value(&state).unwrap_or(Value::Null);
    primary["sinceMs"] = json!(since);
    ok(json!({ "machines": machines, "primary": primary, "localMachineId": local }))
}

async fn pair(Extension(m): St, ctx: Ctx, method: Method, body: Bytes) -> Response {
    if method != Method::POST {
        // `/api/machines/:id` with the id "pair".
        return by_id(&m, &ctx, method, "pair", &body).await;
    }
    if let Some(refused) = refuse_guest(&ctx) {
        return refused;
    }
    let Some(body) = read_json(&body) else { return Reply::error(400, "body required") };
    let Some(base_url) = normalize_node_base_url(&body["baseUrl"]) else { return Reply::error(400, "baseUrl must be an http(s) URL") };
    let opened = match m.client.pair_request(&base_url).await {
        Ok(opened) => opened,
        Err(error) => return node_failure(error),
    };
    let pairing_id = topics_server_fleet::machine::store::random_uuid();
    let ttl = opened.expires_in_ms.as_f64().unwrap_or(0.0);
    m.pairings().insert(pairing_id.clone(), Pairing { request_id: opened.request_id, claim: opened.claim, base_url, expires_at: js::now_ms() + ttl as i64 });
    ok(json!({ "pairingId": pairing_id, "code": opened.code, "expiresInMs": opened.expires_in_ms }))
}

async fn pair_wait(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>) -> Response {
    if method != Method::GET {
        return not_found();
    }
    if let Some(refused) = refuse_guest(&ctx) {
        return refused;
    }
    let Some(pending) = m.pairings().get(&id).cloned() else { return ok(json!({ "state": "expired" })) };
    let left = (pending.expires_at - js::now_ms()).max(0) as f64;
    let outcome = match m.client.pair_wait(&pending.base_url, &pending.request_id, &pending.claim, Some(left), Some(1)).await {
        Ok(outcome) => outcome,
        Err(error) => return node_failure(error),
    };
    if outcome.state == "pending" {
        return ok(json!({ "state": "pending" }));
    }
    m.pairings().remove(&id);
    let Some(token) = outcome.token.filter(|_| outcome.state == "approved") else { return ok(json!({ "state": outcome.state })) };
    // The hostname is the row's key: the node's declared name is what a person
    // recognises, the URL host stands in for a node that did not say.
    let node_host = url_host(&pending.base_url);
    let name = outcome.name.and_then(|n| strip_ctrl(&Value::from(n))).filter(|n| !n.is_empty()).unwrap_or_else(|| node_host.clone());
    // What the node calls itself lets a machine paired before it had an address be found again.
    let reported = m.client.read_version(&pending.base_url, &token).await.ok().and_then(|v| v.hostname);
    let machine = match m.store.upsert_node(&node_host, &name, &pending.base_url, reported.as_deref()).await {
        Ok(machine) => machine,
        Err(error) => return internal(error),
    };
    let written = topics_server_metering::machine::node_token::write_node_token(&m.state_dir.to_string_lossy(), text(&machine.id), &token);
    if let Err(error) = written {
        return internal(error);
    }
    m.emit("machine:upserted", json!(machine));
    ok(json!({ "state": "approved", "machine": machine }))
}

async fn one(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>, body: Bytes) -> Response {
    by_id(&m, &ctx, method, &id, &body).await
}

fn missing() -> Response {
    Reply::error(404, "Machine not found")
}

fn changed(m: &Machines, found: Result<Option<Machine>, StoreError>) -> Response {
    match found {
        Ok(Some(machine)) => {
            m.emit("machine:updated", json!(machine));
            ok(json!(machine))
        }
        Ok(None) => missing(),
        Err(error) => internal(error),
    }
}

async fn by_id(m: &Machines, ctx: &Ctx, method: Method, id: &str, body: &Bytes) -> Response {
    match method {
        Method::GET => match m.store.get(id).await {
            Ok(Some(machine)) => ok(json!(machine)),
            Ok(None) => missing(),
            Err(error) => internal(error),
        },
        Method::PATCH => match refuse_guest(ctx) {
            Some(refused) => refused,
            None => patch(m, ctx, id, body).await,
        },
        Method::DELETE => {
            if let Some(refused) = refuse_guest(ctx) {
                return refused;
            }
            match m.store.delete(id).await {
                Ok(false) => missing(),
                Ok(true) => {
                    // An id that is no file name has no token file.
                    if let Err(error) = revoke_model_token(&m.state_dir, id) {
                        eprintln!("[fleet] model token of a deleted machine not removed: {error}");
                    }
                    m.emit("machine:deleted", json!({ "id": id }));
                    ok(json!({ "ok": true }))
                }
                Err(error @ StoreError::InUse { .. }) => Reply::error(409, &error.to_string()),
                Err(error) => internal(error),
            }
        }
        _ => not_found(),
    }
}

/// `value !== undefined`.
fn has(body: &Value, key: &str) -> bool {
    body.get(key).is_some()
}

async fn patch(m: &Machines, ctx: &Ctx, id: &str, body: &Bytes) -> Response {
    let Some(body) = read_json(body) else { return Reply::error(400, "body required") };
    let no_name = !has(&body, "name");
    if has(&body, "slots") && no_name {
        let slots = &body["slots"];
        let whole = slots.as_f64().filter(|n| n.fract() == 0.0 && (0.0..=8.0).contains(n));
        if !slots.is_null() && whole.is_none() {
            return Reply::error(400, "slots must be an integer from 0 to 8 (0 = draining, no new cards)");
        }
        return changed(m, m.store.set_slots(id, whole.map(|n| n as i64)).await);
    }
    if (has(&body, "offloadConfig") || has(&body, "offloadRoot")) && no_name && !ctx.caller.is_owner() {
        // These are commands and folders the broker later acts on.
        return coded(403, "owner_required", "owner required");
    }
    if has(&body, "offloadConfig") && no_name {
        let config = &body["offloadConfig"];
        if !config.is_null() && !offload_config_is_valid(config) {
            return Reply::error(400, "offloadConfig is not a valid broker config");
        }
        let stored = (!config.is_null()).then(|| js::stringify(config));
        return changed(m, m.store.set_offload_config(id, stored.as_deref()).await);
    }
    if has(&body, "offloadRoot") && no_name {
        let root = &body["offloadRoot"];
        if !root.is_null() && !root.as_str().is_some_and(|r| !r.trim().is_empty()) {
            return Reply::error(400, "offloadRoot must be a folder path or null");
        }
        let after = body["offloadOrphanAfterMin"].as_f64().filter(|n| n.fract() == 0.0 && *n >= 10.0);
        if !root.is_null() && after.is_none() {
            return Reply::error(400, "offloadOrphanAfterMin must be an integer of at least 10 when offloadRoot is set");
        }
        let root = root.as_str().map(str::trim);
        return changed(m, m.store.set_offload_cleanup(id, root, root.and(after).map(|n| n as i64)).await);
    }
    let Some(name) = strip_ctrl(&body["name"]).filter(|n| !n.is_empty()) else { return Reply::error(400, "name required") };
    if name.encode_utf16().count() > NAME_MAX {
        return Reply::error(400, &format!("name too long (max {NAME_MAX})"));
    }
    changed(m, m.store.rename(id, &name).await)
}

/// The key a node's Claude CLI uses against the model proxy. The plaintext is
/// returned once, never stored.
async fn model_token(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>) -> Response {
    if method != Method::POST && method != Method::DELETE {
        return not_found();
    }
    // The owner role: no identity at all is refused too, minting a credential
    // never rests on "nobody said who".
    if !ctx.caller.is_owner() {
        return coded(403, "owner_required", "owner required");
    }
    let machine = match m.store.get(&id).await {
        Ok(Some(machine)) => machine,
        Ok(None) => return missing(),
        Err(error) => return internal(error),
    };
    let machine_id = text(&machine.id);
    if method == Method::DELETE {
        return match revoke_model_token(&m.state_dir, machine_id) {
            Ok(_) => ok(json!({ "ok": true })),
            Err(error) => internal(error),
        };
    }
    if text(&machine.base_url).is_empty() {
        return Reply::error(400, "Only a paired node can have a model token");
    }
    match mint_model_token(&m.state_dir, machine_id) {
        Ok(token) => ok(json!({ "machineId": machine_id, "token": token })),
        Err(error) => internal(error),
    }
}

/// The paired nodes that are Topics servers.
async fn nodes(m: &Machines) -> Result<Vec<Machine>, StoreError> {
    let all = m.store.list().await?;
    Ok(all.into_iter().filter(|n| !text(&n.base_url).is_empty() && !is_cloud_base_url(text(&n.base_url))).collect())
}

/// `authorizeNodeWorktreeCall`: who may read or steer the worktrees. A paired
/// server that does not hold this node's channel is refused too.
async fn refuse_worktree_caller(m: &Machines, ctx: &Ctx, headers: &HeaderMap) -> Option<Response> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let identity = crate::wire::nodes::identity(ctx, &ctx.caller, header("cookie"), header("x-topics-delegated-capability"))?;
    if identity.delegated_authorization_id.is_some() {
        return Some(coded(403, "delegated_scope", "a delegated credential cannot reach this machine's worktrees"));
    }
    if !identity.owner {
        return refuse_guest(ctx).or_else(|| Some(coded(403, "guest_forbidden", "not available to a guest")));
    }
    let device = identity.device_id?;
    match m.db.read(move |c| topics_server_nodes::worktree_device_refused(c, &device)).await {
        Ok(false) => None,
        Ok(true) => Some(coded(403, "node_scope", "only the primary holding this node's channel steers its worktrees")),
        Err(error) => Some(internal(error)),
    }
}

async fn worktrees(Extension(m): St, ctx: Ctx, method: Method, headers: HeaderMap) -> Response {
    if let Some(refused) = refuse_worktree_caller(&m, &ctx, &headers).await {
        return refused;
    }
    if method != Method::GET {
        return coded_method();
    }
    let lines = async {
        let local = m.store.get_by_hostname(&host::hostname()).await?;
        let mut lines = Vec::new();
        if let Some(local) = &local {
            // The measure the node routes serve too: the last one, `null` until the first is in.
            let summary = m.app.upgrade().and_then(|app| app.services.find::<SummarySource>()).map(|source| source.current());
            if summary.is_none() {
                not_wired("server-worktrees::SummarySource (this machine's line has no summary)");
            }
            lines.push(json!({ "machineId": local.id, "name": local.name, "status": local.status, "local": true, "supported": true, "summary": summary.flatten() }));
        }
        for node in nodes(&m).await? {
            if local.as_ref().is_some_and(|l| l.id == node.id) {
                continue;
            }
            let report = m.store.worktree_report(text(&node.id)).await?;
            let supported = report.as_ref().map_or(Value::Null, |r| r["supported"].clone());
            let summary = report.map_or(Value::Null, |r| r["summary"].clone());
            lines.push(json!({ "machineId": node.id, "name": node.name, "status": node.status, "local": false, "supported": supported, "summary": summary }));
        }
        Ok::<_, StoreError>(lines)
    };
    match lines.await {
        Ok(lines) => ok(json!({ "machines": lines })),
        Err(error) => internal(error),
    }
}

fn coded_method() -> Response {
    answer(405, json!({ "error": "method not allowed" }))
}

/// The node a policy or a cleanup is for, when it speaks the worktree routes:
/// `Err` is the answer.
async fn worktree_node(m: &Machines, id: &str) -> Result<(String, String), Response> {
    let local = m.store.get_by_hostname(&host::hostname()).await.map_err(internal)?;
    if local.is_some_and(|l| text(&l.id) == id) {
        return Err(coded(400, "local_machine", "this machine's policy is its own settings (PUT /api/app-settings)"));
    }
    let node = nodes(m).await.map_err(internal)?.into_iter().find(|n| text(&n.id) == id);
    let Some(node) = node else { return Err(coded(404, "not_found", "machine not found")) };
    let report = m.store.worktree_report(id).await.map_err(internal)?;
    match report.and_then(|r| r["supported"].as_bool()) {
        Some(true) => {}
        Some(false) => return Err(ok(json!({ "skipped": true, "reason": "old-node" }))),
        None => return Err(ok(json!({ "skipped": true, "reason": "not-reported" }))),
    }
    let Some(token) = ports::node_token(&m.state_dir, id) else { return Err(coded(409, "no_token", "no credential for this node")) };
    Ok((text(&node.base_url).to_string(), token))
}

fn worktree_answer(result: Result<Value, NodeCallError>) -> Response {
    match result {
        Ok(result) => {
            let mut out = Map::from_iter([("ok".to_string(), Value::Bool(true))]);
            out.extend(result.as_object().cloned().unwrap_or_default());
            ok(Value::Object(out))
        }
        Err(error) => match error.node() {
            None => internal(error),
            // The node refused the values themselves: the caller fixes the policy.
            Some(node) if node.reason == NodeFailureReason::Rejected => coded(400, "invalid_input", &node.message),
            Some(node) => answer(502, json!({ "error": node.message, "code": node.reason })),
        },
    }
}

async fn worktree_policy(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(refused) = refuse_worktree_caller(&m, &ctx, &headers).await {
        return refused;
    }
    if method != Method::PUT {
        return coded_method();
    }
    // Shape first: an out-of-schema policy never leaves this machine.
    let policy = match parse_policy_shape(read_json(&body).as_ref()) {
        Ok(policy) => policy,
        Err(errors) => return answer(400, json!({ "error": "invalid worktree policy", "code": "invalid_input", "errors": errors })),
    };
    let (base, token) = match worktree_node(&m, &id).await {
        Ok(node) => node,
        Err(refused) => return refused,
    };
    // The node trusts its primary, so the person is asked for here. Only the node
    // knows the mode it runs in: it is asked whether this one removes more. A node
    // too old to say counts as yes.
    let gc_mode = policy.fields.get("gcMode");
    if !policy.dry_run && gc_mode.is_some_and(|mode| mode.as_str() != Some("list")) {
        const WHAT: &str = "letting a machine's cleanup remove worktrees";
        let probe = match m.client.put_worktree_policy(&base, &token, &policy.fields, true).await {
            Ok(probe) => probe,
            Err(error) => return worktree_answer(Err(error)),
        };
        if probe["gcModeLoosens"] != Value::Bool(false) {
            let Some(app) = m.app.upgrade() else { return answer(501, json!({ "error": "not wired: people::person" })) };
            let person = crate::wire::chat_around::person::Person::new(&app, &ctx);
            let target = format!("/api/machines/{id}/worktree-policy");
            if !tokio::task::block_in_place(|| person.verified(method.as_str(), &target, &headers, &body)) {
                return answer(403, crate::wire::chat_around::person::Person::only_body(WHAT));
            }
        }
    }
    worktree_answer(m.client.put_worktree_policy(&base, &token, &policy.fields, policy.dry_run).await)
}

async fn worktree_gc(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>, req: Request) -> Response {
    if let Some(refused) = refuse_worktree_caller(&m, &ctx, req.headers()).await {
        return refused;
    }
    if method != Method::POST {
        return coded_method();
    }
    let dry_run = query_value(req.uri().query(), "dryRun").as_deref() == Some("1");
    match worktree_node(&m, &id).await {
        Ok((base, token)) => worktree_answer(m.client.worktree_gc(&base, &token, dry_run).await),
        Err(refused) => refused,
    }
}

const REMOTE_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_TTL_MS: i64 = 10_000;
const SAMPLE_GAP_MS: i64 = 30_000;
const MAX_SAMPLES: usize = 720;

/// What a node last said about itself.
#[derive(Clone, Default)]
struct Remote {
    metrics: Option<Value>,
    reason: Option<String>,
    hostname: String,
    ips: Vec<String>,
}

struct Kept {
    base_url: String,
    at: i64,
    remote: Remote,
    refreshing: bool,
}

/// The history of the gauges and the last answer of each node, since this server
/// started.
#[derive(Default)]
pub struct OverviewMemory {
    history: Mutex<HashMap<String, Vec<Value>>>,
    remotes: Mutex<HashMap<String, Kept>>,
    parked: agents::ParkedMemory,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

async fn fetch_remote(m: &Machines, id: &str, base_url: &str) -> Remote {
    let failed = |reason: &str| Remote { reason: Some(reason.to_string()), ..Default::default() };
    let Some(token) = ports::node_token(&m.state_dir, id) else { return failed("not_paired") };
    let request = FetchRequest {
        method: "GET",
        url: format!("{base_url}/api/system/machine-metrics"),
        headers: vec![("Accept".into(), "application/json".into()), ("Cookie".into(), format!("topics_device={token}"))],
        body: None,
        timeout: REMOTE_TIMEOUT,
    };
    let Ok(response) = m.transport.fetch(request).await else { return failed("unreachable") };
    if !(200..300).contains(&response.status) {
        return failed(&format!("http_{}", response.status));
    }
    let Some(body) = response.body.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return failed("unreachable") };
    let metrics = Some(body["metrics"].clone()).filter(Value::is_object);
    Remote {
        reason: metrics.is_none().then(|| "empty".to_string()),
        metrics,
        hostname: body["hostname"].as_str().unwrap_or_default().to_string(),
        ips: body["publicIps"].as_array().map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default(),
    }
}

async fn load_remote(m: Arc<Machines>, id: String, base_url: String) -> Remote {
    let remote = fetch_remote(&m, &id, &base_url).await;
    let kept = Kept { base_url, at: js::now_ms(), remote: remote.clone(), refreshing: false };
    lock(&m.overview.remotes).insert(id, kept);
    remote
}

/// A node never read is waited for; afterwards the last answer is given at once
/// and refreshed behind, so a powered-off node never delays the others.
async fn read_remote(m: &Arc<Machines>, id: &str, base_url: &str) -> (Remote, Option<i64>) {
    {
        let mut remotes = lock(&m.overview.remotes);
        if let Some(kept) = remotes.get_mut(id).filter(|k| k.base_url == base_url) {
            let age = (js::now_ms() - kept.at).max(0);
            if age >= REMOTE_TTL_MS && !kept.refreshing {
                kept.refreshing = true;
                tokio::spawn(load_remote(m.clone(), id.to_string(), base_url.to_string()));
            }
            return (kept.remote.clone(), (age >= REMOTE_TTL_MS).then_some(age));
        }
    }
    (load_remote(m.clone(), id.to_string(), base_url.to_string()).await, None)
}

fn sample(m: &Machines, id: &str, metrics: Option<&Value>) -> Value {
    let mut history = lock(&m.overview.history);
    let list = history.entry(id.to_string()).or_default();
    let now = js::now_ms();
    if let Some(metrics) = metrics {
        if list.last().is_none_or(|last| now - last["t"].as_i64().unwrap_or(0) >= SAMPLE_GAP_MS) {
            list.push(json!({ "t": now, "cpu": metrics["cpuPct"], "mem": metrics["memPct"], "disk": metrics["diskPct"] }));
            if list.len() > MAX_SAMPLES {
                list.remove(0);
            }
        }
    }
    Value::Array(list.clone())
}

fn local_metrics(m: &Machines) -> Value {
    serde_json::to_value(read_local_metrics(js::now_ms(), &ports::Gauges(m.db.clone()))).unwrap_or(Value::Null)
}

/// The agents are an extra on the row: a failed read must not take the gauges
/// down with it.
async fn agents_by_machine(m: &Arc<Machines>, local_id: Option<String>, machines: &[Machine]) -> HashMap<String, Value> {
    let machines: Vec<(String, bool)> = machines.iter().map(|row| (text(&row.id).to_string(), !text(&row.base_url).is_empty())).collect();
    let (open_chats, asked) = agents::live_chats(m.app.upgrade().as_deref());
    let memory = m.clone();
    let board = m.app.upgrade().and_then(|app| app.services.find::<Board>());
    let read = m.db.read(move |db| {
        let parked_chats = memory.overview.parked.chats(db, &asked);
        let review_waits = board.map(|b| b.review_waits(db)).unwrap_or_default();
        let input = agents::Input { machines, local_id, open_chats, parked_chats, now: js::now_ms(), owner_names: None, review_waits };
        agents::read_machine_agents(db, &input)
    });
    read.await.unwrap_or_else(|error| {
        eprintln!("[fleet] agents of the overview not read: {error}");
        HashMap::new()
    })
}

async fn overview(Extension(m): St, ctx: Ctx, method: Method, body: Bytes) -> Response {
    if method != Method::GET {
        return by_id(&m, &ctx, method, "overview", &body).await;
    }
    let local = m.store.upsert_local().await.ok();
    let local_id = local.as_ref().map(|l| text(&l.id).to_string());
    let (servers, errors) = m.providers.servers().await;
    let machines = match m.store.list().await {
        Ok(machines) => machines,
        Err(error) => return internal(error),
    };
    // Which agents run where is read off the board and the open turns.
    let mut agents = agents_by_machine(&m, local_id.clone(), &machines).await;
    let mut rows = Vec::new();
    for machine in machines {
        let id = text(&machine.id).to_string();
        let base_url = text(&machine.base_url).to_string();
        let is_local = Some(&id) == local_id.as_ref();
        let (mut remote, mut age) = (Remote::default(), None);
        let metrics = if is_local {
            Some(local_metrics(&m))
        } else if base_url.is_empty() || is_cloud_base_url(&base_url) {
            remote.reason = Some("not_a_node".into());
            None
        } else {
            (remote, age) = read_remote(&m, &id, &base_url).await;
            remote.metrics.clone()
        };
        let server = if is_local {
            None
        } else {
            let whereabouts = Whereabouts {
                name: text(&machine.name),
                hostname: text(&machine.hostname),
                base_url: Some(base_url.as_str()).filter(|u| !u.is_empty()),
                reported_hostname: Some(remote.hostname.as_str()),
                reported_ips: &remote.ips,
            };
            match_server(&servers, &whereabouts)
        };
        // The provider's own word wins over a silent node: powered off is stopped, not broken.
        let stopped = server.is_some_and(|s| s.status == "off");
        let (state, reason) = match (&metrics, stopped) {
            (Some(_), _) => ("live", None),
            (None, true) => ("stopped", Some("powered_off".to_string())),
            (None, false) => ("unreachable", remote.reason.clone()),
        };
        let platform = Some(text(&machine.platform)).filter(|p| !p.is_empty()).unwrap_or(if is_local { host::platform() } else { "" });
        let provider_error = match server {
            None if !is_local => errors.values().next(),
            Some(server) => errors.get(server.adapter),
            None => None,
        };
        let mut row = json!({
            "id": id,
            "name": machine.name,
            "local": is_local,
            "platform": platform,
            "state": state,
            "reason": reason,
            "metrics": metrics,
            "history": sample(&m, &id, metrics.as_ref()),
            "provider": server.map(|s| s.facts.clone()),
        });
        if let Some(agents) = agents.remove(&id) {
            row["agents"] = agents;
        }
        row["providerError"] = json!(provider_error);
        if !remote.hostname.is_empty() {
            row["reportedHostname"] = json!(remote.hostname);
        }
        if let Some(age) = age {
            row["stale"] = json!(true);
            row["ageMs"] = json!(age);
        }
        row["at"] = json!(js::now_ms());
        rows.push(row);
    }
    let adapters: Vec<Value> = providers::ADAPTERS
        .iter()
        .map(|(id, label)| json!({ "id": id, "label": label, "configured": m.providers.configured(id) }))
        .collect();
    ok(json!({ "machines": rows, "providers": adapters }))
}

async fn provider_token(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>, body: Bytes) -> Response {
    if method != Method::PUT {
        return not_found();
    }
    if let Some(refused) = refuse_guest(&ctx) {
        return refused;
    }
    if !providers::ADAPTERS.iter().any(|a| a.0 == id) {
        return Reply::error(404, "unknown provider");
    }
    let token = read_json(&body).and_then(|b| b.get("token").cloned()).filter(|t| t.is_null() || t.is_string());
    let Some(token) = token else { return Reply::error(400, "token must be a string or null") };
    match providers::write_token(&m.state_dir, &id, token.as_str()) {
        Ok(true) => ok(json!({ "ok": true, "configured": m.providers.configured(&id) })),
        Ok(false) => Reply::error(400, "that does not look like an API token"),
        Err(error) => internal(error),
    }
}

async fn machines_health(Extension(m): St, ctx: Ctx, method: Method, body: Bytes) -> Response {
    if method != Method::GET {
        return by_id(&m, &ctx, method, "health", &body).await;
    }
    let file = tokio::fs::read_to_string(m.tooling_dir.join(health::MACHINES_HEALTH_FILE)).await.ok();
    Reply::json(health::health_answer(file.as_deref()))
}

async fn primary_hold(Extension(m): St, ctx: Ctx, method: Method, body: Bytes) -> Response {
    if method != Method::GET {
        return by_id(&m, &ctx, method, "primary-hold", &body).await;
    }
    let mut said = json!(m.hold.status());
    if let Some(primary) = super::stopped::by(&m) {
        said["stoppedBy"] = primary;
    }
    ok(said)
}

/// Ended only from this computer, as the approval of a pairing is: never the
/// tunnel, never a guest.
async fn primary_hold_release(Extension(m): St, ctx: Ctx, method: Method, headers: HeaderMap, body: Bytes) -> Response {
    if method != Method::POST {
        return not_found();
    }
    let local = ctx.caller.is_loopback() && !ctx.caller.via_tunnel;
    if !local || ctx.caller.role == Some(Role::Guest) {
        return coded(403, "local_session_required", "the wait for the nodes is ended only from this computer");
    }
    let Some(app) = m.app.upgrade() else { return internal("the server is stopping") };
    if let Some(refusal) = crate::wire::person_signed(app, PRIMARY_HOLD_RELEASE_PATH, headers, body.to_vec()).await {
        return answer(403, refusal);
    }
    if !m.hold.release_by_hand() {
        return coded(409, "not_waiting", "this server is not waiting for its nodes");
    }
    ok(json!({ "ok": true, "hold": m.hold.status() }))
}

async fn metrics(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    ok(json!({ "metrics": local_metrics(&m), "hostname": host::hostname(), "publicIps": host::public_addresses() }))
}

async fn security(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    ok(json!(m.security.report().await))
}

async fn disk_space(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    ok(m.disk.state())
}

async fn disk_measure(Extension(m): St, method: Method) -> Response {
    if method != Method::POST {
        return not_found();
    }
    // Minutes of work: the answer says it started, `measuring` says when it ends.
    let disk = m.disk.clone();
    tokio::spawn(async move { disk.measure_all().await });
    let mut state = m.disk.state();
    state["measuring"] = json!(true);
    answer(202, state)
}

/// An entry id as the route's pattern takes it, `[a-z-]+`.
fn is_entry_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')
}

/// The map of this machine and the last one each node sent.
async fn machines_maps(m: &Machines) -> Value {
    let map = m.disk_map.state().await;
    json!({ "map": map, "peers": m.disk_peers.list() })
}

async fn disk_machines(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    ok(machines_maps(&m).await)
}

/// This machine's alone: what a node answers to its primary.
async fn disk_map(Extension(m): St, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    ok(m.disk_map.state().await)
}

async fn disk_map_measure(Extension(m): St, method: Method) -> Response {
    if method != Method::POST {
        return not_found();
    }
    // Minutes of work: the answer says it started, `measuring` says when it is over.
    m.disk_map.measure_behind();
    answer(202, machines_maps(&m).await)
}

async fn disk_map_stop(Extension(m): St, method: Method) -> Response {
    if method != Method::POST {
        return not_found();
    }
    m.disk_map.stop();
    ok(machines_maps(&m).await)
}

fn disk_refusal(choice: Choice) -> Response {
    let status = match choice {
        Choice::Unknown => 404,
        Choice::NotSaved => 500,
        _ => 409,
    };
    answer(status, json!({ "error": choice.word() }))
}

/// Turning an entry on and "free now" remove files: they are the person's, by
/// signature. `None` when the person asks.
fn not_the_person(m: &Machines, ctx: &Ctx, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8], what: &str) -> Option<Response> {
    let Some(app) = m.app.upgrade() else { return Some(answer(403, Person::only_body(what))) };
    let person = Person::new(&app, ctx);
    let target = uri.path_and_query().map_or("", |p| p.as_str());
    let verified = tokio::task::block_in_place(|| person.verified(method.as_str(), target, headers, body));
    (!verified).then(|| answer(403, Person::only_body(what)))
}

async fn disk_clear(Extension(m): St, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<String>, body: Bytes) -> Response {
    if method != Method::POST || !is_entry_id(&id) {
        return not_found();
    }
    if let Some(refused) = not_the_person(&m, &ctx, &method, &uri, &headers, &body, "freeing disk space") {
        return refused;
    }
    match m.disk.clear_now(&id) {
        Choice::Started => answer(202, m.disk.state()),
        refused => disk_refusal(refused),
    }
}

async fn disk_auto(Extension(m): St, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, Path(id): Path<String>, body: Bytes) -> Response {
    if method != Method::PUT || !is_entry_id(&id) {
        return not_found();
    }
    let asked = read_json(&body);
    if let Some(hours) = asked.as_ref().and_then(|b| b.get("quietHours")) {
        let chosen = hours.as_f64().filter(|h| h.fract() == 0.0 && (1.0..=720.0).contains(h));
        let (Some(hours), true) = (chosen, asked.as_ref().is_some_and(|b| b.get("auto").is_none())) else {
            return answer(400, json!({ "error": "quietHours must be a whole number from 1 to 720, alone" }));
        };
        if let Some(refused) = not_the_person(&m, &ctx, &method, &uri, &headers, &body, "choosing when disk space is freed") {
            return refused;
        }
        return match m.disk.set_quiet_hours(&id, hours as u64) {
            Ok(true) => ok(m.disk.state()),
            Ok(false) => disk_refusal(Choice::NotSaved),
            Err("unknown") => disk_refusal(Choice::Unknown),
            Err(word) => answer(409, json!({ "error": word })),
        };
    }
    let Some(on) = asked.as_ref().and_then(|b| b["auto"].as_bool()) else {
        return answer(400, json!({ "error": "auto must be true or false" }));
    };
    // Turning one off removes nothing and stays open.
    if on {
        if let Some(refused) = not_the_person(&m, &ctx, &method, &uri, &headers, &body, "letting disk space be freed every day") {
            return refused;
        }
    }
    match m.disk.set_auto(&id, on) {
        Choice::Saved => ok(m.disk.state()),
        refused => disk_refusal(refused),
    }
}

/// `POST /api/test/machines`: a paired node as the handshake would leave it.
async fn seed_node(Extension(m): St, body: Bytes) -> Response {
    let body = read_json(&body).unwrap_or(Value::Null);
    let name = body["name"].as_str().unwrap_or("").trim();
    if name.is_empty() {
        return answer(400, json!({ "error": "name required" }));
    }
    let status = body["status"].as_str().unwrap_or("online");
    if status != "online" && status != "offline" {
        return answer(400, json!({ "error": "status must be online | offline" }));
    }
    let base_url = body["baseUrl"].as_str().map(str::trim).filter(|u| !u.is_empty()).map(str::to_string).unwrap_or_else(|| {
        let mut slug = String::new();
        for c in name.to_lowercase().chars() {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-') {
                slug.push(c);
            } else if !slug.ends_with('-') {
                slug.push('-');
            }
        }
        format!("https://{slug}.test:3333")
    });
    let node_host = url_host(&base_url);
    if node_host.is_empty() {
        return answer(400, json!({ "error": "Invalid URL" }));
    }
    let machine = match m.store.upsert_node(&node_host, name, &base_url, None).await {
        Ok(machine) => machine,
        Err(error) => return answer(400, json!({ "error": error.to_string() })),
    };
    let id = text(&machine.id).to_string();
    if status == "offline" {
        if let Err(error) = m.store.mark_node_offline(&id).await {
            return internal(error);
        }
    }
    match m.store.get(&id).await {
        Ok(seeded) => ok(json!({ "ok": true, "machine": seeded })),
        Err(error) => internal(error),
    }
}

/// The repository a project's `origin` names, the same on every computer.
pub async fn repository_key_of_folder(path: &str) -> Option<String> {
    let run = tokio::process::Command::new("git").args(["-C", path, "remote", "get-url", "origin"]).stderr(std::process::Stdio::null()).kill_on_drop(true).output();
    let output = tokio::time::timeout(Duration::from_secs(10), run).await.ok()?.ok()?;
    if !output.status.success() {
        return None;
    }
    normalize_repository_key(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(test)]
mod disk_tests {
    use super::*;
    use topics_server_system_around::security::person_key::PersonKeys;

    /// `disk-space-clear.test.ts`: turning an entry on and "free now" are the
    /// person's; turning one off stays open. Only ids that start nothing and
    /// write nothing are used: the service here sees the real machine.
    ///
    /// The key store is named by the test: on macOS the installed one sits behind
    /// the root anchor, where the interface alone is never the person.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_gestures_that_remove_files_are_the_persons() {
        let app = crate::wire::nodes::test_app("disk-gate");
        app.services.put(Arc::new(PersonKeys::new(app.ctx.home.clone(), None, None)));
        let m = app.services.find::<Machines>().expect("machines");
        let interface = || {
            let mut headers = HeaderMap::new();
            headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
            headers
        };
        let mut agent = interface();
        agent.insert("x-agent-token", HeaderValue::from_str(&"a".repeat(64)).expect("header"));
        let ask = |method: Method, id: &str, headers: HeaderMap, body: &str| {
            let (m, ctx, id, body) = (m.clone(), app.ctx.clone(), id.to_string(), Bytes::from(body.to_string()));
            let clear = method == Method::POST;
            async move {
                let path = format!("/api/disk-space/entries/{id}{}", if clear { "/clear" } else { "" });
                let uri: Uri = path.parse().expect("uri");
                if clear {
                    disk_clear(Extension(m), ctx, method, uri, headers, Path(id), body).await.status().as_u16()
                } else {
                    disk_auto(Extension(m), ctx, method, uri, headers, Path(id), body).await.status().as_u16()
                }
            }
        };
        for headers in [HeaderMap::new(), agent.clone()] {
            assert_eq!(ask(Method::POST, "npm", headers.clone(), "").await, 403);
            assert_eq!(ask(Method::PUT, "npm", headers, r#"{"auto":true}"#).await, 403);
        }
        // The safe direction is open to anyone (an unknown id writes nothing).
        assert_eq!(ask(Method::PUT, "nope", agent, r#"{"auto":false}"#).await, 404);
        assert_eq!(ask(Method::PUT, "npm", interface(), r#"{"auto":"yes"}"#).await, 400);
        assert_eq!(ask(Method::PUT, "npx", interface(), r#"{"auto":true}"#).await, 409);
        assert_eq!(ask(Method::POST, "nope", interface(), "").await, 404);
        assert_eq!(ask(Method::POST, "npx", interface(), "").await, 409);
        assert_eq!(ask(Method::POST, "Npm", interface(), "").await, 404);
        // The quiet hours are the person's too; refused values and entries write nothing.
        assert_eq!(ask(Method::PUT, "rust-builds", HeaderMap::new(), r#"{"quietHours":12}"#).await, 403);
        assert_eq!(ask(Method::PUT, "rust-builds", interface(), r#"{"quietHours":721}"#).await, 400);
        assert_eq!(ask(Method::PUT, "rust-builds", interface(), r#"{"quietHours":2,"auto":true}"#).await, 400);
        assert_eq!(ask(Method::PUT, "npm", interface(), r#"{"quietHours":12}"#).await, 409);
        assert_eq!(ask(Method::PUT, "nope", interface(), r#"{"quietHours":12}"#).await, 404);
    }

    /// Behind the root anchor (macOS) with no key enrolled, a click of the
    /// interface is not enough. Run on every system.
    #[tokio::test(flavor = "multi_thread")]
    async fn behind_the_root_anchor_the_interface_alone_frees_nothing() {
        let app = crate::wire::nodes::test_app("disk-gate-anchored");
        let anchor = app.ctx.home.join("anchor/person-key.pub");
        app.services.put(Arc::new(PersonKeys::new(app.ctx.home.clone(), Some(anchor), None)));
        let m = app.services.find::<Machines>().expect("machines");
        let mut headers = HeaderMap::new();
        headers.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
        let uri: Uri = "/api/disk-space/entries/npx/clear".parse().expect("uri");
        let answered = disk_clear(Extension(m), app.ctx.clone(), Method::POST, uri, headers, Path("npx".into()), Bytes::new()).await;
        assert_eq!(answered.status().as_u16(), 403);
    }
}
