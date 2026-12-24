//! The delivery doors of the card service that live in `server-landing`
//! (`Records`): system delivery, delivery snapshot, landed. The records read on
//! a reader and write through [`Cards`], on the board's one writer.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, params_from_iter, types::Value as Sql};
use topics_server_dispatcher::ports::{PortError, PortResult};
use topics_server_landing::ports::{BoardRules, BoardWrite, BounceVerdict, DiffStat, NewComment, StatusEvent, TaskBoard};
use topics_server_landing::records::{RecordError, Records, SystemDelivery};
use topics_server_shared::shared::media_kind;
use topics_server_tasks::ports::{Clock, QueryPorts};
use topics_server_tasks::pure::{board_base, comment_author};
use topics_server_tasks::{AddCommentArgs, TaskService};

use super::super::super::review::on_board;
use super::super::super::tasks::Board;
use super::not_wired;

fn sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
        Value::String(text) => Sql::Text(text.clone()),
        other => Sql::Text(other.to_string()),
    }
}

fn texts(values: &[&str]) -> Vec<Sql> {
    values.iter().map(|v| Sql::Text((*v).to_string())).collect()
}

struct Cards(Arc<Board>);

impl Cards {
    fn on<T: Send + 'static>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        on_board(self.0.clone(), f)
    }

    /// One statement and its values; `true`: a failure changes no row and the batch goes on.
    fn statement(&self, change: &BoardWrite<'_>) -> Result<(String, Vec<Sql>, bool), String> {
        Ok(match change {
            BoardWrite::Card { id, set, only_if } => {
                let columns = set.iter().map(|(c, _)| format!("{c} = ?")).collect::<Vec<_>>().join(", ");
                let held: String = only_if.iter().map(|(c, _)| format!(" AND {c} IS ?")).collect();
                let mut values: Vec<Sql> = set.iter().map(|(_, v)| sql(v)).collect();
                values.push(Sql::Text((*id).to_string()));
                values.extend(only_if.iter().map(|(_, v)| sql(v)));
                (format!("UPDATE tasks SET {columns} WHERE id = ?{held}"), values, false)
            }
            BoardWrite::CommentKind { id, kind } => ("UPDATE task_comments SET kind = ? WHERE id = ?".into(), texts(&[kind, id]), false),
            BoardWrite::OpenApproval { task_id, from_status, at } => (
                "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) \
                 VALUES (?, ?, 'dispatcher', 'review', ?, 'done', 'pending', ?)"
                    .into(),
                texts(&[self.0.uuid().as_str(), task_id, from_status, at]),
                false,
            ),
            BoardWrite::SettleApprovals { task_id, outcome, by, comment, at } => (
                "UPDATE approvals SET status = ?, reviewed_by = ?, review_comment = COALESCE(?, review_comment), reviewed_at = ? \
                 WHERE task_id = ? AND approval_type = 'review' AND status = 'pending'"
                    .into(),
                vec![sql(&json!(outcome)), sql(&json!(by)), sql(&json!(comment)), sql(&json!(at)), sql(&json!(task_id))],
                true,
            ),
            BoardWrite::PathMark { task_id, event, at } => (
                "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, ?, 'info', ?, 'task', ?)".into(),
                texts(&[self.0.uuid().as_str(), at, topics_server_landing::records::path::PATH_CATEGORY, event, task_id]),
                false,
            ),
            other => return Err(format!("not wired: server-landing::BoardWrite {other:?}")),
        })
    }
}

impl TaskBoard for Cards {
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
        let statements = changes.iter().map(|c| self.statement(c)).collect::<Result<Vec<_>, _>>()?;
        self.on(move |svc| {
            svc.db.execute_batch("SAVEPOINT dispatcher_delivery")?;
            let done: Result<Vec<usize>, topics_server_core::rusqlite::Error> = statements
                .into_iter()
                .map(|(sql, values, best_effort)| match svc.db.execute(&sql, params_from_iter(values)) {
                    Err(_) if best_effort => Ok(0),
                    result => result,
                })
                .collect();
            if done.is_err() {
                svc.db.execute_batch("ROLLBACK TO dispatcher_delivery")?;
            }
            svc.db.execute_batch("RELEASE dispatcher_delivery")?;
            Ok(done?)
        })
    }

    fn card(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let found = self.on(move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[dispatcher] card: {e}")).ok()??;
        serde_json::to_value(found.task).ok()
    }
    fn card_with_counts(&self, id: &str) -> Option<Value> {
        self.card(id)
    }
    fn card_in_full(&self, id: &str) -> Option<Value> {
        self.card(id)
    }

    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String> {
        let args = serde_json::to_value(comment).map_err(|e| e.to_string())?;
        let args: AddCommentArgs = serde_json::from_value(args).map_err(|e| e.to_string())?;
        self.on(move |svc| svc.add_comment(&args).map(drop))
    }

    fn log_status(&self, event: &StatusEvent<'_>) {
        let by = if event.by.is_empty() { "system" } else { event.by };
        let origin = event.origin.or_else(|| matches!(event.by, "system" | "dispatcher" | "verifier").then_some("system")).map(str::to_string);
        let row = (self.0.uuid(), event.task_id.to_string(), by.to_string(), board_base::format_status_event(event.from, event.to, event.reason), self.0.now(), origin);
        // History is best effort: it never fails the transition.
        let done = self.on(move |svc| {
            svc.db.execute(
                "INSERT INTO task_comments (id, task_id, author, content, kind, created_at, origin) VALUES (?, ?, ?, ?, 'status', ?, ?)",
                params![row.0, row.1, row.2, row.3, row.4, row.5],
            )?;
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[dispatcher] status line not written: {error}");
        }
    }

    fn ask_parked_children(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let asked = self.on(move |svc| svc.ask_parked_children(&id, Some("dispatcher"), true)).map_err(|e| eprintln!("[dispatcher] parked steps: {e}")).ok()??;
        serde_json::to_value(asked).ok()
    }

    /// Unreadable counts as open steps: a card is never closed over them.
    fn has_active_children(&self, id: &str) -> bool {
        let id = id.to_string();
        self.on(move |svc| {
            let n: i64 = svc.db.query_row("SELECT COUNT(*) FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'", [&id], |r| r.get(0))?;
            Ok(n > 0)
        })
        .unwrap_or(true)
    }

    fn child_left_flight(&self, _parent: &str, _by: &str) {
        not_wired("server-tasks::child_left_flight");
    }

    fn release_waits_on(&self, blocker: &str, at: &str) {
        let (blocker, at) = (blocker.to_string(), at.to_string());
        let done = self.on(move |svc| {
            svc.db.execute(
                "UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL, \
                 wait_source = NULL, dispatch_state = 'queued', dispatch_error = NULL, updated_at = ? \
                 WHERE blocked_by_task_id = ? AND status = 'todo' AND archived = 0 AND wait_source = 'card' \
                 AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%'",
                params![at, blocker],
            )?;
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[dispatcher] waits on a closed card not released: {error}");
        }
    }

    fn cap_review_bounce(&self, _id: &str, _to: &str, _by: &str) -> Result<BounceVerdict, String> {
        Err(not_wired("server-tasks::cap_review_bounce"))
    }

    fn agent_ask_on_thread(&self, id: &str) -> Option<String> {
        let id = id.to_string();
        let detail = self.on(move |svc| svc.get(&id, None)).ok()??;
        self.0.agent_ask_in_thread(&serde_json::to_value(detail.comments).ok()?)
    }

    fn write_system_delivery_ask(&self, id: &str, ask: Option<&str>, fallback: Option<&str>) {
        let (board, id) = (self.0.clone(), id.to_string());
        let (ask, fallback) = (ask.map(str::to_string), fallback.map(str::to_string));
        let done = self.on(move |svc| {
            let row = svc.db.query_row("SELECT parent_task_id, description, land_intent, stage, human_ask FROM tasks WHERE id = ?", [&id], |r| {
                let text = |i| r.get::<_, Option<String>>(i);
                Ok([text(0)?, text(1)?, text(2)?, text(3)?, text(4)?])
            })?;
            let [parent, description, land_intent, stage, human_ask] = row;
            if parent.is_some_and(|p| !p.is_empty()) {
                return Ok(());
            }
            let mut said = ask.filter(|a| !a.is_empty());
            let mut class = None;
            if said.is_none() {
                said = board.waits_line_ask(description.as_deref(), &board.owner_names()).filter(|l| !l.is_empty()).or_else(|| {
                    let line = fallback.as_deref()?.trim().split('\n').next().unwrap_or("");
                    (!line.is_empty()).then(|| String::from_utf16_lossy(&line.encode_utf16().take(240).collect::<Vec<_>>()))
                });
                class = said.as_ref().map(|_| "system");
            }
            if land_intent.as_deref() == Some("human") && said.as_deref().is_some_and(|a| topics_server_review::evidence::api::asks_sight_ok(Some(a))) {
                said = None;
            }
            if stage.is_none() && human_ask.is_none() && said.is_none() {
                return Ok(());
            }
            let class = said.as_ref().and(class);
            svc.db.execute("UPDATE tasks SET stage = NULL, human_ask = ?, human_ask_class = ?, human_ask_by = NULL WHERE id = ?", params![said, class, id])?;
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[dispatcher] question of the delivery not written: {error}");
        }
    }

    fn promote_review_preview(&self, _id: &str) {
        not_wired("server-review::SharedPreviews::promote_review_preview");
    }
    fn ensure_delivery_sheet(&self, _id: &str) {
        not_wired("server-review::SharedPreviews::ensure_delivery_sheet");
    }
    fn duplicate_preview_of(&self, _id: &str, _preview: &str) -> Option<String> {
        None
    }
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
        topics_server_review::api::evidence::rejected_paths(raw)
    }
    fn notifications_seen(&self, _id: &str) {
        not_wired("server-prefs::mark_target_notifications_seen");
    }
    fn late_note_written(&self, _id: &str, _project: Option<&str>) {
        not_wired("server-landing::late_note_written (dispatcher host)");
    }
}

struct Rules(String);

impl BoardRules for Rules {
    fn agent_author_sql(&self) -> &str {
        &self.0
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        board_base::status_event_enters(content, status)
    }
    fn recorded_human(&self, by: &str) -> &'static str {
        if comment_author::recorded_actor("human", Some(by)) == "human" { "human" } else { "agent" }
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }
    /// Only the review decision reads it, and that one is `TaskService`'s.
    fn snapshot_columns(&self) -> &'static [&'static str] {
        &[]
    }
    fn is_delivery_sheet(&self, path: &str) -> bool {
        media_kind::is_delivery_sheet_path(Some(path))
    }
    fn is_auto_preview(&self, path: &str) -> bool {
        media_kind::is_auto_captured_preview(Some(path))
    }
    fn question_to_prose(&self, content: &str) -> String {
        content.to_string()
    }
}

fn run<T>(board: Arc<Board>, ask: impl FnOnce(&Records) -> Result<T, RecordError>) -> PortResult<T> {
    let cards = Cards(board.clone());
    let rules = Rules(comment_author::agent_author_sql("author"));
    let now = || board.now();
    let answered = board
        .app
        .ctx
        .db
        .read_blocking(|db| Ok(ask(&Records { db, board: &cards, rules: &rules, now: &now })))
        .map_err(|e| PortError::new(e.to_string()))?;
    answered.map_err(|error| match error {
        RecordError::Refused { code, message } => PortError { message, code: Some(code.to_string()), name: None },
        RecordError::Failed(message) => PortError::new(message),
    })
}

fn id_of(args: &Value) -> PortResult<&str> {
    args["taskId"].as_str().filter(|s| !s.is_empty()).ok_or_else(|| PortError::new("dispatcher arguments: no taskId"))
}

pub(super) fn deliver_to_review(board: Arc<Board>, args: &Value) -> PortResult<Value> {
    let delivery = SystemDelivery {
        task_id: id_of(args)?,
        reason: args["reason"].as_str().unwrap_or(""),
        cause: args["cause"].as_str(),
        next_move: args["nextMove"].as_str(),
        uncommitted_files: args["uncommittedFiles"].as_i64(),
        message_id: args["messageId"].as_str(),
        quiet_reason: args["quietReason"].as_bool().unwrap_or(false),
        delivered_tip: args["deliveredTip"].as_str(),
    };
    run(board, |records| records.deliver_to_review_by_system(&delivery))
}

pub(super) fn settle_landed(board: Arc<Board>, args: &Value) -> PortResult<Option<Value>> {
    let id = id_of(args)?;
    run(board, |records| records.settle_landed(id, args["by"].as_str(), args["reason"].as_str().unwrap_or("")))
}

pub(super) fn record_delivery(board: Arc<Board>, args: &Value) -> PortResult<()> {
    let id = id_of(args)?;
    let stat = &args["stat"];
    let stat = stat["filesChanged"].as_i64().zip(stat["insertions"].as_i64()).zip(stat["deletions"].as_i64()).map(|((files, insertions), deletions)| DiffStat { files, insertions, deletions });
    run(board, |records| records.record_delivery(id, args["branch"].as_str(), args["commit"].as_str(), stat))
}

pub(super) fn remember_attempt_branch(board: Arc<Board>, task_id: &str, branch: &str) -> PortResult<()> {
    run(board, |records| records.remember_attempt_branch(task_id, branch))
}
