//! `native/server-chat-api` in the server without Bun. One file per group of
//! routes in `chat_api/`.

use std::sync::Arc;

use axum::Router;
use serde_json::Value;
use topics_server_chat::checks::permission_policy;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Ctx;

use crate::App;

pub(crate) mod approvals;
mod background_work;
mod deletion;
mod sessions;
mod topics;
pub(crate) mod turn;

/// The permission policy in force for a chat; `None` on a database without policies.
pub(super) fn effective_policy(db: &Connection, topic: &Value) -> Option<&'static str> {
    permission_policy::has_policy_columns(db)
        .then(|| permission_policy::effective_policy_for_topic(db, topic["permissionPolicy"].as_str(), topic["projectPath"].as_str()))
}

pub fn install(app: &Arc<App>) {
    approvals::install(app);
    deletion::install(app);
    sessions::install(app);
    topics::install(app);
    turn::install(app);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .merge(approvals::router(app))
        .merge(deletion::router(app))
        .merge(sessions::router(app))
        .merge(topics::router(app))
        .merge(turn::router(app))
}

pub fn start(app: &Arc<App>) {
    approvals::start(app);
    sessions::start(app);
    topics::start(app);
    turn::start(app);
}

pub(crate) use turn::mark_navigated;
pub(crate) use topics::{archive_for_system, post_closed_work, post_owed_changes};

/// A new id for a row of `messages` (`crypto.randomUUID`).
pub(crate) fn new_row_id() -> String {
    topics::host::uuid_v4()
}

#[cfg(test)]
mod test_provider;

#[cfg(test)]
mod read_tests {
    use axum::body::Body;
    use axum::handler::Handler;
    use axum::http::Request;
    use axum::routing::any_service;
    use serde_json::json;
    use topics_server_core::Caller;
    use topics_server_prompt::service::PromptService;
    use topics_server_prompt::thread::Author;

    use super::*;

    async fn get(app: &Arc<App>, path: &str) -> Value {
        let router = app.router().with_state(app.ctx.clone());
        let mut request = Request::builder().uri(path).body(Body::empty()).expect("request");
        request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
        let response = Handler::call(any_service(router), request, ()).await;
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
        assert!(status.is_success(), "{path}: {status} {}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).expect("json")
    }

    async fn app_with_a_chat(name: &str) -> Arc<App> {
        let app = crate::wire::nodes::test_app(name);
        app.ctx
            .db
            .write(|db| db.execute_batch("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t','t','t','s','x','x');"))
            .await
            .expect("topic");
        app
    }

    /// A tool's long output lives in `message_tool_outputs`: the messages of a
    /// chat give it back, as Bun's `hydrateMessageBodies` does by default.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_messages_of_a_chat_carry_the_output_of_their_tools() {
        let app = app_with_a_chat("tool-output").await;
        let output = "a line of output\n".repeat(2000);
        let blocks = json!([{ "kind": "tool", "toolCall": { "id": "t1", "name": "Bash", "status": "success", "detail": { "type": "shell", "command": "ls", "output": output } } }]);
        let prompt = app.services.find::<PromptService>().expect("prompt");
        app.ctx
            .db
            .write(move |db| {
                prompt.thread(db).append_local_message("s", "assistant", "done", &Author::default(), Some(&blocks), None).expect("row");
                Ok(())
            })
            .await
            .expect("write");
        let moved: i64 = app.ctx.db.read(|db| db.query_row("SELECT COUNT(*) FROM message_tool_outputs", [], |r| r.get(0))).await.expect("read");
        assert_eq!(moved, 1, "the output left the row");

        let body = get(&app, "/api/topics/t/messages").await;
        assert_eq!(body["messages"][0]["blocks"][0]["toolCall"]["detail"]["output"], json!(output), "{body}");
    }

    /// The turn in flight is read back with its tool calls, which its row keeps
    /// only inside the blocks.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_messages_of_a_turn_in_flight_carry_its_tool_calls() {
        let app = app_with_a_chat("partial-calls").await;
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    r#"INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order, tool_calls, blocks)
                       VALUES ('m','s','assistant','half',1,'x',0,'[]','[{"kind":"tool","toolCall":{"id":"t1","name":"Bash","status":"running"}}]');"#,
                )
            })
            .await
            .expect("row");

        let body = get(&app, "/api/topics/t/messages").await;
        assert_eq!(body["messages"][0]["toolCalls"][0]["id"], json!("t1"), "{body}");
    }

    /// `promptNumber` counts what the person typed: not the rows that open like
    /// the machine's, nor the ones another agent wrote.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_prompts_number_skips_what_no_person_typed() {
        let app = app_with_a_chat("prompt-number").await;
        app.ctx
            .db
            .write(|db| {
                let rows: [(&str, &str, Option<&str>); 5] = [
                    ("one", "first", None),
                    ("cut", "[Topics] Your previous turn was cut by an error before it finished. Go on.", None),
                    ("agent", "from another chat", Some(r#"[{"kind":"agent-message"}]"#)),
                    ("steer", "go left", Some(r#"[{"kind":"steered","byAgent":true}]"#)),
                    ("two", "second", None),
                ];
                for (order, (id, content, blocks)) in rows.iter().enumerate() {
                    let parent = order.checked_sub(1).map(|before| rows[before].0);
                    db.execute(
                        "INSERT INTO messages (id, session_key, role, content, timestamp, blocks, parent_id, sort_order) VALUES (?1, 's', 'user', ?2, '2026-01-02T03:04:05.000Z', ?3, ?4, ?5)",
                        (id, content, blocks, parent, order as i64),
                    )?;
                }
                Ok(())
            })
            .await
            .expect("rows");

        // Both reads: the whole thread, and the capped one, which counts on a skeleton.
        for path in ["/api/history/s", "/api/history/s?limit=40"] {
            let body = get(&app, path).await;
            let numbers: Vec<(&str, Option<u64>)> =
                body["messages"].as_array().expect("messages").iter().map(|m| (m["id"].as_str().unwrap_or_default(), m["promptNumber"].as_u64())).collect();
            assert_eq!(numbers, [("one", Some(1)), ("cut", None), ("agent", None), ("steer", None), ("two", Some(2))], "{path}");
        }
    }

    /// Opening a chat while the boot still holds it, before the reattach has
    /// opened its stream, leaves the half-written row open.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_chat_opened_before_the_reattach_is_not_closed() {
        let app = app_with_a_chat("boot-held").await;
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO messages (id, session_key, role, content, timestamp, partial, sort_order) VALUES
                       ('u', 's', 'user', 'count', '2026-01-02T03:04:05.000Z', 0, 0),
                       ('a', 's', 'assistant', 'w00 w01 ', '2026-01-02T03:04:06.000Z', 1, 1);",
                )
            })
            .await
            .expect("rows");
        let open = || async {
            app.ctx.db.read(|db| db.query_row("SELECT partial, COALESCE(end_reason, '') FROM messages WHERE id = 'a'", [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))).await.expect("row")
        };

        crate::wire::chat::hold_at_boot(&app, "s", true);
        for path in ["/api/history/s", "/api/history/s?limit=40"] {
            get(&app, path).await;
            assert_eq!(open().await, (1, String::new()), "{path}");
        }
        // Once the boot has let the chat go, an orphaned row is closed as before.
        crate::wire::chat::hold_at_boot(&app, "s", false);
        get(&app, "/api/history/s").await;
        assert_eq!(open().await, (0, "closed-outside".to_string()));
    }

    /// What Bun's `messageQuotaField` says of the same rows, on the same database
    /// and history; `None` without Bun, except where the job demands the parity.
    fn bun_quota(database: &str, history: &std::path::Path) -> Option<Value> {
        const SCRIPT: &str = r#"
          import { Database } from "bun:sqlite";
          import * as quota from "./server/usage/project-quota.ts";
          const db = new Database(process.env.DB_PATH);
          quota.setProjectQuotaRunnerForTests(async (d, now) => quota.projectQuota(d, { now, historyFile: process.env.HISTORY, listTranscripts: () => [] }));
          await quota.refreshProjectQuota(db);
          const rows = db.query(`SELECT m.id id, t.provider provider, m.timestamp timestamp, m.model model, m.usage_prompt_tokens usagePromptTokens,
            m.usage_completion_tokens usageCompletionTokens, m.cache_read_tokens cacheReadTokens, m.cache_creation_tokens cacheCreationTokens,
            m.cache_creation_1h_tokens cacheCreation1hTokens FROM messages m JOIN topics t ON t.session_key = m.session_key`).all();
          console.log(JSON.stringify(Object.fromEntries(rows.map((m) => [m.id, quota.messageQuotaField(db, m, m.provider).quotaPct ?? null]))));
        "#;
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let run = std::process::Command::new("bun").args(["-e", SCRIPT]).env("DB_PATH", database).env("HISTORY", history).current_dir(repo).output();
        match run {
            Ok(out) if out.status.success() => Some(serde_json::from_slice(&out.stdout).expect("Bun's answer")),
            other if std::env::var("TOPICS_PARITY_REQUIRED").is_ok_and(|on| on == "1") => panic!("parity needs bun: {other:?}"),
            other => {
                eprintln!("quotaPct not compared with Bun: {other:?}");
                None
            }
        }
    }

    /// The share of the week on the messages of a chat and on its history: Bun's
    /// numbers, and no field where the share cannot be told.
    #[tokio::test(flavor = "multi_thread")]
    async fn messages_and_history_carry_the_quota_share_bun_would() {
        let app = app_with_a_chat("quota-share").await;
        let history = crate::wire::metering::money::quota_fixture::priced_chats(&app).await;
        let database = app.ctx.db.read(|db| Ok(db.path().map(str::to_string))).await.expect("read").expect("a file");
        let bun = bun_quota(&database, &history);
        for (session, chat, ids) in [("s", "t", &["m1", "m2", "m3", "m4"][..]), ("z", "c", &["m5"][..])] {
            for path in [format!("/api/topics/{chat}/messages"), format!("/api/history/{session}"), format!("/api/history/{session}?limit=0")] {
                let body = get(&app, &path).await;
                let rows = body["messages"].as_array().expect("messages");
                assert_eq!(rows.iter().map(|m| m["id"].as_str().unwrap_or_default()).collect::<Vec<_>>(), ids, "{path}");
                for row in rows {
                    let id = row["id"].as_str().unwrap_or_default();
                    let pct = row.get("quotaPct").and_then(Value::as_f64);
                    assert_eq!(pct.is_some(), ["m1", "m2", "m3"].contains(&id), "{path} {row}");
                    if let Some(pct) = pct {
                        assert_eq!((pct * 10_000.0).round() / 10_000.0, pct, "four decimals: {path} {row}");
                    }
                    if let Some(bun) = &bun {
                        assert_eq!(pct, bun[id].as_f64(), "{path} {id}");
                    }
                }
            }
        }
    }

    #[test]
    fn the_two_lists_of_machine_openings_are_one() {
        assert_eq!(topics_server_prompt::thread::MACHINE_TEXT_PREFIXES, topics_server_shared::shared::prompt_number::MACHINE_TEXT_PREFIXES);
    }
}
