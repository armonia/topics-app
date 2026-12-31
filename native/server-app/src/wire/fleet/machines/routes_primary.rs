//! `/api/nodes/primary/*`: this machine RECEIVES the primary
//! (`routes/nodes-primary.ts`).

use axum::body::Body;
use axum::extract::{Extension, Request};
use axum::http::{HeaderMap, Method};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply, Role};
use topics_server_fleet::machine::host::hostname;
use topics_server_fleet::machine::inputs::query_value;
use topics_server_fleet::primary::markers::{clear_restore_status, confirms_restore, read_restore_status};
use topics_server_fleet::primary::order::Order;
use topics_server_fleet::primary::replica::replica_commands_from_env;
use topics_server_fleet::primary::store::lease_refusal;
use topics_server_fleet::primary::switch::{free_bytes_of, CommitLocal, CommitVerdict, ManifestFile, ReceiveChecks, Switch, DB_NAME};

use super::ports;
use super::routes::{answer, coded, internal, not_found, ok, read_json, St};
use super::services::Machines;
use crate::wire::restart::Restarter;

const CONFIRM_HEADER: &str = "x-topics-switch-confirm";
/// What the front door takes for one request.
const CHUNK_LIMIT: usize = 200 * 1024 * 1024;

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/nodes/primary/incoming", any(incoming))
        .route("/api/nodes/primary/have", any(have))
        .route("/api/nodes/primary/commit", any(commit))
        .route("/api/nodes/primary/confirm", any(confirm))
}

fn header_map(headers: &HeaderMap) -> std::collections::HashMap<String, String> {
    headers.iter().filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string()))).collect()
}

/// Only the device of the primary holding this node's channel: the bundle
/// replaces this machine's whole database. A delegated credential is always a
/// guest, and a guest is never a primary. No channel, no switch.
fn authorize(m: &Machines, ctx: &Ctx, headers: &HeaderMap) -> Result<(), Response> {
    if ctx.caller.role == Some(Role::Guest) {
        return Err(coded(403, "delegated_scope", "a delegated credential cannot move the primary"));
    }
    let Some(channel) = m.role.channel() else {
        return Err(coded(403, "no_channel", "this machine has no primary channel: nobody may hand it the primary"));
    };
    if ctx.caller.device.as_deref() != Some(channel.device_id.as_str()) {
        return Err(coded(403, "not_channel", "only the primary holding this node's channel may hand it the primary"));
    }
    // A switch bundle moves the primary around the lease: refused before anything is staged.
    if let Some((code, error)) = lease_refusal(&ports::lease_settings()) {
        return Err(coded(409, code, error));
    }
    match m.role.reject_stale(&header_map(headers)) {
        Some(refusal) => Err(answer(refusal.status, serde_json::from_str(&refusal.body).unwrap_or(Value::Null))),
        None => {
            m.role.guard_nodes_call(&header_map(headers), ctx.caller.device.as_deref());
            Ok(())
        }
    }
}

fn switch(m: &Machines) -> Result<&Switch, Response> {
    m.switch.as_ref().ok_or_else(|| internal("the switch is not available"))
}

pub(super) fn receive_checks(m: &Machines) -> ReceiveChecks {
    ReceiveChecks::new(
        m.secrets_dir.clone(),
        m.app_data_dir.clone(),
        m.data_dir.join(DB_NAME),
        topics_server_core::dirs::home().join(".claude").join("projects"),
        replica_commands_from_env(&ports::lease_settings()),
    )
}

async fn incoming(Extension(m): St, ctx: Ctx, req: Request) -> Response {
    if let Err(refused) = authorize(&m, &ctx, req.headers()) {
        return refused;
    }
    if req.method() != Method::PUT {
        return answer(405, json!({ "error": "method not allowed" }));
    }
    let name = query_value(req.uri().query(), "name").unwrap_or_default();
    let offset = query_value(req.uri().query(), "offset").unwrap_or_default();
    match switch(&m) {
        Ok(switch) if !switch.is_safe_bundle_name(&name) => return coded(400, "invalid_input", "refused bundle name"),
        Ok(_) => {}
        Err(response) => return response,
    }
    // `Number("")` is zero.
    let offset = if offset.trim().is_empty() { Some(0) } else { offset.trim().parse::<u64>().ok() };
    let Some(offset) = offset else { return coded(400, "invalid_input", "offset must be a whole number") };
    let Ok(bytes) = axum::body::to_bytes(Body::new(req.into_body()), CHUNK_LIMIT).await else { return Reply::error(413, "Payload Too Large") };
    let written = tokio::task::spawn_blocking(move || {
        let switch = m.switch.as_ref().ok_or("the switch is not available")?;
        switch.write_incoming_chunk(&m.state_dir, &name, offset, &bytes).inspect_err(|_| {
            // A chunk out of order means the sender gave up: nothing staged is kept.
            let _ = Switch::discard_incoming(&m.state_dir);
        })
    })
    .await;
    match written {
        Ok(Ok(size)) => ok(json!({ "ok": true, "size": size })),
        Ok(Err(error)) => coded(400, "invalid_chunk", &error),
        Err(error) => internal(error),
    }
}

async fn have(Extension(m): St, ctx: Ctx, req: Request) -> Response {
    if let Err(refused) = authorize(&m, &ctx, req.headers()) {
        return refused;
    }
    if req.method() != Method::POST {
        return answer(405, json!({ "error": "method not allowed" }));
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), CHUNK_LIMIT).await else { return Reply::error(413, "Payload Too Large") };
    let files = read_json(&bytes).and_then(|b| serde_json::from_value::<Vec<ManifestFile>>(b.get("files")?.clone()).ok());
    let Some(files) = files else { return coded(400, "invalid_input", "files must be a list") };
    let found = tokio::task::spawn_blocking(move || {
        let switch = m.switch.as_ref().ok_or("the switch is not available".to_string())?;
        switch.names_already_copied(&m.state_dir, &files, Some(&receive_checks(&m)))
    })
    .await;
    match found {
        Ok(Ok(names)) => ok(json!({ "have": names })),
        Ok(Err(error)) => internal(error),
        Err(error) => internal(error),
    }
}

/// Verifies the staged bundle, then restarts: the next boot restores it before
/// the database is opened. Nothing is swapped under the running server.
async fn commit(Extension(m): St, ctx: Ctx, req: Request) -> Response {
    if let Err(refused) = authorize(&m, &ctx, req.headers()) {
        return refused;
    }
    if req.method() != Method::POST {
        return answer(405, json!({ "error": "method not allowed" }));
    }
    // Taking a commit that nothing restores would retire the sender while nobody takes over.
    if m.app.upgrade().and_then(|app| app.services.find::<Restarter>()).is_none() {
        return coded(501, "not_wired", "not wired: restart (this server cannot restart itself to restore the primary)");
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), CHUNK_LIMIT).await else { return Reply::error(413, "Payload Too Large") };
    let manifest = read_json(&bytes).unwrap_or_else(|| json!({}));
    // The bundle replaces this database and names a primary: the node token that
    // carried it is a file, so the person's own order must name this computer.
    let order = manifest.get("proof").and_then(|p| serde_json::from_value::<Order>(p.clone()).ok());
    let (epoch, primary) = (manifest["epoch"].as_i64().unwrap_or(0), manifest["toMachineId"].as_str().unwrap_or(""));
    if !m.role.vouches(epoch, primary, order.as_ref()) || order.as_ref().and_then(Order::host) != Some(hostname()) {
        let _ = Switch::discard_incoming(&m.state_dir);
        let error = "this computer does not trust the signature of this switch: an administrator adds the public key of the sending computer to its peer-keys file";
        eprintln!("[primary] commit refused: {error}");
        return coded(403, "person_only", error);
    }
    let taken = tokio::task::spawn_blocking(move || {
        let switch = m.switch.as_ref().ok_or("the switch is not available".to_string())?;
        let receive = receive_checks(&m);
        let local = CommitLocal { hostname: &hostname(), epoch: m.role.epoch(), free_bytes: &free_bytes_of, receive: Some(&receive) };
        let verdict = switch.commit_incoming(&m.state_dir, &manifest, &local)?;
        match &verdict {
            // A refused bundle is never committed later: its secrets leave the disk now.
            CommitVerdict::Refused { .. } => {
                let _ = Switch::discard_incoming(&m.state_dir);
            }
            CommitVerdict::Committed(_) => {
                if let Some(order) = &order {
                    m.role.record_order(order);
                }
                eprintln!(
                    "[primary] committed the primary at epoch {} from {}: restarting to restore it",
                    manifest["epoch"],
                    manifest["fromMachineId"].as_str().unwrap_or("undefined")
                );
                m.fence.host().restart_server();
            }
        }
        Ok::<_, String>(verdict)
    })
    .await;
    match taken {
        Ok(Ok(CommitVerdict::Committed(counts))) => ok(json!({ "ok": true, "counts": counts })),
        Ok(Ok(CommitVerdict::Refused { code, error })) => coded(409, code, &error),
        Ok(Err(error)) => internal(error),
        Err(error) => internal(error),
    }
}

/// Answers only to the one-time secret of that commit, never to a device: after
/// the restore the sender's node credential does not exist here. Without the
/// right secret the path does not exist.
async fn confirm(Extension(m): St, method: Method, headers: HeaderMap) -> Response {
    let secret = headers.get(CONFIRM_HEADER).and_then(|v| v.to_str().ok()).unwrap_or("");
    let status = read_restore_status(&m.app_data_dir);
    let right = status.as_ref().filter(|s| {
        let hash = s.get("confirmSha256").and_then(Value::as_str).unwrap_or("");
        !secret.is_empty() && confirms_restore(hash, secret)
    });
    let Some(status) = right else { return answer(404, json!({ "error": "not found" })) };
    let state = status.get("state").and_then(Value::as_str).unwrap_or("");
    let epoch = status.get("epoch").cloned().unwrap_or(Value::Null);
    if method == Method::GET {
        let primary = state == "restored" && m.role.is_primary() && Some(m.role.epoch()) == epoch.as_i64();
        let mut out = json!({ "state": state, "epoch": epoch, "primary": primary });
        for key in ["error", "warning"] {
            if let Some(value) = status.get(key).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
                out[key] = value.clone();
            }
        }
        return ok(out);
    }
    if method != Method::POST {
        return not_found();
    }
    // Only a restore that failed is dropped: one still pending may yet succeed.
    if state != "failed" {
        return coded(409, "not_failed", &format!("the restore is {state}"));
    }
    if let Err(error) = Switch::discard_incoming(&m.state_dir).and_then(|()| clear_restore_status(&m.app_data_dir)) {
        return internal(error);
    }
    eprintln!("[primary] the sender dropped the failed restore of epoch {epoch}: it stays the primary");
    ok(json!({ "ok": true }))
}
