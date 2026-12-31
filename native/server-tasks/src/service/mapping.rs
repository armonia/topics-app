//! A row of `tasks` into a card (`shared-task-mapping.ts`, `shared-card-read.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use topics_server_core::step_owners;

use super::asking::{awaiting_answer_for, questions_of};
use super::core::*;
use super::deps;
use super::review_card::Reading;
use super::review_facts::{read_review_places, Around};
use super::review_words::{word_of, Word};
use crate::api::{Result, Task, TaskComment, TaskService};
use crate::pure::board::{self, parse_question_block, question_asks_human, SubtaskWork, DISPATCH_CHIP_QUEUED};
use crate::pure::board_parking::{derive_subtask_work, is_unattributed_subtask, WorkRow};
use crate::pure::js_text;
use topics_server_core::card_questions::CardQuestions;
use crate::pure::task_labels::is_task_label;

const MAX_ANCESTOR_DEPTH: i64 = 32;
const CARD_COMMENTS_DEPTH: i64 = 3;
const CARD_COMMENT_CHARS: usize = 1200;
const CARD_CONTEXT_CHARS: usize = 620;
const FENCE: &str = "```";
pub(super) const QUESTION_FENCE: &str = "```question";
const WAITING_MEMORY_REASON: &str = "waiting-memory";
/// The chats a card can name, the one linked on purpose first.
const CHANNEL_COLUMNS: [&str; 3] = ["channel_topic_id", "origin_topic_id", "created_by_topic_id"];

/// 1 for a row that says something, 0 for the machine's bookkeeping.
pub(super) const SQL_PAROLA: &str = "CASE WHEN COALESCE(c.kind, 'comment') = 'review-note' THEN 0 \
     WHEN c.author = 'system' AND c.content NOT LIKE '%```question%' THEN 0 ELSE 1 END";

const RANK_QUEUE_SQL: &str = "SELECT t.priority AS priority, t.created_at AS created_at FROM tasks t \
     LEFT JOIN board_settings bs ON bs.project_id = t.project_id \
     WHERE +t.archived = 0 AND t.status = 'todo' AND +t.parent_task_id IS NULL AND t.project_id != ? \
     AND t.assigned_topic_id IS NULL AND t.dispatch_attempts < COALESCE(bs.dispatch_retry_cap, 2) \
     AND (t.dispatch_deferred_until IS NULL OR t.dispatch_deferred_until <= ?) AND t.scheduled_by IS NULL \
     AND NOT EXISTS (SELECT 1 FROM task_dependencies dep JOIN tasks bk ON bk.id = dep.blocker_id WHERE dep.task_id = t.id \
     AND bk.archived = 0 AND bk.status != 'done' AND NOT (bk.status = 'review' AND COALESCE(bk.landing_state, '') = 'landed')) \
     ORDER BY t.priority DESC, t.created_at ASC";

/// `rowToComment`.
pub(crate) fn row_to_comment(svc: &TaskService, row: &Row) -> TaskComment {
    let list = |key: &str| -> Vec<Value> {
        truthy_text(row, key).and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.as_array().cloned()).unwrap_or_default()
    };
    let kind = match text(row, "kind").as_deref() {
        Some(k @ ("status" | "review-note" | "service" | "delivery")) => k.to_string(),
        _ => "comment".into(),
    };
    let author = text(row, "author").unwrap_or_default();
    let guest = resolve_guest_actor(svc.db, &author);
    let (person, device) = guest.unwrap_or_default();
    TaskComment {
        id: text(row, "id").unwrap_or_default(),
        task_id: text(row, "task_id").unwrap_or_default(),
        author,
        content: text(row, "content").unwrap_or_default(),
        mentions: list("mentions"),
        media: list("media"),
        created_at: text(row, "created_at").unwrap_or_default(),
        kind,
        message_id: text(row, "message_id"),
        origin: text(row, "origin"),
        quiet: (int(row, "quiet") == Some(1)).then_some(true),
        agent_note: (int(row, "agent_note") == Some(1)).then_some(true),
        actor_person_name: Some(person),
        actor_device_name: Some(device),
        sender: None,
    }
}

/// The label rows of each card, by label.
pub(crate) fn labels_for(svc: &TaskService, ids: &[String]) -> Result<HashMap<String, Vec<Value>>> {
    let found = rows(
        svc.db,
        "SELECT task_id, label, source FROM task_labels WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY label ASC",
        &[&id_param(ids)],
    )?;
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for r in &found {
        let label = text(r, "label").unwrap_or_default();
        if is_task_label(&label) {
            out.entry(text(r, "task_id").unwrap_or_default()).or_default().push(json!({ "label": label, "source": raw(r, "source") }));
        }
    }
    Ok(out)
}

/// Where each card's work was taken up again after its agent had stopped
/// (`workCutsFor`). A wait inside a turn is not a cut: the turn never ended.
fn work_cuts_for(svc: &TaskService, ids: &[String]) -> Result<HashMap<String, Vec<i64>>> {
    let found = rows(
        svc.db,
        "SELECT task_id, worked_ms FROM task_work_marks \
          WHERE task_id IN (SELECT value FROM json_each(?)) AND kind = 'resume' AND reason = 'next-turn' ORDER BY id",
        &[&id_param(ids)],
    )?;
    let mut out: HashMap<String, Vec<i64>> = HashMap::new();
    for r in &found {
        out.entry(text(r, "task_id").unwrap_or_default()).or_default().push(int(r, "worked_ms").unwrap_or(0));
    }
    Ok(out)
}

fn work_row(r: &Row) -> WorkRow {
    WorkRow {
        id: text(r, "id").unwrap_or_default(),
        text: text(r, "text").unwrap_or_default(),
        status: text(r, "status").unwrap_or_default(),
        parent_task_id: text(r, "parent_task_id"),
        assigned_topic_id: text(r, "assigned_topic_id"),
        dispatch_state: text(r, "dispatch_state"),
        archived: truthy(r, "archived"),
    }
}

/// Who works a subtask that has neither a topic nor a chip.
fn resolve_subtask_work(svc: &TaskService, row: &Row) -> Result<Option<SubtaskWork>> {
    let task = work_row(row);
    if !is_unattributed_subtask(&task) {
        return Ok(None);
    }
    let ancestors = rows(
        svc.db,
        "WITH RECURSIVE chain(id, parent, depth) AS (SELECT id, parent_task_id, 0 FROM tasks WHERE id = ? \
         UNION ALL SELECT t.id, t.parent_task_id, c.depth + 1 FROM tasks t JOIN chain c ON t.id = c.parent WHERE c.depth < ?) \
         SELECT t.id, t.text, t.status, t.dispatch_state, t.archived FROM chain c CROSS JOIN tasks t ON t.id = c.id \
         WHERE c.depth > 0 ORDER BY c.depth ASC",
        &[&task.id, &MAX_ANCESTOR_DEPTH],
    )?;
    Ok(derive_subtask_work(&task, &ancestors.iter().map(work_row).collect::<Vec<_>>()))
}

fn card_comment_content(content: &str, max: usize) -> String {
    if js_text::len(content) <= max {
        return content.to_string();
    }
    if let Some(open) = content.find(QUESTION_FENCE) {
        if js_text::len(&content[..open]) < max {
            // The last block of the comment: a card needs every question.
            let last = content.rfind(QUESTION_FENCE).unwrap_or(open) + QUESTION_FENCE.len();
            if let Some(close) = content[last..].find(FENCE) {
                let end = last + close + FENCE.len();
                let keep = js_text::len(&content[..end]).max(max);
                return format!("{}…", js_text::head(content, keep));
            }
        }
    }
    format!("{}…", js_text::head(content, max))
}

/// The last words of each card's thread, as the board card shows them. The rows
/// the place in review is decided on (the end of the thread, the newest word of a
/// person) go to `last_words`, whole and oldest first.
fn card_comments_for(svc: &TaskService, ids: &[String], last_words: &mut HashMap<String, Vec<Word>>) -> HashMap<String, Vec<Value>> {
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    if ids.is_empty() {
        return out;
    }
    let loud = if has_column(svc.db, "task_comments", "quiet") { "COALESCE(c.quiet, 0) = 0" } else { "1" };
    let ends = format!(
        "CASE WHEN c.author COLLATE NOCASE IN ('system', 'dispatcher', 'verifier') OR COALESCE(c.kind, 'comment') = 'delivery' THEN 0 ELSE {loud} END"
    );
    let person = format!("CASE WHEN (c.author = 'user' COLLATE NOCASE OR c.author LIKE 'guest:%') THEN {loud} ELSE 0 END");
    let mine = "CASE WHEN c.author = 'user' AND COALESCE(c.kind, 'comment') = 'comment' THEN 1 ELSE 0 END";
    let delivery = "CASE WHEN COALESCE(c.kind, 'comment') = 'delivery' THEN 1 ELSE 0 END";
    let sql = format!(
        "SELECT c.*, w.rn AS rn, w.ends_so_far - w.ends AS ended, w.person = 1 AND w.persons_so_far = 1 AS last_person, \
         w.rn <= {CARD_COMMENTS_DEPTH} OR (w.parola = 1 AND w.parole_so_far = 1) \
         OR (w.mia = 1 AND w.mie_so_far = 1) OR (w.delivery = 1 AND w.deliveries_so_far = 1) AS drawn FROM (SELECT c.rowid AS rid, c.task_id AS task_id, row_number() OVER card_order AS rn, \
         {SQL_PAROLA} AS parola, SUM({SQL_PAROLA}) OVER card_order AS parole_so_far, \
         {mine} AS mia, SUM({mine}) OVER card_order AS mie_so_far, \
         {delivery} AS delivery, SUM({delivery}) OVER card_order AS deliveries_so_far, \
         {ends} AS ends, SUM({ends}) OVER card_order AS ends_so_far, \
         {person} AS person, SUM({person}) OVER card_order AS persons_so_far \
         FROM task_comments c WHERE c.task_id IN (SELECT value FROM json_each(?)) \
         AND COALESCE(c.kind, 'comment') NOT IN ('status', 'service') \
         WINDOW card_order AS (PARTITION BY c.task_id ORDER BY c.created_at DESC, c.rowid DESC \
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)) w \
         JOIN task_comments c ON c.rowid = w.rid \
         WHERE w.rn <= {CARD_COMMENTS_DEPTH} OR (w.parola = 1 AND w.parole_so_far = 1) \
         OR (w.mia = 1 AND w.mie_so_far = 1) OR (w.delivery = 1 AND w.deliveries_so_far = 1) \
         OR w.ends_so_far - w.ends = 0 OR (w.person = 1 AND w.persons_so_far = 1) \
         ORDER BY w.task_id ASC, w.rn DESC"
    );
    let Ok(found) = rows(svc.db, &sql, &[&id_param(ids)]) else { return out };
    let mut per_task: Vec<(String, Vec<TaskComment>)> = Vec::new();
    for r in &found {
        if int(r, "ended") == Some(0) || truthy(r, "last_person") {
            last_words.entry(text(r, "task_id").unwrap_or_default()).or_default().push(word_of(r));
        }
        if !truthy(r, "drawn") {
            continue;
        }
        let comment = row_to_comment(svc, r);
        match per_task.last_mut() {
            Some((id, lines)) if *id == comment.task_id => lines.push(comment),
            _ => per_task.push((comment.task_id.clone(), vec![comment])),
        }
    }
    for (task_id, lines) in per_task {
        let around = |c: &TaskComment| c.kind == "review-note" || (c.author == "system" && !c.content.contains(QUESTION_FENCE));
        let words: Vec<usize> = (0..lines.len()).rev().filter(|i| !around(&lines[*i])).collect();
        let first = words
            .iter()
            .find(|i| lines[**i].kind == "delivery" || (lines[**i].author == "user" && lines[**i].kind == "comment"));
        let chosen = match first {
            Some(i) if lines[*i].kind == "delivery" => *i,
            _ => words.first().copied().unwrap_or(lines.len() - 1),
        };
        let drawn = lines
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let max = if i == chosen { CARD_COMMENT_CHARS } else { CARD_CONTEXT_CHARS };
                let mut v = json!({ "author": c.author, "content": card_comment_content(&c.content, max), "kind": c.kind });
                if !c.media.is_empty() && c.content.contains(QUESTION_FENCE) { v["media"] = json!(c.media) }
                let optional = [
                    ("messageId", &c.message_id),
                    ("origin", &c.origin),
                    ("actorPersonName", c.actor_person_name.as_ref().unwrap_or(&None)),
                    ("actorDeviceName", c.actor_device_name.as_ref().unwrap_or(&None)),
                ];
                for (key, value) in optional {
                    if let Some(value) = value.as_ref().filter(|v| !v.is_empty()) {
                        v[key] = json!(value);
                    }
                }
                v
            })
            .collect();
        out.insert(task_id, drawn);
    }
    out
}

/// Where a queued card stands among the others.
struct QueueRank(Vec<(i64, String)>);

impl QueueRank {
    fn bound(&self, priority: i64, created: &str, or_equal: bool) -> usize {
        self.0.partition_point(|(p, c)| *p > priority || (*p == priority && if or_equal { c.as_str() <= created } else { c.as_str() < created }))
    }
    fn ahead(&self, priority: i64, created: &str) -> usize {
        self.bound(priority, created, false)
    }
    fn behind(&self, priority: i64, created: &str) -> usize {
        self.0.len() - self.bound(priority, created, true)
    }
}

/// What a whole set of rows needs, read once.
struct Batch {
    now: String,
    labels: HashMap<String, Vec<Value>>,
    work_cuts: HashMap<String, Vec<i64>>,
    waiting_on: HashMap<String, i64>,
    topics: HashMap<String, (Option<String>, Option<String>)>,
    /// The blocker a card names, by the id of the waiting card.
    blockers: HashMap<String, Value>,
    chain: Option<deps::Chain>,
    parent_status: HashMap<String, String>,
    retry_cap: HashMap<String, i64>,
    open_children: HashMap<String, i64>,
    comments: HashMap<String, Vec<Value>>,
    awaiting: HashSet<String>,
    owners: Vec<String>,
    review_minutes: HashMap<String, i64>,
    preview_images: HashMap<String, Vec<String>>,
    queue: Option<QueueRank>,
    node_names: HashMap<String, String>,
    elsewhere: HashMap<String, Value>,
    people_names: HashMap<String, String>,
    device_names: HashMap<String, String>,
    auto_dispatch: bool,
    heavy: bool,
    queue_readable: bool,
    /// Every open card's owners, and whether somebody chose something.
    ownership: HashMap<String, (Value, bool)>,
    /// What each card asks while it goes on, and the answers its agent has not read yet.
    questions: HashMap<String, CardQuestions>,
    review_places: HashMap<String, Reading>,
    briefs: HashMap<String, TopicBrief>,
}

fn column_values(rows: &[Row], key: &str) -> Vec<String> {
    rows.iter().filter_map(|r| truthy_text(r, key)).collect()
}

fn of_status(rows: &[Row], statuses: &[&str]) -> Vec<String> {
    rows.iter()
        .filter(|r| text(r, "status").is_some_and(|s| statuses.contains(&s.as_str())))
        .filter_map(|r| text(r, "id"))
        .collect()
}

fn names_of(svc: &TaskService, sql: &str, column: &str, ids: Vec<String>) -> HashMap<String, String> {
    if ids.is_empty() {
        return HashMap::new();
    }
    rows(svc.db, sql, &[&id_param(ids)])
        .map(|found| found.iter().filter_map(|r| Some((text(r, "id")?, text(r, column)?))).collect())
        .unwrap_or_default()
}

/// Who does each step, of the cards still open.
fn read_ownership(svc: &TaskService, found: &[Row], auto_merge: &HashSet<String>) -> Result<HashMap<String, (Value, bool)>> {
    let open: Vec<(String, String)> = found
        .iter()
        .filter(|r| text(r, "status").as_deref() != Some("done"))
        .filter_map(|r| Some((text(r, "id")?, text(r, "project_id").unwrap_or_default())))
        .collect();
    if open.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(step_owners::read_ownership(svc.db, &open, auto_merge)?)
}

/// The boards that merge by themselves. A reduced schema has no switch: none does.
fn auto_merge_boards(svc: &TaskService) -> HashSet<String> {
    rows(svc.db, "SELECT project_id FROM board_settings WHERE dispatch_auto_merge = 1", &[])
        .map(|boards| boards.iter().filter_map(|b| text(b, "project_id")).collect())
        .unwrap_or_default()
}

/// The part of the batch whose failure makes the queue reason unknown.
fn read_queue_context(svc: &TaskService, found: &[Row], b: &mut Batch) -> Result<()> {
    b.auto_dispatch = read_global_dispatch(svc.db);
    for s in rows(svc.db, "SELECT project_id, dispatch_retry_cap FROM board_settings", &[])? {
        if let Some(cap) = int(&s, "dispatch_retry_cap") {
            b.retry_cap.insert(text(&s, "project_id").unwrap_or_default(), cap);
        }
    }
    let parents = column_values(found, "parent_task_id");
    if !parents.is_empty() {
        for p in rows(svc.db, "SELECT id, status FROM tasks WHERE id IN (SELECT value FROM json_each(?))", &[&id_param(parents)])? {
            b.parent_status.insert(text(&p, "id").unwrap_or_default(), text(&p, "status").unwrap_or_default());
        }
    }
    let in_review = of_status(found, &["review"]);
    if !in_review.is_empty() {
        for c in rows(
            svc.db,
            "SELECT parent_task_id AS pid, COUNT(*) AS n FROM tasks WHERE parent_task_id IN (SELECT value FROM json_each(?)) \
             AND archived = 0 AND status != 'done' GROUP BY parent_task_id",
            &[&id_param(in_review)],
        )? {
            b.open_children.insert(text(&c, "pid").unwrap_or_default(), int(&c, "n").unwrap_or(0));
        }
    }
    b.node_names = names_of(svc, "SELECT id, name FROM machines WHERE id IN (SELECT value FROM json_each(?))", "name", column_values(found, "machine_id"));
    b.people_names = names_of(
        svc,
        "SELECT id, display_name FROM people WHERE id IN (SELECT value FROM json_each(?))",
        "display_name",
        column_values(found, "run_initiator_person_id"),
    );
    b.device_names = names_of(svc, "SELECT id, name FROM devices WHERE id IN (SELECT value FROM json_each(?))", "name", column_values(found, "run_initiator_device_id"));
    let queued: Vec<&Row> = found.iter().filter(|r| text(r, "status").as_deref() == Some("todo") && !truthy(r, "parent_task_id")).collect();
    if !queued.is_empty() {
        let ranked = rows(svc.db, RANK_QUEUE_SQL, &[&UNASSIGNED_PROJECT_ID, &b.now])?;
        b.queue = Some(QueueRank(ranked.iter().map(|r| (int(r, "priority").unwrap_or(0), text(r, "created_at").unwrap_or_default())).collect()));
    }
    if queued.iter().any(|r| text(r, "dispatch_state").as_deref() == Some(DISPATCH_CHIP_QUEUED)) {
        b.heavy = heavy_in_flight(svc.db)?;
    }
    Ok(())
}

fn build_batch(svc: &TaskService, found: &[Row]) -> Result<Batch> {
    let ids: Vec<String> = found.iter().filter_map(|r| text(r, "id")).collect();
    let elsewhere_rows: Vec<Value> = found
        .iter()
        .filter(|r| text(r, "status").as_deref() == Some("in_progress") && !board::is_agent_working(text(r, "dispatch_state").as_deref()))
        .map(Row::to_value)
        .collect();
    let mut review_minutes = HashMap::new();
    for r in found.iter().filter(|r| text(r, "status").as_deref() == Some("review")) {
        let project = text(r, "project_id").unwrap_or_default();
        review_minutes.entry(project.clone()).or_insert_with(|| svc.ports.scheduled_review_minutes(svc.db, &project));
    }
    let drawn: Vec<String> = of_status(found, &["review", "in_progress"]);
    let auto_merge = auto_merge_boards(svc);
    let mut last_words = HashMap::new();
    let mut b = Batch {
        now: topics_server_core::js::iso_time(topics_server_core::js::now_ms()),
        labels: labels_for(svc, &ids)?,
        work_cuts: work_cuts_for(svc, &ids)?,
        waiting_on: HashMap::new(),
        topics: HashMap::new(),
        blockers: HashMap::new(),
        chain: None,
        parent_status: HashMap::new(),
        retry_cap: HashMap::new(),
        open_children: HashMap::new(),
        comments: card_comments_for(svc, &drawn, &mut last_words),
        awaiting: awaiting_answer_for(svc, &of_status(found, &["todo", "in_progress"])),
        owners: svc.ports.owner_names(),
        review_minutes,
        preview_images: svc.ports.preview_images_for(svc.db, &ids),
        queue: None,
        node_names: HashMap::new(),
        elsewhere: svc.ports.read_elsewhere(svc.db, &elsewhere_rows),
        people_names: HashMap::new(),
        device_names: HashMap::new(),
        auto_dispatch: false,
        heavy: false,
        queue_readable: true,
        ownership: read_ownership(svc, found, &auto_merge)?,
        questions: questions_of(svc, found),
        review_places: HashMap::new(),
        briefs: topic_briefs(svc, found),
    };
    for r in rows(
        svc.db,
        "SELECT d.blocker_id AS bid, COUNT(*) AS n FROM task_dependencies d JOIN tasks t ON t.id = d.task_id \
         WHERE d.blocker_id IN (SELECT value FROM json_each(?)) AND t.archived = 0 AND t.status != 'done' GROUP BY d.blocker_id",
        &[&id_param(&ids)],
    )? {
        b.waiting_on.insert(text(&r, "bid").unwrap_or_default(), int(&r, "n").unwrap_or(0));
    }
    let chain = deps::chain_of(svc, found)?;
    for (id, list) in &chain.blockers {
        // The first still open names the wait; all done, the first of the list.
        let shown = list.iter().find(|b| b["done"] == false).or_else(|| list.first());
        if let Some(b0) = shown {
            b.blockers.insert(id.clone(), json!({ "id": b0["id"], "text": b0["text"], "status": b0["status"], "archived": b0["archived"] }));
        }
    }
    b.chain = Some(chain);
    let topic_ids = column_values(found, "assigned_topic_id");
    if !topic_ids.is_empty() {
        let has = columns(svc.db, "topics");
        let extra: String = ["model", "effort"].iter().filter(|c| has.iter().any(|h| h == *c)).map(|c| format!(", {c}")).collect();
        let sql = format!("SELECT id{extra} FROM topics WHERE id IN (SELECT value FROM json_each(?))");
        if let Ok(topics) = rows(svc.db, &sql, &[&id_param(topic_ids)]) {
            for t in topics {
                b.topics.insert(text(&t, "id").unwrap_or_default(), (text(&t, "model"), text(&t, "effort")));
            }
        }
    }
    if read_queue_context(svc, found, &mut b).is_err() {
        b.queue_readable = false;
    }
    let around = Around {
        labels: &b.labels,
        ownership: &b.ownership,
        open_children: &b.open_children,
        owner_names: &b.owners,
        last_words: &last_words,
        auto_merge: &auto_merge,
        questions: &b.questions,
    };
    match read_review_places(svc, found, &around, topics_server_core::js::now_ms()) {
        Ok(places) => b.review_places = places,
        // The card keeps `waitOnPerson` from its own columns: it can ask once too often, never vanish from the count.
        Err(err) => eprintln!("[review-place] not readable: {err:?}"),
    }
    Ok(b)
}

fn queue_reason_unknown() -> Value {
    json!({ "kind": "unknown", "tone": "stalled", "key": "board.queue.unknown" })
}

fn queue_reason_of(svc: &TaskService, r: &Row, b: &Batch) -> Option<Value> {
    let status = text(r, "status").unwrap_or_default();
    if status == "done" {
        return None;
    }
    if !b.queue_readable {
        return Some(queue_reason_unknown());
    }
    let id = text(r, "id").unwrap_or_default();
    let chip = text(r, "dispatch_state");
    let queued_chip = chip.as_deref() == Some(DISPATCH_CHIP_QUEUED);
    let child = truthy(r, "parent_task_id");
    let in_queue = status == "todo" && !child;
    let held_resume = status == "in_progress" && queued_chip && !child;
    let error = text(r, "dispatch_error");
    let blocker = b.blockers.get(&id).cloned();
    let machine = truthy_text(r, "machine_id");
    let project = text(r, "project_id").unwrap_or_default();
    let priority = int(r, "priority").unwrap_or(0);
    let created = text(r, "created_at").unwrap_or_default();
    let queue = b.queue.as_ref().filter(|_| in_queue);
    let signals = svc.ports.dispatch_signals(&id, in_queue, held_resume, error.as_deref());
    let card = json!({
        "status": status,
        "parentTaskId": raw(r, "parent_task_id"),
        "dispatchState": raw(r, "dispatch_state"),
        "dispatchAttempts": int(r, "dispatch_attempts").unwrap_or(0),
        "dispatchDeferredUntil": raw(r, "dispatch_deferred_until"),
        "dispatchError": raw(r, "dispatch_error"),
        "scheduledBy": raw(r, "scheduled_by"),
        "deliveredReason": raw(r, "delivered_reason"),
        "blockedByTaskId": blocker.as_ref().map_or_else(|| raw(r, "blocked_by_task_id"), |b| b["id"].clone()),
        "blockedBy": blocker,
        "assignedTo": raw(r, "assigned_to"),
        "machineId": raw(r, "machine_id"),
        "updatedAt": raw(r, "updated_at"),
    });
    let dispatch_block = if in_queue {
        if error.as_deref() == Some(WAITING_MEMORY_REASON) {
            json!({ "kind": "resources", "reason": WAITING_MEMORY_REASON })
        } else {
            signals["dispatchBlock"].clone()
        }
    } else if held_resume {
        signals["dispatchBlock"].clone()
    } else {
        Value::Null
    };
    let dispatch_block = crate::api::with_machine(dispatch_block);
    let paused = (in_queue || held_resume) && queued_chip && svc.ports.project_is_paused(svc.db, Some(&project));
    let context = json!({
        "now": b.now,
        "autoDispatch": b.auto_dispatch,
        "nodeName": machine.as_ref().and_then(|m| b.node_names.get(m)),
        "retryCap": b.retry_cap.get(&project).copied().unwrap_or(2),
        "ahead": queue.map(|q| q.ahead(priority, &created)).unwrap_or(0),
        "heavyHeld": in_queue && board::read_task_weight(text(r, "dispatch_weight").as_deref()) == Some("heavy") && queued_chip && !b.heavy,
        "heavyInFlight": in_queue && queued_chip && b.heavy,
        "behind": queue.map(|q| q.behind(priority, &created)).unwrap_or(0),
        "dispatchBlock": dispatch_block,
        "projectPaused": paused,
        "nodeWaking": if in_queue { signals["nodeWaking"].clone() } else { Value::Null },
        "cloudPaceHold": if in_queue { signals["cloudPaceHold"].clone() } else { Value::Null },
        "cloudRefusal": if in_queue { signals["cloudRefusal"].clone() } else { Value::Null },
        "memoryWait": if error.as_deref() == Some(WAITING_MEMORY_REASON) { signals["memoryWait"].clone() } else { Value::Null },
        "elsewhere": b.elsewhere.get(&id),
        "parentStatus": truthy_text(r, "parent_task_id").and_then(|p| b.parent_status.get(&p)),
        "projectless": project == UNASSIGNED_PROJECT_ID,
        "openSubtasks": if status == "review" { b.open_children.get(&id).copied().unwrap_or(0) } else { 0 },
    });
    match svc.ports.derive_queue_reason(&card, &context) {
        Ok(Value::Null) => None,
        Ok(reason) => Some(reason),
        Err(()) => Some(queue_reason_unknown()),
    }
}

fn wait_on_person_of(svc: &TaskService, r: &Row, b: &Batch, description: Option<&str>) -> Option<Value> {
    let id = text(r, "id").unwrap_or_default();
    // `description ?? description_waits ?? description_preview`: a column the
    // row does not have leaves the key out.
    let description = description
        .map(Value::from)
        .or_else(|| r.get("description_waits").filter(|v| !v.is_null()).cloned())
        .or_else(|| r.get("description_preview").cloned());
    let person = truthy_text(r, "ai_review_person_commit");
    // `status`, `stage` and the like stay absent when the column is absent.
    let mut input = serde_json::Map::new();
    for (key, column) in [("status", "status"), ("stage", "stage")] {
        if let Some(v) = r.get(column) {
            input.insert(key.into(), v.clone());
        }
    }
    if let Some(description) = description {
        input.insert("description".into(), description);
    }
    for (key, column) in [("human_ask", "human_ask"), ("human_ask_class", "human_ask_class"), ("dispatch_state", "dispatch_state"), ("dispatch_error", "dispatch_error")] {
        if let Some(v) = r.get(column) {
            input.insert(key.into(), v.clone());
        }
    }
    input.insert("awaitingAnswer".into(), json!(b.awaiting.contains(&id)));
    if let Some(q) = b.questions.get(&id).and_then(|q| q.open.first()) {
        input.insert("openQuestion".into(), q["question"].clone());
    }
    if let Some(v) = r.get("review_at") {
        input.insert("reviewAt".into(), v.clone());
    }
    if let Some(v) = r.get("ai_review_reminded_at") {
        input.insert("lastPassAt".into(), v.clone());
    }
    let project = text(r, "project_id").unwrap_or_default();
    input.insert("reviewIntervalMinutes".into(), json!(b.review_minutes.get(&project).copied().unwrap_or(0)));
    input.insert("reviewVerdictPerson".into(), json!(person.is_some() && person == text(r, "delivery_commit")));
    let comments: Vec<Value> = b
        .comments
        .get(&id)
        .map(|list| {
            list.iter()
                .map(|c| {
                    let mut v = json!({ "content": c["content"], "kind": c["kind"], "author": c["author"] });
                    if let Some(m) = c.get("messageId") {
                        v["messageId"] = m.clone();
                    }
                    v
                })
                .collect()
        })
        .unwrap_or_default();
    svc.ports.wait_on_person(&Value::Object(input), &Value::Array(comments), &b.owners)
}

struct TopicBrief {
    name: Option<String>,
    kind: Option<&'static str>,
    agent: Option<String>,
}

fn channel_kind_of_icon(icon: Option<&str>) -> Option<&'static str> {
    match icon? {
        "Discord" => Some("discord"),
        "WhatsApp" => Some("whatsapp"),
        "Telegram" => Some("telegram"),
        _ => None,
    }
}

/// The folder name right under `/.topics/agents/`.
fn agent_of_path(path: Option<&str>) -> Option<String> {
    let path = path.filter(|p| p.contains("agents"))?;
    let normal = path.replace('\\', "/");
    let normal = format!("{}/", normal.trim_end_matches('/'));
    let (_, rest) = normal.split_once("/.topics/agents/")?;
    rest.split('/').next().filter(|a| !a.is_empty()).map(String::from)
}

/// The chats the cards came from, in one read: compiling the query once per
/// card costs a long board more than running it.
fn topic_briefs(svc: &TaskService, found: &[Row]) -> HashMap<String, TopicBrief> {
    let ids: Vec<String> = CHANNEL_COLUMNS.iter().flat_map(|column| column_values(found, column)).collect();
    if ids.is_empty() {
        return HashMap::new();
    }
    let sql = "SELECT id, name, icon, project_path FROM topics WHERE id IN (SELECT value FROM json_each(?))";
    let Ok(topics) = rows(svc.db, sql, &[&id_param(ids)]) else { return HashMap::new() };
    topics
        .iter()
        .filter_map(|t| {
            let brief = TopicBrief {
                name: text(t, "name"),
                kind: channel_kind_of_icon(text(t, "icon").as_deref()),
                agent: agent_of_path(text(t, "project_path").as_deref()),
            };
            Some((text(t, "id")?, brief))
        })
        .collect()
}

fn opener_of(b: &Batch, r: &Row, task: &mut Task) {
    let Some(id) = text(r, "origin_topic_id").or_else(|| text(r, "created_by_topic_id")).filter(|id| !id.is_empty()) else { return };
    if let Some(t) = b.briefs.get(&id) {
        task.opener_topic_id = Some(id);
        task.opener_name = t.name.clone().filter(|n| !n.is_empty());
        task.opener_agent = t.agent.clone();
    }
}

fn channel_of(svc: &TaskService, r: &Row, b: &Batch) -> Option<Value> {
    let own = text(r, "channel_topic_id");
    for column in CHANNEL_COLUMNS {
        let Some(id) = truthy_text(r, column) else { continue };
        if let Some(t) = b.briefs.get(&id) {
            if let Some(kind) = t.kind {
                let name = t.name.clone().unwrap_or_default();
                let mut channel = json!({ "topicId": id, "name": name, "kind": kind });
                if let Some(place) = svc.ports.channel_place_of(&name) {
                    channel["place"] = place;
                }
                if let Some(agent) = &t.agent {
                    channel["agent"] = json!(agent);
                }
                return Some(channel);
            }
        }
        if Some(&id) == own.as_ref() {
            return None;
        }
    }
    None
}

fn map_row(svc: &TaskService, r: &Row, b: &Batch) -> Result<Task> {
    let id = text(r, "id").unwrap_or_default();
    let topic = truthy_text(r, "assigned_topic_id").and_then(|t| b.topics.get(&t));
    let description = text(r, "description");
    let preview = match r.get("description_preview") {
        Some(Value::Null) => None,
        Some(_) => Some(svc.ports.preview_of(&text(r, "description_preview").unwrap_or_default())),
        None => description.as_deref().map(|d| svc.ports.preview_of(d)),
    };
    let now = svc.ports.now();
    let checks_json = text(r, "checks_json");
    let running = text(r, "checks_state").as_deref() == Some("running");
    let skip = truthy_text(r, "overflow_skip_machine").filter(|_| truthy_text(r, "overflow_skip_until").is_some_and(|u| u > now));
    let skipped: Option<Vec<String>> = skip.map(|s| s.split(',').map(String::from).collect());
    let machine = truthy_text(r, "machine_id");
    let person = truthy_text(r, "run_initiator_person_id");
    let device = truthy_text(r, "run_initiator_device_id");
    let human_ask = truthy_text(r, "human_ask");
    let count = |key: &str| int(r, key).unwrap_or(0);
    let amount = |key: &str| int(r, key);
    let reading = b.review_places.get(&id);
    let mut task = Task {
        id: id.clone(),
        project_id: text(r, "project_id").unwrap_or_default(),
        text: text(r, "text").unwrap_or_default(),
        description: description.clone(),
        description_preview: preview,
        status: text(r, "status").unwrap_or_default(),
        priority: count("priority"),
        kanban_order: real(r, "kanban_order").unwrap_or(0.0),
        assigned_to: text(r, "assigned_to"),
        created_at: text(r, "created_at").unwrap_or_default(),
        updated_at: text(r, "updated_at").unwrap_or_default(),
        assigned_topic_id: text(r, "assigned_topic_id"),
        topic_id: text(r, "topic_id"),
        archived: truthy(r, "archived"),
        dispatch_state: text(r, "dispatch_state"),
        dispatch_attempts: count("dispatch_attempts"),
        dispatch_error: text(r, "dispatch_error"),
        dispatch_deferred_until: text(r, "dispatch_deferred_until"),
        wait_streak: count("wait_streak"),
        wait_reason: text(r, "wait_reason"),
        wait_since: text(r, "wait_since"),
        dispatch_weight: board::read_task_weight(text(r, "dispatch_weight").as_deref()).map(String::from),
        parent_task_id: text(r, "parent_task_id"),
        url_probe_status: text(r, "url_probe_status"),
        preview_image: text(r, "preview_image"),
        preview_images: b.preview_images.get(&id).filter(|s| !s.is_empty()).cloned(),
        checks_progress: running.then(|| svc.ports.parse_checks_progress(checks_json.as_deref())).flatten(),
        checks_ci: running.then(|| svc.ports.parse_checks_ci(checks_json.as_deref())).flatten(),
        claude_task_id: truthy_text(r, "claude_task_id"),
        url_probe_checked_at: truthy_text(r, "url_probe_checked_at"),
        landing_checked_at: truthy_text(r, "landing_checked_at"),
        due_date: truthy_text(r, "due_date"),
        requires: svc.ports.requires_from_column(text(r, "requires").as_deref()),
        scheduled: truthy_text(r, "scheduled_by").map(|by| json!({ "by": by, "at": raw(r, "scheduled_at") })),
        wake_at: truthy_text(r, "wake_at"),
        chat_id: truthy_text(r, "chat_id"),
        completed_at: truthy_text(r, "completed_at"),
        plan_comment_id: truthy_text(r, "plan_comment_id"),
        in_progress_at: truthy_text(r, "in_progress_at"),
        interrupted_at: truthy_text(r, "interrupted_at"),
        output_url: truthy_text(r, "output_url"),
        preview_retired_at: text(r, "preview_retired_at"),
        preview_retired_reason: text(r, "preview_retired_reason"),
        preview_rejected: truthy_text(r, "preview_rejected")
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()))
            .unwrap_or_default(),
        plan_first: truthy(r, "plan_first"),
        agent_ms: count("agent_ms"),
        work_since: truthy_text(r, "work_since").filter(|_| text(r, "status").as_deref() == Some("in_progress")),
        work_held: truthy_text(r, "work_held_at")
            .filter(|_| text(r, "status").as_deref() == Some("in_progress"))
            .map(|since| json!({ "since": since, "reason": raw(r, "work_hold_reason") })),
        estimate: int(r, "estimate_first_ms").filter(|ms| *ms != 0).map(|first| {
            json!({ "firstMs": first, "reviseAtMs": raw(r, "estimate_revise_at_ms"), "revisedMs": raw(r, "estimate_revised_ms") })
        }),
        work_cuts: b.work_cuts.get(&id).cloned().unwrap_or_default(),
        agent_tokens: count("agent_tokens"),
        agent_cache_read_tokens: count("agent_cache_read_tokens"),
        agent_cost_cents: real(r, "agent_cost_cents").unwrap_or(0.0),
        priority_auto: r.get("priority_auto").is_none_or(Value::is_null) || truthy(r, "priority_auto"),
        model: text(r, "model").or_else(|| topic.and_then(|t| t.0.clone())),
        model_effort: truthy_text(r, "model_effort"),
        topics_routing: r.get("topics_routing").filter(|v| !v.is_null()).map(|_| truthy(r, "topics_routing")),
        machine_id: text(r, "machine_id"),
        stay_local: truthy(r, "stay_local") && !truthy_text(r, "stay_local_until").is_some_and(|u| u <= now),
        auto_merge_intent: match text(r, "auto_merge_intent").as_deref() {
            Some(v @ ("yes" | "no" | "ai_ask")) => v.into(),
            _ => "board".into(),
        },
        ownership: b.ownership.get(&id).filter(|(_, chosen)| *chosen).map(|(own, _)| own.clone()),
        overflow_skip_machine: skipped.as_ref().and_then(|s| s.last().cloned()),
        overflow_skip_machines: skipped,
        overflowed_at: truthy_text(r, "overflowed_at").filter(|_| machine.is_some()),
        base_branch: truthy_text(r, "base_branch"),
        agent_id: truthy_text(r, "agent_id"),
        prior_branch: truthy_text(r, "prior_branch"),
        past_delivery_branches: truthy_text(r, "past_delivery_branches")
            .map(|s| s.split(js_text::is_space).filter(|p| !p.is_empty()).map(String::from).collect()),
        prior_uncommitted_files: amount("prior_uncommitted_files").filter(|n| *n != 0),
        created_by: text(r, "created_by"),
        created_source: truthy_text(r, "created_source"),
        bar: truthy_text(r, "bar"),
        created_missing: live_card_gaps(r),
        channel: channel_of(svc, r, b),
        stage: truthy_text(r, "stage"),
        human_ask_class: human_ask.as_ref().and_then(|_| truthy_text(r, "human_ask_class")),
        human_ask,
        land_intent: truthy_text(r, "land_intent"),
        land_intent_commit: truthy_text(r, "land_intent_commit"),
        run_computer_name: machine.map(|m| b.node_names.get(&m).cloned().unwrap_or(m)),
        delegated_start_capability_id: truthy_text(r, "delegated_start_capability_id"),
        run_initiator_person_name: person.as_ref().map(|p| b.people_names.get(p).unwrap_or(p).clone()),
        run_initiator_person_id: person,
        run_initiator_device_name: device.as_ref().map(|d| b.device_names.get(d).unwrap_or(d).clone()),
        run_initiator_device_id: device,
        effort: topic.and_then(|t| t.1.clone()),
        blocked_by: b.blockers.get(&id).cloned(),
        blockers: b.chain.as_ref().and_then(|c| c.blockers.get(&id).cloned()).unwrap_or_default(),
        blocking: b.chain.as_ref().and_then(|c| c.blocking.get(&id).cloned()).unwrap_or_default(),
        waits_on: b.chain.as_ref().and_then(|c| c.waits.get(&id).cloned()),
        blocked_by_task_id: text(r, "blocked_by_task_id"),
        subtask_work: resolve_subtask_work(svc, r)?.and_then(|w| serde_json::to_value(w).ok()),
        waiting_on_count: b.waiting_on.get(&id).copied().unwrap_or(0),
        awaiting_answer: b.awaiting.contains(&id),
        open_questions: b.questions.get(&id).map(|q| q.open.clone()).unwrap_or_default(),
        owed_answers: b.questions.get(&id).map(|q| q.owed.clone()).unwrap_or_default(),
        review_place: reading.map(|p| p.place.clone()),
        wait_on_person: match reading {
            Some(p) => p.wait.clone(),
            None => wait_on_person_of(svc, r, b, description.as_deref()),
        },
        // Work waiting for CI or for its delivery check has no agent by design.
        queue_reason: queue_reason_of(svc, r, b).filter(|reason| {
            let awaited = b.chain.as_ref().and_then(|c| c.waits.get(&id)).is_some_and(|w| w["kind"] == "time" || w["kind"] == "proposal");
            !(awaited && reason["kind"] == "no_agent")
        }),
        delivery_branch: text(r, "delivery_branch"),
        delivery_commit: text(r, "delivery_commit"),
        prior_commit: truthy_text(r, "prior_commit"),
        review_at: text(r, "review_at"),
        delivery_files_changed: amount("delivery_files_changed"),
        delivery_insertions: amount("delivery_insertions"),
        delivery_deletions: amount("delivery_deletions"),
        delivery_uncommitted_files: amount("delivery_uncommitted_files"),
        landing_state: text(r, "landing_state"),
        deploy_state: text(r, "deploy_state"),
        deploy_command_at_propose: truthy_text(r, "deploy_command_at_propose"),
        checks_state: text(r, "checks_state"),
        checks_at: text(r, "checks_at"),
        checks_commit: text(r, "checks_commit"),
        checks: Some(svc.ports.parse_checks_json(checks_json.as_deref())),
        delivered_by: text(r, "delivered_by"),
        delivered_reason: text(r, "delivered_reason"),
        done_actor: text(r, "done_actor"),
        reopened_at: text(r, "reopened_at"),
        reopened_by: text(r, "reopened_by"),
        reopened_actor: text(r, "reopened_actor"),
        reuse_blocker_context: truthy(r, "reuse_blocker_context"),
        labels: b.labels.get(&id).cloned().unwrap_or_default(),
        recent_comments: b.comments.get(&id).cloned().unwrap_or_default(),
        ..Default::default()
    };
    opener_of(b, r, &mut task);
    Ok(task)
}

/// `rowsToTasks`.
pub(crate) fn rows_to_tasks(svc: &TaskService, found: &[Row]) -> Result<Vec<Task>> {
    if found.is_empty() {
        return Ok(Vec::new());
    }
    let batch = build_batch(svc, found)?;
    found.iter().map(|r| map_row(svc, r, &batch)).collect()
}

/// `rowToTask`.
pub(crate) fn row_to_task(svc: &TaskService, row: &Row) -> Result<Task> {
    let batch = build_batch(svc, std::slice::from_ref(row))?;
    map_row(svc, row, &batch)
}

/// `rowToTask(getTaskRow(id))`: the card as the write paths answer it.
pub(crate) fn task_by_id(svc: &TaskService, task_id: &str) -> Result<Task> {
    let row = get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    row_to_task(svc, &row)
}

/// `withSubtaskCounts`: what list and detail add to the cards.
pub(crate) fn with_subtask_counts(svc: &TaskService, mut tasks: Vec<Task>) -> Result<Vec<Task>> {
    if tasks.is_empty() {
        return Ok(tasks);
    }
    let ids = id_param(tasks.iter().map(|t| t.id.as_str()));
    let mut by_parent: HashMap<String, (i64, i64)> = HashMap::new();
    for r in rows(
        svc.db,
        "SELECT parent_task_id AS pid, COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done \
         FROM tasks WHERE parent_task_id IN (SELECT value FROM json_each(?)) AND archived = 0 GROUP BY parent_task_id",
        &[&ids],
    )? {
        by_parent.insert(text(&r, "pid").unwrap_or_default(), (int(&r, "total").unwrap_or(0), int(&r, "done").unwrap_or(0)));
    }
    // `awaitsHumanSql(hasStage, "t")`: the CI column is not waiting for a person.
    let awaits = if has_column(svc.db, "tasks", "stage") {
        "(t.status = 'review' AND (t.stage IS NULL OR t.stage <> 'ci'))"
    } else {
        "t.status = 'review'"
    };
    let sql = format!(
        "WITH RECURSIVE d(root, id) AS (SELECT parent_task_id, id FROM tasks \
         WHERE parent_task_id IN (SELECT value FROM json_each(?)) AND archived = 0 \
         UNION SELECT d.root, t.id FROM tasks t JOIN d ON t.parent_task_id = d.id WHERE t.archived = 0) \
         SELECT d.root AS pid, COUNT(*) AS n FROM d JOIN tasks t ON t.id = d.id WHERE {awaits} GROUP BY d.root"
    );
    let mut in_review: HashMap<String, i64> = HashMap::new();
    for r in rows(svc.db, &sql, &[&ids]).unwrap_or_default() {
        in_review.insert(text(&r, "pid").unwrap_or_default(), int(&r, "n").unwrap_or(0));
    }
    let mut user_comments: HashMap<String, i64> = HashMap::new();
    for r in rows(
        svc.db,
        "SELECT task_id AS tid, COUNT(*) AS n FROM task_comments WHERE task_id IN (SELECT value FROM json_each(?)) \
         AND author = 'user' AND kind = 'comment' GROUP BY task_id",
        &[&ids],
    )? {
        user_comments.insert(text(&r, "tid").unwrap_or_default(), int(&r, "n").unwrap_or(0));
    }
    let mut actors: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    // A range and not a LIKE: the range narrows the (task_id, author) index by both columns.
    let actor_sql = "WITH guest AS MATERIALIZED (SELECT rowid AS rid FROM task_comments \
         WHERE task_id IN (SELECT value FROM json_each(?)) AND author >= 'guest:' AND author < 'guest;') \
         SELECT g.tid AS tid, d.name AS device_name, p.display_name AS person_name FROM (\
         SELECT c.task_id AS tid, c.author AS author, row_number() OVER (PARTITION BY c.task_id ORDER BY c.created_at DESC, c.rowid ASC) AS rn \
         FROM task_comments c WHERE c.rowid IN (SELECT rid FROM guest)) g \
         JOIN devices d ON d.id = substr(g.author, 7) LEFT JOIN people p ON p.id = d.person_id WHERE g.rn = 1";
    for r in rows(svc.db, actor_sql, &[&ids]).unwrap_or_default() {
        actors.insert(text(&r, "tid").unwrap_or_default(), (text(&r, "person_name"), text(&r, "device_name")));
    }
    for t in &mut tasks {
        if let Some((total, done)) = by_parent.get(&t.id) {
            t.subtask_count = *total;
            t.subtask_done_count = *done;
        }
        t.subtask_review_count = in_review.get(&t.id).copied().filter(|n| *n != 0);
        t.user_comment_count = user_comments.get(&t.id).copied().unwrap_or(0);
        let (person, device) = actors.get(&t.id).cloned().unwrap_or_default();
        t.last_actor_person_name = Some(person);
        t.last_actor_device_name = Some(device);
    }
    Ok(tasks)
}

/// Why each of a batch of cards is waiting, and the column of their parents:
/// `buildBatch` + `queueReasonOf`, as the self-check round asks them.
#[derive(Debug, Default)]
pub struct QueueReasons {
    /// `(card, reason)`, only for the cards that have one.
    pub reasons: Vec<(String, Value)>,
    pub parent_status: HashMap<String, String>,
}

impl TaskService<'_> {
    /// Reads only. `now` is the instant the reasons are judged at.
    pub fn queue_reasons(&self, ids: &[String], now: &str) -> Result<QueueReasons> {
        let found = rows(self.db, "SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?))", &[&id_param(ids)])?;
        let mut batch = build_batch(self, &found)?;
        batch.now = now.to_string();
        let reasons = found.iter().filter_map(|r| Some((text(r, "id")?, queue_reason_of(self, r, &batch)?))).collect();
        Ok(QueueReasons { reasons, parent_status: batch.parent_status })
    }
}
