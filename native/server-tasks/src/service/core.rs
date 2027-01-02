//! What the board service shares (`server/services/tasks/shared-core.ts`,
//! `shared-children.ts`, `shared-constants.ts`): row reading with JavaScript's
//! meaning of a missing value, and the helpers the reads and the writes use.

// The write side of the crate uses what the reads do not.
#![allow(dead_code)]

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::Arc;

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::{params_from_iter, Connection, ToSql};
use topics_server_shared::services::agent_census::topic_session_key;

use crate::api::{AddCommentArgs, Result, TaskError, TaskService};
use crate::pure::agent_card_contract::{agent_card_gaps, INCOMPLETE_CARD_NOTICE_PREFIX};
use crate::pure::board::{self, ACTIVE_DISPATCH_STATES, ARCHIVE_PARKED_LABEL, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL};
use crate::pure::js_text;
use crate::service::deps;

pub(crate) const UNASSIGNED_PROJECT_ID: &str = "_none";
pub(crate) const AUTO_PROJECT_ID: &str = "_auto";
pub(crate) const GLOBAL_SETTINGS_KEY: &str = "*";
pub(crate) const VALID_EFFORT: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "auto"];
pub(crate) const MACHINE_RETRY_CAP: i64 = 3;
pub(crate) const VISIBLE_PREVIEW_BOUNCE_CAP: i64 = 2;
pub(crate) const MACHINE_RETRY_BASE_MS: i64 = 30 * 60_000;
pub(crate) const SAME_TIP_BOUNCE_CAP: i64 = 2;
pub(crate) const INTERRUPT_CLAIM_MS: i64 = 3 * 60_000;
pub(crate) const REOPEN_COMMENT_SLACK_MS: i64 = 5_000;
/// Columns a delivery snapshot holds.
pub(crate) const DELIVERY_SNAPSHOT_COLUMNS: [&str; 9] = [
    "delivery_branch",
    "delivery_commit",
    "delivery_files_changed",
    "delivery_insertions",
    "delivery_deletions",
    "delivery_uncommitted_files",
    "checks_state",
    "checks_json",
    "checks_commit",
];

/// The SET of a card that goes back to the queue: the delivery it carries becomes the prior one,
/// so nobody takes it for the work of the next round. The CASEs read the old row: SQLite
/// evaluates SET before writing.
pub(crate) fn delivery_to_prior() -> String {
    let snapshot = DELIVERY_SNAPSHOT_COLUMNS.map(|c| format!("{c} = NULL")).join(", ");
    format!(
        "prior_branch = CASE WHEN delivery_branch IS NULL THEN prior_branch \
         WHEN landing_state IN ('landed', 'superseded') THEN NULL ELSE delivery_branch END, \
         prior_commit = COALESCE(delivery_commit, prior_commit), \
         past_delivery_branches = CASE WHEN delivery_branch IS NULL THEN past_delivery_branches \
         ELSE TRIM(COALESCE(past_delivery_branches, '') || ' ' || delivery_branch) END, \
         prior_uncommitted_files = CASE WHEN delivery_uncommitted_files IS NULL THEN prior_uncommitted_files \
         ELSE NULLIF(delivery_uncommitted_files, 0) END, \
         {snapshot}, landing_state = NULL, landing_checked_at = NULL, landing_witnessed = 0"
    )
}
/// `RUNS_HERE_SQL` of `agent-census.ts`: `tasks` is the outer table.
pub(crate) const RUNS_HERE_SQL: &str = "NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = tasks.machine_id AND m.base_url IS NOT NULL)";

/// The dispatch chips of an agent here or coming, as a SQL list.
pub(crate) fn child_agent_coming() -> String {
    ACTIVE_DISPATCH_STATES.map(|s| format!("'{s}'")).join(", ")
}

/// FNV-1a. A board looks a column up by name tens of thousands of times, and the
/// names are the schema's own: nothing here needs the hash that resists an attacker.
#[derive(Clone)]
struct ColumnHash(u64);

impl Default for ColumnHash {
    fn default() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }
}

impl Hasher for ColumnHash {
    fn write(&mut self, bytes: &[u8]) {
        for byte in bytes {
            self.0 = (self.0 ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3);
        }
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

type Columns = HashMap<String, usize, BuildHasherDefault<ColumnHash>>;

/// One row as `SELECT *` gives it to Bun. The column names are stored once for
/// the whole answer: a board is thousands of rows of more than a hundred columns.
/// Two in three of those are NULL, and a `Value` is seventy bytes even then: a row
/// holds only the others.
#[derive(Debug, Clone, Default)]
pub(crate) struct Row {
    columns: Arc<Columns>,
    /// Per column, where its value is in `values`; [`NULL_AT`] for a NULL.
    at: Box<[u16]>,
    values: Box<[Value]>,
}

const NULL_AT: u16 = u16::MAX;
static NULL: Value = Value::Null;

impl Row {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// `None` for a column the query did not ask for.
    pub(crate) fn get(&self, key: &str) -> Option<&Value> {
        self.value(*self.columns.get(key)?)
    }

    fn value(&self, column: usize) -> Option<&Value> {
        match *self.at.get(column)? {
            NULL_AT => Some(&NULL),
            at => self.values.get(usize::from(at)),
        }
    }

    /// The row as an object, in the order of its columns, for a port that takes one.
    pub(crate) fn to_value(&self) -> Value {
        let mut columns: Vec<(&String, &usize)> = self.columns.iter().collect();
        columns.sort_unstable_by_key(|(_, at)| **at);
        Value::Object(columns.into_iter().map(|(name, at)| (name.clone(), self.value(*at).cloned().unwrap_or_default())).collect::<Map<_, _>>())
    }
}

#[cfg(test)]
thread_local! {
    /// How many queries this thread asked of the board.
    pub(crate) static ASKED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) fn rows(db: &Connection, sql: &str, params: &[&dyn ToSql]) -> topics_server_core::rusqlite::Result<Vec<Row>> {
    #[cfg(test)]
    ASKED.set(ASKED.get() + 1);
    // Kept by the connection: preparing the board's queries anew, a hundred columns
    // each, cost more than running them.
    let mut statement = db.prepare_cached(sql)?;
    let mut answered = statement.query(params_from_iter(params.iter()))?;
    let (mut columns, mut width) = (Arc::<Columns>::default(), 0);
    let mut out = Vec::new();
    while let Some(row) = answered.next()? {
        if out.is_empty() {
            // Read after the first step: a kept statement learns there of a changed table.
            // Of two columns with one name the last wins, as in Bun.
            let names = row.as_ref();
            columns = Arc::new(names.column_names().enumerate().map(|(i, name)| (name.to_string(), i)).collect());
            width = names.column_count();
        }
        let mut at = vec![NULL_AT; width].into_boxed_slice();
        let mut values = Vec::new();
        for (i, slot) in at.iter_mut().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null | ValueRef::Blob(_) => continue,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Real(n) => Value::from(n),
                ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
            };
            // SQLite answers with 32,767 columns at most.
            *slot = values.len() as u16;
            values.push(value);
        }
        out.push(Row { columns: columns.clone(), at, values: values.into_boxed_slice() });
    }
    Ok(out)
}

pub(crate) fn one(db: &Connection, sql: &str, params: &[&dyn ToSql]) -> topics_server_core::rusqlite::Result<Option<Row>> {
    Ok(rows(db, sql, params)?.into_iter().next())
}

pub(crate) fn run(db: &Connection, sql: &str, params: &[&dyn ToSql]) -> topics_server_core::rusqlite::Result<usize> {
    db.execute(sql, params_from_iter(params.iter()))
}

/// A column as text; `None` when NULL or absent.
pub(crate) fn text(row: &Row, key: &str) -> Option<String> {
    match row.get(key)? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(js::number(n.as_f64().unwrap_or(0.0))),
        _ => None,
    }
}

/// A column as text when JavaScript would call it truthy.
pub(crate) fn truthy_text(row: &Row, key: &str) -> Option<String> {
    truthy(row, key).then(|| text(row, key)).flatten()
}

/// `!!row[key]`.
pub(crate) fn truthy(row: &Row, key: &str) -> bool {
    match row.get(key) {
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::Bool(b)) => *b,
        _ => false,
    }
}

pub(crate) fn real(row: &Row, key: &str) -> Option<f64> {
    row.get(key)?.as_f64()
}

pub(crate) fn int(row: &Row, key: &str) -> Option<i64> {
    let value = row.get(key)?;
    value.as_i64().or_else(|| value.as_f64().map(|n| n as i64))
}

/// `row[key] ?? null`, as JSON.
pub(crate) fn raw(row: &Row, key: &str) -> Value {
    row.get(key).cloned().unwrap_or(Value::Null)
}

/// The JSON list of the distinct ids, for `json_each(?)`.
pub(crate) fn id_param<S: AsRef<str>>(ids: impl IntoIterator<Item = S>) -> String {
    let mut seen = std::collections::HashSet::new();
    let unique: Vec<Value> = ids
        .into_iter()
        .filter(|id| seen.insert(id.as_ref().to_string()))
        .map(|id| Value::from(id.as_ref()))
        .collect();
    js::stringify(&Value::Array(unique))
}

pub(crate) fn has_column(db: &Connection, table: &str, column: &str) -> bool {
    columns(db, table).iter().any(|c| c == column)
}

/// Empty when there is no such table.
pub(crate) fn columns(db: &Connection, table: &str) -> Vec<String> {
    // Not `PRAGMA table_info`: the authorizer of `Db::write` refuses a pragma that takes an argument.
    db.prepare(&format!("SELECT * FROM {table} LIMIT 0")).map(|s| s.column_names().map(str::to_string).collect()).unwrap_or_default()
}

/// `new Date(at).getTime()` of an ISO instant.
pub(crate) fn ms_of(at: &str) -> Option<i64> {
    js_text::date_parse(at)
}

pub(crate) fn not_found(task_id: &str) -> TaskError {
    TaskError::new("not_found", format!("task {task_id} not found"))
}

pub(crate) fn invalid(message: impl Into<String>) -> TaskError {
    TaskError::new("invalid_input", message)
}

/// `getTaskRow`.
pub(crate) fn get_task_row(svc: &TaskService, task_id: &str) -> Result<Option<Row>> {
    Ok(one(svc.db, "SELECT * FROM tasks WHERE id = ?", &[&task_id])?)
}

/// What the review slice's ports ask of the board on its own connection.
impl TaskService<'_> {
    /// `lastWordOfThread`, the summary of a delivery sheet.
    pub fn thread_last_word(&self, task_id: &str) -> Option<String> {
        last_word_of_thread(self, task_id)
    }

    /// `reviewNote`: one system note per text, best effort.
    pub fn note_for_review(&self, task_id: &str, content: &str) {
        review_note(self, task_id, content);
    }
}

/// `lastWordOfThread`: the last thing said on the thread, not the bookkeeping.
pub(crate) fn last_word_of_thread(svc: &TaskService, task_id: &str) -> Option<String> {
    let row = one(
        svc.db,
        "SELECT content FROM task_comments WHERE task_id = ? AND COALESCE(kind, 'comment') NOT IN ('status', 'service') \
         ORDER BY created_at DESC, rowid DESC LIMIT 1",
        &[&task_id],
    )
    .ok()??;
    let said = text(&row, "content").unwrap_or_default();
    let said = js_text::trim(&said);
    (!said.is_empty()).then(|| said.to_string())
}

/// `reviewNote`: one system note per text, best effort.
pub(crate) fn review_note(svc: &TaskService, task_id: &str, content: &str) {
    let write = || -> topics_server_core::rusqlite::Result<()> {
        let dupe = one(svc.db, "SELECT id FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content = ? LIMIT 1", &[&task_id, &content])?;
        if dupe.is_some() {
            return Ok(());
        }
        let ts = svc.ports.now();
        run(
            svc.db,
            "INSERT INTO task_comments (id, task_id, author, content, mentions, media, kind, created_at) VALUES (?, ?, ?, ?, NULL, NULL, 'review-note', ?)",
            &[&svc.ports.uuid(), &task_id, &"system", &content, &ts],
        )?;
        run(svc.db, "UPDATE tasks SET updated_at = ? WHERE id = ?", &[&ts, &task_id])?;
        Ok(())
    };
    let _ = write();
}

/// `readGlobalDispatch`: the machine's auto-dispatch switch.
pub(crate) fn read_global_dispatch(db: &Connection) -> bool {
    one(db, "SELECT auto_dispatch FROM app_settings LIMIT 1", &[]).ok().flatten().is_some_and(|r| truthy(&r, "auto_dispatch"))
}

/// `heavyInFlight`: a heavy card holds the machine's one heavy lane. Not while its turn
/// is stopped on a question: a person's answer has no deadline, and one question held
/// 26 cards (01/01/2027).
pub(crate) fn heavy_in_flight(svc: &TaskService) -> Result<bool> {
    let sql = format!(
        "SELECT assigned_topic_id AS topic FROM tasks WHERE status = 'in_progress' AND dispatch_state IN ('starting','working') \
         AND archived = 0 AND dispatch_weight = 'heavy' AND {RUNS_HERE_SQL} \
         AND NOT (checks_state = 'running' AND json_valid(checks_json) AND json_extract(checks_json, '$.ci') IS NOT NULL)"
    );
    let asks = |r: &Row| text(r, "topic").is_some_and(|topic| svc.ports.has_pending_ask(&topic_session_key(&topic)));
    Ok(rows(svc.db, &sql, &[])?.iter().any(|r| !asks(r)))
}

/// `releaseContainerFromCardContract`: a parent that only groups cards owes no
/// acceptance bar.
pub(crate) fn release_container_from_card_contract(svc: &TaskService, parent_id: &str) -> Result<()> {
    let released = run(
        svc.db,
        "UPDATE tasks SET created_missing = NULL WHERE id = ? AND created_missing IS NOT NULL \
         AND status = 'backlog' AND dispatch_attempts = 0 AND in_progress_at IS NULL AND delivered_by IS NULL AND dispatch_state IS NULL",
        &[&parent_id],
    )?;
    if released == 0 {
        return Ok(());
    }
    run(svc.db, "DELETE FROM task_comments WHERE task_id = ? AND author = 'system' AND content LIKE ?", &[&parent_id, &format!("{INCOMPLETE_CARD_NOTICE_PREFIX}%")])?;
    Ok(())
}

/// `liveCardGaps`: what a card born incomplete still misses.
pub(crate) fn live_card_gaps(row: &Row) -> Option<Vec<String>> {
    if row.get("created_missing").is_none_or(Value::is_null) {
        return None;
    }
    let description = text(row, "description").or_else(|| text(row, "description_preview"));
    let project = text(row, "project_id");
    let has_directory = !matches!(project.as_deref(), Some(AUTO_PROJECT_ID) | Some(UNASSIGNED_PROJECT_ID));
    let gaps = agent_card_gaps(description.as_deref(), text(row, "bar").as_deref(), text(row, "created_source").as_deref(), has_directory);
    (!gaps.is_empty()).then(|| gaps.into_iter().map(String::from).collect())
}

/// `resolveGuestActor`: `(person name, device name)` of a `guest:<device>` author.
pub(crate) fn resolve_guest_actor(db: &Connection, author: &str) -> Option<(Option<String>, Option<String>)> {
    let device = js_text::trim(author.strip_prefix("guest:")?);
    if device.is_empty() {
        return None;
    }
    let row = one(
        db,
        "SELECT d.name AS device_name, p.display_name AS person_name FROM devices d LEFT JOIN people p ON p.id = d.person_id WHERE d.id = ?",
        &[&device],
    )
    .ok()??;
    Some((text(&row, "person_name"), text(&row, "device_name")))
}

/// `logStatus`: the history line of a status change, best effort.
pub(crate) fn log_status(svc: &TaskService, task_id: &str, from: &str, to: &str, by: &str, reason: Option<&str>, origin: Option<&str>) {
    let recorded = origin.or_else(|| matches!(by, "system" | "dispatcher" | "verifier").then_some("system"));
    let author = if by.is_empty() { "system" } else { by };
    let content = board::format_status_event(from, to, reason);
    let id = svc.ports.uuid();
    let ts = svc.ports.now();
    let _ = if has_column(svc.db, "task_comments", "origin") {
        run(
            svc.db,
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at, origin) VALUES (?, ?, ?, ?, 'status', ?, ?)",
            &[&id, &task_id, &author, &content, &ts, &recorded],
        )
    } else {
        run(
            svc.db,
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'status', ?)",
            &[&id, &task_id, &author, &content, &ts],
        )
    };
}

/// `assertBlockerValid`: the blocker exists and the chain stays acyclic.
pub(crate) fn assert_blocker_valid(svc: &TaskService, task_id: &str, blocker_id: &str) -> Result<()> {
    if get_task_row(svc, blocker_id)?.is_none_or(|b| truthy(&b, "archived")) {
        return Err(TaskError::new("not_found", format!("blocker task {blocker_id} not found")));
    }
    if blocker_id == task_id {
        return Err(invalid("a task cannot be blocked by itself"));
    }
    if deps::depends_on(svc, blocker_id, task_id)? {
        return Err(invalid("blocked-by chain would form a cycle"));
    }
    Ok(())
}

/// `assertNoLiveDependents`: archiving must not leave an unfinished card outside
/// the branch waiting on one that goes away.
pub(crate) fn assert_no_live_dependents(svc: &TaskService, task_id: &str, extra_exclude: &[String], detaching_open_children: bool) -> Result<()> {
    let pruned: Vec<Value> = if detaching_open_children {
        rows(svc.db, "SELECT id FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'", &[&task_id])?
            .iter()
            .map(|r| raw(r, "id"))
            .collect()
    } else {
        Vec::new()
    };
    let descendants = rows(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id WHERE t.id NOT IN (SELECT value FROM json_each(?))) \
         SELECT t.id, t.status FROM subtree s JOIN tasks t ON t.id = s.id",
        &[&task_id, &js::stringify(&Value::Array(pruned))],
    )?;
    let open: Vec<String> = descendants.iter().filter(|r| text(r, "status").as_deref() != Some("done")).filter_map(|r| text(r, "id")).collect();
    if open.is_empty() {
        return Ok(());
    }
    let mut exclude: std::collections::HashSet<String> = descendants.iter().filter_map(|r| text(r, "id")).collect();
    exclude.extend(extra_exclude.iter().cloned());
    let marks = vec!["?"; open.len()].join(", ");
    let sql = format!(
        "SELECT t.id, t.text, t.project_id AS projectId, d.blocker_id AS blockerId FROM task_dependencies d \
         JOIN tasks t ON t.id = d.task_id WHERE d.blocker_id IN ({marks}) AND t.archived = 0 AND t.status != 'done' GROUP BY t.id"
    );
    let params: Vec<&dyn ToSql> = open.iter().map(|s| s as &dyn ToSql).collect();
    let dependents = rows(svc.db, &sql, &params)?;
    let inside_archived_branch = |id: &str| -> Result<bool> {
        let mut parent = get_task_row(svc, id)?.and_then(|r| truthy_text(&r, "parent_task_id"));
        let mut hops = 0;
        while let Some(id) = parent {
            if hops >= 100 {
                break;
            }
            let Some(row) = get_task_row(svc, &id)? else { return Ok(false) };
            if truthy(&row, "archived") {
                return Ok(true);
            }
            parent = truthy_text(&row, "parent_task_id");
            hops += 1;
        }
        Ok(false)
    };
    let mut outside = Vec::new();
    for dependent in &dependents {
        let id = text(dependent, "id").unwrap_or_default();
        if !exclude.contains(&id) && !inside_archived_branch(&id)? {
            outside.push(dependent);
        }
    }
    if outside.is_empty() {
        return Ok(());
    }
    let own_board = get_task_row(svc, task_id)?.and_then(|r| text(&r, "project_id"));
    let shown: Vec<String> = outside
        .iter()
        .take(3)
        .map(|r| {
            let id = text(r, "id").unwrap_or_default();
            let words = text(r, "text").unwrap_or_default();
            let title = js_text::head(js_text::trim(&words), 60);
            let title = if title.is_empty() { id.clone() } else { title };
            let via = match text(r, "blockerId") {
                Some(b) if b == task_id => String::new(),
                b => format!(" (via {})", b.unwrap_or_default()),
            };
            let project = text(r, "projectId").unwrap_or_default();
            let elsewhere = match &own_board {
                Some(own) if !own.is_empty() && *own != project => format!(" on board {project}"),
                _ => String::new(),
            };
            format!("\"{title}\" [{id}]{elsewhere}{via}")
        })
        .collect();
    let rest = if outside.len() > 3 { format!(", and {} more", outside.len() - 3) } else { String::new() };
    Err(TaskError::new(
        "blocks_live_dependent",
        format!(
            "archiving {task_id} would leave {} unfinished card(s) waiting on a blocker (blockedByTaskId) that goes away: {}{rest}. Finish or archive those cards first, or point them at another blocker.",
            outside.len(),
            shown.join(", ")
        ),
    ))
}

/// `isParentAlive`.
pub(crate) fn is_parent_alive(parent: &Row) -> bool {
    !truthy(parent, "archived") && text(parent, "status").as_deref() != Some("done")
}

/// `archiveSubtree`: the card and its descendants; a queued chip is cleared.
pub(crate) fn archive_subtree(svc: &TaskService, task_id: &str, ts: &str) -> Result<()> {
    let archived = rows(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) \
         UPDATE tasks SET archived = 1, updated_at = ?, \
         dispatch_state = CASE WHEN dispatch_state = 'queued' THEN NULL ELSE dispatch_state END \
         WHERE id IN (SELECT id FROM subtree) RETURNING id",
        &[&task_id, &ts],
    )?;
    for id in archived.iter().filter_map(|row| text(row, "id")) {
        svc.ports.card_closed(&id);
    }
    Ok(())
}

/// `checkedStage`: the stage to store, or `invalid_input`. `project_id` is the
/// card's board, whose workflow names the columns.
pub(crate) fn checked_stage(svc: &TaskService, project_id: &str, stage: &str, status: Option<&str>) -> Result<Option<String>> {
    svc.ports.check_stage(svc.db, project_id, stage, status).map_err(invalid)
}

/// `reviewAskFallback`: the question a delivery without one still carries.
pub(crate) fn review_ask_fallback(svc: &TaskService, row_description: Option<&str>, hint: Option<&str>, description: Option<&str>) -> Option<String> {
    let owners = svc.ports.owner_names();
    if let Some(line) = svc.ports.waits_line_ask(description.or(row_description), &owners).filter(|l| !l.is_empty()) {
        return Some(line);
    }
    let hint = js_text::trim(hint?);
    (!hint.is_empty()).then(|| js_text::head(hint.split('\n').next().unwrap_or(""), 240))
}

/// `agentAskOnThread`: the question an agent left as the last word.
pub(crate) fn agent_ask_on_thread(svc: &TaskService, task_id: &str) -> Option<String> {
    let detail = crate::service::query::get(svc, task_id, None).ok()?;
    let comments = detail.map(|d| d.comments).unwrap_or_default();
    svc.ports.agent_ask_in_thread(&serde_json::to_value(comments).ok()?)
}

/// `writeSystemDeliveryAsk`: the question of a delivery the system makes.
/// `asks_sight_ok` is `asksSightOk` of the review slice (the write side has it).
pub(crate) fn write_system_delivery_ask(
    svc: &TaskService,
    task_id: &str,
    human_ask: Option<&str>,
    fallback: Option<&str>,
    ask_class: Option<&str>,
    asks_sight_ok: &dyn Fn(&str) -> bool,
) -> Result<()> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(()) };
    if truthy(&row, "parent_task_id") {
        return Ok(());
    }
    let mut ask = human_ask.filter(|a| !a.is_empty()).map(String::from);
    let mut class = ask_class.map(String::from);
    if ask.is_none() {
        ask = review_ask_fallback(svc, text(&row, "description").as_deref(), fallback, None);
        class = ask.as_ref().map(|_| "system".to_string());
    }
    if text(&row, "land_intent").as_deref() == Some("human") && ask.as_deref().is_some_and(asks_sight_ok) {
        ask = None;
    }
    if row.get("stage").is_none_or(Value::is_null) && row.get("human_ask").is_none_or(Value::is_null) && ask.is_none() {
        return Ok(());
    }
    let class = ask.as_ref().and(class);
    run(svc.db, "UPDATE tasks SET stage = NULL, human_ask = ?, human_ask_class = ?, human_ask_by = NULL WHERE id = ?", &[&ask, &class, &task_id])?;
    Ok(())
}

/// `settleReviewApproval` (landing slice), best effort.
pub(crate) fn settle_review_approval(svc: &TaskService, task_id: &str, outcome: &str, by: &str, ts: &str, comment: Option<&str>) {
    svc.ports.settle_review_approval(svc.db, task_id, outcome, by, ts, comment);
}

/// `markReopened` (landing slice), best effort. `actor` is `human`, `agent` or `system`.
pub(crate) fn mark_reopened(svc: &TaskService, task_id: &str, from: &str, to: &str, actor: &str, by: &str) {
    svc.ports.mark_reopened(svc.db, task_id, from, to, actor, by, &svc.ports.now());
}

/// `countOpenChildren`.
pub(crate) fn count_open_children(svc: &TaskService, task_id: &str) -> Result<i64> {
    let row = one(svc.db, "SELECT COUNT(*) AS c FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'", &[&task_id])?;
    Ok(row.and_then(|r| int(&r, "c")).unwrap_or(0))
}

/// `hasActiveChildren`.
pub(crate) fn has_active_children(svc: &TaskService, task_id: &str) -> Result<bool> {
    Ok(count_open_children(svc, task_id)? > 0)
}

/// `hasChildrenInFlight`: an open child that someone is working or about to.
pub(crate) fn has_children_in_flight(svc: &TaskService, task_id: &str) -> Result<bool> {
    let sql = format!(
        "SELECT COUNT(*) AS c FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done' \
         AND (status IN ('in_progress','review') OR COALESCE(dispatch_state, '') IN ({}))",
        child_agent_coming()
    );
    Ok(one(svc.db, &sql, &[&task_id])?.and_then(|r| int(&r, "c")).unwrap_or(0) > 0)
}

pub(crate) struct ParkedChild {
    pub id: String,
    pub text: String,
    pub status: String,
    /// The child has work of its own, beyond being a line of the parent's plan.
    pub own_work: bool,
}

/// `parkedChildren`: the open steps no dispatcher takes by itself.
pub(crate) fn parked_children(svc: &TaskService, task_id: &str) -> Result<Vec<ParkedChild>> {
    parked_children_in(svc.db, task_id)
}

/// `parkedChildren` read from the connection: the board action checks them before the service writes.
pub(crate) fn parked_children_in(db: &Connection, task_id: &str) -> Result<Vec<ParkedChild>> {
    let sql = format!(
        "SELECT t.id, t.text, t.status, (CASE WHEN t.assigned_topic_id IS NOT NULL OR t.dispatch_attempts > 0 OR t.agent_ms > 0 \
         OR COALESCE(t.delivery_commit, '') <> '' \
         OR EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND c.author <> 'system') \
         THEN 1 ELSE 0 END) AS own_work FROM tasks t WHERE t.parent_task_id = ? AND t.archived = 0 \
         AND t.status IN ('backlog','todo') AND COALESCE(t.dispatch_state, '') NOT IN ({}) ORDER BY t.created_at",
        child_agent_coming()
    );
    Ok(rows(db, &sql, &[&task_id])?
        .iter()
        .map(|r| ParkedChild {
            id: text(r, "id").unwrap_or_default(),
            text: text(r, "text").unwrap_or_default(),
            status: text(r, "status").unwrap_or_default(),
            own_work: truthy(r, "own_work"),
        })
        .collect())
}

/// `parkedQuestionStillStanding`: the question was asked after the last step parked.
pub(crate) fn parked_question_still_standing(svc: &TaskService, parent_id: &str) -> Result<bool> {
    let asked = one(
        svc.db,
        "SELECT 1 AS a FROM task_comments WHERE task_id = ? AND author = 'system' AND content LIKE ? \
         AND created_at >= COALESCE((SELECT MAX(updated_at) FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status = 'backlog'), '') LIMIT 1",
        &[&parent_id, &format!("%{REQUEUE_PARKED_LABEL}%"), &parent_id],
    )?;
    Ok(asked.is_some())
}

/// `childLeftFlight`: after a child stops being in flight, the parent may be
/// left waiting on parked steps. `ask_parked_children` is the service method of
/// that name (`parent id, by`). A failure never fails the caller.
pub(crate) fn child_left_flight(svc: &TaskService, parent_id: &str, by: &str, ask_parked_children: &dyn Fn(&str, &str) -> Result<()>) {
    let _ = child_left(svc, parent_id, by, ask_parked_children);
}

fn child_left(svc: &TaskService, parent_id: &str, by: &str, ask_parked_children: &dyn Fn(&str, &str) -> Result<()>) -> Result<()> {
    let Some(parent) = get_task_row(svc, parent_id)? else { return Ok(()) };
    let status = text(&parent, "status").unwrap_or_default();
    if int(&parent, "archived") == Some(1) || status == "done" || has_children_in_flight(svc, parent_id)? {
        return Ok(());
    }
    let ts = svc.ports.now();
    let chip = text(&parent, "dispatch_state");
    let stale_wait_chip = chip.as_deref() == Some("waiting") && !truthy(&parent, "wait_reason");
    let clear_wait_chip = || -> Result<()> {
        run(
            svc.db,
            "UPDATE tasks SET dispatch_state = NULL, dispatch_error = NULL, dispatch_deferred_until = NULL, updated_at = ? WHERE id = ?",
            &[&ts, &parent_id],
        )?;
        Ok(())
    };
    if !has_active_children(svc, parent_id)? {
        if stale_wait_chip {
            clear_wait_chip()?;
        }
        return Ok(());
    }
    if status != "review" {
        return ask_parked_children(parent_id, by);
    }
    if chip.as_deref() == Some("needs_input") || parked_question_still_standing(svc, parent_id)? {
        return Ok(());
    }
    let parked = parked_children(svc, parent_id)?;
    if parked.is_empty() {
        return Ok(());
    }
    let list: Vec<String> = parked
        .iter()
        .map(|c| if js_text::len(&c.text) > 60 { format!("«{}…»", js_text::head(&c.text, 59)) } else { format!("«{}»", c.text) })
        .collect();
    let with_work = parked.iter().filter(|c| c.own_work).count();
    let tail = if with_work > 0 {
        format!("{with_work} hanno lavoro proprio: promuoverli a task li rende servibili dalla coda. ")
    } else {
        "Nessuno ha lavoro proprio: sono la decomposizione del titolo. ".to_string()
    };
    let content = format!(
        "Chiuso l'ultimo sottotask in lavorazione, e restano {} passi parcheggiati in backlog ({}): \
         nessun dispatcher li prende da solo, e con un sottotask aperto questa card non si può approvare. {tail}\
         Li promuovo a task, li rimetto in coda, o archivio ciò che non serve più?",
        parked.len(),
        list.join(", ")
    );
    let options = if with_work > 0 {
        [PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL, ARCHIVE_PARKED_LABEL]
    } else {
        [ARCHIVE_PARKED_LABEL, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL]
    };
    crate::service::comments::add_comment(
        svc,
        &AddCommentArgs {
            task_id: parent_id.into(),
            author: "system".into(),
            content,
            question_options: Some(options.map(String::from).to_vec()),
            ..Default::default()
        },
    )?;
    if stale_wait_chip {
        clear_wait_chip()?;
    }
    Ok(())
}

/// `resolveUntilCard` (`wait-blocker.ts`): the one card a wait names.
pub(crate) fn resolve_until_card(svc: &TaskService, waiter_id: &str, reference: &str) -> Result<String> {
    let waiter = one(svc.db, "SELECT project_id FROM tasks WHERE id = ?", &[&waiter_id])?.ok_or_else(|| not_found(waiter_id))?;
    let id = js_text::trim(reference).to_lowercase();
    let hits = if js_text::len(&id) < 36 {
        rows(svc.db, "SELECT * FROM tasks WHERE id LIKE ? || '%' AND id != ? LIMIT 2", &[&id, &waiter_id])?
    } else {
        rows(svc.db, "SELECT * FROM tasks WHERE id = ? AND id != ?", &[&id, &waiter_id])?
    };
    let hit = match hits.as_slice() {
        [hit] if js_text::len(&id) >= 8 => hit,
        _ => return Err(invalid(format!("until_task_id '{reference}' does not name exactly one other card"))),
    };
    if raw(hit, "project_id") != raw(&waiter, "project_id") {
        return Err(invalid(format!("until_task_id '{reference}' is a card of another project")));
    }
    if int(hit, "archived") == Some(1) || text(hit, "status").as_deref() == Some("done") {
        return Err(invalid(format!("card {reference} is already closed: there is nothing to wait for, carry on")));
    }
    if deps::depends_on(svc, &text(hit, "id").unwrap_or_default(), waiter_id)? {
        return Err(invalid(format!("card {reference} is blocked by this one: waiting for it would be a loop")));
    }
    Ok(text(hit, "id").unwrap_or_default())
}

/// `applyUntilCardBlocker`.
pub(crate) fn apply_until_card_blocker(svc: &TaskService, waiter_id: &str, blocker_id: &str) -> Result<()> {
    let Some(row) = one(svc.db, "SELECT blocked_by_task_id FROM tasks WHERE id = ?", &[&waiter_id])? else { return Ok(()) };
    if truthy_text(&row, "blocked_by_task_id").is_some_and(|b| b != blocker_id) {
        run(svc.db, "INSERT OR IGNORE INTO task_blockers (task_id, blocker_id) VALUES (?, ?)", &[&waiter_id, &blocker_id])?;
        run(svc.db, "UPDATE tasks SET wait_source = ? WHERE id = ?", &[&"card", &waiter_id])?;
        return Ok(());
    }
    run(svc.db, "UPDATE tasks SET blocked_by_task_id = ?, wait_source = ? WHERE id = ?", &[&blocker_id, &"card", &waiter_id])?;
    Ok(())
}

/// `releaseWaitsOnBlocker`.
pub(crate) fn release_waits_on_blocker(svc: &TaskService, blocker_id: &str, ts: &str) -> Result<()> {
    run(
        svc.db,
        concat!(
            "UPDATE tasks SET wait_reason = NULL, wait_since = NULL, wait_streak = 0, dispatch_deferred_until = NULL, \
             wait_source = NULL, dispatch_state = 'queued', dispatch_error = NULL, updated_at = ? \
             WHERE id IN (SELECT task_id FROM task_dependencies WHERE blocker_id = ?) AND status = 'todo' AND archived = 0 AND wait_source = ? \
             AND wait_reason IS NOT NULL AND wait_reason NOT LIKE 'mail-wait:%' AND ",
            deps::unblocked_sql!("tasks")
        ),
        &[&ts, &blocker_id, &"card"],
    )?;
    Ok(())
}

pub(crate) fn set_preview_image(svc: &TaskService, task_id: &str, path: &str, at: &str, promoted: bool) -> Result<()> {
    let retired = if promoted { "preview_retired_at = NULL, preview_retired_reason = NULL, " } else { "" };
    run(svc.db, &format!("UPDATE tasks SET preview_image = ?, {retired}updated_at = ? WHERE id = ?"), &[&path, &at, &task_id])?;
    Ok(())
}

/// `readBoardSettingsRow`.
pub(crate) fn board_settings_row(db: &Connection, board_id: &str) -> topics_server_core::rusqlite::Result<Option<Row>> {
    one(db, "SELECT * FROM board_settings WHERE project_id = ?", &[&board_id])
}

