//! `/api/mail-rules` (`server/routes/mail-rules.ts`): the rules, their history and their writes.
//! The reads are `server-machine`'s queries, mounted here.

use std::path::Path as FsPath;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query};
use axum::response::Response;
use axum::routing::{get, patch};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{create_mail_rule, current_mailboxes, list_mail_rules, move_mail_rule, remove_mail_rule, update_mail_rule, Refused};
use topics_server_attention::ports::inbox::{BridgeThreads, MailSettings};
use topics_server_core::rusqlite::Connection;
use topics_server_core::{js, Ctx, Reply, Role};
use topics_server_machine::mail_rules as queries;

use super::Settings;
use crate::wire::attention::notices::open_connection;
use crate::wire::tasks::Board;
use crate::App;

/// The channel bridge's topic map.
struct Bridge {
    home: std::path::PathBuf,
}

impl BridgeThreads for Bridge {
    fn session_key_of_bridge_thread(&self, thread_id: &str) -> Option<String> {
        let env = topics_server_shared::api::process_env();
        let channels = topics_server_shared::services::channels_db_path::channels_db_path(&env, &self.home.to_string_lossy());
        let set = std::env::var("JARVIS_CHANNELS_TOPICS").ok();
        let path = topics_server_chat::external::bridge_topic_map::bridge_topic_map_path(set.as_deref(), FsPath::new(&channels));
        topics_server_chat::external::bridge_topic_map::session_key_of_bridge_thread(thread_id, &path)
    }
}

enum Write {
    Create(Value),
    Change(String, Value),
    Delete(String),
}

fn not_found() -> Response {
    Reply::json_status(404, json!({ "error": "not_found" }))
}

fn apply(db: &Connection, write: Write, id: &str, settings: &dyn MailSettings, bridge: &Bridge) -> Result<Response, Refused> {
    let boxes = current_mailboxes(settings);
    Ok(match write {
        Write::Create(input) => Reply::json_status(201, json!(create_mail_rule(db, id, &input, &boxes, bridge, js::now_ms())?)),
        Write::Change(id, input) => match input.get("position").and_then(Value::as_f64) {
            Some(position) => {
                if move_mail_rule(db, &id, position)? {
                    Reply::json(json!({ "rules": list_mail_rules(db, None)? }))
                } else {
                    not_found()
                }
            }
            None => update_mail_rule(db, &id, &input, &boxes, bridge)?.map_or_else(not_found, |rule| Reply::json(json!(rule))),
        },
        Write::Delete(id) => {
            if remove_mail_rule(db, &id)? {
                Reply::json(json!({ "ok": true }))
            } else {
                not_found()
            }
        }
    })
}

/// `readJsonObject`: anything that is not a plain object reads as `{}`.
fn object(bytes: &Bytes) -> Value {
    serde_json::from_slice::<Value>(bytes).ok().filter(Value::is_object).unwrap_or_else(|| json!({}))
}

async fn write(ctx: Ctx, settings: Arc<Settings>, board: Option<Arc<Board>>, write: Write) -> Response {
    // Bun's guests never get here: the path is not on their allowlist.
    if ctx.caller.role == Some(Role::Guest) {
        return Reply::error(403, "Forbidden");
    }
    let bridge = Bridge { home: ctx.home.clone() };
    let id = board.map(|b| topics_server_tasks::ports::Clock::uuid(&*b)).unwrap_or_default();
    let done = ctx.db.write(move |db| Ok(apply(db, write, &id, &*settings, &bridge))).await;
    match done {
        Ok(Ok(response)) => response,
        Ok(Err(refused)) => Reply::json_status(400, json!({ "error": "refused", "message": refused.0 })),
        Err(error) => {
            eprintln!("[mail-rules] {error}");
            Reply::error(500, "Internal server error")
        }
    }
}

async fn read(ctx: Ctx, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<Value> + Send + 'static) -> Response {
    if ctx.caller.role == Some(Role::Guest) {
        return Reply::error(403, "Forbidden");
    }
    match ctx.db.read(query).await {
        Ok(value) => Reply::json(value),
        Err(error) => {
            eprintln!("[mail-rules] {error}");
            Reply::error(500, "Internal server error")
        }
    }
}

async fn list(ctx: Ctx) -> Response {
    read(ctx, queries::list).await
}

async fn actions(ctx: Ctx, Query(params): Query<Vec<(String, String)>>) -> Response {
    let limit = params.into_iter().find(|(key, _)| key == "limit").map(|(_, value)| value);
    read(ctx, move |db| queries::actions(db, limit.as_deref())).await
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let Some(db) = open_connection(app) else { return Router::new() };
    let settings = Arc::new(Settings { db: Arc::new(std::sync::Mutex::new(db)) });
    let board = app.services.find::<Board>();
    let create = axum::routing::post({
        let (settings, board) = (settings.clone(), board.clone());
        move |ctx: Ctx, body: Bytes| write(ctx, settings, board, Write::Create(object(&body)))
    });
    let change = {
        let settings = settings.clone();
        move |ctx: Ctx, Path(id): Path<String>, body: Bytes| write(ctx, settings, None, Write::Change(id, object(&body)))
    };
    let delete = move |ctx: Ctx, Path(id): Path<String>| write(ctx, settings, None, Write::Delete(id));
    let collection = get(list).merge(create);
    // Bun ignores empty segments.
    Router::new()
        .route("/api/mail-rules", collection.clone())
        .route("/api/mail-rules/", collection)
        .route("/api/mail-rules/actions", get(actions))
        .route("/api/mail-rules/actions/", get(actions))
        .route("/api/mail-rules/{id}", patch(change).delete(delete))
}
