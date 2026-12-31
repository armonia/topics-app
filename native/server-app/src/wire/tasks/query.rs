//! `QueryPorts` for the board.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_capacity::overflow::queue_cards::read_queue_cards;
use topics_server_capacity::overflow::queue_reason::{derive_queue_reason, QueueContext, QueueTask};
use topics_server_capacity::ports::CardWords;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_review::evidence::api::SharedPreviews;
use topics_server_review::ports::evidence::{DeliverySheetData, ImageShape, MediaPaths, TaskCards};
use topics_server_shared::services::app_settings::{read_app_settings, resolve_owner_names};
use topics_server_tasks::ports::{QueryPorts, ReviewedCard};
use topics_server_tasks::pure::board_base::{is_agent_working, read_task_weight, status_event_enters};
use topics_server_tasks::pure::comment_author::agent_author_sql;

use super::{thread, Board};

struct Words;

impl CardWords for Words {
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        is_agent_working(dispatch_state)
    }
    fn weight(&self, raw: Option<&str>) -> Option<String> {
        read_task_weight(raw).map(Into::into)
    }
}

/// For the two reads of `SharedPreviews` that ask its ports nothing: the writes
/// go through `Board::card_previews`.
struct ReadsOnly;

const NO_WRITES: &str = "this SharedPreviews only reads";

impl TaskCards for ReadsOnly {
    fn file_exists(&self, _path: &str) -> bool {
        false
    }
    fn image_shape(&self, _path: &str) -> Option<ImageShape> {
        None
    }
    fn card_max_ratio(&self) -> f64 {
        f64::MAX
    }
    fn last_word_of_thread(&self, _db: &Connection, _task_id: &str) -> Option<String> {
        None
    }
    fn review_note(&self, _task_id: &str, _content: &str) -> Result<(), String> {
        Err(NO_WRITES.into())
    }
    fn duplicate_preview_note(&self, _other_title: &str) -> String {
        String::new()
    }
    fn draws_sheets(&self) -> bool {
        false
    }
    fn render_sheet(&self, _data: &DeliverySheetData) -> Result<String, String> {
        Err(NO_WRITES.into())
    }
    fn write_sheet(&self, _task_id: &str, _svg: &str) -> Result<Option<String>, String> {
        Err(NO_WRITES.into())
    }
    fn set_sheet_preview(&self, _task_id: &str, _path: &str) -> Result<(), String> {
        Err(NO_WRITES.into())
    }
    fn set_promoted_preview(&self, _task_id: &str, _path: &str) -> Result<(), String> {
        Err(NO_WRITES.into())
    }
}

impl MediaPaths for ReadsOnly {
    fn is_delivery_sheet(&self, _path: &str) -> bool {
        false
    }
    fn is_auto_captured(&self, _path: &str) -> bool {
        false
    }
    fn is_previewable(&self, _path: &str) -> bool {
        false
    }
}

/// `DESCRIPTION_PREVIEW_CHARS`.
fn previews() -> SharedPreviews<ReadsOnly, ReadsOnly> {
    SharedPreviews::new(ReadsOnly, ReadsOnly, 240)
}

/// The start of the card's latest turn, from its status events.
/// When the card last went to work, from its status events.
pub(crate) fn last_turn_start(db: &Connection, task_id: &str) -> Option<String> {
    let mut query = db.prepare("SELECT content, created_at FROM task_comments WHERE task_id = ? AND kind = 'status'").ok()?;
    let rows = query.query_map([task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).ok()?;
    rows.flatten().filter(|(content, _)| status_event_enters(content, "in_progress")).map(|(_, at)| at).max()
}

impl QueryPorts for Board {
    fn owner_names(&self) -> Vec<String> {
        // `resolveOwnerNames`: the column of `app_settings`, not the `settings` row of `ui_state`.
        self.side(|db| Ok(read_app_settings(db).map(|s| resolve_owner_names(&s)).unwrap_or_default())).unwrap_or_default()
    }

    fn wait_on_person(&self, input: &Value, comments: &Value, owner_names: &[String]) -> Option<Value> {
        thread::wait_on_person(input, comments, owner_names, topics_server_core::js::now_ms() as f64)
    }

    fn agent_ask_in_thread(&self, comments: &Value) -> Option<String> {
        thread::agent_ask_in_thread(comments)
    }

    fn waits_line_ask(&self, description: Option<&str>, owner_names: &[String]) -> Option<String> {
        thread::waits_line(description, owner_names).filter(|l| !l.is_empty())
    }

    fn session_live(&self, session_key: &str) -> bool {
        self.turn_streams(session_key)
    }

    fn checks_queued(&self, card: &ReviewedCard) -> bool {
        self.measure_is_queued(card)
    }

    fn land_fell(&self, card: &ReviewedCard) -> bool {
        self.offered_land_fell(card)
    }

    fn main_red(&self, project_id: &str) -> bool {
        self.main_was_red(project_id)
    }

    fn delegated_sight(&self, got: &Value) -> bool {
        self.sight_was_given(got)
    }

    fn channel_place_of(&self, topic_name: &str) -> Option<Value> {
        let env = topics_server_shared::api::process_env();
        let path = topics_server_shared::services::channels_db_path::channels_db_path(&env, &self.app.ctx.home.to_string_lossy());
        match topics_server_agents_around::services::channel_place::channel_place_of(topic_name, path.as_ref()) {
            Ok(place) => place.map(|p| p.to_json()),
            // The bridge's database is optional: Bun drops the error too.
            Err(_) => None,
        }
    }

    fn project_is_paused(&self, db: &Connection, project_id: Option<&str>) -> bool {
        let Some(project) = project_id.filter(|p| !p.is_empty()) else { return false };
        // Fails open, as `projectIsPaused` does.
        let row = db
            .query_row("SELECT paused_at, hold_until FROM project_quota WHERE project_id = ?", [project], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?))
            })
            .optional();
        match row {
            Ok(Some((_, Some(hold)))) => topics_server_core::js::now_ms() < hold,
            Ok(Some((paused, None))) => paused.is_some_and(|p| !p.is_empty()),
            _ => false,
        }
    }

    fn preview_of(&self, description: &str) -> String {
        previews().preview_of(description)
    }

    fn preview_images_for(&self, db: &Connection, ids: &[String]) -> HashMap<String, Vec<String>> {
        previews().preview_images_for(db, ids)
    }

    fn parse_checks_json(&self, raw: Option<&str>) -> Value {
        topics_server_review::checks::api::parse_checks_json(raw).map_or(Value::Null, Value::Array)
    }

    fn parse_checks_progress(&self, raw: Option<&str>) -> Option<Value> {
        topics_server_review::checks::api::parse_checks_progress(raw).and_then(|p| serde_json::to_value(p).ok())
    }

    fn parse_checks_ci(&self, raw: Option<&str>) -> Option<Value> {
        topics_server_review::checks::api::parse_checks_ci(raw).and_then(|p| serde_json::to_value(p).ok())
    }

    /// `parseReviewChecks`: at most `MAX_CHECKS` commands.
    fn parse_review_checks(&self, raw: Option<&str>) -> Value {
        let items = raw.and_then(|r| serde_json::from_str::<Value>(r).ok());
        let field = |v: &Value| match v {
            Value::Null => String::new(),
            Value::String(s) => s.trim().to_string(),
            other => other.to_string(),
        };
        let checks: Vec<Value> = items
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let (name, cmd) = match item {
                    Value::String(s) => (String::new(), s.trim().to_string()),
                    Value::Object(_) => (field(&item["name"]), field(&item["cmd"])),
                    _ => return None,
                };
                (!cmd.is_empty()).then(|| json!({ "name": if name.is_empty() { &cmd } else { &name }, "cmd": cmd }))
            })
            .take(6)
            .collect();
        Value::Array(checks)
    }

    fn settle_review_approval(&self, db: &Connection, task_id: &str, outcome: &str, by: &str, at: &str, comment: Option<&str>) {
        // Accounting: it never fails the move that closes it.
        let _ = db.execute(
            "UPDATE approvals SET status = ?1, reviewed_by = ?2, review_comment = COALESCE(?3, review_comment), reviewed_at = ?4 \
             WHERE task_id = ?5 AND approval_type = 'review' AND status = 'pending'",
            (outcome, by, comment, at, task_id),
        );
    }

    fn mark_reopened(&self, db: &Connection, task_id: &str, from: &str, to: &str, actor: &str, by: &str, at: &str) {
        if !matches!(from, "done" | "review") || to == "done" || to == from {
            return;
        }
        let by = if by.is_empty() { "system" } else { by };
        let _ = topics_server_tasks::rows::mark_reopened(db, task_id, from, actor, by, at);
    }

    fn has_fresh_agent_comment(&self, db: &Connection, task_id: &str) -> bool {
        let start = last_turn_start(db, task_id);
        let sql = format!(
            "SELECT COUNT(*) FROM task_comments WHERE task_id = ?1 AND {} AND kind IN ('comment', 'delivery') AND (?2 IS NULL OR created_at >= ?2)",
            agent_author_sql(Some("author"))
        );
        db.query_row(&sql, (task_id, start), |r| r.get::<_, i64>(0))
            .map_err(|e| eprintln!("[tasks] has_fresh_agent_comment: {e}"))
            .is_ok_and(|n| n > 0)
    }

    fn note_duplicate_preview(&self, db: &Connection, task_id: &str, path: &str) -> bool {
        self.card_previews(db).is_some_and(|previews| previews.note_duplicate_preview(db, task_id, path))
    }

    fn derive_queue_reason(&self, card: &Value, context: &Value) -> std::result::Result<Value, ()> {
        let task: QueueTask = serde_json::from_value(card.clone()).map_err(|e| eprintln!("[tasks] queue reason: {e}"))?;
        let context: QueueContext = serde_json::from_value(context.clone()).map_err(|e| eprintln!("[tasks] queue reason: {e}"))?;
        match derive_queue_reason(&task, &context, &Words, None) {
            Some(reason) => serde_json::to_value(reason).map_err(|_| ()),
            None => Ok(Value::Null),
        }
    }

    fn dispatch_signals(&self, task_id: &str, in_queue: bool, held_resume: bool, dispatch_error: Option<&str>) -> Value {
        use topics_server_capacity::capacity::block_signal::BlockSignal;
        // Silence is the truth until somebody registers the signal: the
        // dispatcher is what fills it, and none runs here.
        let Some(signal) = self.app.services.find::<BlockSignal>() else {
            return json!({ "dispatchBlock": null, "nodeWaking": null, "cloudPaceHold": null, "cloudRefusal": null, "memoryWait": null });
        };
        let block = if in_queue {
            signal.block()
        } else if held_resume {
            signal.held_resume(task_id, dispatch_error)
        } else {
            None
        };
        json!({
            "dispatchBlock": block.map(|b| json!({ "kind": b.kind, "reason": b.reason })),
            "nodeWaking": signal.node_waking(task_id).map(|n| json!({ "node": n.node, "nextAt": n.next_at })),
            "cloudPaceHold": signal.cloud_pace_hold(task_id),
            "cloudRefusal": signal.cloud_refusal(task_id).map(|r| json!({ "repo": r.repo, "until": r.until })),
            "memoryWait": signal.memory_wait().map(|m| json!({ "needGB": m.need_gb, "freeGB": m.free_gb })),
        })
    }

    fn queue_cards(&self, db: &Connection, ids: &[String]) -> Vec<Value> {
        match read_queue_cards(db, ids, &Words) {
            Ok(cards) => cards.iter().filter_map(|c| serde_json::to_value(c).ok()).collect(),
            Err(error) => {
                eprintln!("[tasks] queue cards: {error}");
                Vec::new()
            }
        }
    }

    fn requires_from_column(&self, raw: Option<&str>) -> Option<Vec<String>> {
        topics_server_fleet::machine::capabilities::requires_from_column(raw)
    }
}
