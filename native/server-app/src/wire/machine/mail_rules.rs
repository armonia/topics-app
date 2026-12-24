//! The writing half of `server/routes/mail-rules.ts`.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::response::Response;
use serde_json::{json, Value};
use topics_server_attention::api::{create_mail_rule, current_mailboxes, list_mail_rules, move_mail_rule, remove_mail_rule, update_mail_rule, Mailbox, Refused};
use topics_server_attention::ports::inbox::{BridgeThreads, MailSettings};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{Ctx, DbError, Reply};
use topics_server_machine::{engine_log, Env};

/// The `mailboxes` setting and the send-side accounts of the environment.
struct Settings {
    setting: Option<String>,
    env: std::collections::HashMap<String, String>,
}

impl MailSettings for Settings {
    fn mailboxes_setting(&self) -> Option<String> {
        self.setting.clone()
    }

    fn env_accounts(&self) -> Vec<(String, String)> {
        let env = self.env.clone().into_iter().collect();
        let config = topics_server_system_around::api::read_mail_config(&env);
        config.map(|c| c.accounts.into_iter().map(|a| (a.name, a.address)).collect()).unwrap_or_default()
    }
}

/// The channel bridge's topic map (`server/services/bridge-topic-map.ts`).
struct Bridge(PathBuf);

impl Bridge {
    fn new(env: &Env) -> Self {
        let own = env.filled("JARVIS_CHANNELS_TOPICS").map(PathBuf::from);
        Bridge(own.unwrap_or_else(|| engine_log::channels_db_path(env).with_file_name("topics.json")))
    }
}

impl BridgeThreads for Bridge {
    fn session_key_of_bridge_thread(&self, thread_id: &str) -> Option<String> {
        topics_server_chat::external::bridge_topic_map::session_key_of_bridge_thread(thread_id, &self.0)
    }
}

fn mailboxes(db: &Connection, env: std::collections::HashMap<String, String>) -> Vec<Mailbox> {
    let setting = db.query_row("SELECT mailboxes_json FROM app_settings WHERE id = 1", [], |r| r.get(0)).optional().unwrap_or(None).flatten();
    current_mailboxes(&Settings { setting, env })
}

fn refused(Refused(message): Refused) -> Response {
    Reply::json_status(400, json!({ "error": "refused", "message": message }))
}

fn missing() -> Response {
    Reply::json_status(404, json!({ "error": "not_found" }))
}

fn respond(done: Result<Response, DbError>) -> Response {
    done.unwrap_or_else(|error| {
        eprintln!("[machine] mail rules: {error}");
        Reply::error(500, "Internal server error")
    })
}

/// A version 4 UUID from SQLite's generator (`crypto.randomUUID()`).
fn new_id(db: &Connection) -> topics_server_core::rusqlite::Result<String> {
    db.query_row(
        "SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' \
         || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))",
        [],
        |r| r.get(0),
    )
}

pub(super) async fn create(env: &Env, ctx: Ctx, input: Value) -> Response {
    let (bridge, vars) = (Bridge::new(env), env.vars.clone());
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    respond(
        ctx.db
            .write(move |db| {
                let boxes = mailboxes(db, vars);
                Ok(match create_mail_rule(db, &new_id(db)?, &input, &boxes, &bridge, now) {
                    Ok(rule) => Reply::json_status(201, rule),
                    Err(why) => refused(why),
                })
            })
            .await,
    )
}

pub(super) async fn update(env: &Env, ctx: Ctx, segment: &str, input: Value) -> Response {
    // `decodeURIComponent` throws on a broken escape: a 500 in Bun.
    let Ok(id) = topics_server_chat_around::ports::decode_uri_component(segment) else { return Reply::error(500, "Internal server error") };
    let (bridge, vars) = (Bridge::new(env), env.vars.clone());
    respond(
        ctx.db
            .write(move |db| {
                if let Some(position) = input.get("position").and_then(Value::as_f64) {
                    return Ok(match move_mail_rule(db, &id, position) {
                        Ok(true) => match list_mail_rules(db, None) {
                            Ok(rules) => Reply::json(json!({ "rules": rules })),
                            Err(why) => refused(why),
                        },
                        Ok(false) => missing(),
                        Err(why) => refused(why),
                    });
                }
                Ok(match update_mail_rule(db, &id, &input, &mailboxes(db, vars), &bridge) {
                    Ok(Some(rule)) => Reply::json(rule),
                    Ok(None) => missing(),
                    Err(why) => refused(why),
                })
            })
            .await,
    )
}

pub(super) async fn remove(ctx: Ctx, segment: &str) -> Response {
    let Ok(id) = topics_server_chat_around::ports::decode_uri_component(segment) else { return Reply::error(500, "Internal server error") };
    respond(
        ctx.db
            .write(move |db| {
                Ok(match remove_mail_rule(db, &id) {
                    Ok(true) => Reply::json(json!({ "ok": true })),
                    Ok(false) => missing(),
                    Err(why) => refused(why),
                })
            })
            .await,
    )
}
