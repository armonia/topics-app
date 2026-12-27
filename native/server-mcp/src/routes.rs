//! The routes of this slice: `POST /api/transcripts/import`
//! (`server/routes/transcript-import.ts`) and `/api/mcp/gateway`.

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::{any, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};

use crate::api::TranscriptImport;
use crate::gateway::{GatewayHttp, HttpAnswer, McpGateway};
use crate::js;
use crate::ports::{Ports, RoutePorts};

pub fn router(ports: Arc<dyn Ports>, host: Arc<dyn RoutePorts>) -> Router<Ctx> {
    let gateway = McpGateway::new(ports.clone(), topics_server_core::dirs::app_data_dir(), crate::server::node_platform());
    let gateway = Arc::new(GatewayHttp::new(Arc::new(gateway)));
    let importer = (ports, host.clone());
    Router::new()
        .route(
            "/api/transcripts/import",
            post(move |ctx: Ctx, body: Bytes| {
                let (ports, host) = importer.clone();
                async move { import(&ctx, &body, ports, host).await }
            }),
        )
        .route(
            "/api/mcp/gateway",
            any(move |method: Method, headers: HeaderMap, body: Bytes| {
                let (gateway, host) = (gateway.clone(), host.clone());
                async move {
                    if !host.agent_auth_ok(&headers) {
                        return Reply::error(401, "daemon token required");
                    }
                    let session = headers.get("mcp-session-id").and_then(|v| v.to_str().ok());
                    match gateway.handle(method.as_str(), session, &body).await {
                        Ok(answer) => response(answer),
                        Err(e) => Reply::error(500, &e),
                    }
                }
            }),
        )
}

fn response(answer: HttpAnswer) -> Response {
    let mut out = Response::new(answer.body.map_or_else(Body::empty, Body::from));
    *out.status_mut() = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in answer.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            let name = if name == "content-type" { header::CONTENT_TYPE } else { HeaderName::from_static(name) };
            out.headers_mut().insert(name, value);
        }
    }
    out
}

/// What the importer reads from the request body, and what it answers.
pub async fn import(ctx: &Ctx, body: &[u8], ports: Arc<dyn Ports>, host: Arc<dyn RoutePorts>) -> Response {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let text = |k: &str| js::some(&body, k).map_or_else(String::new, |v| js::text(Some(v)));
    let (provider, path) = (text("provider"), text("path"));
    let key = js::field(&body, "sessionKey").filter(|k| js::truthy(Some(k))).map(|k| js::text(Some(k)));
    let home = ctx.home.clone();
    let read = tokio::task::spawn_blocking(move || crate::transcript::read_transcript(&provider, &path, key.as_deref(), &home, ports.as_ref())).await;
    match read {
        Err(e) => Reply::error(500, &e.to_string()),
        // Bun answers these with `ctx.json`, which is never stored.
        Ok(TranscriptImport::Refused { status, error }) => Reply::json_status(status, json!({ "error": error })),
        Ok(TranscriptImport::Read { session_key, messages }) => {
            // The write replaces what the key held: a chat key that names no chat would leave orphan rows.
            if !session_key.starts_with("external:") {
                match names_a_chat(ctx, session_key.clone()).await {
                    Ok(true) => {}
                    Ok(false) => return Reply::json_status(404, json!({ "error": "no chat has this session key" })),
                    Err(e) => return Reply::error(500, &e),
                }
            }
            let imported = messages.len();
            match host.save_local_messages(&session_key, messages).await {
                Ok(()) => Reply::json(json!({ "sessionKey": session_key, "imported": imported })),
                Err(e) => Reply::error(if e.starts_with("not wired:") { 501 } else { 500 }, &e),
            }
        }
    }
}

async fn names_a_chat(ctx: &Ctx, key: String) -> Result<bool, String> {
    let db = ctx.db.clone();
    let read = tokio::task::spawn_blocking(move || {
        db.read_blocking(|db| db.prepare("SELECT 1 FROM topics WHERE session_key = ?1")?.exists([key]))
    });
    read.await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}
