//! The boot cleanup of the tools a dead server left open (`lib/boot-orphan-tools.ts`):
//! a closed row never keeps a tool "running", and an answer nobody collected before the
//! restart is put on the list of those still owed to the model.
//!
//! Between 29/12 and 31/12 nobody ran it, and 39 tools of closed turns stayed open.

use std::collections::HashSet;
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_chat::ports::Blobs;
use topics_server_core::js::{iso_time, now_ms, stringify};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, named_params, params, params_from_iter, Connection, OptionalExtension};
use topics_server_fleet::api::nodes::finalize_orphaned_running_tools;
use topics_server_fleet::ports::nodes::{OrphanRow, OrphanStore, OwedAnswer, OwedMark, ScanWindow};
use topics_server_shared::server::abort_cause::MACHINE_STOP_CAUSE_LIST;
use topics_server_system_around::integrations::owed_answers::mark_answer_owed;

use super::ports::MessageColumns;
use super::state::lock;
use crate::wire::chat_api::approvals::owed_by_call;

/// A row written shortly before the previous start may have been left open by it.
const SCAN_MARGIN_MS: i64 = 24 * 60 * 60 * 1000;

const NOT_ARCHIVED: &str = "(session_key IS NULL OR session_key NOT IN
    (SELECT session_key FROM topics WHERE archived = 1 AND session_key IS NOT NULL
       AND id NOT IN (SELECT ref_id FROM retirements WHERE kind = 'topic' AND retired_at >= datetime('now', '-30 days'))))";

struct Store(Mutex<Connection>);

impl Store {
    fn with<T>(&self, work: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        work(&lock(&self.0)).map_err(|e| e.to_string())
    }

    /// The assistant and tool rows of the window that satisfy `filter`, one at a time:
    /// thirty days of them at once are gigabytes.
    fn rows(&self, filter: &str, window: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        // Two indexed searches joined: an OR walks the whole thirty days.
        let sql = format!(
            "SELECT id, session_key, tool_calls, blocks, end_reason FROM messages
              WHERE timestamp >= date('now', '-30 days') AND partial = 0 AND {filter} AND {NOT_ARCHIVED}
                AND (:since IS NULL OR id IN (SELECT id FROM messages WHERE timestamp >= :since
                     UNION SELECT id FROM messages WHERE session_key IN (SELECT value FROM json_each(:sessions)) AND timestamp >= date('now', '-30 days')))"
        );
        let sessions = json!(window.map(|w| w.sessions.clone()).unwrap_or_default()).to_string();
        self.with(|db| {
            let mut statement = db.prepare(&sql)?;
            let text = |value: Sql| MessageColumns.decode_col(&value);
            let rows = statement.query_map(named_params! { ":since": window.map(|w| w.since.as_str()), ":sessions": sessions }, |r| {
                Ok(OrphanRow { id: r.get(0)?, session_key: r.get(1)?, tool_calls: text(r.get(2)?), blocks: text(r.get(3)?), end_reason: r.get(4)? })
            })?;
            for row in rows {
                each(row?);
            }
            Ok(())
        })
    }
}

impl OrphanStore for Store {
    fn candidates(&self, window: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        self.rows("(tool_calls IS NOT NULL OR blocks IS NOT NULL)", window, each)
    }

    fn content_of(&self, id: &str) -> Result<Option<String>, String> {
        self.with(|db| Ok(db.query_row("SELECT content FROM messages WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten()))
    }

    fn rewrite(&self, id: &str, content: Option<&str>, tool_calls: Option<&str>, blocks: Option<&str>, owed: &[OwedMark]) -> Result<(), String> {
        let column = |text: Option<&str>| text.map_or(Sql::Null, |t| MessageColumns.encode_col(t));
        self.with(|db| {
            let transaction = db.unchecked_transaction()?;
            transaction.execute(
                "UPDATE messages SET content = ?, tool_calls = COALESCE(?, tool_calls), blocks = COALESCE(?, blocks) WHERE id = ?",
                params![content, column(tool_calls), column(blocks), id],
            )?;
            for mark in owed {
                mark_answer_owed(&transaction, &mark.tool_call_id, &mark.session_key, &mark.row_id, mark.at)?;
            }
            transaction.commit()
        })
    }

    fn mark_owed(&self, mark: &OwedMark) -> Result<(), String> {
        self.with(|db| mark_answer_owed(db, &mark.tool_call_id, &mark.session_key, &mark.row_id, mark.at))
    }

    fn owed_answer_of(&self, tool_call: &Value, session_key: Option<&str>, row_id: &str) -> Option<OwedAnswer> {
        let owed = owed_by_call(tool_call, session_key, row_id)?;
        // The relay reads the table itself when it starts: the mark is what counts.
        Some(OwedAnswer { session_key: owed.session_key, tool_call_id: owed.tool_call_id, payload: Value::Null })
    }

    fn silent_rows(&self, window: Option<&ScanWindow>, each: &mut dyn FnMut(OrphanRow)) -> Result<(), String> {
        let silent = "role = 'assistant' AND (content IS NULL OR trim(content) = '') AND COALESCE(end_reason, '') <> 'cut-by-restart' AND (tool_calls IS NOT NULL OR blocks IS NOT NULL)";
        self.rows(silent, window, each)
    }

    fn set_content(&self, id: &str, content: &str) -> Result<(), String> {
        self.with(|db| db.execute("UPDATE messages SET content = ? WHERE id = ?", [content, id]).map(drop))
    }

    fn explain_mute_turns(&self, marker: &str, window: Option<&ScanWindow>) -> Result<(), String> {
        // A turn the machine stopped on purpose explains itself.
        let causes = vec!["?"; MACHINE_STOP_CAUSE_LIST.len()].join(",");
        let on_purpose: HashSet<String> = self.with(|db| {
            let sql = format!(
                "SELECT json_extract(metadata, '$.messageId') FROM activity_log
                  WHERE category = 'stream' AND timestamp >= date('now', '-30 days') AND json_extract(metadata, '$.cause') IN ({causes})"
            );
            let mut statement = db.prepare(&sql)?;
            let ids = statement.query_map(params_from_iter(MACHINE_STOP_CAUSE_LIST), |r| r.get::<_, Option<String>>(0))?;
            Ok(ids.flatten().flatten().collect())
        })?;
        let mut repaired = Vec::new();
        let ended = "role = 'assistant' AND blocks IS NOT NULL AND COALESCE(end_reason, '') <> 'cut-by-restart'";
        self.rows(ended, window, &mut |row| {
            let Some(text) = row.blocks.filter(|b| !on_purpose.contains(&row.id) && b.contains("nterrotto")) else { return };
            let Ok(Value::Array(mut blocks)) = serde_json::from_str::<Value>(&text) else { return };
            if let Some(verdict) = verdict_for(&blocks, marker) {
                blocks.push(verdict);
                repaired.push((row.id, stringify(&Value::Array(blocks))));
            }
        })?;
        for (id, blocks) in repaired {
            self.with(|db| db.execute("UPDATE messages SET blocks = ? WHERE id = ?", params![MessageColumns.encode_col(&blocks), id]).map(drop))?;
        }
        Ok(())
    }
}

/// The error of a tool that died with its turn, whoever wrote it.
fn died_with_the_turn(block: &Value) -> bool {
    let error = block["toolCall"]["error"].as_str().unwrap_or_default();
    block["kind"] == "tool" && ["Interrotto: ", "Interrotto, ", "[comando interrotto:"].iter().any(|sign| error.starts_with(sign)) // allow-italian: texts already stored
}

/// The verdict of a turn whose tools were interrupted and that says nothing of it.
fn verdict_for(blocks: &[Value], marker: &str) -> Option<Value> {
    let silent = blocks.iter().any(died_with_the_turn) && !blocks.iter().any(|b| b["kind"] == "error");
    silent.then(|| json!({ "kind": "error", "text": marker }))
}

/// When the last cleanup ran. Not `daemon-state.json`: a clean stop removes it, and every
/// restart walked the whole thirty days before the first request.
fn last_scan_file() -> std::path::PathBuf {
    topics_server_core::dirs::topics_home().join("orphan-tools-scan")
}

/// The rows since the last cleanup and those of the chats cut now. No cleanup on record:
/// the whole thirty days.
fn window(sessions: HashSet<String>) -> Option<ScanWindow> {
    let last: i64 = std::fs::read_to_string(last_scan_file()).ok()?.trim().parse().ok()?;
    Some(ScanWindow { since: iso_time(last - SCAN_MARGIN_MS), sessions: sessions.into_iter().collect() })
}

/// `live`: the chats whose turn outlived the restart, whose tools can still deliver.
/// Before the answer relay starts: it reads the marks this leaves.
pub(super) fn close_open_tools(db: Connection, live: &HashSet<String>, cut: HashSet<String>) -> usize {
    let (now, scan) = (now_ms(), window(live.iter().cloned().chain(cut).collect()));
    let owed = finalize_orphaned_running_tools(&Store(Mutex::new(db)), live, scan.as_ref(), now).len();
    if let Err(error) = std::fs::write(last_scan_file(), now.to_string()) {
        eprintln!("[ripresa] the next start reads thirty days again: {error}");
    }
    owed
}

/// What the start of the chats does to the questions of a turn the server died under.
#[cfg(test)]
pub(crate) fn start_after_a_crash(app: &crate::App) {
    close_open_tools(super::resume::open_connection(app).expect("db"), &HashSet::new(), HashSet::new());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(id: &str, name: &str, status: &str) -> Value {
        json!({ "kind": "tool", "toolCall": { "id": id, "name": name, "status": status, "args": {} } })
    }

    /// Through the start of the chats: a tool a dead server left running is closed with its
    /// reason, the one of a turn still alive is not touched, and what the person had
    /// answered to a question goes on the list the relay sends.
    ///
    /// @covers RUSTSRV-10
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_boot_closes_the_tools_a_dead_server_left_open() {
        let app = crate::wire::nodes::test_app("orphan-tools");
        let mut asked = tool("ask", "ask_user_question", "running");
        asked["toolCall"]["args"] = json!({ "questions": [{ "question": "Which one?", "options": [{ "label": "A" }] }] });
        asked["toolCall"]["userResponse"] = json!({ "kind": "questions", "answers": { "Which one?": "A" }, "submittedAt": "2026-12-31T10:00:00.000Z" });
        let rows = [("dead", json!([tool("one", "bash", "running")]).to_string()), ("asked", json!([asked]).to_string())];
        app.ctx
            .db
            .write(move |db| {
                for (id, blocks) in &rows {
                    db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, 'x', 'x')", [id])?;
                    db.execute(
                        "INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES (?1, 'topic:' || ?1, 'assistant', 'words', ?2, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1)",
                        params![id, MessageColumns.encode_col(blocks)],
                    )?;
                }
                Ok(())
            })
            .await
            .expect("rows");

        super::super::start(&app);

        let (dead, owed) = app
            .ctx
            .db
            .read(|db| {
                let blocks: Sql = db.query_row("SELECT blocks FROM messages WHERE id = 'dead'", [], |r| r.get(0))?;
                let owed: i64 = db.query_row("SELECT COUNT(*) FROM owed_answers WHERE tool_call_id = 'ask' AND session_key = 'topic:asked'", [], |r| r.get(0))?;
                Ok((MessageColumns.decode_col(&blocks).unwrap_or_default(), owed))
            })
            .await
            .expect("read");
        let dead: Value = serde_json::from_str(&dead).expect("blocks");
        assert_eq!(dead[0]["toolCall"]["status"], "error", "{dead}");
        assert_eq!(dead[1]["kind"], "error", "the turn says why: {dead}");
        assert_eq!(owed, 1, "the answer of the person was dropped");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_turn_still_alive_keeps_its_tools() {
        let app = crate::wire::nodes::test_app("orphan-tools-alive");
        let blocks = json!([tool("one", "bash", "running")]).to_string();
        let db = super::super::resume::open_connection(&app).expect("db");
        db.execute(
            "INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES ('m', 'topic:live', 'assistant', '', ?, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1)",
            params![MessageColumns.encode_col(&blocks)],
        )
        .expect("row");
        close_open_tools(db, &HashSet::from(["topic:live".to_string()]), HashSet::new());
        let after: Sql = app.ctx.db.read_blocking(|db| db.query_row("SELECT blocks FROM messages WHERE id = 'm'", [], |r| r.get(0))).expect("read");
        assert!(MessageColumns.decode_col(&after).unwrap_or_default().contains("\"running\""));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_second_start_does_not_walk_the_thirty_days() {
        std::fs::create_dir_all(topics_server_core::dirs::topics_home()).expect("home");
        let app = crate::wire::nodes::test_app("orphan-tools-window");
        close_open_tools(super::super::resume::open_connection(&app).expect("db"), &HashSet::new(), HashSet::new());
        assert!(window(HashSet::new()).is_some_and(|w| w.since > iso_time(now_ms() - 2 * SCAN_MARGIN_MS)));
    }
}
