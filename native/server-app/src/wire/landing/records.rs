//! The functions of `server-landing` that write a card. They read on a reader
//! and write through the board's one writer, so: never inside `Board::write`.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::resume::shared_question_prose::question_to_prose;
use topics_server_core::rusqlite::{self, params_from_iter, types::Value as Sql, Connection, OptionalExtension};
use topics_server_db::notification_log::mark_target_notifications_seen;
use topics_server_landing::ports::{BoardRules, BoardWrite, BounceVerdict, NewComment, StatusEvent, TaskBoard, STAGE_CI};
use topics_server_landing::records::path::{record_path_event, PathEvent, PATH_CATEGORY};
use topics_server_landing::records::{RecordError, Records};
use topics_server_review::api::checks::{cap_review_bounce, BounceMove, CapOutcome};
use topics_server_review::api::evidence::SharedPreviews;
use topics_server_review::ports::checks::BounceDesk;
use topics_server_shared::shared::media_kind;
use topics_server_tasks::ports::Clock;
use topics_server_tasks::pure::board_parking::{ARCHIVE_PARKED_LABEL, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL};
use topics_server_tasks::pure::board_questions::parse_question_block;
use topics_server_tasks::pure::{board_base, comment_author, js_text};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::{AddCommentArgs, TaskError, TaskService};

use super::super::review::{on_board, ReviewHost};
use super::super::tasks::Board;

fn sql(value: &Value) -> Sql {
    match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
        Value::String(text) => Sql::Text(text.clone()),
        other => Sql::Text(other.to_string()),
    }
}

/// The board as the landing records reach it. Every read and write runs on the
/// board's one writer: the caller may hold a reader already.
struct Cards(Arc<Board>);

/// `agent-census.ts`: the chips that say an agent is on its way, as a SQL list.
fn agent_coming() -> String {
    board_base::ACTIVE_DISPATCH_STATES.map(|s| format!("'{s}'")).join(", ")
}

/// The statements of one change: run in order, the last one's count is the
/// change's. `true`: best effort, a failure counts 0 and the batch goes on.
fn statements(board: &Board, change: &BoardWrite<'_>) -> (Vec<(String, Vec<Sql>)>, bool) {
    let text = |v: &str| Sql::Text(v.to_string());
    let maybe = |v: Option<&str>| v.map_or(Sql::Null, text);
    let subtree = "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
                   SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id)";
    let one = |sql: &str, values: Vec<Sql>| (vec![(sql.to_string(), values)], false);
    match change {
        BoardWrite::Card { id, set, only_if } => {
            let columns = set.iter().map(|(c, _)| format!("{c} = ?")).collect::<Vec<_>>().join(", ");
            let held: String = only_if.iter().map(|(c, _)| format!(" AND {c} IS ?")).collect();
            let mut values: Vec<Sql> = set.iter().map(|(_, v)| sql(v)).collect();
            values.push(text(id));
            values.extend(only_if.iter().map(|(_, v)| sql(v)));
            one(&format!("UPDATE tasks SET {columns} WHERE id = ?{held}"), values)
        }
        BoardWrite::Children { from, to, at } => {
            one("UPDATE tasks SET parent_task_id = ?, updated_at = ? WHERE parent_task_id = ?", vec![text(to), text(at), text(from)])
        }
        BoardWrite::Thread { from, to } => one("UPDATE task_comments SET task_id = ? WHERE task_id = ?", vec![text(to), text(from)]),
        BoardWrite::Waiting { from, to, except, at } => one(
            "UPDATE tasks SET blocked_by_task_id = ?, updated_at = ? \
             WHERE blocked_by_task_id = ? AND archived = 0 AND id NOT IN (SELECT value FROM json_each(?))",
            vec![text(to), text(at), text(from), Sql::Text(Value::from(except.clone()).to_string())],
        ),
        BoardWrite::ArchiveSubtree { id, at } => one(
            &format!(
                "{subtree} UPDATE tasks SET archived = 1, updated_at = ?, \
                 dispatch_state = CASE WHEN dispatch_state = 'queued' THEN NULL ELSE dispatch_state END \
                 WHERE id IN (SELECT id FROM subtree)"
            ),
            vec![text(id), text(at)],
        ),
        BoardWrite::CommentKind { id, kind } => one("UPDATE task_comments SET kind = ? WHERE id = ?", vec![text(kind), text(id)]),
        BoardWrite::DropNotes { task_id, prefix } => one(
            "DELETE FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content LIKE ?",
            vec![text(task_id), Sql::Text(format!("{prefix}%"))],
        ),
        BoardWrite::Note { task_id, author, content, at } => one(
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'review-note', ?)",
            vec![Sql::Text(board.uuid()), text(task_id), text(if author.is_empty() { "system" } else { author }), text(content), text(at)],
        ),
        BoardWrite::OpenApproval { task_id, from_status, at } => (
            vec![(
                "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) \
                 VALUES (?, ?, 'dispatcher', 'review', ?, 'done', 'pending', ?)"
                    .into(),
                vec![Sql::Text(board.uuid()), text(task_id), text(from_status), text(at)],
            )],
            true,
        ),
        BoardWrite::SettleApprovals { task_id, outcome, by, comment, at } => (
            vec![(
                "UPDATE approvals SET status = ?, reviewed_by = ?, review_comment = COALESCE(?, review_comment), reviewed_at = ? \
                 WHERE task_id = ? AND approval_type = 'review' AND status = 'pending'"
                    .into(),
                vec![text(outcome), text(by), maybe(*comment), text(at), text(task_id)],
            )],
            true,
        ),
        BoardWrite::PathMark { task_id, event, at } => one(
            "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, ?, 'info', ?, 'task', ?)",
            vec![Sql::Text(board.uuid()), text(at), text(PATH_CATEGORY), text(event), text(task_id)],
        ),
    }
}

/// What the review bounce cap asks, on the writer the move holds.
struct Desk<'a, 'b>(&'a TaskService<'b>);

impl BounceDesk for Desk<'_, '_> {
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String {
        comment_author::recorded_actor(actor, by).to_string()
    }
    fn reviewer_covers(&self, project_id: &str) -> Result<Vec<String>, String> {
        read_workflow_rules(self.0.db, project_id).map(|r| r.reviewer_covers).map_err(|e| e.to_string())
    }
    fn owner_name(&self) -> String {
        self.0.ports.owner_names().into_iter().next().unwrap_or_else(|| "owner".into())
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: content.into(), kind: Some("service".into()), ..Default::default() };
        self.0.add_comment(&args).map(drop).map_err(|e| e.to_string())
    }
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        self.0
            .db
            .execute(
                "UPDATE tasks SET land_intent = NULL, land_intent_at = NULL, land_intent_commit = NULL, \
                 stage = CASE WHEN stage = ? THEN NULL ELSE stage END, updated_at = ? WHERE id = ?",
                [STAGE_CI, self.0.ports.now().as_str(), task_id],
            )
            .map(drop)
            .map_err(|e| e.to_string())
    }
}

fn card_row(db: &Connection, id: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row(
        "SELECT project_id, parent_task_id, status, description, archived, dispatch_state, wait_reason, land_intent, stage, human_ask \
         FROM tasks WHERE id = ?",
        [id],
        |r| {
            Ok(json!({
                "project_id": r.get::<_, Option<String>>(0)?, "parent_task_id": r.get::<_, Option<String>>(1)?,
                "status": r.get::<_, Option<String>>(2)?, "description": r.get::<_, Option<String>>(3)?,
                "archived": r.get::<_, Option<i64>>(4)?, "dispatch_state": r.get::<_, Option<String>>(5)?,
                "wait_reason": r.get::<_, Option<String>>(6)?, "land_intent": r.get::<_, Option<String>>(7)?,
                "stage": r.get::<_, Option<String>>(8)?, "human_ask": r.get::<_, Option<String>>(9)?,
            }))
        },
    )
    .optional()
}

fn count(db: &Connection, sql: &str, id: &str) -> rusqlite::Result<i64> {
    db.query_row(sql, [id], |r| r.get(0))
}

const OPEN_CHILDREN: &str = "SELECT COUNT(*) FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'";

/// `childLeftFlight` of `tasks/shared-children.ts`: after a step stops being in
/// flight the parent may be left waiting on parked ones.
fn child_left(svc: &TaskService, parent_id: &str, by: &str) -> topics_server_tasks::Result<()> {
    let db = svc.db;
    let Some(parent) = card_row(db, parent_id)? else { return Ok(()) };
    let status = parent["status"].as_str().unwrap_or("");
    let coming = agent_coming();
    let in_flight = format!("{OPEN_CHILDREN} AND (status IN ('in_progress','review') OR COALESCE(dispatch_state, '') IN ({coming}))");
    if parent["archived"].as_i64() == Some(1) || status == "done" || count(db, &in_flight, parent_id)? > 0 {
        return Ok(());
    }
    let chip = parent["dispatch_state"].as_str();
    let stale_wait_chip = chip == Some("waiting") && parent["wait_reason"].as_str().is_none_or(str::is_empty);
    let clear_wait_chip = || {
        db.execute(
            "UPDATE tasks SET dispatch_state = NULL, dispatch_error = NULL, dispatch_deferred_until = NULL, updated_at = ? WHERE id = ?",
            [svc.ports.now().as_str(), parent_id],
        )
    };
    if count(db, OPEN_CHILDREN, parent_id)? == 0 {
        if stale_wait_chip {
            clear_wait_chip()?;
        }
        return Ok(());
    }
    if status != "review" {
        return svc.ask_parked_children(parent_id, Some(by), false).map(drop);
    }
    // One live question per card.
    let standing = db
        .query_row(
            "SELECT 1 FROM task_comments WHERE task_id = ?1 AND author = 'system' AND content LIKE ?2 \
             AND created_at >= COALESCE((SELECT MAX(updated_at) FROM tasks WHERE parent_task_id = ?1 AND archived = 0 AND status = 'backlog'), '') LIMIT 1",
            [parent_id, &format!("%{REQUEUE_PARKED_LABEL}%")],
            |_| Ok(()),
        )
        .optional()?;
    if chip == Some("needs_input") || standing.is_some() {
        return Ok(());
    }
    let sql = format!(
        "SELECT t.text, (t.assigned_topic_id IS NOT NULL OR t.dispatch_attempts > 0 OR t.agent_ms > 0 \
         OR COALESCE(t.delivery_commit, '') <> '' \
         OR EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND c.author <> 'system')) \
         FROM tasks t WHERE t.parent_task_id = ? AND t.archived = 0 AND t.status IN ('backlog','todo') \
         AND COALESCE(t.dispatch_state, '') NOT IN ({coming}) ORDER BY t.created_at"
    );
    let parked: Vec<(String, bool)> = db
        .prepare(&sql)?
        .query_map([parent_id], |r| Ok((r.get::<_, Option<String>>(0)?.unwrap_or_default(), r.get::<_, Option<bool>>(1)?.unwrap_or(false))))?
        .collect::<rusqlite::Result<_>>()?;
    if parked.is_empty() {
        return Ok(());
    }
    let list: Vec<String> = parked
        .iter()
        .map(|(t, _)| if js_text::len(t) > 60 { format!("«{}…»", js_text::head(t, 59)) } else { format!("«{t}»") })
        .collect();
    let with_work = parked.iter().filter(|(_, work)| *work).count();
    let tail = if with_work > 0 {
        format!("{with_work} hanno lavoro proprio: promuoverli a task li rende servibili dalla coda. ") // allow-italian: question on the card
    } else {
        "Nessuno ha lavoro proprio: sono la decomposizione del titolo. ".to_string() // allow-italian: question on the card
    };
    let content = format!(
        "Chiuso l'ultimo sottotask in lavorazione, e restano {} passi parcheggiati in backlog ({}): \
         nessun dispatcher li prende da solo, e con un sottotask aperto questa card non si può approvare. {tail}\
         Li promuovo a task, li rimetto in coda, o archivio ciò che non serve più?", // allow-italian: question on the card
        parked.len(),
        list.join(", ")
    );
    let options = if with_work > 0 {
        [PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL, ARCHIVE_PARKED_LABEL]
    } else {
        [ARCHIVE_PARKED_LABEL, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL]
    };
    let args = AddCommentArgs { task_id: parent_id.into(), author: "system".into(), content, question_options: Some(options.map(String::from).to_vec()), ..Default::default() };
    svc.add_comment(&args)?;
    if stale_wait_chip {
        clear_wait_chip()?;
    }
    Ok(())
}

/// `writeSystemDeliveryAsk`: the question of a delivery the system makes.
fn system_ask(svc: &TaskService, id: &str, ask: Option<String>, hint: Option<String>) -> topics_server_tasks::Result<()> {
    let Some(row) = card_row(svc.db, id)? else { return Ok(()) };
    if row["parent_task_id"].as_str().is_some_and(|p| !p.is_empty()) {
        return Ok(());
    }
    let mut ask = ask.filter(|a| !a.is_empty());
    let mut class = None;
    if ask.is_none() {
        let owners = svc.ports.owner_names();
        ask = svc.ports.waits_line_ask(row["description"].as_str(), &owners).filter(|l| !l.is_empty()).or_else(|| {
            let hint = js_text::trim(hint.as_deref()?);
            (!hint.is_empty()).then(|| js_text::head(hint.split('\n').next().unwrap_or(""), 240))
        });
        class = ask.as_ref().map(|_| "system");
    }
    if row["land_intent"].as_str() == Some("human") && ask.as_deref().is_some_and(|a| svc.ports.asks_sight_ok(a)) {
        ask = None;
    }
    if row["stage"].is_null() && row["human_ask"].is_null() && ask.is_none() {
        return Ok(());
    }
    let class = ask.as_ref().and(class);
    svc.db.execute("UPDATE tasks SET stage = NULL, human_ask = ?, human_ask_class = ?, human_ask_by = NULL WHERE id = ?", (&ask, class, id))?;
    Ok(())
}

/// `logStatus`: the status line of the thread.
fn status_line(svc: &TaskService, event: &StatusEvent<'_>) -> topics_server_tasks::Result<()> {
    let recorded = event.origin.or_else(|| matches!(event.by, "system" | "dispatcher" | "verifier").then_some("system"));
    let author = if event.by.is_empty() { "system" } else { event.by };
    let content = board_base::format_status_event(event.from, event.to, event.reason);
    let (id, at) = (svc.ports.uuid(), svc.ports.now());
    if svc.db.prepare("SELECT origin FROM task_comments LIMIT 0").is_ok() {
        svc.db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at, origin) VALUES (?, ?, ?, ?, 'status', ?, ?)",
            (id, event.task_id, author, content, at, recorded),
        )?;
    } else {
        svc.db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'status', ?)",
            (id, event.task_id, author, content, at),
        )?;
    }
    Ok(())
}

impl Cards {
    fn on<T: Send + 'static>(&self, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        on_board(self.0.clone(), change)
    }

    /// For the port methods with no error to give back.
    fn best_effort<T: Send + 'static>(&self, what: &str, change: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Option<T> {
        self.on(change).map_err(|e| eprintln!("[landing] {what}: {e}")).ok()
    }

    fn previews(&self) -> Option<SharedPreviews<ReviewHost, ReviewHost>> {
        let Some(host) = self.0.app.services.find::<ReviewHost>() else {
            eprintln!("[landing] not wired: server-review previews (no ReviewHost)");
            return None;
        };
        Some(SharedPreviews::new((*host).clone(), (*host).clone(), 240))
    }
}

impl TaskBoard for Cards {
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
        let prepared: Vec<_> = changes.iter().map(|c| statements(&self.0, c)).collect();
        self.on(move |svc| {
            svc.db.execute_batch("SAVEPOINT landing_write")?;
            let done: rusqlite::Result<Vec<usize>> = prepared
                .into_iter()
                .map(|(list, best_effort)| {
                    let ran = list.into_iter().try_fold(0, |_, (sql, values)| svc.db.execute(&sql, params_from_iter(values)));
                    match ran {
                        Err(error) if best_effort => {
                            eprintln!("[landing] board write: {error}");
                            Ok(0)
                        }
                        ran => ran,
                    }
                })
                .collect();
            if done.is_err() {
                svc.db.execute_batch("ROLLBACK TO landing_write")?;
            }
            svc.db.execute_batch("RELEASE landing_write")?;
            Ok(done?)
        })
    }
    fn card(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let found = self.best_effort("card", move |svc| svc.get(&id, None))??;
        serde_json::to_value(found.task).ok()
    }
    fn card_with_counts(&self, id: &str) -> Option<Value> {
        self.card(id)
    }
    fn card_in_full(&self, id: &str) -> Option<Value> {
        self.card(id)
    }
    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String> {
        let args = AddCommentArgs {
            task_id: comment.task_id.into(),
            author: comment.author.into(),
            content: comment.content.clone(),
            kind: comment.kind.map(Into::into),
            message_id: comment.message_id.map(Into::into),
            quiet: comment.quiet.then_some(true),
            question_options: (!comment.question_options.is_empty()).then(|| comment.question_options.iter().map(|o| o.to_string()).collect()),
            origin: comment.origin.map(Into::into),
            project_id: comment.project_id.map(Into::into),
            replaces: comment.replaces.map(Value::from),
            ..Default::default()
        };
        self.on(move |svc| svc.add_comment(&args).map(drop))
    }
    fn log_status(&self, event: &StatusEvent<'_>) {
        let own = |v: &str| v.to_string();
        let (task, from, to, by) = (own(event.task_id), own(event.from), own(event.to), own(event.by));
        let (reason, origin) = (event.reason.map(own), event.origin.map(own));
        self.best_effort("status line", move |svc| {
            status_line(svc, &StatusEvent { task_id: &task, from: &from, to: &to, by: &by, reason: reason.as_deref(), origin: origin.as_deref() })
        });
    }
    fn ask_parked_children(&self, id: &str) -> Option<Value> {
        let id = id.to_string();
        let asked = self.best_effort("parked steps", move |svc| svc.ask_parked_children(&id, Some("dispatcher"), true))??;
        serde_json::to_value(asked).ok()
    }
    /// True when it cannot be read: a card is never closed over steps nobody looked at.
    fn has_active_children(&self, id: &str) -> bool {
        let id = id.to_string();
        self.best_effort("open steps", move |svc| Ok(count(svc.db, OPEN_CHILDREN, &id)? > 0)).unwrap_or(true)
    }
    fn child_left_flight(&self, parent: &str, by: &str) {
        let (parent, by) = (parent.to_string(), by.to_string());
        self.best_effort("step left flight", move |svc| child_left(svc, &parent, &by));
    }
    fn release_waits_on(&self, blocker: &str, at: &str) {
        let (blocker, at) = (blocker.to_string(), at.to_string());
        self.best_effort("waits release", move |svc| {
            svc.db.execute(
                "UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL, \
                 wait_source = NULL, dispatch_state = 'queued', dispatch_error = NULL, updated_at = ? \
                 WHERE blocked_by_task_id = ? AND status = 'todo' AND archived = 0 AND wait_source = 'card' \
                 AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%'",
                [&at, &blocker],
            )?;
            Ok(())
        });
    }
    /// `description` is what the card's description must read after the move:
    /// the caller writes it when it differs.
    fn cap_review_bounce(&self, id: &str, to: &str, by: &str) -> Result<BounceVerdict, String> {
        let (id, to, by) = (id.to_string(), to.to_string(), by.to_string());
        self.on(move |svc| {
            let row = card_row(svc.db, &id)?.ok_or_else(|| TaskError::new("not_found", format!("task {id} not found")))?;
            let description = row["description"].as_str();
            let bounce = BounceMove {
                task_id: &id,
                project_id: row["project_id"].as_str(),
                is_subtask: row["parent_task_id"].as_str().is_some_and(|p| !p.is_empty()),
                current: row["status"].as_str().unwrap_or(""),
                status: Some(&to),
                description,
                actor: "human",
                by: Some(by.as_str()).filter(|b| !b.is_empty()),
            };
            let outcome = cap_review_bounce(&Desk(svc), svc.db, &bounce).map_err(|e| TaskError::new("database", e))?;
            Ok(match outcome {
                CapOutcome::Unchanged => BounceVerdict { held: false, description: description.map(Into::into) },
                CapOutcome::Answered { description } => BounceVerdict { held: false, description: Some(description) },
                CapOutcome::Held { description } => BounceVerdict { held: true, description: Some(description) },
            })
        })
    }
    fn agent_ask_on_thread(&self, id: &str) -> Option<String> {
        let id = id.to_string();
        self.best_effort("agent question", move |svc| {
            let comments = svc.get(&id, None)?.map(|d| d.comments).unwrap_or_default();
            Ok(serde_json::to_value(comments).ok().and_then(|c| svc.ports.agent_ask_in_thread(&c)))
        })?
    }
    fn write_system_delivery_ask(&self, id: &str, ask: Option<&str>, fallback: Option<&str>) {
        let (id, ask, fallback) = (id.to_string(), ask.map(String::from), fallback.map(String::from));
        self.best_effort("delivery question", move |svc| system_ask(svc, &id, ask, fallback));
    }
    // The previews read on the board's own pool and write by themselves.
    fn promote_review_preview(&self, id: &str) {
        if let Some(previews) = self.previews() {
            self.0.side(|db| {
                previews.promote_review_preview(db, id);
                Ok(())
            });
        }
    }
    fn ensure_delivery_sheet(&self, id: &str) {
        if let Some(previews) = self.previews() {
            self.0.side(|db| {
                previews.ensure_delivery_sheet(db, id);
                Ok(())
            });
        }
    }
    fn duplicate_preview_of(&self, id: &str, preview: &str) -> Option<String> {
        let previews = self.previews()?;
        self.0.side(|db| Ok(previews.duplicate_preview_of(db, id, preview))).flatten().map(|other| other.path)
    }
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
        topics_server_review::api::evidence::rejected_paths(raw)
    }
    fn notifications_seen(&self, id: &str) {
        let id = id.to_string();
        self.best_effort("notifications", move |svc| {
            mark_target_notifications_seen(svc.db, &topics_server_db::SystemEnv, "task", &id, topics_server_core::js::now_ms());
            Ok(())
        });
    }
    fn late_note_written(&self, id: &str, project: Option<&str>) {
        let Some(card) = self.card_in_full(id) else { return };
        let project = project.map(Value::from).unwrap_or_else(|| card["projectId"].clone());
        self.0.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project, "task": card }));
    }
}

/// The port itself, for the tests of the card doors.
#[cfg(test)]
pub(super) fn test_cards(board: Arc<Board>) -> impl TaskBoard {
    Cards(board)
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
    /// `DELIVERY_SNAPSHOT_COLUMNS` of `tasks/shared-constants.ts`.
    fn snapshot_columns(&self) -> &'static [&'static str] {
        &[
            "delivery_branch",
            "delivery_commit",
            "delivery_files_changed",
            "delivery_insertions",
            "delivery_deletions",
            "delivery_uncommitted_files",
            "checks_state",
            "checks_json",
            "checks_commit",
        ]
    }
    fn is_delivery_sheet(&self, path: &str) -> bool {
        media_kind::is_delivery_sheet_path(Some(path))
    }
    fn is_auto_preview(&self, path: &str) -> bool {
        media_kind::is_auto_captured_preview(Some(path))
    }
    fn question_to_prose(&self, content: &str) -> String {
        question_to_prose(content, |text| parse_question_block(text).map(|q| (q.question, q.options)))
    }
}

fn run<T>(board: &Arc<Board>, ask: impl FnOnce(&Records) -> Result<T, RecordError>) -> Result<T, String> {
    let cards = Cards(board.clone());
    let rules = Rules(comment_author::agent_author_sql("author"));
    let now = || board.now();
    board
        .app
        .ctx
        .db
        .read_blocking(|db| Ok(ask(&Records { db, board: &cards, rules: &rules, now: &now }).map_err(|e| e.to_string())))
        .map_err(|e| e.to_string())?
}

/// Closes a card whose work is on main. `None`: there is no such card.
pub(crate) fn settle_landed(board: &Arc<Board>, task_id: &str, reason: &str) -> Result<Option<Value>, String> {
    run(board, |records| records.settle_landed(task_id, Some("system"), reason))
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
