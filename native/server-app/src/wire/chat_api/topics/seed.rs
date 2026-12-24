//! `POST /api/test/seed-message`: a row written straight into a thread, for the
//! end to end tests. Registered only with `TOPICS_E2E=1`, as in Bun.

use std::sync::Arc;

use axum::body::Bytes;
use axum::response::Response;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_core::{Ctx, Reply};
use topics_server_shared::server::secret_redaction;
use topics_server_shared::shared::lean_tool_call;

use super::host::uuid_v4;
use crate::App;

pub(super) async fn seed(_app: Arc<App>, ctx: Ctx, raw: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
    let text = |k: &str| body[k].as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let (Some(session_key), Some(role)) = (text("sessionKey"), text("role")) else {
        return Reply::json_status(400, json!({ "error": "sessionKey and role required" }));
    };
    let id = text("id").unwrap_or_else(uuid_v4);
    let timestamp = text("timestamp").unwrap_or_else(|| topics_server_core::js::iso_time(topics_server_core::js::now_ms()));
    let sort_order = body["sortOrder"].as_i64().unwrap_or_else(topics_server_core::js::now_ms);
    let answer = json!({ "ok": true, "id": id });
    let written = ctx
        .db
        .write(move |db| {
            let parent = match body.get("parentId") {
                Some(parent) => parent.as_str().map(str::to_string),
                None => db
                    .query_row("SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1", [&session_key], |r| r.get(0))
                    .optional()?,
            };
            let calls = secret_redaction::redact_deep(&body["toolCalls"]).into_owned();
            let blocks = secret_redaction::redact_deep(&body["blocks"]).into_owned();
            let number = |k: &str| body[k].as_f64();
            let whole = |k: &str| body[k].as_i64();
            db.execute(
                "INSERT INTO messages (id, session_key, role, content, thinking, tool_calls, blocks, media, partial, streamed_at, plan_status, timestamp, sort_order, parent_id, branch_index, latency_ms, usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    session_key,
                    role,
                    body["content"].as_str().unwrap_or_default(),
                    body["thinking"].as_str().filter(|t| !t.is_empty()),
                    lean_tool_call::tool_calls_column_for_row(calls.as_array().map(Vec::as_slice), body["blocks"].as_array().map(Vec::as_slice)),
                    lean_tool_call::blocks_for_disk(blocks.as_array().map(Vec::as_slice)),
                    (!body["media"].is_null()).then(|| topics_server_core::js::stringify(&body["media"])),
                    timestamp,
                    sort_order,
                    parent,
                    whole("branchIndex").unwrap_or(0),
                    number("latencyMs"),
                    number("usagePromptTokens"),
                    number("usageCompletionTokens"),
                    number("costCents"),
                    number("cacheReadTokens"),
                    number("cacheCreationTokens"),
                    number("cacheCreation1hTokens"),
                ],
            )?;
            if let Some(model) = body["model"].as_str() {
                db.execute("UPDATE messages SET model = ? WHERE id = ?", [model, &id])?;
            }
            Ok(())
        })
        .await;
    match written {
        Ok(_) => Reply::json(answer),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}
