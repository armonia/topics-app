//! The normal weight of each project, and the card opened when one stays over it
//! (USAGE-41, USAGE-42). Fed by the consumption tree: no process table of its own.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_capacity::queues::heavy_command::is_heavy_command;
use topics_server_chat::checks::shared_consumption_tree::{ConsumptionNode, ConsumptionTreeAnswer, NodeState};
use topics_server_core::rusqlite::{params, Connection, Result as Sql};
use topics_server_tasks::api::{AddCommentArgs, CreateTaskInput};
use topics_server_tasks::pure::board_base::project_id_for_path;

use crate::wire::tasks::Board;

/// The starting values of the rule, all in one place.
pub(crate) mod rules {
    use std::time::Duration;

    pub const EVERY: Duration = Duration::from_secs(5 * 60);
    /// The processor is the mean over this long, never one instant.
    pub const CPU_WINDOW: Duration = Duration::from_secs(60);
    pub const DAY_MS: i64 = 86_400_000;
    pub const NORMAL_DAYS: i64 = 14;
    /// Days with readings before a normal (or a week) counts.
    pub const LEARNING_DAYS: usize = 3;
    /// How far back the best week is looked for.
    pub const HISTORY_DAYS: i64 = 56;
    pub const FACTOR: f64 = 1.5;
    /// The least excess worth a card: % of one core, MB.
    pub const FLOOR_CPU: f64 = 10.0;
    pub const FLOOR_MEM: f64 = 300.0;
    pub const OVER_FOR_MS: i64 = 15 * 60_000;
    /// A beat is not to the millisecond.
    pub const JITTER_MS: i64 = 30_000;
    /// Readings further apart than this are not "without a break".
    pub const GAP_MS: i64 = 12 * 60_000;
    /// Compilers, which carry no command line the heavy patterns know.
    pub const COMPILERS: &[&str] = &["rustc", "cargo", "clang", "cc1", "cc1plus", "swiftc", "xcodebuild", "tsc"];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Cause {
    Cpu,
    Mem,
}

impl Cause {
    const ALL: [Cause; 2] = [Cause::Cpu, Cause::Mem];
    fn key(self) -> &'static str {
        match self {
            Cause::Cpu => "cpu",
            Cause::Mem => "mem",
        }
    }
    fn floor(self) -> f64 {
        match self {
            Cause::Cpu => rules::FLOOR_CPU,
            Cause::Mem => rules::FLOOR_MEM,
        }
    }
    fn say(self, value: f64) -> String {
        match self {
            Cause::Cpu => format!("{value:.0}% di un core"),
            Cause::Mem => format!("{value:.0} MB"),
        }
    }
}

/// One project in one reading. Processor in % of one core, memory in MB.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Reading {
    pub project: String,
    pub working: bool,
    pub cpu: f64,
    pub mem: f64,
    /// The heaviest process for each cause: its name and its figure.
    pub top_cpu: Option<(String, f64)>,
    pub top_mem: Option<(String, f64)>,
}

/// A build or a test in progress: its whole subtree is left out. Read on the whole
/// line: the title is cut, and an agent's shell fills the cut with its preamble.
fn compiling(node: &ConsumptionNode) -> bool {
    let Some(title) = node.title.as_deref().filter(|_| matches!(node.kind, "command" | "process")) else { return false };
    // macOS `ps` writes a line break and a tab as `\012` and `\011`.
    let line = node.line.as_deref().unwrap_or(title).replace("\\012", "\n").replace("\\011", "\t");
    rules::COMPILERS.contains(&title) || is_heavy_command(&line)
}

fn weigh(node: &ConsumptionNode, cores: f64, into: &mut Reading) {
    // A `share` is the server's quota divided among chats: it would make a waiting card look heavy.
    if node.elsewhere.is_some() || node.kind == "share" || compiling(node) {
        return;
    }
    if !node.children.is_empty() {
        for child in &node.children {
            weigh(child, cores, into);
        }
        return;
    }
    let (cpu, mem) = (node.cpu_pct.unwrap_or(0.0) * cores, node.mem_mb.unwrap_or(0.0));
    into.cpu += cpu;
    into.mem += mem;
    let name = node.title.clone().unwrap_or_else(|| node.kind.to_string());
    for (top, value) in [(&mut into.top_cpu, cpu), (&mut into.top_mem, mem)] {
        if value > 0.0 && top.as_ref().is_none_or(|(_, most)| value > *most) {
            *top = Some((name.clone(), value));
        }
    }
}

fn projects<'a>(node: &'a ConsumptionNode, into: &mut Vec<&'a ConsumptionNode>) {
    if node.kind == "project" {
        into.push(node);
    } else {
        node.children.iter().for_each(|c| projects(c, into));
    }
}

/// The projects of a tree. `None` when the processor was not measured.
pub(crate) fn readings(tree: &ConsumptionTreeAnswer, cores: f64) -> Option<Vec<Reading>> {
    tree.window_s?;
    let mut found = Vec::new();
    projects(tree.root.as_ref()?, &mut found);
    let read = |node: &&ConsumptionNode| {
        let project = node.title.clone()?;
        // At work: a session of it is. A service or a leftover burning CPU does not count as work.
        let working = node.children.iter().any(|c| c.state == Some(NodeState::Working) && !matches!(c.kind, "detached" | "service"));
        let mut reading = Reading { project, working, cpu: 0.0, mem: 0.0, top_cpu: None, top_mem: None };
        weigh(node, cores, &mut reading);
        (reading.cpu > 0.0 || reading.mem > 0.0).then_some(reading)
    };
    Some(found.iter().filter_map(read).collect())
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Normal {
    pub p50: f64,
    pub p95: f64,
    /// The lowest 95th percentile of a week: what a slow growth cannot move.
    pub best_week: f64,
}

impl Normal {
    fn reference(&self) -> f64 {
        self.p95.min(self.best_week)
    }
}

/// Nearest rank, on values already sorted.
fn percentile(sorted: &[f64], pct: f64) -> f64 {
    let rank = (pct / 100.0 * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

fn days_of(rows: &[(i64, f64)]) -> usize {
    rows.iter().map(|(at, _)| at / rules::DAY_MS).collect::<HashSet<_>>().len()
}

/// `None` while it is still learning. `rows` are `(at, value)` of one project in one state.
/// The days are counted back from `now`: for an excess still going on that is when
/// it began, or after two weeks of it there would be no normal left to compare.
fn normal(rows: &[(i64, f64)], now: i64) -> Option<Normal> {
    let recent: Vec<(i64, f64)> = rows.iter().copied().filter(|(at, _)| now - at <= rules::NORMAL_DAYS * rules::DAY_MS).collect();
    if days_of(&recent) < rules::LEARNING_DAYS {
        return None;
    }
    let sorted = |rows: &[(i64, f64)]| {
        let mut values: Vec<f64> = rows.iter().map(|r| r.1).collect();
        values.sort_by(f64::total_cmp);
        values
    };
    let mut weeks: BTreeMap<i64, Vec<(i64, f64)>> = BTreeMap::new();
    for row in rows {
        weeks.entry((now - row.0) / (7 * rules::DAY_MS)).or_default().push(*row);
    }
    let values = sorted(&recent);
    let p95 = percentile(&values, 95.0);
    let best_week = weeks.values().filter(|w| days_of(w) >= rules::LEARNING_DAYS).map(|w| percentile(&sorted(w), 95.0)).fold(p95, f64::min);
    Some(Normal { p50: percentile(&values, 50.0), p95, best_week })
}

/// The readings before `before`: an excess still going on is not part of its own normal.
fn history(db: &Connection, project: &str, working: bool, cause: Cause, before: i64) -> Sql<Vec<(i64, f64)>> {
    let column = cause.key();
    let mut statement = db.prepare_cached(&format!("SELECT at, {column} FROM project_weight_samples WHERE project = ?1 AND working = ?2 AND at < ?3"))?;
    let rows = statement.query_map(params![project, working, before], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

fn cap(db: &Connection, project: &str, cause: Cause) -> Option<f64> {
    let column = cause.key();
    db.query_row(&format!("SELECT {column} FROM project_weight_caps WHERE project = ?1"), [project], |r| r.get(0)).unwrap_or(None)
}

/// Why a value is over, if it is: past the hand-set ceiling, or past the normal.
fn over(value: f64, cause: Cause, normal: Option<Normal>, cap: Option<f64>) -> Option<String> {
    if let Some(cap) = cap.filter(|cap| value > *cap) {
        return Some(format!("il tetto fissato a mano è {}", cause.say(cap)));
    }
    let normal = normal?;
    let reference = normal.reference();
    if value <= reference * rules::FACTOR || value - reference < cause.floor() {
        return None;
    }
    Some(if normal.best_week < normal.p95 {
        format!("nella settimana migliore stava entro {}", cause.say(normal.best_week))
    } else {
        format!("di solito sta entro {}", cause.say(normal.p95))
    })
}

/// What an excess is read against, for whoever shows it: the hand-set ceiling, the
/// median («usually»), or the best week when a slow growth has moved the median.
fn against(value: f64, cause: Cause, normal: Option<Normal>, cap: Option<f64>) -> Value {
    let (basis, usual) = match (cap.filter(|cap| value > *cap), normal) {
        (Some(cap), _) => ("cap", cap),
        (None, Some(n)) if n.best_week < n.p95 && value <= n.p50 * rules::FACTOR => ("bestWeek", n.best_week),
        (None, n) => ("usual", n.map_or(value, |n| n.p50)),
    };
    json!({ "cause": cause.key(), "value": value, "basis": basis, "reference": usual })
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Action {
    Open { project: String, cause: Cause, value: f64, why: String, culprit: Option<(String, f64)>, since: i64 },
    Close { project: String, cause: Cause, card_id: String },
}

/// Keeps the reading and says which cards to open or close. The caller writes
/// the card and then records it with [`remember_card`].
pub(crate) fn judge(db: &Connection, now: i64, readings: &[Reading]) -> Sql<Vec<Action>> {
    type Alert = (Option<i64>, i64, Option<String>);
    let mut alerts: HashMap<(String, String), Alert> = {
        let mut statement = db.prepare("SELECT project, cause, over_since, last_at, card_id FROM project_weight_alerts")?;
        let rows = statement.query_map([], |r| Ok(((r.get(0)?, r.get(1)?), (r.get(2)?, r.get(3)?, r.get(4)?))))?;
        rows.collect::<Sql<_>>()?
    };
    let mut actions = Vec::new();
    for reading in readings {
        for cause in Cause::ALL {
            let value = match cause {
                Cause::Cpu => reading.cpu,
                Cause::Mem => reading.mem,
            };
            let key = (reading.project.clone(), cause.key().to_string());
            let (since, last, card) = alerts.remove(&key).unwrap_or((None, 0, None));
            // With a card open the excess began when it began, even across a Mac asleep.
            let since = since.filter(|_| card.is_some() || now - last <= rules::GAP_MS);
            let began = since.unwrap_or(now);
            let usual = normal(&history(db, &reading.project, reading.working, cause, began)?, began);
            let cap = cap(db, &reading.project, cause);
            match over(value, cause, usual, cap) {
                Some(why) => {
                    let since = since.unwrap_or(now);
                    keep(db, &key, Some(since), now, card.as_deref())?;
                    if card.is_none() && now - since >= rules::OVER_FOR_MS - rules::JITTER_MS {
                        let culprit = if cause == Cause::Cpu { &reading.top_cpu } else { &reading.top_mem };
                        actions.push(Action::Open { project: key.0, cause, value, why, culprit: culprit.clone(), since });
                    }
                }
                // Nothing to compare with in this state: that is not "back to normal".
                None if card.is_some() && usual.is_none() && cap.is_none() => keep(db, &key, since, now, card.as_deref())?,
                None => {
                    keep(db, &key, None, now, card.as_deref())?;
                    actions.extend(card.map(|card_id| Action::Close { project: key.0, cause, card_id }));
                }
            }
        }
        db.execute(
            "INSERT INTO project_weight_samples (project, at, working, cpu, mem) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![reading.project, now, reading.working, reading.cpu, reading.mem],
        )?;
    }
    // A project with nothing running is back within its weight.
    for ((project, cause), (_, _, card)) in alerts {
        keep(db, &(project.clone(), cause.clone()), None, now, card.as_deref())?;
        let cause = if cause == Cause::Cpu.key() { Cause::Cpu } else { Cause::Mem };
        actions.extend(card.map(|card_id| Action::Close { project, cause, card_id }));
    }
    // What an excess still going on is compared with outlives the history window.
    db.execute(
        "DELETE FROM project_weight_samples AS s WHERE at < ?1 AND NOT EXISTS (SELECT 1 FROM project_weight_alerts a \
         WHERE a.project = s.project AND s.at >= a.over_since - ?2 AND s.at < a.over_since)",
        [now - rules::HISTORY_DAYS * rules::DAY_MS, rules::HISTORY_DAYS * rules::DAY_MS],
    )?;
    Ok(actions)
}

fn keep(db: &Connection, key: &(String, String), since: Option<i64>, now: i64, card: Option<&str>) -> Sql<()> {
    db.execute(
        "INSERT INTO project_weight_alerts (project, cause, over_since, last_at, card_id) VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT (project, cause) DO UPDATE SET over_since = ?3, last_at = ?4, card_id = ?5",
        params![key.0, key.1, since, now, card],
    )?;
    Ok(())
}

fn remember_card(db: &Connection, project: &str, cause: Cause, card: Option<&str>) -> Sql<()> {
    db.execute("UPDATE project_weight_alerts SET card_id = ?3 WHERE project = ?1 AND cause = ?2", params![project, cause.key(), card])?;
    Ok(())
}

const AUTHOR: &str = "system:project-weight";

/// Opens the card in Backlog, where nothing is dispatched on its own.
fn open_card(board: &Arc<Board>, path: &str, action: &Action) -> Result<Option<String>, String> {
    let Action::Open { project, cause, value, why, culprit, since } = action else { return Ok(None) };
    let what = if *cause == Cause::Cpu { "il processore" } else { "la memoria" };
    let culprit = culprit.as_ref().map_or("non identificato".to_string(), |(name, v)| format!("`{name}` ({})", cause.say(*v)));
    let input: CreateTaskInput = serde_json::from_value(json!({
        "projectId": project_id_for_path(path),
        "text": format!("{project} pesa più del solito: {what}"),
        "description": format!(
            "Da almeno 15 minuti il progetto usa {}; {why}.\n\nProcesso più pesante: {culprit}.\n\nLa card si chiude da sola quando il peso rientra.",
            cause.say(*value)
        ),
        "status": "backlog",
        "createdBy": AUTHOR,
        "idempotencyKey": format!("project-weight:{project}:{}:{since}", cause.key()),
    }))
    .map_err(|e| e.to_string())?;
    let task = board.write(move |s| s.create(&input)).map_err(|e| e.to_string())?;
    board.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": task.project_id, "task": task }));
    Ok(Some(task.id))
}

/// Says it went back, and archives the card if nobody took it.
fn close_card(board: &Arc<Board>, card_id: &str) -> Result<(), String> {
    let id = card_id.to_string();
    let Some(detail) = board.read(move |s| s.get(&id, None)).map_err(|e| e.to_string())? else { return Ok(()) };
    if detail.task.status == "done" {
        return Ok(());
    }
    let untouched = detail.task.status == "backlog";
    let note: AddCommentArgs = serde_json::from_value(json!({
        "taskId": card_id, "author": AUTHOR,
        "content": if untouched { "Il peso è rientrato: chiudo la card." } else { "Il peso è rientrato." },
    }))
    .map_err(|e| e.to_string())?;
    let id = card_id.to_string();
    let task = board
        .write(move |s| {
            s.add_comment(&note)?;
            if untouched {
                return s.archive(&id, None, &[]).map(Some);
            }
            Ok(None)
        })
        .map_err(|e| e.to_string())?;
    if let Some(task) = task {
        board.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": task.project_id, "task": task }));
    }
    Ok(())
}

/// One reading: kept, judged, and the board brought in line. Blocking.
pub(crate) fn tick(board: &Arc<Board>, now: i64, readings: &[Reading]) -> Result<(), String> {
    let db = board.app.ctx.db.clone();
    let (actions, paths) = db
        .write_blocking(|c| {
            let actions = judge(c, now, readings)?;
            let mut statement = c.prepare("SELECT name, path FROM projects WHERE archived = 0")?;
            let paths = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Sql<HashMap<String, String>>>()?;
            Ok((actions, paths))
        })
        .map_err(|e| e.to_string())?;
    for action in &actions {
        let (project, cause, card) = match action {
            // A folder that is no project of the board has no board to open the card on.
            Action::Open { project, cause, .. } => {
                let Some(path) = paths.get(project) else { continue };
                (project, *cause, open_card(board, path, action)?)
            }
            Action::Close { project, cause, card_id } => {
                close_card(board, card_id)?;
                (project, *cause, None)
            }
        };
        db.write_blocking(|c| remember_card(c, project, cause, card.as_deref())).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// What `GET /api/usage/project-weight` answers: normal, current and state of each project.
pub(crate) fn report(db: &Connection, now: i64) -> Sql<Value> {
    let mut statement = db.prepare(
        "SELECT project, working, cpu, mem, at FROM project_weight_samples s \
         WHERE at = (SELECT MAX(at) FROM project_weight_samples WHERE project = s.project) ORDER BY project",
    )?;
    let last = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?, r.get::<_, i64>(4)?)))?
        .collect::<Sql<Vec<_>>>()?;
    let mut rows = Vec::new();
    for (project, working, cpu, mem, at) in last {
        let (mut usual, mut status, mut excess) = (Vec::new(), "learning", Vec::new());
        let caps = Cause::ALL.map(|c| cap(db, &project, c));
        for (cause, value, cap) in [(Cause::Cpu, cpu, caps[0]), (Cause::Mem, mem, caps[1])] {
            let since: Option<i64> = db
                .query_row("SELECT over_since FROM project_weight_alerts WHERE project = ?1 AND cause = ?2", [&project, cause.key()], |r| r.get(0))
                .unwrap_or(None);
            let found = normal(&history(db, &project, working, cause, since.unwrap_or(at))?, since.unwrap_or(now));
            if over(value, cause, found, cap).is_some() {
                status = "over";
                excess.push(against(value, cause, found, cap));
            } else if found.is_some() && status == "learning" {
                status = "normal";
            }
            usual.push(found.map(|n| json!({ "p50": n.p50, "p95": n.p95, "bestWeek": n.best_week })));
        }
        rows.push(json!({
            "project": project, "working": working, "status": status, "at": at,
            "current": { "cpuPct": cpu, "memMB": mem },
            "normal": { "cpuPct": usual[0], "memMB": usual[1] },
            "cap": { "cpuPct": caps[0], "memMB": caps[1] },
            "over": excess,
        }));
    }
    Ok(json!({ "projects": rows }))
}

/// `PUT /api/usage/project-weight`: the ceiling fixed by hand; `null` removes it.
pub(crate) fn set_cap(db: &Connection, project: &str, cpu: Option<f64>, mem: Option<f64>) -> Sql<()> {
    db.execute(
        "INSERT INTO project_weight_caps (project, cpu, mem) VALUES (?1, ?2, ?3) ON CONFLICT (project) DO UPDATE SET cpu = ?2, mem = ?3",
        params![project, cpu, mem],
    )?;
    Ok(())
}

/// How long one sample waits between its two tables.
pub(crate) const WINDOW: Duration = rules::CPU_WINDOW;

#[cfg(test)]
#[path = "project_weight_tests.rs"]
mod tests;
