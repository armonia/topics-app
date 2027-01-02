//! What the dispatcher does to a card: overflow, claim, release and the waits
//! an agent declares.

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::types::Value as Sql;

use super::{reread, required, sql_text, waits};
use crate::api::*;
use crate::ports::Ports;
use crate::pure::board_parking::{parse_wait_until, wait_reason_key, WAIT_SERIES_MAX_MS, WAIT_STREAK_CAP, WAIT_UNTIL_MAX_MINUTES};
use crate::pure::js_text;
use crate::service::core::*;
use crate::service::{comments, mapping};

/// `AGENT_WAIT_WINDOW_MINUTES` of `shared/agent-wait-cap.ts`.
const AGENT_WAIT_WINDOW_MINUTES: [i64; 4] = [15, 60, 360, 1440];
const AGENT_WAIT_STREAK_CAP: i64 = AGENT_WAIT_WINDOW_MINUTES.len() as i64 + 1;

fn flag(args: &Value, key: &str) -> bool {
    args[key].as_bool().unwrap_or(false)
}

fn said<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args[key].as_str()
}

fn note(svc: &TaskService, task_id: &str, author: &str, content: String, agent_note: bool) {
    let args = AddCommentArgs { task_id: task_id.into(), author: author.into(), content, agent_note: agent_note.then_some(true), ..Default::default() };
    // Best effort: the dedupe window may swallow it.
    let _ = comments::add_comment(svc, &args);
}

pub(crate) fn overflow_to_machine(svc: &TaskService, args: &Value) -> Result<Option<Task>> {
    let task_id = said(args, "taskId").unwrap_or("");
    let machine = said(args, "machineId").map(String::from);
    let local = said(args, "localMachineId").unwrap_or("").to_string();
    let ts = svc.ports.now();
    let guards = "AND archived = 0 AND (stay_local = 0 OR (stay_local_until IS NOT NULL AND stay_local_until <= ?)) \
         AND (machine_id IS NULL OR machine_id = ?) AND delegated_start_capability_id IS NULL \
         AND (claude_task_id IS NULL OR claude_task_id NOT LIKE 'node-run:%') \
         AND COALESCE(delivery_uncommitted_files, 0) = 0 AND COALESCE(prior_uncommitted_files, 0) = 0 "
        .to_string()
        + topics_server_core::step_owners::agent_bar_sql(svc.db)?;
    let resume = args.get("resume").filter(|r| r.is_object());
    let changed = match resume {
        // A resume leaves in one write: topic link, queue and machine change together.
        Some(resume) => run(
            svc.db,
            &format!(
                "UPDATE tasks SET machine_id = ?, overflowed_at = ?, updated_at = ?, status = 'todo', assigned_topic_id = NULL, \
                 assigned_agent_id = NULL, dispatch_state = 'queued', dispatch_error = NULL, prior_branch = ?, delivery_branch = NULL \
                 WHERE id = ? AND status = 'in_progress' AND assigned_topic_id IS NOT NULL {guards}"
            ),
            &[&machine, &ts, &ts, &resume["priorBranch"].as_str(), &task_id, &ts, &local],
        )?,
        None => run(
            svc.db,
            &format!(
                "UPDATE tasks SET machine_id = ?, overflowed_at = ?, updated_at = ? \
                 WHERE id = ? AND status = 'todo' AND assigned_topic_id IS NULL {guards}"
            ),
            &[&machine, &ts, &ts, &task_id, &ts, &local],
        )?,
    };
    if changed == 0 {
        return Ok(None);
    }
    if resume.is_some() {
        log_status(svc, task_id, "in_progress", "todo", "dispatcher", None, None);
        mark_reopened(svc, task_id, "in_progress", "todo", "system", "dispatcher");
    }
    match get_task_row(svc, task_id)? {
        Some(row) => Ok(Some(mapping::row_to_task(svc, &row)?)),
        None => Ok(None),
    }
}

pub(crate) fn claim(svc: &TaskService, args: &Value) -> Result<Option<Task>> {
    let task_id = said(args, "taskId").unwrap_or("");
    let cap = args["cap"].as_f64();
    let max_attempts = args["maxAttempts"].as_f64();
    let remote = flag(args, "remote");
    let exempt = flag(args, "noCheckExemption");
    let row = required(svc, task_id)?;
    // A heavy turn holds the machine alone; both rules are judged before the slot count.
    let child = svc.ports.is_node_child_run(
        truthy_text(&row, "claude_task_id").as_deref(),
        truthy_text(&row, "base_branch").as_deref(),
        text(&row, "dispatch_weight").as_deref(),
    );
    if !remote && heavy_in_flight(svc)? && !exempt && !child {
        return Ok(None);
    }
    let heavy = text(&row, "dispatch_weight").as_deref() == Some("heavy");
    if exempt && heavy {
        return Ok(None);
    }
    if !remote && !child && heavy && args["machineIdle"] == Value::Bool(false) {
        return Ok(None);
    }
    if !remote {
        let project = text(&row, "project_id");
        let scope = if said(args, "scope") == Some("global") { None } else { project.as_deref() };
        if cap.is_some_and(|cap| svc.ports.live_agent_count(svc.db, scope) as f64 >= cap) {
            return Ok(None);
        }
    }
    let ts = svc.ports.now();
    let sql = format!(
        "UPDATE tasks SET assigned_agent_id = ?, status = 'in_progress', in_progress_at = ?, dispatch_state = 'starting', \
         dispatch_attempts = dispatch_attempts + 1, dispatch_error = NULL, dispatch_deferred_until = NULL, updated_at = ? \
         WHERE id = ? AND status = 'todo' AND assigned_topic_id IS NULL AND dispatch_attempts < ? \
         AND (dispatch_deferred_until IS NULL OR dispatch_deferred_until <= ?) AND scheduled_by IS NULL {} {} \
         AND {}",
        svc.ports.mail_wait_hold_sql(svc.db),
        topics_server_core::step_owners::agent_bar_sql(svc.db)?,
        crate::service::deps::unblocked_sql!("tasks")
    );
    let agent = said(args, "agentId");
    if run(svc.db, &sql, &[&agent, &ts, &ts, &task_id, &max_attempts, &ts])? != 1 {
        return Ok(None);
    }
    log_status(svc, task_id, "todo", "in_progress", "dispatcher", None, None);
    Ok(Some(reread(svc, task_id)?))
}

pub(crate) fn bump_dispatch_attempt(svc: &TaskService, task_id: &str, max_attempts: i64) -> Result<Option<Task>> {
    let changed = run(
        svc.db,
        "UPDATE tasks SET dispatch_attempts = dispatch_attempts + 1, updated_at = ? \
         WHERE id = ? AND status = 'in_progress' AND assigned_topic_id IS NOT NULL AND dispatch_attempts < ?",
        &[&svc.ports.now(), &task_id, &max_attempts],
    )?;
    if changed != 1 {
        return Ok(None);
    }
    Ok(Some(reread(svc, task_id)?))
}

pub(crate) fn release(svc: &TaskService, args: &Value) -> Result<Task> {
    let task_id = said(args, "taskId").unwrap_or("");
    let requeue = flag(args, "requeue");
    let by = said(args, "by");
    let reason = said(args, "reason");
    let row = required(svc, task_id)?;
    let current = text(&row, "status").unwrap_or_default();
    let thread_note = || {
        if let Some(reason) = reason.filter(|r| !js_text::trim(r).is_empty()) {
            note(svc, task_id, by.unwrap_or("system"), reason.to_string(), false);
        }
    };
    // A done card stays done: only its topic link is cleared.
    if current == "done" {
        thread_note();
        run(
            svc.db,
            "UPDATE tasks SET assigned_topic_id = NULL, assigned_agent_id = NULL, dispatch_state = NULL, dispatch_error = NULL, updated_at = ? WHERE id = ?",
            &[&svc.ports.now(), &task_id],
        )?;
        return reread(svc, task_id);
    }
    // The note first, so the trail survives clearing the link.
    thread_note();
    let ts = svc.ports.now();
    // A card in review waits for a person: a park keeps it there.
    let keeps_status = !requeue && (args["keepStatus"] == Value::Bool(true) || current == "review");
    let park_in_todo = !requeue && !keeps_status && args["keepInTodo"] == Value::Bool(true);
    let status = if requeue || park_in_todo {
        "todo"
    } else if keeps_status {
        current.as_str()
    } else {
        "backlog"
    };
    let state = if requeue {
        Some("queued")
    } else if keeps_status {
        None
    } else {
        said(args, "parkState")
    };
    let rollback = if flag(args, "rollbackAttempt") { "dispatch_attempts = MAX(dispatch_attempts - 1, 0), " } else { "" };
    let error = if keeps_status { None } else { reason };
    run(
        svc.db,
        &format!(
            "UPDATE tasks SET assigned_topic_id = NULL, assigned_agent_id = NULL, {rollback}status = ?, dispatch_state = ?, dispatch_error = ?, updated_at = ? WHERE id = ?"
        ),
        &[&status, &state, &error, &ts, &task_id],
    )?;
    let signature = by.unwrap_or("dispatcher");
    if current != status {
        log_status(svc, task_id, &current, status, signature, None, None);
    }
    mark_reopened(svc, task_id, &current, status, "system", signature);
    reread(svc, task_id)
}

/// What names the worktree of a card about to wait, and whether it still can.
#[derive(Clone)]
pub struct WaitSeat {
    task_id: String,
    project_id: Option<String>,
    topic_id: Option<String>,
    status: String,
    held: bool,
    archived: bool,
}

/// The branch of a [`WaitSeat`], when it carries commits of its own.
pub struct WaitBranch {
    seat: WaitSeat,
    branch: Option<String>,
}

impl WaitSeat {
    fn of(svc: &TaskService, task_id: &str, row: &Row) -> Result<Self> {
        Ok(Self {
            task_id: task_id.into(),
            project_id: text(row, "project_id"),
            topic_id: truthy_text(row, "assigned_topic_id"),
            status: text(row, "status").unwrap_or_default(),
            held: topics_server_core::step_owners::is_held(svc.db, task_id)?,
            archived: truthy(row, "archived"),
        })
    }

    /// Asks git, for seconds on a busy machine: never while holding the database.
    pub fn ask_branch(self, ports: &dyn Ports) -> WaitBranch {
        let topic = self.topic_id.as_deref().filter(|_| self.status != "done");
        let branch = topic.and_then(|topic| ports.branch_ahead(&self.task_id, self.project_id.as_deref(), topic));
        WaitBranch { seat: self, branch }
    }
}

pub(crate) fn wait_seat(svc: &TaskService, task_id: &str) -> Result<WaitSeat> {
    WaitSeat::of(svc, task_id, &required(svc, task_id)?)
}

/// The outer error is the service's. The inner one wrote nothing: the card works in another
/// chat or project now, and its branch is to be asked again.
pub(crate) fn defer_for_wait(svc: &TaskService, args: &Value, asked: &WaitBranch) -> Result<std::result::Result<Task, WaitSeat>> {
    let task_id = said(args, "taskId").unwrap_or("");
    let row = required(svc, task_id)?;
    let (now, before) = (WaitSeat::of(svc, task_id, &row)?, &asked.seat);
    // A card a person holds is not parked under them, whenever they took it (same rule as
    // the Bun routes).
    if now.held {
        return Err(TaskError::new("card_changed", "the card is in a person's hands: nothing was parked. Read it again before going on."));
    }
    // Somebody moved or archived the card while git answered: that came last and stays,
    // and the agent is refused as the Bun routes refuse it.
    if now.archived != before.archived || now.status != before.status || (now.topic_id.is_none() && before.topic_id.is_some()) {
        let state = if now.archived { "archived" } else { now.status.as_str() };
        return Err(TaskError::new("card_changed", format!("the card changed while its wait was being written (now {state}): nothing was parked. Read it again before going on.")));
    }
    if (&now.project_id, &now.topic_id) != (&before.project_id, &before.topic_id) {
        return Ok(Err(now));
    }
    put_to_wait(svc, args, task_id, asked.branch.as_deref()).map(Ok)
}

/// A wait nobody wrote is not over: a reduced database has no `mail_waits`.
fn mail_wait_over(svc: &TaskService, wait_id: &str) -> Result<bool> {
    if one(svc.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_waits'", &[])?.is_none() {
        return Ok(false);
    }
    Ok(one(svc.db, "SELECT 1 FROM mail_waits WHERE id = ? AND status != 'open'", &[&wait_id])?.is_some())
}

/// One mail wait per card: the wake of a wait finds only a card parked on it, so parking a held
/// card on another wait, a second mail or a timed one (`wait_id` empty), would lose the mail of the
/// first. Refuses, naming the wait that holds it.
fn refuse_second_mail_wait(svc: &TaskService, task_id: &str, wait_id: &str) -> Result<()> {
    if one(svc.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_waits'", &[])?.is_none() {
        return Ok(());
    }
    let held = one(
        svc.db,
        "SELECT mw.id, mw.from_match, mw.mailbox, mw.expires_at FROM tasks JOIN mail_waits mw ON tasks.wait_reason = 'mail-wait:' || mw.id \
         WHERE tasks.id = ? AND mw.owner_kind = 'card' AND mw.owner_id = tasks.id AND mw.id != ? AND (mw.status = 'open' OR mw.wake_state = 'pending')",
        &[&task_id, &wait_id],
    )?;
    let Some(held) = held else { return Ok(()) };
    let of = |key: &str| text(&held, key).unwrap_or_default();
    Err(TaskError::new(
        "already_waiting",
        format!(
            "the card already waits for a mail from {} on {} (wait {}, until {}): one mail wait per card. Ask for the next one when this one wakes the card, or cancel it first.",
            of("from_match"), of("mailbox"), of("id"), of("expires_at"),
        ),
    ))
}

fn put_to_wait(svc: &TaskService, args: &Value, task_id: &str, branch: Option<&str>) -> Result<Task> {
    let by = said(args, "by").unwrap_or("agent");
    let reason = said(args, "reason");
    let row = required(svc, task_id)?;
    let current = text(&row, "status").unwrap_or_default();
    // A done card waits for nothing.
    if current == "done" {
        return mapping::row_to_task(svc, &row);
    }
    // Its delivery was already seen: kept as the current one, a restart right after the next
    // launch would take it for the new work and send it to review.
    let leave_review = || -> Result<()> {
        if current == "review" {
            run(svc.db, &format!("UPDATE tasks SET {} WHERE id = ?", delivery_to_prior()), &[&task_id])?;
        }
        Ok(())
    };
    let to_todo = |svc: &TaskService| {
        if current != "todo" {
            log_status(svc, task_id, &current, "todo", by, None, None);
        }
        mark_reopened(svc, task_id, &current, "todo", "agent", by);
    };
    let detail = js_text::trim(reason.unwrap_or("")).to_string();
    // A wait for a mail is parked on the wait itself, up to its own deadline.
    if let (Some(mail), Some(until)) = (said(args, "mailWaitId").filter(|m| !m.is_empty()), said(args, "until").filter(|u| !u.is_empty())) {
        // While git answered the mail may have come and its wake found no card parked: parked
        // now, the card would sleep until the deadline.
        if mail_wait_over(svc, mail)? {
            return Err(TaskError::new("wait_over", format!("the mail wait {mail} is no longer open")));
        }
        refuse_second_mail_wait(svc, task_id, mail)?;
        let ts = svc.ports.now();
        let until_ms = ms_of(until).ok_or_else(|| invalid("until is not a date"))?;
        let head = if detail.is_empty() { "In attesa di una mail" } else { &detail };
        let content = format!("{head}. La card resta ferma fino all'arrivo della mail o alla scadenza ({until}), senza turni a vuoto.");
        note(svc, task_id, by, content.clone(), true);
        leave_review()?;
        run(
            svc.db,
            "UPDATE tasks SET assigned_topic_id = NULL, assigned_agent_id = NULL, dispatch_attempts = MAX(dispatch_attempts - 1, 0), \
             status = 'todo', dispatch_state = 'waiting', dispatch_error = ?, dispatch_deferred_until = ?, \
             prior_branch = COALESCE(?, prior_branch), wait_streak = 0, wait_reason = ?, wait_since = NULL, wait_source = 'agent', updated_at = ? \
             WHERE id = ?",
            &[&content, &js::iso_time(until_ms), &branch, &format!("mail-wait:{mail}"), &ts, &task_id],
        )?;
        to_todo(svc);
        return reread(svc, task_id);
    }
    refuse_second_mail_wait(svc, task_id, "")?;
    // Before any write: a bad id is an error, not half a wait.
    let until_card = match said(args, "untilTaskId").filter(|u| !js_text::trim(u).is_empty()) {
        Some(reference) => Some(resolve_until_card(svc, task_id, reference)?),
        None => None,
    };
    let asked = args["minutes"].as_f64().unwrap_or(15.0);
    let asked = (if asked.is_finite() { asked.trunc() as i64 } else { 1 }).clamp(1, 1440);
    let ts = svc.ports.now();
    let now_ms = ms_of(&ts).unwrap_or(0);
    let key = wait_reason_key(&detail);
    let streak_before = int(&row, "wait_streak").unwrap_or(0);
    let same = truthy(&row, "wait_streak") && text(&row, "wait_reason").unwrap_or_default() == key;
    let streak = if same { streak_before + 1 } else { 1 };
    // The series clock ignores the words.
    let since = match truthy_text(&row, "wait_since").filter(|_| streak_before > 0) {
        Some(since) => since,
        None => ts.clone(),
    };
    let series_ms = ms_of(&since).map_or(0, |s| (now_ms - s).max(0));
    let machine = said(args, "source") == Some("machine");
    leave_review()?;
    run(svc.db, "UPDATE tasks SET wait_source = ? WHERE id = ?", &[&if machine { "machine" } else { "agent" }, &task_id])?;
    if streak > (if machine { WAIT_STREAK_CAP } else { AGENT_WAIT_STREAK_CAP }) || (machine && series_ms >= WAIT_SERIES_MAX_MS) {
        let park = waits::Park { task_id, status: &current, streak, series_ms, key: &key, since: &since, said: &detail, ts: &ts, refund_attempt: true };
        return waits::park_waited_out(svc, &park);
    }
    // A wait naming its own date sleeps once until then.
    let dated = parse_wait_until(&detail, now_ms).map(|until| {
        let minutes = ((until - now_ms) as f64 / 60_000.0).ceil() as i64;
        minutes.min(WAIT_UNTIL_MAX_MINUTES)
    });
    let minutes = dated.unwrap_or_else(|| {
        let window = AGENT_WAIT_WINDOW_MINUTES[(streak.clamp(1, AGENT_WAIT_WINDOW_MINUTES.len() as i64) - 1) as usize];
        if machine {
            asked
        } else {
            asked.max(window)
        }
    });
    // `waitNote` of `shared/person-copy.ts`.
    let head = if detail.is_empty() { "In attesa di una condizione esterna. ".to_string() } else { format!("In attesa: {detail}. ") };
    let tail = if streak > 1 { format!(" (attesa {streak}).") } else { ".".to_string() };
    let content = format!("{head}Rilascio lo slot, il task torna in coda e riprovo tra circa {minutes} min{tail}");
    note(svc, task_id, by, content.clone(), true);
    let wake = js::iso_time(now_ms + minutes * 60_000);
    let key_value = sql_text((!key.is_empty()).then_some(key.as_str()));
    let branch_value = sql_text(branch);
    run(
        svc.db,
        "UPDATE tasks SET assigned_topic_id = NULL, assigned_agent_id = NULL, dispatch_attempts = MAX(dispatch_attempts - 1, 0), \
         status = 'todo', dispatch_state = 'waiting', dispatch_error = ?, dispatch_deferred_until = ?, prior_branch = COALESCE(?, prior_branch), \
         wait_streak = ?, wait_reason = ?, wait_since = ?, updated_at = ? WHERE id = ?",
        &[&content, &wake, &branch_value, &Sql::Integer(streak), &key_value, &since, &ts, &task_id],
    )?;
    if let Some(card) = &until_card {
        apply_until_card_blocker(svc, task_id, card)?;
    }
    super::tie_wait_to_pr(svc, task_id)?;
    to_todo(svc);
    reread(svc, task_id)
}
