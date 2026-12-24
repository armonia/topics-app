//! `server/services/model-follow.ts` and its wiring: saved model choices follow
//! the successor model (MSEL-14).
//!
//! `apply_follow` writes columns of tables other slices own (topics, tasks,
//! boards, settings, jobs, activity log) besides its own two
//! (`model_follow_state`, `model_follow_moves`): it takes the writable
//! connection from the caller, which must be the one writer of those tables.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::jsx;
use super::ports::{FollowModels, FollowWindows};

pub const FIRST_RUN_FRESH_MS: i64 = 30 * 24 * 60 * 60_000;
pub const FIRST_CHECK_DELAY_MS: u64 = 2 * 60_000;
pub const CHECK_EVERY_MS: u64 = 6 * 60 * 60_000;
pub const LOT_SIZE: usize = 400;
const CLAUDE_FAMILIES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRow {
    pub id: String,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodexRow {
    pub slug: String,
    pub replacement: Option<String>,
    pub listed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingPin {
    #[serde(rename = "ref")]
    pub reference: String,
    pub from: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FollowedFrom {
    pub from: String,
    pub at: String,
}

#[derive(Debug, Clone, Default)]
pub struct FollowState {
    pub followed: String,
    pub pending: Vec<PendingPin>,
    pub history: Vec<FollowedFrom>,
}

/// Keeps the order of the rows, as the JavaScript `Map` does.
pub type States = Vec<(String, FollowState)>;

#[derive(Debug, Clone, Serialize)]
pub struct FollowStep {
    pub line: String,
    pub vendor: &'static str,
    pub to: String,
    pub from: Vec<String>,
    pub pending: Vec<PendingPin>,
    pub history: Vec<FollowedFrom>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedChat {
    pub session_key: String,
    pub provider: Option<String>,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pin {
    #[serde(rename = "ref")]
    pub reference: String,
    pub table: &'static str,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub value: String,
    pub runtime: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<FollowedChat>,
}

#[derive(Debug, Clone)]
pub struct Move {
    pub pin: Pin,
    pub line: String,
    pub to: String,
}

#[derive(Debug, Default)]
pub struct MovePlan {
    pub moves: Vec<Move>,
    pub deferred: HashMap<String, Vec<PendingPin>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppliedMove {
    #[serde(rename = "ref")]
    pub reference: String,
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<FollowedChat>,
}

#[derive(Debug, Default, Serialize)]
pub struct FollowResult {
    pub counts: Map<String, Value>,
    pub applied: Vec<AppliedMove>,
    pub refused: Vec<Value>,
}

fn leaving(history: &[FollowedFrom], from: &str, at: &str) -> Vec<FollowedFrom> {
    let mut out = history.to_vec();
    if !out.iter().any(|h| h.from == from) {
        out.push(FollowedFrom { from: from.into(), at: at.into() });
    }
    out
}

fn prefix_of(value: &str) -> Option<usize> {
    let colon = value.find(':')?;
    let head = &value.as_bytes()[..colon];
    let ok = head.first()?.is_ascii_lowercase() && head.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
    let rest = &value[colon + 1..];
    (ok && !rest.is_empty() && !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}'])).then_some(colon + 1)
}

/// `(prefix, bare, long)`.
pub fn split_pin(value: &str) -> (&str, &str, bool) {
    let value = jsx::trim(value);
    let (prefix, rest) = value.split_at(prefix_of(value).unwrap_or(0));
    let long = rest.len() >= 4 && rest.is_char_boundary(rest.len() - 4) && rest[rest.len() - 4..].eq_ignore_ascii_case("[1m]");
    (prefix, if long { &rest[..rest.len() - 4] } else { rest }, long)
}

fn same_version(models: &dyn FollowModels, vendor: &str, bare: &str, target: &str) -> bool {
    if vendor == "codex" {
        return bare == target;
    }
    matches!((models.parse_claude_id(bare), models.parse_claude_id(target)), (Some(a), Some(b)) if a == b)
}

fn runtime_of_prefix(prefix: &str) -> &'static str {
    match prefix {
        "claude-code:" => "cli",
        "topics:" => "native",
        "codex:" => "codex",
        _ => "any",
    }
}

fn state<'a>(states: &'a States, line: &str) -> Option<&'a FollowState> {
    states.iter().find(|(l, _)| l == line).map(|(_, s)| s)
}

pub fn plan_claude(models: &dyn FollowModels, rows: &[LiveRow], states: &States, now: i64) -> Vec<FollowStep> {
    let mut steps = Vec::new();
    let at = js::iso_time(now);
    for family in CLAUDE_FAMILIES {
        let mut ordered: Vec<(&LiveRow, i64)> = rows
            .iter()
            .filter_map(|r| models.parse_claude_id(&r.id).filter(|(f, _)| f == family).map(|(_, rank)| (r, rank)))
            .collect();
        ordered.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| jsx::len16(&a.0.id).cmp(&jsx::len16(&b.0.id))));
        let Some(&(newest, rank)) = ordered.first() else { continue };
        let line = format!("claude:{family}");
        let step = |to: &str, from: Vec<String>, pending: Vec<PendingPin>, history: Vec<FollowedFrom>| FollowStep {
            line: line.clone(),
            vendor: "claude",
            to: to.into(),
            from,
            pending,
            history,
        };
        match state(states, &line) {
            None => {
                let predecessor = ordered.iter().find(|(_, r)| *r < rank).map(|(row, _)| row.id.clone());
                let created = newest.created_at.as_deref().and_then(|d| models.date_ms(d));
                let fresh = created.is_some_and(|c| now - c <= FIRST_RUN_FRESH_MS);
                let from: Vec<String> = predecessor.filter(|_| fresh).into_iter().collect();
                let history = from.first().map(|f| FollowedFrom { from: f.clone(), at: at.clone() }).into_iter().collect();
                steps.push(step(&newest.id, from, Vec::new(), history));
            }
            Some(st) => {
                let followed = models.parse_claude_id(&st.followed).map_or(-1, |(_, r)| r);
                if followed < rank {
                    steps.push(step(&newest.id, vec![st.followed.clone()], st.pending.clone(), leaving(&st.history, &st.followed, &at)));
                } else if !st.pending.is_empty() {
                    steps.push(step(&st.followed, Vec::new(), st.pending.clone(), st.history.clone()));
                }
            }
        }
    }
    steps
}

pub fn plan_codex(models: &[CodexRow], states: &States, now: i64) -> Vec<FollowStep> {
    let at = js::iso_time(now);
    let listed: HashSet<&str> = models.iter().filter(|m| m.listed != Some(false)).map(|m| m.slug.as_str()).collect();
    let mut steps = Vec::new();
    for m in models {
        let Some(replacement) = m.replacement.as_deref().filter(|r| !r.is_empty() && listed.contains(r) && *r != m.slug) else { continue };
        let line = format!("codex:{}", m.slug);
        let st = state(states, &line);
        match st {
            Some(st) if st.followed == replacement => {
                if !st.pending.is_empty() {
                    steps.push(FollowStep { line, vendor: "codex", to: st.followed.clone(), from: Vec::new(), pending: st.pending.clone(), history: st.history.clone() });
                }
            }
            _ => steps.push(FollowStep {
                line,
                vendor: "codex",
                to: replacement.into(),
                from: vec![m.slug.clone()],
                pending: st.map(|s| s.pending.clone()).unwrap_or_default(),
                history: leaving(st.map(|s| s.history.as_slice()).unwrap_or_default(), &m.slug, &at),
            }),
        }
    }
    steps
}

pub fn plan_moves(models: &dyn FollowModels, steps: &[FollowStep], pins: &[Pin], cli_has: &HashSet<String>, refused: &HashSet<String>) -> MovePlan {
    struct Candidate<'a> {
        pin: &'a Pin,
        step: &'a FollowStep,
        from: String,
        blocked: bool,
    }
    let mut candidates = Vec::new();
    let mut taken = HashSet::new();
    for step in steps {
        let owed: HashMap<&str, &str> = step.pending.iter().map(|p| (p.reference.as_str(), p.from.as_str())).collect();
        for pin in pins {
            if taken.contains(pin.reference.as_str()) {
                continue;
            }
            let (_, bare, _) = split_pin(&pin.value);
            let from = step.from.iter().find(|f| same_version(models, step.vendor, bare, f)).cloned().or_else(|| {
                owed.get(pin.reference.as_str()).filter(|f| same_version(models, step.vendor, bare, f)).map(|f| f.to_string())
            });
            let Some(from) = from else { continue };
            let other_engine = if step.vendor == "codex" { pin.runtime == "cli" || pin.runtime == "native" } else { pin.runtime == "codex" };
            if other_engine {
                continue;
            }
            taken.insert(pin.reference.as_str());
            let cli_blocked = step.vendor == "claude" && pin.runtime != "native" && !cli_has.contains(&step.to);
            candidates.push(Candidate { pin, step, from, blocked: pin.busy.is_some() || cli_blocked || refused.contains(&step.line) });
        }
    }
    let group = |p: &Pin| p.group.clone().unwrap_or_else(|| p.reference.clone());
    let blocked: HashSet<String> = candidates.iter().filter(|c| c.blocked).map(|c| group(c.pin)).collect();
    let mut plan = MovePlan::default();
    for step in steps.iter().filter(|s| !refused.contains(&s.line)) {
        plan.deferred.insert(step.line.clone(), Vec::new());
    }
    for c in candidates {
        if refused.contains(&c.step.line) {
            continue;
        }
        if blocked.contains(&group(c.pin)) {
            plan.deferred.entry(c.step.line.clone()).or_default().push(PendingPin { reference: c.pin.reference.clone(), from: c.from });
        } else {
            plan.moves.push(Move { pin: c.pin.clone(), line: c.step.line.clone(), to: c.step.to.clone() });
        }
    }
    plan
}

pub fn moved_value(value: &str, to: &str) -> String {
    let (prefix, _, long) = split_pin(value);
    format!("{prefix}{to}{}", if long { "[1m]" } else { "" })
}

fn json_list<T: for<'de> Deserialize<'de>>(text: Option<String>) -> Vec<T> {
    let parsed = text.and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let Some(Value::Array(items)) = parsed else { return Vec::new() };
    items.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect()
}

pub fn read_follow_states(db: &Connection) -> rusqlite::Result<States> {
    let mut query = db.prepare("SELECT line, followed, pending, history FROM model_follow_state")?;
    let rows = query.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, FollowState { followed: r.get(1)?, pending: json_list(r.get(2)?), history: json_list(r.get(3)?) }))
    })?;
    rows.collect()
}

/// line -> ref -> the bare models that ref was moved away from.
pub type MovedFrom = HashMap<String, HashMap<String, Vec<String>>>;

pub fn read_moved_from(db: &Connection) -> rusqlite::Result<MovedFrom> {
    let mut query = db.prepare("SELECT line, ref, from_value FROM model_follow_moves")?;
    let mut rows = query.query([])?;
    let mut out = MovedFrom::new();
    while let Some(r) = rows.next()? {
        let from: String = r.get(2)?;
        out.entry(r.get(0)?).or_default().entry(r.get(1)?).or_default().push(split_pin(&from).1.to_string());
    }
    Ok(out)
}

pub fn unseen_choices(models: &dyn FollowModels, states: &States, pins: &[Pin], moved: &MovedFrom) -> Vec<(String, Vec<PendingPin>)> {
    let mut out = Vec::new();
    for (line, st) in states {
        if st.history.is_empty() {
            continue;
        }
        let vendor = if line.starts_with("codex:") { "codex" } else { "claude" };
        let moves = moved.get(line);
        let owed: HashSet<&str> = st.pending.iter().map(|p| p.reference.as_str()).collect();
        let mut found = Vec::new();
        for pin in pins {
            let Some(created) = pin.created_at.as_deref().filter(|c| !c.is_empty()) else { continue };
            if owed.contains(pin.reference.as_str()) {
                continue;
            }
            let bare = split_pin(&pin.value).1;
            let Some(left) = st.history.iter().find(|h| same_version(models, vendor, bare, &h.from)) else { continue };
            if created >= left.at.as_str() {
                continue;
            }
            let back = moves.and_then(|m| m.get(&pin.reference)).is_some_and(|f| f.iter().any(|f| same_version(models, vendor, f, &left.from)));
            if back {
                continue;
            }
            found.push(PendingPin { reference: pin.reference.clone(), from: left.from.clone() });
        }
        if !found.is_empty() {
            out.push((line.clone(), found));
        }
    }
    out
}

/// A text column of a query that also has nulls.
fn text(row: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<String> {
    Ok(row.get::<_, Option<String>>(at)?.unwrap_or_default())
}

#[derive(Default)]
struct Groups(HashMap<String, String>);

impl Groups {
    fn find(&mut self, key: &str) -> String {
        let mut root = key.to_string();
        while let Some(next) = self.0.get(&root).filter(|n| **n != root) {
            root = next.clone();
        }
        if root != key {
            self.0.insert(key.into(), root.clone());
        }
        root
    }
    fn union(&mut self, a: &str, b: &str) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            self.0.insert(ra, rb);
        }
    }
}

struct Pins(Vec<Pin>);

impl Pins {
    #[allow(clippy::too_many_arguments)]
    fn push(&mut self, table: &'static str, key: &str, field: Option<&str>, value: String, runtime: &'static str, busy: Option<&'static str>, created_at: Option<String>, chat: Option<FollowedChat>) {
        if jsx::trim(&value).is_empty() {
            return;
        }
        let reference = [Some(table), Some(key), field].into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(":");
        self.0.push(Pin { reference, table, key: key.into(), field: field.map(str::to_string), value, runtime, busy, group: None, created_at, chat });
    }
}

fn runtime_of(value: &str) -> &'static str {
    runtime_of_prefix(split_pin(value).0)
}

/// Every place a model choice is saved.
pub fn collect_pins(db: &Connection, in_flight: &HashSet<String>) -> rusqlite::Result<Vec<Pin>> {
    let mut pins = Pins(Vec::new());
    let settings = db
        .query_row("SELECT claude_model, codex_model FROM app_settings WHERE id = 1", [], |r| Ok((text(r, 0)?, text(r, 1)?)))
        .optional()?;
    if let Some((claude, codex)) = settings {
        pins.push("app_settings", "claude_model", None, claude, "any", None, None, None);
        pins.push("app_settings", "codex_model", None, codex, "codex", None, None, None);
    }
    let mut cards: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut link = |sql: &str| -> rusqlite::Result<()> {
        let mut query = db.prepare(sql)?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            cards.entry(r.get(2)?).or_default().push((r.get(0)?, text(r, 1)?));
        }
        Ok(())
    };
    link("SELECT id, status, assigned_topic_id AS topic FROM tasks WHERE archived = 0 AND status != 'done' AND assigned_topic_id IS NOT NULL")?;
    link("SELECT t.id, t.status, b.assigned_topic_id AS topic FROM tasks t JOIN tasks b ON b.id = t.blocked_by_task_id
      WHERE t.archived = 0 AND t.status != 'done' AND t.reuse_blocker_context = 1 AND b.assigned_topic_id IS NOT NULL")?;
    let mut closed = HashSet::new();
    {
        let mut query = db.prepare("SELECT DISTINCT assigned_topic_id AS topic FROM tasks WHERE (archived = 1 OR status = 'done') AND assigned_topic_id IS NOT NULL")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            closed.insert(r.get::<_, String>(0)?);
        }
    }
    let mut groups = Groups::default();
    {
        let mut query = db.prepare("SELECT id, model, provider, session_key, archived, created_at FROM topics WHERE model IS NOT NULL AND model != ''")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let model = text(r, 1)?;
            let provider: Option<String> = r.get(2)?;
            let session_key = text(r, 3)?;
            let archived = r.get::<_, Option<i64>>(4)?.unwrap_or(0) != 0;
            let own = cards.get(&id).map(Vec::as_slice).unwrap_or_default();
            if archived && own.is_empty() && closed.contains(&id) {
                continue;
            }
            let mut runtime = runtime_of(&model);
            if runtime == "any" {
                runtime = match provider.as_deref() {
                    Some("claude-code") => "cli",
                    Some("topics") => "native",
                    Some("codex") => "codex",
                    _ => "any",
                };
            }
            let busy = if in_flight.contains(&session_key) {
                Some("turn_in_flight")
            } else {
                own.iter().any(|(_, status)| status == "in_progress").then_some("card_in_progress")
            };
            for (task, _) in own {
                groups.union(&format!("topics:{id}"), &format!("card:{task}"));
            }
            let chat = FollowedChat { session_key, provider, archived };
            pins.push("topics", &id, None, model, runtime, busy, Some(text(r, 5)?), Some(chat));
        }
    }
    {
        let mut query = db.prepare("SELECT id, model, status, created_at FROM tasks WHERE archived = 0 AND status != 'done' AND model IS NOT NULL AND model != ''")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let model = text(r, 1)?;
            groups.union(&format!("tasks:{id}"), &format!("card:{id}"));
            let busy = (text(r, 2)? == "in_progress").then_some("card_in_progress");
            let runtime = runtime_of(&model);
            pins.push("tasks", &id, None, model, runtime, busy, Some(text(r, 3)?), None);
        }
    }
    {
        let mut query = db.prepare("SELECT f.task_id, f.from_model, f.to_model, t.status, t.created_at FROM task_fallback_moves f JOIN tasks t ON t.id = f.task_id
      WHERE t.archived = 0 AND t.status != 'done'")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let task: String = r.get(0)?;
            let busy = (text(r, 3)? == "in_progress").then_some("card_in_progress");
            for (field, value) in [("from_model", text(r, 1)?), ("to_model", text(r, 2)?)] {
                if value.is_empty() {
                    continue;
                }
                groups.union(&format!("task_fallback_moves:{task}:{field}"), &format!("card:{task}"));
                let runtime = runtime_of(&value);
                pins.push("task_fallback_moves", &task, Some(field), value, runtime, busy, Some(text(r, 4)?), None);
            }
        }
    }
    for (table, sql) in [
        ("board_settings", "SELECT project_id, dispatch_model FROM board_settings WHERE dispatch_model IS NOT NULL AND dispatch_model != ''"),
        ("agent_profiles", "SELECT id, model_preference FROM agent_profiles WHERE model_preference IS NOT NULL AND model_preference != ''"),
    ] {
        let mut query = db.prepare(sql)?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let value = text(r, 1)?;
            let runtime = runtime_of(&value);
            pins.push(table, &r.get::<_, String>(0)?, None, value, runtime, None, None, None);
        }
    }
    {
        let mut query = db.prepare("SELECT scope, reviewer_models FROM board_workflow_rules WHERE reviewer_models IS NOT NULL AND reviewer_models != ''")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let scope: String = r.get(0)?;
            let Ok(parsed) = serde_json::from_str::<Value>(&text(r, 1)?) else { continue };
            let entries: Vec<(String, Value)> = match parsed {
                Value::Object(map) => map.into_iter().collect(),
                Value::Array(list) => list.into_iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
                _ => continue,
            };
            for (field, value) in entries {
                if let Value::String(value) = value {
                    let runtime = runtime_of(&value);
                    pins.push("board_workflow_rules", &scope, Some(&field), value, runtime, None, None, None);
                }
            }
        }
    }
    {
        let mut query = db.prepare("SELECT id, json_extract(action_json, '$.model') AS model, created_at FROM scheduled_jobs
      WHERE deleted_at IS NULL AND json_extract(action_json, '$.kind') IN ('agent', 'card') AND json_type(action_json, '$.model') = 'text'")?;
        let mut rows = query.query([])?;
        while let Some(r) = rows.next()? {
            let value = text(r, 1)?;
            let runtime = runtime_of(&value);
            pins.push("scheduled_jobs", &r.get::<_, String>(0)?, Some("model"), value, runtime, None, Some(text(r, 2)?), None);
        }
    }
    let readable = db.query_row("SELECT model FROM readable_view_settings WHERE id = 1", [], |r| text(r, 0)).optional()?;
    if let Some(model) = readable.filter(|m| !m.is_empty()) {
        let runtime = runtime_of(&model);
        pins.push("readable_view_settings", "1", None, model, runtime, None, None, None);
    }
    let mut pins = pins.0;
    for pin in &mut pins {
        pin.group = Some(groups.find(&pin.reference));
    }
    Ok(pins)
}

/// Lots of `size` moves at most; a group is never cut in two.
pub fn lots_of(moves: &[Move], size: usize) -> Vec<Vec<Move>> {
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Move>> = HashMap::new();
    for m in moves {
        let key = m.pin.group.clone().unwrap_or_else(|| m.pin.reference.clone());
        if !groups.contains_key(&key) {
            order.push(key.clone());
        }
        groups.entry(key).or_default().push(m.clone());
    }
    let mut lots = Vec::new();
    let mut lot: Vec<Move> = Vec::new();
    for key in order {
        let group = groups.remove(&key).unwrap_or_default();
        if !lot.is_empty() && lot.len() + group.len() > size {
            lots.push(std::mem::take(&mut lot));
        }
        lot.extend(group);
    }
    if !lot.is_empty() {
        lots.push(lot);
    }
    lots
}

/// Writes one choice only while the row still says what was read.
fn move_one(db: &Connection, pin: &Pin, next: &str) -> rusqlite::Result<bool> {
    let field = pin.field.as_deref().unwrap_or_default();
    let changed = match pin.table {
        "board_workflow_rules" | "scheduled_jobs" => {
            let (read, write) = if pin.table == "scheduled_jobs" {
                ("SELECT action_json FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL", "UPDATE scheduled_jobs SET action_json = ? WHERE id = ?")
            } else {
                ("SELECT reviewer_models FROM board_workflow_rules WHERE scope = ?", "UPDATE board_workflow_rules SET reviewer_models = ? WHERE scope = ?")
            };
            let current = db.query_row(read, [&pin.key], |r| r.get::<_, Option<String>>(0)).optional()?.flatten().unwrap_or_default();
            let Ok(mut value) = serde_json::from_str::<Value>(&current) else { return Ok(false) };
            let name = if pin.table == "scheduled_jobs" { "model" } else { field };
            let slot = match &mut value {
                Value::Object(map) => map.get_mut(name),
                Value::Array(list) => name.parse::<usize>().ok().and_then(|i| list.get_mut(i)),
                _ => None,
            };
            let Some(slot) = slot.filter(|s| s.as_str() == Some(&pin.value)) else { return Ok(false) };
            *slot = json!(next);
            db.execute(write, params![js::stringify(&value), pin.key])?
        }
        "task_fallback_moves" => {
            let col = if field == "from_model" { "from_model" } else { "to_model" };
            db.execute(&format!("UPDATE task_fallback_moves SET {col} = ? WHERE task_id = ? AND {col} = ?"), params![next, pin.key, pin.value])?
        }
        "app_settings" => {
            let col = if pin.key == "codex_model" { "codex_model" } else { "claude_model" };
            db.execute(&format!("UPDATE app_settings SET {col} = ? WHERE id = 1 AND {col} = ?"), params![next, pin.value])?
        }
        table => {
            let (col, key) = match table {
                "board_settings" => ("dispatch_model", "project_id"),
                "agent_profiles" => ("model_preference", "id"),
                _ => ("model", "id"),
            };
            db.execute(&format!("UPDATE {table} SET {col} = ? WHERE {key} = ? AND {col} = ?"), params![next, pin.key, pin.value])?
        }
    };
    Ok(changed > 0)
}

pub fn describe_counts(counts: &Map<String, Value>) -> String {
    if counts.is_empty() {
        return "nothing".into();
    }
    counts.iter().map(|(t, n)| format!("{t} {n}")).collect::<Vec<_>>().join(", ")
}

fn write_lot(db: &Connection, lot: &[Move], now: &str, result: &mut FollowResult) -> rusqlite::Result<()> {
    for m in lot {
        let next = moved_value(&m.pin.value, &m.to);
        if move_one(db, &m.pin, &next)? {
            let count = result.counts.get(m.pin.table).and_then(Value::as_i64).unwrap_or(0) + 1;
            result.counts.insert(m.pin.table.into(), json!(count));
            result.applied.push(AppliedMove { reference: m.pin.reference.clone(), from: m.pin.value.clone(), to: next.clone(), chat: m.pin.chat.clone() });
            db.execute(
                "INSERT INTO model_follow_moves (line, ref, from_value, to_value, moved_at) VALUES (?, ?, ?, ?, ?)",
                params![m.line, m.pin.reference, m.pin.value, next, now],
            )?;
        }
    }
    Ok(())
}

pub fn apply_follow(db: &mut Connection, steps: &[FollowStep], plan: &MovePlan, now: &str, new_id: &str, between: &mut dyn FnMut()) -> rusqlite::Result<FollowResult> {
    let mut result = FollowResult::default();
    let mut lots = lots_of(&plan.moves, LOT_SIZE);
    let last = lots.pop().unwrap_or_default();
    for lot in &lots {
        let tx = db.transaction()?;
        write_lot(&tx, lot, now, &mut result)?;
        tx.commit()?;
        between();
    }
    let tx = db.transaction()?;
    write_lot(&tx, &last, now, &mut result)?;
    for step in steps {
        let pending = plan.deferred.get(&step.line).cloned().unwrap_or_default();
        tx.execute(
            "INSERT INTO model_follow_state (line, followed, pending, history, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(line) DO UPDATE SET followed = excluded.followed, pending = excluded.pending, history = excluded.history, updated_at = excluded.updated_at",
            params![step.line, step.to, js::stringify(&json!(pending)), js::stringify(&json!(step.history)), now],
        )?;
    }
    if !result.applied.is_empty() {
        tx.execute(
            "INSERT INTO activity_log (id, timestamp, category, level, title, detail, metadata) VALUES (?, ?, 'models', 'info', ?, ?, ?)",
            params![new_id, now, "saved model choices followed the successor model", describe_counts(&result.counts), js::stringify(&json!({ "counts": result.counts }))],
        )?;
    }
    tx.commit()?;
    Ok(result)
}

/// `runModelFollow`: one check.
pub fn run_model_follow(db: &mut Connection, models: &dyn FollowModels) -> Result<FollowResult, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let rows = models.live_rows()?;
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let cli: HashSet<String> = models.cli_models(&ids)?.into_iter().collect();
    let mut states = read_follow_states(db).map_err(err)?;
    let now = models.now_ms();
    let codex = models.codex_models();
    let plan_all = |states: &States| {
        let mut steps = plan_claude(models, &rows, states, now);
        steps.extend(plan_codex(&codex, states, now));
        steps
    };
    let mut steps = plan_all(&states);
    if steps.is_empty() && !states.iter().any(|(_, s)| !s.history.is_empty()) {
        return Ok(FollowResult::default());
    }
    let pins = collect_pins(db, &models.in_flight_session_keys()).map_err(err)?;
    let unseen = unseen_choices(models, &states, &pins, &read_moved_from(db).map_err(err)?);
    if !unseen.is_empty() {
        for (line, found) in unseen {
            if let Some((_, st)) = states.iter_mut().find(|(l, _)| *l == line) {
                st.pending.extend(found);
            }
        }
        steps = plan_all(&states);
    }
    if steps.is_empty() {
        return Ok(FollowResult::default());
    }
    let mut first = plan_moves(models, &steps, &pins, &cli, &HashSet::new());
    let mut refused = Vec::new();
    let mut kept = Vec::new();
    for step in &steps {
        if step.vendor == "claude" && first.moves.iter().any(|m| m.line == step.line) {
            let status = models.probe(&step.to)?;
            if status != 200 {
                refused.push(json!({ "line": step.line, "model": step.to, "status": status }));
                let shown = if status == 0 { "nothing".to_string() } else { status.to_string() };
                eprintln!("[model-follow] {} answered {shown} on this account: {} keeps its choices, retried at the next check", step.to, step.line);
                continue;
            }
        }
        kept.push(step.clone());
    }
    let refused_lines: HashSet<String> = refused.iter().filter_map(|r| r["line"].as_str().map(str::to_string)).collect();
    if !refused_lines.is_empty() {
        first = plan_moves(models, &steps, &pins, &cli, &refused_lines);
    }
    let mut result = apply_follow(db, &kept, &first, &js::iso_time(now), &models.new_id(), &mut || {}).map_err(err)?;
    result.refused = refused;
    Ok(result)
}

/// `announce` of the wiring: what open clients hear about the rows that moved.
pub fn announce(windows: &dyn FollowWindows, applied: &[AppliedMove]) {
    let mut tables = HashSet::new();
    for m in applied {
        let mut parts = m.reference.split(':');
        let table = parts.next().unwrap_or_default();
        let key = parts.next().unwrap_or_default();
        tables.insert(table);
        let outcome = match table {
            "topics" => match &m.chat {
                Some(chat) if chat.archived => windows.refresh_model(chat.provider.as_deref(), &chat.session_key),
                _ => match windows.topic(key) {
                    Ok(Some(topic)) => {
                        let provider = topic["provider"].as_str().map(str::to_string);
                        let session = topic["sessionKey"].as_str().unwrap_or_default().to_string();
                        windows.broadcast(json!({ "type": "topic:updated", "topic": topic }));
                        windows.refresh_model(provider.as_deref(), &session)
                    }
                    Ok(None) => Ok(()),
                    Err(e) => Err(e),
                },
            },
            "tasks" => windows.announce_task(key),
            "board_settings" => windows.announce_board(key),
            _ => Ok(()),
        };
        if let Err(error) = outcome {
            eprintln!("[model-follow] could not announce {}: {error}", m.reference);
        }
    }
    if tables.contains("app_settings") {
        for name in ["claude-code", "topics", "claude", "codex"] {
            windows.invalidate_snapshot(name);
        }
    }
}

/// `check` of the wiring: only the server that may resume writes.
pub fn check(db: &mut Connection, models: &dyn FollowModels, windows: &dyn FollowWindows) {
    if windows.resume_refused() {
        return;
    }
    match run_model_follow(db, models) {
        Ok(result) if !result.applied.is_empty() => announce(windows, &result.applied),
        Ok(_) => {}
        Err(error) => eprintln!("[model-follow] check skipped: {error}"),
    }
}
