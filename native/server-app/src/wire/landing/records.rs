//! The landing columns of a card: the functions of `server-landing` that write a
//! card. They read on a reader and write through the board's one writer, so:
//! never inside `Board::write`.

use topics_server_tasks::rows;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::{params_from_iter, types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::Db;
use topics_server_chat::resume::shared_question_prose::question_to_prose;
use topics_server_landing::api::LandingState;
use topics_server_landing::ports::DiffStat;
use topics_server_landing::records::SystemDelivery;
use topics_server_landing::ports::{BoardRules, BoardWrite, BounceVerdict, NewComment, StatusEvent, TaskBoard};
use topics_server_landing::records::path::{record_path_event, PathEvent, PATH_CATEGORY};
use topics_server_landing::records::{RecordError, Records};
use topics_server_review::api::checks::{cap_review_bounce, BounceMove, CapOutcome};
use topics_server_review::api::evidence::SharedPreviews;
use topics_server_review::ports::evidence as ev;
use topics_server_shared::shared::media_kind;
use topics_server_tasks::ports::{Clock, QueryPorts};
use topics_server_tasks::pure::{board_base, board_questions::parse_question_block, comment_author};
use topics_server_tasks::AddCommentArgs;

use super::super::review::{on_board, updated_frame, ReviewHost};
use super::super::tasks::Board;

/// `DESCRIPTION_PREVIEW_CHARS`.
const DESCRIPTION_PREVIEW_CHARS: usize = 240;

/// A pool of readers of its own, for reads that hold a connection while the
/// wiring asks for another one.
pub(super) fn own_readers(board: &Board) -> Db {
    let file = board
        .app
        .ctx
        .db
        .read_blocking(|c| c.query_row("SELECT file FROM pragma_database_list WHERE name = 'main'", [], |r| r.get::<_, String>(0)))
        .ok()
        .filter(|p| !p.is_empty());
    Db::new(file.map(Into::into), Vec::new())
}

fn sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
        Value::String(text) => Sql::Text(text.clone()),
        other => Sql::Text(other.to_string()),
    }
}

fn text(value: &str) -> Sql {
    Sql::Text(value.to_string())
}

/// One statement of a batch. `best_effort`: a failure changes 0 rows and the
/// batch goes on.
struct Statement {
    sql: String,
    values: Vec<Sql>,
    best_effort: bool,
    /// Whether its rows are part of the change's count.
    counted: bool,
}

/// `task_blockers` after a merge: what waited for `from` waits for `to`, except
/// the survivor's own chain, where that would close a ring.
fn move_extra_blockers(from: &str, to: &str, except: &[String]) -> [Statement; 2] {
    let marks = vec!["?"; except.len()].join(", ");
    let kept = except.iter().map(|id| text(id));
    let moved = Statement {
        sql: format!("UPDATE OR IGNORE task_blockers SET blocker_id = ? WHERE blocker_id = ? AND task_id NOT IN ({marks})"),
        values: [text(to), text(from)].into_iter().chain(kept.clone()).collect(),
        best_effort: false,
        counted: true,
    };
    // What the update skipped as already there, and the survivor's own wait.
    let dropped = Statement {
        sql: format!("DELETE FROM task_blockers WHERE blocker_id = ? AND (task_id = ? OR task_id NOT IN ({marks}))"),
        values: [text(from), text(to)].into_iter().chain(kept).collect(),
        best_effort: false,
        counted: false,
    };
    [moved, dropped]
}

/// The board as `server-landing` asks for it.
struct Cards(Arc<Board>);

fn not_wired(what: &str) {
    eprintln!("[landing] not wired: {what}");
}

/// The card a write of the landing takes to `done` or off the board. The one
/// that folds a card into another moves its children first, so it archives it alone.
fn closes(change: &BoardWrite<'_>) -> Option<String> {
    match change {
        BoardWrite::Card { id, set, .. } if set.iter().any(|(column, value)| *column == "status" && *value == "done") => Some(id.to_string()),
        BoardWrite::ArchiveSubtree { id, .. } => Some(id.to_string()),
        _ => None,
    }
}

impl Cards {
    /// The SQL of `services/tasks/{land,delivery,shared-delivery-claims}.ts`.
    fn statement(&self, change: &BoardWrite<'_>) -> Statement {
        let strict = |sql: &str, values: Vec<Sql>| Statement { sql: sql.into(), values, best_effort: false, counted: true };
        let lenient = |sql: &str, values: Vec<Sql>| Statement { sql: sql.into(), values, best_effort: true, counted: true };
        match change {
            BoardWrite::Card { id, set, only_if } => {
                let (query, values) = rows::update_statement(id, set.iter().map(|(c, v)| (*c, sql(v))).collect(), only_if.iter().map(|(c, v)| (*c, sql(v))).collect());
                strict(&query, values)
            }
            BoardWrite::Children { from, to, at } => {
                let (query, values) = rows::reparent_children_statement(from, to, at);
                strict(&query, values)
            }
            BoardWrite::Thread { from, to } => strict("UPDATE task_comments SET task_id = ? WHERE task_id = ?", vec![text(to), text(from)]),
            BoardWrite::Waiting { from, to, except, at } => {
                let except: Vec<&str> = except.iter().map(|id| id.as_ref()).collect();
                let (query, values) = rows::repoint_waits_statement(from, to, &except, at);
                strict(&query, values)
            }
            BoardWrite::ArchiveSubtree { id, at } => {
                let (query, values) = rows::archive_subtree_statement(id, at);
                strict(&query, values)
            }
            BoardWrite::CommentKind { id, kind } => strict("UPDATE task_comments SET kind = ? WHERE id = ?", vec![text(kind), text(id)]),
            BoardWrite::DropNotes { task_id, prefix } => {
                strict("DELETE FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content LIKE ?", vec![text(task_id), text(&format!("{prefix}%"))])
            }
            BoardWrite::Note { task_id, author, content, at } => strict(
                "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'review-note', ?)",
                vec![text(&self.0.uuid()), text(task_id), text(author), text(content), text(at)],
            ),
            // One already pending is fine.
            BoardWrite::OpenApproval { task_id, from_status, at } => lenient(
                "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, 'dispatcher', 'review', ?, 'done', 'pending', ?)",
                vec![text(&self.0.uuid()), text(task_id), text(from_status), text(at)],
            ),
            BoardWrite::SettleApprovals { task_id, outcome, by, comment, at } => lenient(
                "UPDATE approvals SET status = ?, reviewed_by = ?, review_comment = COALESCE(?, review_comment), reviewed_at = ? WHERE task_id = ? AND approval_type = 'review' AND status = 'pending'",
                vec![text(outcome), text(by), comment.map_or(Sql::Null, text), text(at), text(task_id)],
            ),
            BoardWrite::PathMark { task_id, event, at } => strict(
                "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, ?, 'info', ?, 'task', ?)",
                [self.0.uuid().as_str(), at, PATH_CATEGORY, event, task_id].iter().map(|v| text(v)).collect(),
            ),
        }
    }

    fn previews<T>(&self, ask: impl FnOnce(&SharedPreviews<Sheets, Sheets>, &Connection) -> T) -> Option<T> {
        previews(&self.0, ask)
    }
}

/// The sheet, the promoted preview and the duplicate, on a reader of their
/// own: what they write goes through the writer.
pub(crate) fn previews<T>(board: &Board, ask: impl FnOnce(&SharedPreviews<Sheets, Sheets>, &Connection) -> T) -> Option<T> {
    let Some(host) = board.app.services.find::<ReviewHost>() else {
        not_wired("server-review::api::evidence::SharedPreviews (no ReviewHost)");
        return None;
    };
    let previews = SharedPreviews::new(Sheets(host.clone()), Sheets(host), DESCRIPTION_PREVIEW_CHARS);
    board.side(|db| Ok(ask(&previews, db)))
}

impl TaskBoard for Cards {
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
        // One list per change: its count is the sum of what its statements did.
        let statements: Vec<Vec<Statement>> = changes
            .iter()
            .map(|c| {
                let mut list = vec![self.statement(c)];
                if let BoardWrite::Waiting { from, to, except, .. } = c {
                    list.extend(move_extra_blockers(from, to, except));
                }
                list
            })
            .collect();
        let closed: Vec<String> = changes.iter().filter_map(closes).collect();
        let done = on_board(self.0.clone(), move |svc| {
            svc.db.execute_batch("SAVEPOINT landing_write")?;
            let run = |s: Statement| match svc.db.execute(&s.sql, params_from_iter(s.values)) {
                Err(error) if s.best_effort => {
                    eprintln!("[landing] board write: {error}");
                    Ok(0)
                }
                done => done,
            };
            let done: Result<Vec<usize>, _> = statements.into_iter().map(|list| list.into_iter().try_fold(0, |sum, s| {
                let counted = s.counted;
                run(s).map(|n| if counted { sum + n } else { sum })
            })).collect();
            if done.is_err() {
                svc.db.execute_batch("ROLLBACK TO landing_write")?;
            }
            svc.db.execute_batch("RELEASE landing_write")?;
            Ok(done?)
        })?;
        for card in closed {
            crate::wire::worktrees::card_closed(&self.0.app, &card);
        }
        Ok(done)
    }
    /// Read on the writer: the caller holds a reader already.
    fn card(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let found = on_board(self.0.clone(), move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[landing] card: {e}")).ok()??;
        serde_json::to_value(found.task).ok()
    }
    fn card_with_counts(&self, id: &str) -> Option<Value> {
        self.card(id)
    }
    fn card_in_full(&self, id: &str) -> Option<Value> {
        self.card(id)
    }
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
        topics_server_review::api::evidence::rejected_paths(raw)
    }
    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String> {
        let owned = |v: Option<&str>| v.map(str::to_string);
        let args = AddCommentArgs {
            task_id: comment.task_id.into(),
            author: comment.author.into(),
            content: comment.content.clone(),
            kind: owned(comment.kind),
            message_id: owned(comment.message_id),
            quiet: Some(comment.quiet).filter(|q| *q),
            question_options: (!comment.question_options.is_empty()).then(|| comment.question_options.iter().map(|o| o.to_string()).collect()),
            origin: owned(comment.origin),
            project_id: owned(comment.project_id),
            replaces: comment.replaces.map(Value::from),
            ..Default::default()
        };
        on_board(self.0.clone(), move |svc| svc.add_comment(&args).map(drop))
    }
    fn log_status(&self, event: &StatusEvent<'_>) {
        let owned = |v: Option<&str>| v.map(str::to_string);
        let (id, from, to, by) = (event.task_id.to_string(), event.from.to_string(), event.to.to_string(), event.by.to_string());
        let (reason, origin) = (owned(event.reason), owned(event.origin));
        let done = on_board(self.0.clone(), move |svc| {
            svc.log_status(&id, &from, &to, &by, reason.as_deref(), origin.as_deref());
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[landing] status line: {error}");
        }
    }
    fn ask_parked_children(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let asked = on_board(self.0.clone(), move |svc| svc.ask_parked_children(&id, Some("dispatcher"), true));
        serde_json::to_value(asked.map_err(|e| eprintln!("[landing] parked steps: {e}")).ok()??).ok()
    }
    /// True when it cannot be told: a card is never closed over steps nobody looked at.
    fn has_active_children(&self, id: &str) -> bool {
        let open = "SELECT COUNT(*) FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'";
        self.0.side(|db| db.query_row(open, [id], |r| r.get::<_, i64>(0))).is_none_or(|n| n > 0)
    }
    fn child_left_flight(&self, parent: &str, by: &str) {
        let (parent, by) = (parent.to_string(), by.to_string());
        let done = on_board(self.0.clone(), move |svc| {
            svc.child_left_flight(&parent, &by);
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[landing] child left flight: {error}");
        }
    }
    fn release_waits_on(&self, blocker: &str, at: &str) {
        let (blocker, at) = (blocker.to_string(), at.to_string());
        if let Err(error) = on_board(self.0.clone(), move |svc| svc.release_waits_on_blocker(&blocker, &at)) {
            eprintln!("[landing] waits on a blocker: {error}");
        }
    }
    fn cap_review_bounce(&self, id: &str, to: &str, by: &str) -> Result<BounceVerdict, String> {
        let host = self.0.app.services.find::<ReviewHost>().ok_or("not wired: server-review::ports::checks::BounceDesk")?;
        let task = id.to_string();
        let (id, to, by) = (id.to_string(), to.to_string(), by.to_string());
        type Row = (Option<String>, Option<String>, Option<String>, Option<String>);
        let row: Option<Row> = self
            .0
            .side(|db| {
                db.query_row("SELECT project_id, parent_task_id, status, description FROM tasks WHERE id = ?", [&task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()
            })
            .ok_or("database")?;
        let (project, parent, current, description) = row.ok_or_else(|| format!("task {id} not found"))?;
        let bounce = BounceMove {
            task_id: &id,
            project_id: project.as_deref(),
            is_subtask: parent.is_some_and(|p| !p.is_empty()),
            current: current.as_deref().unwrap_or(""),
            status: Some(&to),
            description: description.as_deref(),
            actor: "human",
            by: Some(by.as_str()).filter(|b| !b.is_empty()),
            reason: None,
        };
        let outcome = self.0.side(|db| Ok(cap_review_bounce(host.as_ref(), db, &bounce))).ok_or("database")??;
        Ok(match outcome {
            CapOutcome::Unchanged => BounceVerdict { held: false, description },
            CapOutcome::Answered { description } => BounceVerdict { held: false, description: Some(description) },
            CapOutcome::Held { description } => BounceVerdict { held: true, description: Some(description) },
        })
    }
    fn agent_ask_on_thread(&self, id: &str) -> Option<String> {
        let id = id.to_string();
        let comments = on_board(self.0.clone(), move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[landing] thread: {e}")).ok()??.comments;
        self.0.agent_ask_in_thread(&serde_json::to_value(comments).ok()?)
    }
    fn write_system_delivery_ask(&self, _id: &str, _ask: Option<&str>, _fallback: Option<&str>) {
        not_wired("server-tasks::TaskService::write_system_delivery_ask");
    }
    fn promote_review_preview(&self, id: &str) {
        self.previews(|p, db| p.promote_review_preview(db, id));
    }
    fn ensure_delivery_sheet(&self, id: &str) {
        self.previews(|p, db| p.ensure_delivery_sheet(db, id));
    }
    fn duplicate_preview_of(&self, id: &str, preview: &str) -> Option<String> {
        self.previews(|p, db| p.duplicate_preview_of(db, id, preview))?.map(|other| other.path)
    }
    fn notifications_seen(&self, id: &str) {
        let id = id.to_string();
        let done = on_board(self.0.clone(), move |svc| {
            topics_server_db::notification_log::mark_target_notifications_seen(svc.db, &topics_server_db::SystemEnv, "task", &id, js::now_ms());
            Ok(())
        });
        if let Err(error) = done {
            eprintln!("[landing] notifications seen: {error}");
        }
    }
    fn late_note_written(&self, id: &str, _project: Option<&str>) {
        let id = id.to_string();
        if let Ok(Some(found)) = on_board(self.0.clone(), move |svc| svc.get(&id, None)) {
            self.0.app.ctx.events.publish(updated_frame(&found.task));
        }
    }
}

/// The last thing said on a card, a question in its words: its fence is a wire format, and a
/// person reads this on the sheet of the card.
fn last_word(db: &Connection, task_id: &str) -> Option<String> {
    let last = "SELECT content FROM task_comments WHERE task_id = ? AND COALESCE(kind, 'comment') NOT IN ('status', 'service') ORDER BY created_at DESC, rowid DESC LIMIT 1";
    let content: Option<String> = db.query_row(last, [task_id], |r| r.get(0)).optional().ok().flatten();
    let prose = question_to_prose(&content?, |text| parse_question_block(text).map(|asked| (asked.question, asked.options)));
    Some(prose.trim().to_string()).filter(|c| !c.is_empty())
}

/// The review host's cards, plus the last word of a thread it cannot read: with
/// it a delivery sheet can be drawn.
pub(crate) struct Sheets(Arc<ReviewHost>);

impl ev::MediaPaths for Sheets {
    fn is_delivery_sheet(&self, path: &str) -> bool {
        ev::MediaPaths::is_delivery_sheet(self.0.as_ref(), path)
    }
    fn is_auto_captured(&self, path: &str) -> bool {
        ev::MediaPaths::is_auto_captured(self.0.as_ref(), path)
    }
    fn is_previewable(&self, path: &str) -> bool {
        ev::MediaPaths::is_previewable(self.0.as_ref(), path)
    }
}

impl ev::TaskCards for Sheets {
    fn file_exists(&self, path: &str) -> bool {
        self.0.file_exists(path)
    }
    fn image_shape(&self, path: &str) -> Option<ev::ImageShape> {
        self.0.image_shape(path)
    }
    fn card_max_ratio(&self) -> f64 {
        self.0.card_max_ratio()
    }
    /// `lastWordOfThread`: the last thing said, not the bookkeeping.
    fn has_delivery_this_turn(&self, db: &Connection, task_id: &str) -> bool {
        let since = crate::wire::tasks::query::last_turn_start(db, task_id);
        let delivered = "SELECT 1 FROM task_comments WHERE task_id = ?1 AND kind = 'delivery' AND (?2 IS NULL OR created_at >= ?2) LIMIT 1";
        db.query_row(delivered, topics_server_core::rusqlite::params![task_id, since], |_| Ok(())).is_ok()
    }
    fn last_word_of_thread(&self, db: &Connection, task_id: &str) -> Option<String> {
        last_word(db, task_id)
    }
    fn review_note(&self, task_id: &str, content: &str) -> ev::PortResult<()> {
        self.0.review_note(task_id, content)
    }
    fn duplicate_preview_note(&self, other_title: &str) -> String {
        self.0.duplicate_preview_note(other_title)
    }
    fn draws_sheets(&self) -> bool {
        true
    }
    fn render_sheet(&self, data: &ev::DeliverySheetData) -> ev::PortResult<String> {
        self.0.render_sheet(data)
    }
    fn write_sheet(&self, task_id: &str, svg: &str) -> ev::PortResult<Option<String>> {
        self.0.write_sheet(task_id, svg)
    }
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        self.0.set_sheet_preview(task_id, path)
    }
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> ev::PortResult<()> {
        self.0.set_promoted_preview(task_id, path)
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
    /// Only the question pass reads it, which nothing here runs.
    fn question_to_prose(&self, content: &str) -> String {
        content.to_string()
    }
}

/// One call of [`Records`] reading from `readers`.
pub(super) fn run_on<T>(board: &Arc<Board>, readers: &Db, ask: impl FnOnce(&Records) -> Result<T, RecordError>) -> Result<T, String> {
    let cards = Cards(board.clone());
    let rules = Rules(comment_author::agent_author_sql("author"));
    let now = || board.now();
    readers.read_blocking(|db| Ok(ask(&Records { db, board: &cards, rules: &rules, now: &now }).map_err(|e| e.to_string()))).map_err(|e| e.to_string())?
}

fn run<T>(board: &Arc<Board>, ask: impl FnOnce(&Records) -> Result<T, RecordError>) -> Result<T, String> {
    run_on(board, &board.app.ctx.db, ask)
}

/// The three records the test surface writes the way a delivery does.
pub(in crate::wire) fn record_delivery(board: &Arc<Board>, task_id: &str, branch: Option<&str>, commit: Option<&str>, stat: Option<DiffStat>) -> Result<(), String> {
    run(board, |records| records.record_delivery(task_id, branch, commit, stat))
}

pub(in crate::wire) fn record_landing_state(board: &Arc<Board>, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String> {
    run(board, |records| records.record_landing_state(task_id, state, checked_at, false))
}

pub(in crate::wire) fn deliver_to_review_by_system(board: &Arc<Board>, delivery: &SystemDelivery<'_>) -> Result<Value, String> {
    run(board, |records| records.deliver_to_review_by_system(delivery))
}

/// The card whose work reached main is closed. The card as it is after.
pub(crate) fn settle_landed(board: &Arc<Board>, task_id: &str, by: &str, reason: &str) -> Result<Option<Value>, String> {
    run_on(board, &own_readers(board), |records| records.settle_landed(task_id, Some(by), reason))
}

/// Who decided to land the card, or nobody any more. The card as it is after.
pub(crate) fn set_land_intent(board: &Arc<Board>, task_id: &str, who: Option<&str>, in_ci: bool) -> Result<Value, String> {
    run(board, |records| records.set_land_intent(task_id, who, in_ci))
}

pub(crate) fn retire_preview(board: &Arc<Board>, task_id: &str, reason: &str) -> Result<Value, String> {
    run(board, |records| records.retire_preview(task_id, reason))
}

/// One mark of the landing path. Best effort, as in Bun.
pub(crate) fn path_mark(board: &Arc<Board>, task_id: &str, event: &str) -> Result<(), String> {
    let event = match event {
        "entered" => PathEvent::Entered,
        "ci_green" => PathEvent::CiGreen,
        "landed" => PathEvent::Landed,
        "approved" => PathEvent::Approved,
        "approved_over_red" => PathEvent::ApprovedOverRed,
        other => return Err(format!("unknown landing path event '{other}'")),
    };
    record_path_event(&Cards(board.clone()), task_id, event);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers KANBAN-SHEET-QUESTION-01
    #[test]
    fn a_question_reaches_the_sheet_of_the_card_without_its_fence() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE task_comments (task_id TEXT, content TEXT, kind TEXT, created_at TEXT);
             INSERT INTO task_comments VALUES ('t', 'Done.\n\n```question\nWhich of the two?\n- the first\n- the second\n```', 'comment', '1'), ('t', 'later', 'service', '2');",
        )
        .unwrap();
        let said = last_word(&db, "t").unwrap();
        assert!(said.starts_with("Done.") && said.contains("Which of the two?") && said.contains("- the second") && !said.contains("```"), "{said}");
        assert_eq!(last_word(&db, "nobody"), None);
    }
}
