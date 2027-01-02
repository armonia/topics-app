//! The hermetic boundary (`checkpoint` and `reset`, `services/db-snapshot.ts`)
//! and the chat rows only a live agent produces.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Path;
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Router};
use serde_json::{json, Map, Value};
use topics_server_capacity::api::DispatchHold;
use topics_server_chat::resume::stale_stream_sweep::{set_bench_stale_tick, set_bench_stale_timeout};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::Author;
use topics_server_system_around::processes::live_work::set_bench_ended_ttl;

use super::{body_of, refuse, text, Left};
use crate::App;

type Wired = Extension<Arc<App>>;

pub(super) fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/test/checkpoint", post(checkpoint))
        .route("/api/test/reset", post(reset))
        .route("/api/test/topics/{topic_id}/session-row", post(session_row))
        .route("/api/test/streams/partial", post(partial_stream))
}

fn baseline(app: &App) -> std::path::PathBuf {
    // The name Bun gives it, which the answers carry; the content is SQLite.
    dirs::data_dir(&app.root).join("e2e-baseline.json")
}

fn user_tables(db: &Connection, schema: &str) -> rusqlite::Result<Vec<String>> {
    let sql = format!("SELECT name FROM {schema}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    let mut query = db.prepare(&sql)?;
    let names = query.query_map([], |r| r.get(0))?.collect();
    names
}

/// A connection of the test's own: `VACUUM` and `ATTACH` are refused on the
/// server's writer, and a reset writes tables no single area owns.
async fn on_own_connection<T: Send + 'static>(app: &App, work: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let ctx = app.ctx.clone();
    let open = move || -> Result<T, String> {
        let told = |e: rusqlite::Error| e.to_string();
        let file: String = ctx.db.read_blocking(|db| db.query_row("PRAGMA database_list", [], |r| r.get(2))).map_err(|e| e.to_string())?;
        let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(told)?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(told)?;
        db.pragma_update(None, "foreign_keys", true).map_err(told)?;
        work(&db)
    };
    tokio::task::spawn_blocking(open).await.map_err(|e| e.to_string())?
}

/// A copy of the database as it is now.
fn snapshot(db: &Connection, file: &std::path::Path) -> Result<(usize, i64), String> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if file.exists() {
        std::fs::remove_file(file).map_err(|e| e.to_string())?;
    }
    let told = |e: rusqlite::Error| e.to_string();
    db.execute("VACUUM INTO ?1", [file.to_string_lossy()]).map_err(told)?;
    let tables = user_tables(db, "main").map_err(told)?;
    let mut rows = 0;
    for table in &tables {
        rows += db.query_row(&format!("SELECT COUNT(*) FROM main.\"{table}\""), [], |r| r.get::<_, i64>(0)).map_err(told)?;
    }
    Ok((tables.len(), rows))
}

async fn checkpoint(Extension(app): Wired) -> Response {
    let file = baseline(&app);
    let target = file.clone();
    match on_own_connection(&app, move |db| snapshot(db, &target)).await {
        Ok((tables, rows)) => Reply::json(json!({ "ok": true, "tables": tables, "rows": rows, "path": file })),
        Err(error) => refuse(500, &error),
    }
}

struct Restored {
    tables: usize,
    rows: i64,
    missing: Vec<String>,
}

/// Every user table back to the rows of the attached `snap`.
fn copy_back(db: &Connection) -> rusqlite::Result<Restored> {
    let present = user_tables(db, "main")?;
    let kept = user_tables(db, "snap")?;
    let missing: Vec<String> = kept.iter().filter(|t| !present.contains(t)).cloned().collect();
    let transaction = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    db.execute_batch("PRAGMA defer_foreign_keys = ON")?;
    // `server_seq` is the counter a window merges by: the restored rows go above
    // whatever any window has seen, or it would drop the hydrate of the reset.
    let seen: i64 = db.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
    for table in &present {
        db.execute(&format!("DELETE FROM main.\"{table}\""), [])?;
    }
    let mut rows = 0;
    for table in kept.iter().filter(|t| present.contains(t)) {
        let mut query = db.prepare("SELECT name FROM pragma_table_info(?1, 'snap')")?;
        let columns: Vec<String> = query.query_map([table], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<_>>()?;
        let list = columns.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ");
        // A trigger of an earlier insert may have written the row already.
        rows += db.execute(&format!("INSERT OR REPLACE INTO main.\"{table}\" ({list}) SELECT {list} FROM snap.\"{table}\""), [])? as i64;
    }
    db.execute("UPDATE ui_state SET server_seq = server_seq + ?1", [seen])?;
    transaction.commit()?;
    Ok(Restored { tables: kept.len() - missing.len(), rows, missing })
}

fn restore(db: &Connection, file: &std::path::Path) -> rusqlite::Result<Restored> {
    db.execute("ATTACH DATABASE ?1 AS snap", [file.to_string_lossy()])?;
    let done = copy_back(db);
    db.execute_batch("DETACH DATABASE snap")?;
    done
}

/// What lives in memory and belongs to the file that ends.
fn release(app: &Arc<App>) {
    if let Some(hold) = app.services.find::<DispatchHold>() {
        hold.release();
    }
    crate::wire::capacity::stage_mac_reading(app, None);
    set_bench_stale_timeout(None);
    set_bench_stale_tick(None);
    set_bench_ended_ttl(None);
    crate::wire::people::forget_pairing_requests(app);
    if let Some(left) = app.services.find::<Left>() {
        left.release();
    }
}

async fn reset(Extension(app): Wired) -> Response {
    release(&app);
    let file = baseline(&app);
    let Ok(taken) = std::fs::metadata(&file).and_then(|m| m.modified()) else {
        return Reply::json_status(409, json!({ "error": "no_checkpoint", "path": file }));
    };
    let taken = taken.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    match on_own_connection(&app, move |db| restore(db, &file).map_err(|e| e.to_string())).await {
        Ok(done) => {
            // The attention rows are mirrored in memory and read once.
            let _ = tokio::task::spawn_blocking(move || crate::wire::attention::reload_table(&app)).await;
            Reply::json(json!({ "ok": true, "tables": done.tables, "rows": done.rows, "missing": done.missing, "takenAt": iso_time(taken) }))
        }
        Err(error) => refuse(500, &error),
    }
}

/// ONE row of a transcript, as a provider would have left it.
async fn session_row(Extension(app): Wired, Path(topic): Path<String>, body: Bytes) -> Response {
    let body = body_of(&body);
    let Some(prompt) = app.services.find::<PromptService>() else { return refuse(500, "not wired: PromptService") };
    let written = app
        .ctx
        .db
        .write(move |db| {
            let session: Option<String> = db.query_row("SELECT session_key FROM topics WHERE id = ?1", [&topic], |r| r.get(0)).optional()?;
            let Some(session) = session else { return Ok(None) };
            // The engine session the row came from: what a real turn records, and what names its transcript.
            if let Some(claude) = body["claudeSessionId"].as_str().filter(|id| !id.is_empty()) {
                let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
                let sql = "INSERT OR REPLACE INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)";
                db.execute(sql, [session.as_str(), claude, &at])?;
            }
            let role = if body["role"] == "user" { "user" } else { "assistant" };
            let blocks = body.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty()));
            let author = Author { person_id: None, device_id: None };
            let stored = prompt.thread(db).append_local_message(&session, role, body["content"].as_str().unwrap_or(""), &author, blocks, None);
            Ok(Some(stored.map_err(|e| e.to_string())))
        })
        .await;
    match written {
        Ok(Some(Ok(message))) => Reply::json(json!({ "ok": true, "message": message })),
        Ok(Some(Err(error))) => refuse(500, &error),
        Ok(None) => refuse(404, "Topic not found"),
        Err(error) => refuse(500, &error.to_string()),
    }
}

const OUTPUT_LINE: &str = "the line of a tool output, as long as a real one\n";

/// `partialTurnRows`: a turn in flight, as heavy as a real one.
fn partial_turn(session: &str, finished: usize, kb: usize) -> (Vec<Map<String, Value>>, String, usize) {
    let output = OUTPUT_LINE.repeat((kb * 1024).div_ceil(OUTPUT_LINE.len()));
    let command = format!("bash -lc {}", Value::String(output.clone()));
    let alnum: Vec<char> = session.chars().filter(char::is_ascii_alphanumeric).collect();
    let prefix: String = alnum[alnum.len().saturating_sub(24)..].iter().collect();
    let call = |id: String, done: bool| {
        let mut call = json!({
            "id": id, "name": "Bash", "args": { "command": command }, "status": if done { "success" } else { "running" },
            "detail": { "type": "shell", "command": command, "output": output }, "startedAt": 1,
        });
        if done {
            call["result"] = output.clone().into();
            call["endedAt"] = 2.into();
        }
        call
    };
    let mut calls: Vec<Value> = (0..finished).map(|i| call(format!("{prefix}-{i}"), true)).collect();
    calls.push(call(format!("{prefix}-live"), false));
    let total = calls.len();
    let (user, assistant) = (format!("{prefix}-u"), format!("{prefix}-a"));
    let blocks: Vec<Value> = calls.iter().map(|c| json!({ "kind": "tool", "toolCall": c })).collect();
    let row = |value: Value| value.as_object().cloned().unwrap_or_default();
    let rows = vec![
        row(json!({ "id": user, "role": "user", "content": "question", "timestamp": iso_time(1) })),
        row(json!({
            "id": assistant, "role": "assistant", "content": "half of an answer", "timestamp": iso_time(2),
            "parentId": user, "partial": true, "blocks": blocks, "toolCalls": calls,
        })),
    ];
    (rows, assistant, total)
}

async fn partial_stream(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let Some(session) = text(&body, "sessionKey") else { return refuse(400, "sessionKey required") };
    let Some(prompt) = app.services.find::<PromptService>() else { return refuse(500, "not wired: PromptService") };
    let size = |key: &str, default: f64| body[key].as_f64().unwrap_or(default).max(0.0) as usize;
    let (rows, message, total) = partial_turn(&session, size("finishedTools", 6.0), size("toolKb", 4.0));
    let id = message.clone();
    let written = app
        .ctx
        .db
        .write(move |db| {
            let thread = prompt.thread(db);
            let saved = thread.save_local_messages(&session, &rows);
            if saved.is_ok() {
                prompt.streams().start_stream(&thread, &session, &id, None, false, false);
            }
            Ok(saved.map_err(|e| e.to_string()))
        })
        .await;
    match written {
        Ok(Ok(())) => Reply::json(json!({ "ok": true, "messageId": message, "toolCalls": total })),
        Ok(Err(error)) => refuse(500, &error),
        Err(error) => refuse(500, &error.to_string()),
    }
}
