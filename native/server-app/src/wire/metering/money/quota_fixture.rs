//! A chat whose messages the quota history can price, for the tests of the four
//! surfaces that carry `quotaPct`.

use std::sync::Arc;

use serde_json::json;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_metering::api::SharedProjectQuota;

use crate::App;

const HOUR: i64 = 3_600_000;

/// Chats `t` (session `s`, a Claude plan) and `c` (session `z`, Codex), a history
/// that rose in the hours of their messages, and the reading already taken.
pub(in crate::wire) async fn priced_chats(app: &Arc<App>) -> std::path::PathBuf {
    let now = now_ms();
    let hour = now / HOUR;
    let history = app.ctx.home.join(".topics").join("usage-history").join("history.jsonl");
    std::fs::create_dir_all(history.parent().expect("folder")).expect("folder");
    let lines: String = (0..=6)
        .rev()
        .map(|ago| format!("{}\n", json!({ "t": ((hour - ago) * HOUR) / 1000, "s": { "claude|a|7d": 30 - ago * 3 } })))
        .collect();
    std::fs::write(&history, lines).expect("history");
    app.ctx
        .db
        .write(move |db| {
            db.execute_batch(
                "INSERT OR IGNORE INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t','t','t','s','x','x'), ('c','c','c','z','x','x');
                 UPDATE topics SET provider = 'topics' WHERE id = 't'; UPDATE topics SET provider = 'codex' WHERE id = 'c';",
            )?;
            // Two closed hours, the running one, a row nothing was spent on, another maker.
            let rows = [
                ("m1", "s", "claude-opus-5-5", now - 3 * HOUR, Some(100_000)),
                ("m2", "s", "claude-sonnet-5-6", now - 2 * HOUR, Some(40_000)),
                ("m3", "s", "claude-opus-5-5", now - 1_000, Some(70_000)),
                ("m4", "s", "claude-opus-5-5", now - 500, None),
                ("m5", "z", "gpt-6.2-sol", now - 3 * HOUR, Some(90_000)),
            ];
            for (order, (id, session, model, at, prompt)) in rows.into_iter().enumerate() {
                let parent = (session == "s" && order > 0).then(|| rows[order - 1].0);
                db.execute(
                    "INSERT INTO messages (id, session_key, role, content, timestamp, model, usage_prompt_tokens, usage_completion_tokens, cache_read_tokens, cache_creation_1h_tokens, parent_id, sort_order)
                     VALUES (?1, ?2, 'assistant', 'done', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                    (id, session, iso_time(at), model, prompt, prompt.map(|_| 1_000), prompt.map(|p| p / 2), prompt.map(|_| 2_000), parent, order as i64),
                )?;
            }
            Ok(())
        })
        .await
        .expect("rows");
    let shared = app.services.get::<SharedProjectQuota>();
    tokio::task::spawn_blocking(move || shared.fresh(now as f64)).await.expect("count").expect("reading");
    history
}
