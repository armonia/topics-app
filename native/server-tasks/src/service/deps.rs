//! Dependencies between cards: who waits for whom, what a still card waits for,
//! and the chain check that mends the links nobody else would.

use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use serde_json::{json, Value};

use crate::api::{ChainBreak, ChainHeal, Result, TaskError, TaskService};
use crate::pure::board::ACTIVE_DISPATCH_STATES;
use crate::service::core::*;
use crate::service::mapping;

/// The assignee a card takes when it reaches todo with nobody named.
pub(crate) const AGENT_ASSIGNEE: &str = "agent";
/// How long a card may look unattended before the chain check acts on it.
const GRACE_MS: i64 = 10 * 60_000;
/// The same for a todo card the dispatcher has not queued yet.
const QUEUE_GRACE_MS: i64 = 60_000;

/// A blocker that still holds: not done, not archived, not landed from review.
macro_rules! open_blocker {
    ($bk:literal) => {
        concat!(
            $bk, ".archived = 0 AND ", $bk, ".status != 'done' AND NOT (", $bk, ".status = 'review' AND COALESCE(", $bk, ".landing_state, '') = 'landed')"
        )
    };
}
/// True for a row of `$table` whose blockers have all finished.
macro_rules! unblocked_sql {
    ($table:literal) => {
        concat!(
            "(",
            $table,
            ".blocked_by_pr IS NULL AND NOT EXISTS (SELECT 1 FROM task_dependencies dep JOIN tasks bk ON bk.id = dep.blocker_id WHERE dep.task_id = ",
            $table,
            ".id AND ",
            $crate::service::deps::open_blocker!("bk"),
            "))"
        )
    };
}
pub(crate) use {open_blocker, unblocked_sql};

/// The blockers of a card, the one on the row first, then the others as written.
pub(crate) fn blocker_ids(svc: &TaskService, task_id: &str) -> Result<Vec<String>> {
    let found = rows(
        svc.db,
        "SELECT blocked_by_task_id AS id, 0 AS ord FROM tasks WHERE id = ?1 AND COALESCE(blocked_by_task_id, '') != '' \
         UNION ALL SELECT blocker_id, rowid FROM task_blockers WHERE task_id = ?1 ORDER BY ord",
        &[&task_id],
    )?;
    let mut seen = HashSet::new();
    Ok(found.iter().filter_map(|r| text(r, "id")).filter(|id| seen.insert(id.clone())).collect())
}

/// Whether `from` waits for `target`, however far down the chain.
pub(crate) fn depends_on(svc: &TaskService, from: &str, target: &str) -> Result<bool> {
    let mut seen = HashSet::new();
    let mut queue = vec![from.to_string()];
    while let Some(id) = queue.pop() {
        for next in blocker_ids(svc, &id)? {
            if next == target {
                return Ok(true);
            }
            if seen.insert(next.clone()) {
                queue.push(next);
            }
        }
    }
    Ok(false)
}

/// Every blocker exists and none closes a ring. Nothing is written.
pub(crate) fn assert_blockers_valid(svc: &TaskService, task_id: &str, blockers: &[String]) -> Result<()> {
    for blocker in blockers {
        assert_blocker_valid(svc, task_id, blocker)?;
    }
    Ok(())
}

/// Replaces the whole list: the first on the row, the others beside it.
pub(crate) fn set_extra_blockers(svc: &TaskService, task_id: &str, blockers: &[String]) -> Result<()> {
    run(svc.db, "DELETE FROM task_blockers WHERE task_id = ?", &[&task_id])?;
    for blocker in blockers.iter().skip(1) {
        run(svc.db, "INSERT OR IGNORE INTO task_blockers (task_id, blocker_id) VALUES (?, ?)", &[&task_id, blocker])?;
    }
    Ok(())
}

/// The list a write asks for, without blanks and repeats.
pub(crate) fn clean_list(list: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    list.iter().map(|id| id.trim().to_string()).filter(|id| !id.is_empty() && seen.insert(id.clone())).collect()
}

/// A card in todo with nobody named takes the agent. Steps are a checklist.
pub(crate) fn assign_agent_in_todo(svc: &TaskService, task_id: &str) -> Result<()> {
    run(
        svc.db,
        "UPDATE tasks SET assigned_to = ? WHERE id = ? AND status = 'todo' AND parent_task_id IS NULL AND TRIM(COALESCE(assigned_to, '')) = ''",
        &[&AGENT_ASSIGNEE, &task_id],
    )?;
    Ok(())
}

pub(crate) fn is_person(assignee: Option<&str>) -> bool {
    assignee.map(str::trim).is_some_and(|a| {
        !a.is_empty() && !["agent", "agents", "agente", "agenti", "ai", "bot"].iter().any(|w| a.eq_ignore_ascii_case(w)) // allow-italian
    })
}

pub(crate) fn chip_is_working(row: &Row) -> bool {
    ACTIVE_DISPATCH_STATES.contains(&text(row, "dispatch_state").as_deref().unwrap_or(""))
}

fn after(at: Option<String>, now_ms: i64) -> Option<String> {
    at.filter(|at| ms_of(at).is_some_and(|ms| ms > now_ms))
}

/// Work delivered from another computer and not in review yet: the wait for
/// GitHub's CI, then the check of the delivery. Queuing it again redoes it.
pub(crate) fn delivery_wait(row: &Row, now_ms: i64) -> Option<Value> {
    if text(row, "status").as_deref() != Some("in_progress") || text(row, "dispatch_state").as_deref() != Some("delivered") {
        return None;
    }
    if let Some(until) = after(truthy_text(row, "review_wait_until"), now_ms) {
        return Some(json!({ "kind": "time", "why": "ci", "until": until }));
    }
    truthy(row, "machine_id").then(|| json!({ "kind": "proposal", "why": "delivery" }))
}

/// The card was moved to the backlog by a person, or by an agent for one, and
/// nothing it waited for has finished since.
pub(crate) fn parked_by_hand(svc: &TaskService, task_id: &str) -> Result<bool> {
    let found = one(
        svc.db,
        "SELECT 1 AS yes FROM tasks t JOIN ( \
           SELECT m.author, m.created_at FROM task_comments m \
            WHERE m.task_id = ?1 AND m.kind = 'status' AND substr(m.content, instr(m.content, '→') + 1, 7) = 'backlog' \
            ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) last \
          WHERE t.id = ?1 AND (last.author = 'user' OR last.author LIKE 'agent:%') \
            AND NOT EXISTS (SELECT 1 FROM tasks d WHERE d.id = t.blocked_by_task_id AND d.status = 'done' AND d.completed_at > last.created_at)",
        &[&task_id],
    )?;
    Ok(found.is_some())
}

fn older_than(row: &Row, now_ms: i64, ms: i64) -> bool {
    text(row, "updated_at").and_then(|u| ms_of(&u)).is_none_or(|u| now_ms - u >= ms)
}

/// What the reads of one pass share.
pub(crate) struct Look<'a> {
    svc: &'a TaskService<'a>,
    now_ms: i64,
    auto_dispatch: bool,
    rows: HashMap<String, Option<Rc<Row>>>,
    blockers: HashMap<String, Rc<Vec<String>>>,
    retry_caps: HashMap<String, i64>,
    /// The open pull request wait of each chat that has one.
    pull_requests: OnceCell<HashMap<String, Option<String>>>,
}

impl<'a> Look<'a> {
    pub(crate) fn new(svc: &'a TaskService<'a>) -> Self {
        Self {
            svc,
            now_ms: ms_of(&svc.ports.now()).unwrap_or(0),
            auto_dispatch: read_global_dispatch(svc.db),
            rows: HashMap::new(),
            blockers: HashMap::new(),
            retry_caps: HashMap::new(),
            pull_requests: OnceCell::new(),
        }
    }

    fn row(&mut self, id: &str) -> Result<Option<Rc<Row>>> {
        if let Some(hit) = self.rows.get(id) {
            return Ok(hit.clone());
        }
        let found = get_task_row(self.svc, id)?.map(Rc::new);
        self.rows.insert(id.to_string(), found.clone());
        Ok(found)
    }

    /// Reads these cards and the chain below them a level at a time. Asked one card
    /// at a time, the same facts were three queries for every open card of a board,
    /// at every read of it (2 to 6% of a processor, 31/12). What is not
    /// gathered is still read when it is asked for.
    fn gather(&mut self, mut ids: Vec<String>) -> Result<()> {
        while !ids.is_empty() {
            let found = rows(self.svc.db, "SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?))", &[&id_param(&ids)])?;
            for id in ids {
                self.rows.insert(id, None);
            }
            ids = self.keep(found.into_iter().map(Rc::new))?;
        }
        Ok(())
    }

    /// Keeps these rows and the blockers of the open ones; answers the cards they
    /// name that are still to be read.
    fn keep(&mut self, found: impl Iterator<Item = Rc<Row>>) -> Result<Vec<String>> {
        let mut named = Vec::new();
        let mut open: Vec<String> = Vec::new();
        for row in found {
            let Some(id) = text(&row, "id") else { continue };
            let status = text(&row, "status");
            // Nothing below a closed card is ever looked at.
            if status.as_deref() != Some("done") && !truthy(&row, "archived") {
                if status.as_deref() == Some("todo") {
                    named.extend(truthy_text(&row, "parent_task_id"));
                }
                open.push(id.clone());
            }
            self.rows.insert(id, Some(row));
        }
        let mut below: HashMap<String, Vec<String>> = open.iter().map(|id| (id.clone(), Vec::new())).collect();
        for link in rows(
            self.svc.db,
            "SELECT id AS of_id, blocked_by_task_id AS id, 0 AS ord FROM tasks \
              WHERE COALESCE(blocked_by_task_id, '') != '' AND id IN (SELECT value FROM json_each(?1)) \
             UNION ALL SELECT task_id, blocker_id, rowid FROM task_blockers WHERE task_id IN (SELECT value FROM json_each(?1)) ORDER BY ord",
            &[&id_param(&open)],
        )? {
            let (Some(of), Some(id)) = (text(&link, "of_id"), text(&link, "id")) else { continue };
            let list = below.entry(of).or_default();
            if !list.contains(&id) {
                named.push(id.clone());
                list.push(id);
            }
        }
        self.blockers.extend(below.into_iter().map(|(id, list)| (id, Rc::new(list))));
        let mut seen = HashSet::new();
        named.retain(|id| !self.rows.contains_key(id) && seen.insert(id.clone()));
        Ok(named)
    }

    fn blockers_of(&mut self, id: &str) -> Result<Rc<Vec<String>>> {
        if let Some(hit) = self.blockers.get(id) {
            return Ok(hit.clone());
        }
        let found = Rc::new(blocker_ids(self.svc, id)?);
        self.blockers.insert(id.to_string(), found.clone());
        Ok(found)
    }

    /// Blockers that still hold, with their rows.
    fn open_blockers(&mut self, id: &str) -> Result<Vec<(String, Rc<Row>)>> {
        let mut out = Vec::new();
        for blocker in self.blockers_of(id)?.iter() {
            let Some(row) = self.row(blocker)? else { continue };
            let landed = text(&row, "status").as_deref() == Some("review") && text(&row, "landing_state").as_deref() == Some("landed");
            if !truthy(&row, "archived") && text(&row, "status").as_deref() != Some("done") && !landed {
                out.push((blocker.clone(), row));
            }
        }
        Ok(out)
    }

    /// The open pull request wait of the card's chat.
    pub(crate) fn pull_request_wait(&self, row: &Row) -> Option<String> {
        let topic = truthy_text(row, "assigned_topic_id").or_else(|| truthy_text(row, "topic_id"))?;
        let open = self.pull_requests.get_or_init(|| {
            let found = rows(
                self.svc.db,
                "SELECT t.id AS topic, w.repo, w.pr_number FROM pr_waits w JOIN topics t ON t.session_key = w.session_key \
                 WHERE w.state = 'open' AND w.expires_at > ? ORDER BY w.created_at",
                &[&self.svc.ports.now()],
            );
            let mut open = HashMap::new();
            for row in found.unwrap_or_default() {
                let Some(topic) = text(&row, "topic") else { continue };
                let named = text(&row, "repo").zip(int(&row, "pr_number")).map(|(repo, number)| format!("{repo}#{number}"));
                // The first asked is the one a card shows.
                open.entry(topic).or_insert(named);
            }
            open
        });
        open.get(&topic).cloned().flatten()
    }

    /// A step is left with its parent while that one is queued, has an agent on
    /// it, is in review (it may come back), or was parked whole in backlog with
    /// its checklist.
    fn parent_works(&mut self, parent_id: &str) -> Result<bool> {
        let Some(parent) = self.row(parent_id)? else { return Ok(false) };
        if truthy(&parent, "archived") {
            return Ok(false);
        }
        Ok(match text(&parent, "status").as_deref() {
            Some("todo" | "backlog" | "review") => true,
            Some("in_progress") => truthy(&parent, "assigned_topic_id") || chip_is_working(&parent) || delivery_wait(&parent, self.now_ms).is_some(),
            _ => false,
        })
    }

    /// What a card that is not running waits for, without the chain below it.
    /// `None` for a card that runs, is closed, waits its turn in the queue, or
    /// is still for no reason at all (`chain_check` tells that one apart).
    fn own_wait(&mut self, id: &str, row: &Row) -> Result<Option<Value>> {
        let status = text(row, "status").unwrap_or_default();
        if status == "done" || truthy(row, "archived") {
            return Ok(None);
        }
        let cards = self.open_blockers(id)?;
        if !cards.is_empty() {
            let list: Vec<Value> = cards.iter().map(|(id, c)| json!({ "id": id, "text": raw(c, "text") })).collect();
            return Ok(Some(json!({ "kind": "cards", "cards": list })));
        }
        if let Some(detail) = self.pull_request_wait(row) {
            return Ok(Some(json!({ "kind": "proposal", "detail": detail })));
        }
        if let Some(pr) = int(row, "blocked_by_pr").filter(|pr| *pr > 0) {
            return Ok(Some(json!({ "kind": "proposal", "detail": format!("#{pr}") })));
        }
        let chip = text(row, "dispatch_state");
        if status == "in_progress" && chip_is_working(row) {
            return Ok(None);
        }
        if let Some(wait) = delivery_wait(row, self.now_ms) {
            return Ok(Some(wait));
        }
        let person = |why: &str| Some(json!({ "kind": "person", "why": why }));
        let time = |until: String| Some(json!({ "kind": "time", "until": until }));
        if let Some(until) = after(truthy_text(row, "dispatch_deferred_until"), self.now_ms).or_else(|| after(truthy_text(row, "wake_at"), self.now_ms)) {
            return Ok(time(until));
        }
        if truthy(row, "scheduled_by") {
            return Ok(Some(json!({ "kind": "time", "detail": raw(row, "scheduled_by") })));
        }
        if status == "review" {
            let landing = truthy(row, "land_intent") && text(row, "landing_state").as_deref() != Some("landed");
            return Ok(if landing { Some(json!({ "kind": "proposal", "why": "landing" })) } else { person("review") });
        }
        if chip.as_deref() == Some("needs_input") || truthy(row, "human_ask") {
            return Ok(person("question"));
        }
        if matches!(chip.as_deref(), Some("failed" | "blocked")) {
            return Ok(person("failed"));
        }
        Ok(match status.as_str() {
            "backlog" => person("parked"),
            "in_progress" if truthy(row, "assigned_topic_id") => person("stopped"),
            "in_progress" if is_person(text(row, "assigned_to").as_deref()) => person("assignee"),
            // Never dispatched and nobody named: a person moved it here by hand.
            "in_progress" if !truthy(row, "assigned_to") && int(row, "dispatch_attempts").unwrap_or(0) == 0 => person("stopped"),
            "in_progress" if truthy(row, "node_run_open") || truthy_text(row, "claude_task_id").is_some_and(|c| c.starts_with("node-run:")) => {
                person("elsewhere")
            }
            "todo" => {
                if text(row, "project_id").as_deref() == Some(UNASSIGNED_PROJECT_ID) {
                    person("no_project")
                } else if let Some(parent) = truthy_text(row, "parent_task_id") {
                    let name = self.row(&parent)?.and_then(|p| text(&p, "text"));
                    Some(json!({ "kind": "cards", "why": "step", "cards": [{ "id": parent, "text": name }] }))
                } else if int(row, "dispatch_attempts").unwrap_or(0) >= self.retry_cap(row)? {
                    person("attempts")
                } else if !self.auto_dispatch {
                    person("auto_dispatch_off")
                } else {
                    None
                }
            }
            _ => None,
        })
    }

    fn retry_cap(&mut self, row: &Row) -> Result<i64> {
        let project = text(row, "project_id").unwrap_or_default();
        if let Some(cap) = self.retry_caps.get(&project) {
            return Ok(*cap);
        }
        let found = one(self.svc.db, "SELECT dispatch_retry_cap FROM board_settings WHERE project_id = ?", &[&project])?;
        let cap = found.and_then(|r| int(&r, "dispatch_retry_cap")).unwrap_or(2);
        self.retry_caps.insert(project, cap);
        Ok(cap)
    }

    /// The cards at the bottom of every chain under this one: those that wait
    /// for no other card, in the order the blockers were written.
    fn roots_of(&mut self, id: &str) -> Result<Vec<(String, Rc<Row>)>> {
        let mut seen = HashSet::from([id.to_string()]);
        let mut stack = self.open_blockers(id)?;
        stack.reverse();
        let mut roots = Vec::new();
        while let Some((next, row)) = stack.pop() {
            if !seen.insert(next.clone()) {
                continue;
            }
            let below = self.open_blockers(&next)?;
            if below.is_empty() {
                roots.push((next, row));
            } else {
                stack.extend(below.into_iter().rev());
            }
        }
        Ok(roots)
    }

    /// The bottom card that keeps the chain still; with none stuck, the first at work.
    fn holding(&mut self, id: &str) -> Result<Option<Value>> {
        let mut at_work = None;
        for (root, row) in self.roots_of(id)? {
            let stuck = self.own_wait(&root, &row)?;
            let found = stuck.is_some();
            let mut holding = stuck.unwrap_or_else(|| json!({ "kind": "work" }));
            holding["id"] = json!(root);
            holding["text"] = raw(&row, "text");
            holding["status"] = raw(&row, "status");
            if found {
                return Ok(Some(holding));
            }
            at_work.get_or_insert(holding);
        }
        Ok(at_work)
    }

    /// `own_wait`, plus `holding`: the link at the bottom of a chain of cards.
    fn wait(&mut self, id: &str, row: &Row) -> Result<Option<Value>> {
        let Some(mut wait) = self.own_wait(id, row)? else { return Ok(None) };
        if wait["kind"] == "cards" && wait["why"] != "step" {
            if let Some(holding) = self.holding(id)? {
                wait["holding"] = holding;
            }
        }
        Ok(Some(wait))
    }
}

/// The chain of each card of one answer: blockers, dependents and what holds it.
pub(crate) struct Chain {
    pub blockers: HashMap<String, Vec<Value>>,
    pub blocking: HashMap<String, Vec<Value>>,
    pub waits: HashMap<String, Value>,
}

pub(crate) fn chain_of(svc: &TaskService, found: &[Row]) -> Result<Chain> {
    let mut chain = Chain { blockers: HashMap::new(), blocking: HashMap::new(), waits: HashMap::new() };
    let ids: Vec<String> = found.iter().filter_map(|r| text(r, "id")).collect();
    let param = id_param(&ids);
    let edge = |r: &Row| {
        let done = truthy(r, "archived") || text(r, "status").as_deref() == Some("done")
            || (text(r, "status").as_deref() == Some("review") && text(r, "landing_state").as_deref() == Some("landed"));
        json!({ "id": raw(r, "id"), "text": raw(r, "text"), "status": raw(r, "status"), "archived": truthy(r, "archived"), "done": done })
    };
    // The row's blocker first, the others in the order they were written.
    let before = rows(
        svc.db,
        "SELECT d.task_id AS of_id, t.id, t.text, t.status, t.archived, t.landing_state FROM ( \
           SELECT id AS task_id, blocked_by_task_id AS blocker_id, 0 AS ord FROM tasks WHERE COALESCE(blocked_by_task_id, '') != '' \
             AND id IN (SELECT value FROM json_each(?1)) \
           UNION ALL SELECT task_id, blocker_id, rowid FROM task_blockers WHERE task_id IN (SELECT value FROM json_each(?1)) \
         ) d JOIN tasks t ON t.id = d.blocker_id ORDER BY d.ord",
        &[&param],
    )?;
    for r in &before {
        let list = chain.blockers.entry(text(r, "of_id").unwrap_or_default()).or_default();
        let value = edge(r);
        if !list.contains(&value) {
            list.push(value);
        }
    }
    let later = rows(
        svc.db,
        "SELECT d.blocker_id AS of_id, t.id, t.text, t.status, t.archived, t.landing_state FROM task_dependencies d \
         JOIN tasks t ON t.id = d.task_id WHERE d.blocker_id IN (SELECT value FROM json_each(?1)) AND t.archived = 0 ORDER BY t.created_at, t.id",
        &[&param],
    )?;
    for r in &later {
        chain.blocking.entry(text(r, "of_id").unwrap_or_default()).or_default().push(edge(r));
    }
    // The answer may hold a projection of the row: judged on the whole one.
    let open: Vec<String> = found
        .iter()
        .filter(|row| text(row, "status").as_deref() != Some("done") && !truthy(row, "archived"))
        .filter_map(|row| text(row, "id"))
        .collect();
    let mut look = Look::new(svc);
    look.gather(open.clone())?;
    for id in open {
        let Some(full) = look.row(&id)? else { continue };
        if let Some(wait) = look.wait(&id, &full)? {
            chain.waits.insert(id, wait);
        }
    }
    Ok(chain)
}

/// A queued card the dispatcher never took in.
fn unqueued(row: &Row, now_ms: i64) -> bool {
    let chip = text(row, "dispatch_state");
    let waited_out = chip.as_deref() == Some("waiting") && truthy(row, "dispatch_deferred_until");
    (!truthy(row, "dispatch_state") || waited_out) && !truthy(row, "assigned_topic_id") && older_than(row, now_ms, QUEUE_GRACE_MS)
}

/// A broken link: its kind, and the other card the cure acts on.
type Verdict = (&'static str, Option<String>);

fn judge(look: &mut Look, row: &Row) -> Result<Vec<Verdict>> {
    let id = text(row, "id").unwrap_or_default();
    let status = text(row, "status").unwrap_or_default();
    let now_ms = look.now_ms;
    let assignee = text(row, "assigned_to");
    if let Some(parent) = truthy_text(row, "parent_task_id") {
        if status == "review" || chip_is_working(row) || truthy(row, "assigned_topic_id") || is_person(assignee.as_deref()) {
            return Ok(Vec::new());
        }
        if look.parent_works(&parent)? {
            return Ok(Vec::new());
        }
        let closed = look.row(&parent)?.is_none_or(|p| truthy(&p, "archived") || text(&p, "status").as_deref() == Some("done"));
        return Ok((closed || older_than(row, now_ms, GRACE_MS)).then_some(("orphan_step", None)).into_iter().collect());
    }
    let wait = look.own_wait(&id, row)?;
    if matches!(status.as_str(), "todo" | "in_progress") && wait.as_ref().is_some_and(|w| w["kind"] == "cards") {
        let parked = |root: &Row| {
            text(root, "status").as_deref() == Some("backlog") && !truthy(root, "dispatch_state") && !truthy(root, "wake_at") && !truthy(root, "parent_task_id")
        };
        let mut stalled = Vec::new();
        for (root, row) in look.roots_of(&id)? {
            // A card somebody put in the backlog stays there.
            if parked(&row) && !parked_by_hand(look.svc, &root)? {
                stalled.push(("stalled_blocker", Some(root)));
            }
        }
        return Ok(stalled);
    }
    let verdict = match (status.as_str(), wait) {
        ("todo", None) if text(row, "project_id").as_deref() == Some(UNASSIGNED_PROJECT_ID) => None,
        ("todo", None) => {
            if assignee.as_deref().is_none_or(|a| a.trim().is_empty()) {
                Some(("unassigned", None))
            } else if text(row, "dispatch_state").as_deref() == Some("waiting") && !truthy(row, "dispatch_deferred_until") {
                Some(("no_reason", None))
            } else {
                unqueued(row, now_ms).then_some(("unqueued", None))
            }
        }
        // A delivery waiting for CI is not stuck, whatever its chip says.
        ("in_progress", None) if !chip_is_working(row) && after(truthy_text(row, "review_wait_until"), now_ms).is_none() && older_than(row, now_ms, GRACE_MS) => {
            Some(("no_reason", None))
        }
        _ => None,
    };
    Ok(verdict.into_iter().collect())
}

fn open_cards(svc: &TaskService) -> Result<Vec<Row>> {
    Ok(rows(svc.db, "SELECT * FROM tasks WHERE archived = 0 AND status != 'done' ORDER BY created_at, id", &[])?)
}

pub(crate) fn chain_check(svc: &TaskService) -> Result<Vec<ChainBreak>> {
    let mut look = Look::new(svc);
    let mut out = Vec::new();
    let cards: Vec<Rc<Row>> = open_cards(svc)?.into_iter().map(Rc::new).collect();
    let below = look.keep(cards.iter().cloned())?;
    look.gather(below)?;
    for row in cards {
        for (kind, at) in judge(&mut look, &row)? {
            let id = text(&row, "id").unwrap_or_default();
            out.push(ChainBreak { task_id: id, project_id: text(&row, "project_id").unwrap_or_default(), kind, at });
        }
    }
    Ok(out)
}

fn note(svc: &TaskService, task_id: &str, content: &str) {
    // Best effort: a receipt on the thread.
    let _ = run(
        svc.db,
        "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, 'system', ?, 'review-note', ?)",
        &[&svc.ports.uuid(), &task_id, &content, &svc.ports.now()],
    );
}

fn card(svc: &TaskService, id: &str) -> Result<crate::api::Task> {
    let row = get_task_row(svc, id)?.ok_or_else(|| TaskError::new("not_found", format!("task {id} not found")))?;
    mapping::row_to_task(svc, &row)
}

/// Puts a card back where the queue reads it, with nothing left of the old wait.
fn requeue(svc: &TaskService, id: &str, from: &str) -> Result<()> {
    run(
        svc.db,
        "UPDATE tasks SET status = 'todo', dispatch_state = NULL, dispatch_error = NULL, dispatch_deferred_until = NULL, \
         wait_reason = NULL, wait_since = NULL, wait_source = NULL, wait_streak = 0, updated_at = ? WHERE id = ?",
        &[&svc.ports.now(), &id],
    )?;
    if from != "todo" {
        log_status(svc, id, from, "todo", "dispatcher", None, None);
    }
    assign_agent_in_todo(svc, id)
}

pub(crate) fn chain_heal(svc: &TaskService, busy: &dyn Fn(&str) -> bool) -> Result<ChainHeal> {
    let mut out = ChainHeal::default();
    let mut enter: Vec<String> = Vec::new();
    let mut changed: Vec<String> = Vec::new();
    for found in chain_check(svc)? {
        let id = found.task_id.as_str();
        let target = found.at.as_deref().unwrap_or(id);
        if busy(id) || busy(target) {
            continue;
        }
        // Read again: an earlier cure may have mended this link too.
        let Some(row) = get_task_row(svc, target)? else { continue };
        let status = text(&row, "status").unwrap_or_default();
        match found.kind {
            "orphan_step" => {
                let Some(parent) = truthy_text(&row, "parent_task_id") else { continue };
                run(svc.db, "UPDATE tasks SET parent_task_id = NULL, updated_at = ? WHERE id = ?", &[&svc.ports.now(), &id])?;
                note(svc, id, &format!("Nessuno stava lavorando questo passo di {}: ora è una card a sé.", parent.chars().take(8).collect::<String>())); // allow-italian: card thread text
                changed.push(id.to_string());
                match status.as_str() {
                    "todo" => {
                        assign_agent_in_todo(svc, id)?;
                        enter.push(id.to_string());
                    }
                    "in_progress" => {
                        requeue(svc, id, &status)?;
                        enter.push(id.to_string());
                    }
                    _ => {}
                }
            }
            "no_reason" => {
                if status != "todo" && status != "in_progress" {
                    continue;
                }
                requeue(svc, id, &status)?;
                note(svc, id, "La card era ferma senza un motivo: torna in coda da sola."); // allow-italian: card thread text
                enter.push(id.to_string());
                changed.push(id.to_string());
            }
            "unassigned" => {
                assign_agent_in_todo(svc, id)?;
                changed.push(id.to_string());
                if unqueued(&row, ms_of(&svc.ports.now()).unwrap_or(0)) {
                    enter.push(id.to_string());
                }
            }
            "unqueued" => enter.push(id.to_string()),
            "stalled_blocker" => {
                if status != "backlog" || enter.iter().any(|e| e == target) {
                    continue;
                }
                requeue(svc, target, &status)?;
                note(svc, target, &format!("La card {} aspetta questa, che era ferma in backlog: va in coda.", id.chars().take(8).collect::<String>())); // allow-italian: card thread text
                enter.push(target.to_string());
                changed.push(target.to_string());
            }
            _ => {}
        }
    }
    // A wait on cards that all finished some other way than done.
    let stale = rows(
        svc.db,
        concat!(
            "SELECT id FROM tasks WHERE archived = 0 AND status = 'todo' AND wait_source = 'card' AND wait_reason IS NOT NULL \
             AND wait_reason NOT LIKE 'mail-wait:%' AND ",
            unblocked_sql!("tasks")
        ),
        &[],
    )?;
    for id in stale.iter().filter_map(|r| text(r, "id")).filter(|id| !busy(id)) {
        requeue(svc, &id, "todo")?;
        enter.push(id.clone());
        changed.push(id);
    }
    let mut seen = HashSet::new();
    for id in enter.iter().filter(|id| seen.insert(id.as_str())) {
        out.enter_todo.push(card(svc, id)?);
    }
    let mut seen = HashSet::new();
    for id in changed.iter().filter(|id| seen.insert(id.as_str())) {
        out.changed.push(card(svc, id)?);
    }
    Ok(out)
}
