//! The one sum (`server/attention/compose.ts`): a subject's inputs in, its state
//! out. With it the other pure pieces: `aging.ts`, `dock-badge.ts`,
//! `process-end.ts` and the external wait kinds of `shared/attention.ts`.

use serde_json::{Map, Value};

use super::js::{parse_date, text, truthy};

/// The tasks in flight of a subject: task id to what it is.
pub type TaskMap = Map<String, Value>;

pub const EXTERNAL_WAIT_KINDS: [&str; 5] = ["card-wait", "local", "mail", "pr", "scheduled"];

/// How long a pane stays in front before it counts as seen.
pub const SEEN_DWELL_MS: i64 = 1200;

pub fn is_external_wait_kind(kind: &str) -> bool {
    EXTERNAL_WAIT_KINDS.contains(&kind)
}

pub(crate) fn kind_of(task: &Value) -> &str {
    task.get("kind").and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn is_recurring(task: &Value) -> bool {
    truthy(task.get("recurring"))
}

/// Tasks that keep the subject waiting: a recurring cron is a calendar.
pub fn counting_task_count(background: &TaskMap) -> usize {
    background.values().filter(|t| !is_recurring(t)).count()
}

/// The counting ones without the external waits.
pub fn process_counting_task_count(background: &TaskMap) -> usize {
    background.values().filter(|t| !is_recurring(t) && !is_external_wait_kind(kind_of(t))).count()
}

/// The last turn closed after the person last looked. `last_turn`: `{id, outcome, at, detail?, late?}`.
pub fn is_turn_unseen(last_turn: Option<&Map<String, Value>>, seen_at: Option<&str>) -> bool {
    let Some(turn) = last_turn else { return false };
    match seen_at {
        None | Some("") => true,
        Some(seen) => text(turn, "at").unwrap_or("") > seen,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Hold {
    /// `question`, `permission` or `plan`.
    pub kind: String,
    pub id: String,
    pub text: Option<String>,
    pub since: String,
}

#[derive(Debug, Clone)]
pub struct Card {
    /// `review` or `parked`.
    pub status: String,
    pub since: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Inputs<'a> {
    pub archived: bool,
    pub deleted: bool,
    pub closed: bool,
    pub dispatched: bool,
    /// Open waits by source, in the order they were opened.
    pub holds: Vec<&'a Hold>,
    pub card: Option<&'a Card>,
    pub turn_open: bool,
    pub last_turn: Option<&'a Map<String, Value>>,
    pub seen_at: Option<&'a str>,
    pub background: Option<&'a TaskMap>,
    pub background_grace: bool,
    pub quiet: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Composition {
    pub state: &'static str,
    pub reason: Option<String>,
    pub outcome: Option<&'static str>,
    pub detail: Option<String>,
    /// The fact behind a lit state: a new cause is a new epoch.
    pub cause: Option<String>,
}

const IDLE: Composition = Composition { state: "idle", reason: None, outcome: None, detail: None, cause: None };
const WORKING: Composition = Composition { state: "working", reason: None, outcome: None, detail: None, cause: None };

pub fn compose_attention(i: &Inputs) -> Composition {
    if i.archived || i.deleted || i.closed || i.dispatched {
        return IDLE;
    }
    // The oldest open wait: whoever asked first is answered first.
    let mut first: Option<&Hold> = None;
    for hold in &i.holds {
        if first.is_none_or(|f| hold.since < f.since) {
            first = Some(hold);
        }
    }
    if let Some(hold) = first {
        return Composition {
            state: "needs-you",
            reason: Some(hold.kind.clone()),
            outcome: None,
            detail: hold.text.clone(),
            cause: Some(format!("hold:{}:{}", hold.kind, hold.id)),
        };
    }
    if let Some(card) = i.card {
        return Composition {
            state: "needs-you",
            reason: Some(card.status.clone()),
            outcome: None,
            detail: card.detail.clone(),
            cause: Some(format!("card:{}:{}", card.status, card.since)),
        };
    }
    if i.turn_open {
        return WORKING;
    }
    let counting = i.background.map(counting_task_count).unwrap_or(0) > 0 || i.background_grace;
    if i.quiet {
        return if counting { WORKING } else { IDLE };
    }
    let unseen = is_turn_unseen(i.last_turn, i.seen_at);
    let finished = |outcome: &'static str| {
        let turn = i.last_turn?;
        Some(Composition {
            state: "finished",
            reason: None,
            outcome: Some(outcome),
            detail: text(turn, "detail").map(str::to_string),
            cause: Some(format!("turn:{outcome}:{}", text(turn, "id").unwrap_or(""))),
        })
    };
    if unseen && i.last_turn.and_then(|t| text(t, "outcome")) == Some("error") {
        return finished("error").unwrap_or(IDLE);
    }
    if counting {
        return WORKING;
    }
    if unseen {
        return finished("done").unwrap_or(IDLE);
    }
    IDLE
}

/// Lit: on every count, in the inbox, on the Dock.
pub fn is_lit(state: &str) -> bool {
    state == "needs-you" || state == "finished"
}

/// `agedFinished`: the finished snapshots older than `after_hours`.
pub fn aged_finished(rows: &[Value], now_ms: i64, after_hours: f64) -> Vec<Value> {
    if after_hours.is_nan() || after_hours <= 0.0 {
        return Vec::new();
    }
    let limit = after_hours * 3_600_000.0;
    rows.iter()
        .filter(|r| r["state"] == "finished" && truthy(r.get("lit")))
        .filter(|r| r["since"].as_str().and_then(parse_date).is_some_and(|since| (now_ms - since) as f64 >= limit))
        .cloned()
        .collect()
}

/// `badgeCount`: the push badge counts the one list of what waits, so the phone says the number of the bell and of the
/// board. `needs-you` counts every row, `lit` (the default) the ones the bell counts, a card once whatever it asks.
pub fn badge_count(mode: &str, rows: &[Value], now: i64) -> i64 {
    if mode == "needs-you" {
        return rows.len() as i64;
    }
    let one = |r: &&Value| r["taskId"].as_str().filter(|t| r["source"] == "card" && !t.is_empty()).or(r["key"].as_str()).unwrap_or("").to_string();
    let counted = rows.iter().filter(|r| super::needs_you::counts_on_bell(r, now)).map(|r| one(&r));
    counted.collect::<std::collections::HashSet<_>>().len() as i64
}

#[derive(Debug, Clone, Default)]
pub struct ProcessEnd {
    /// `session-end`, `pty-exit`, `cli-exit`, `reaper`, `lifetime-cap`, `crash`, `swap-kill` or `restart`.
    pub cause: String,
    pub by_person: bool,
    pub resumes: bool,
    pub turn_closed_by_route: bool,
    pub commands_owed: bool,
    pub subagents_owed: bool,
}

impl ProcessEnd {
    pub fn from_value(v: &Value) -> Self {
        let flag = |k: &str| truthy(v.get(k));
        Self {
            cause: v["cause"].as_str().unwrap_or("").to_string(),
            by_person: flag("byPerson"),
            resumes: flag("resumes"),
            turn_closed_by_route: flag("turnClosedByRoute"),
            commands_owed: flag("commandsOwed"),
            subagents_owed: flag("subagentsOwed"),
        }
    }
}

/// The tasks a process's end leaves in the map.
pub fn survivors_of_process_end(background: &TaskMap, end: &ProcessEnd) -> TaskMap {
    let restart = end.cause == "restart";
    let mut out = Map::new();
    if !restart || end.commands_owed {
        for (id, t) in background.iter().filter(|(_, t)| kind_of(t) == "command") {
            out.insert(id.clone(), t.clone());
        }
    }
    if !restart || end.subagents_owed {
        if let Some(t) = background.get("subagent").filter(|t| truthy(Some(t))) {
            out.insert("subagent".into(), t.clone());
        }
    }
    for (id, t) in background.iter().filter(|(_, t)| is_external_wait_kind(kind_of(t))) {
        out.insert(id.clone(), t.clone());
    }
    out
}

/// How many counting tasks died with the process.
pub fn lost_with_process(background: &TaskMap, survivors: &TaskMap, end: &ProcessEnd) -> usize {
    let restart = end.cause == "restart";
    background
        .iter()
        .filter(|(id, t)| !survivors.contains_key(*id) && !(restart && (kind_of(t) == "wake" || id.as_str() == "subagent")) && !is_recurring(t))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn map(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn the_first_rule_that_applies_wins() {
        let turn = map(json!({ "id": "m1", "outcome": "done", "at": "2026-01-02T00:00:00.000Z" }));
        let tasks = map(json!({ "a": { "kind": "bash" }, "c": { "kind": "cron", "recurring": true } }));
        let mut i = Inputs { last_turn: Some(&turn), background: Some(&tasks), ..Default::default() };
        assert_eq!(compose_attention(&i).state, "working");
        i.background = None;
        assert_eq!(compose_attention(&i).cause.as_deref(), Some("turn:done:m1"));
        i.seen_at = Some("2026-01-02T00:00:00.000Z");
        assert_eq!(compose_attention(&i).state, "idle");
        let late = Hold { kind: "plan".into(), id: "b".into(), text: None, since: "2".into() };
        let early = Hold { kind: "question".into(), id: "a".into(), text: None, since: "1".into() };
        i.holds = vec![&late, &early];
        assert_eq!(compose_attention(&i).cause.as_deref(), Some("hold:question:a"));
        i.archived = true;
        assert_eq!(compose_attention(&i).state, "idle");
    }

    #[test]
    fn a_restart_keeps_what_does_not_live_in_the_cli() {
        let tasks = map(json!({ "command": { "kind": "command" }, "subagent": { "kind": "subagent" }, "m": { "kind": "mail" }, "b": { "kind": "bash" }, "w": { "kind": "wake" } }));
        let end = ProcessEnd { cause: "restart".into(), ..Default::default() };
        let left = survivors_of_process_end(&tasks, &end);
        assert_eq!(left.keys().collect::<Vec<_>>(), ["m"]);
        assert_eq!(lost_with_process(&tasks, &left, &end), 2);
    }

    #[test]
    fn only_old_finished_rows_age() {
        let rows = [json!({ "state": "finished", "lit": true, "since": "1970-01-01T00:00:00.000Z" }), json!({ "state": "needs-you", "lit": true, "since": "1970-01-01T00:00:00.000Z" })];
        assert_eq!(aged_finished(&rows, 3_600_000, 1.0).len(), 1);
        assert!(aged_finished(&rows, 3_600_000, 0.0).is_empty());
        let card = |key: &str, class: &str, task: &str| json!({ "source": "card", "reason": "question", "key": key, "class": class, "taskId": task, "since": 1 });
        let waits = [
            card("q1", "visual", "a"),
            card("q2", "money", "a"),
            card("task:b", "irreversible", "b"),
            // Not the person's: a technical question, no class, a decision older than seven days, a park, a stale entry.
            card("task:c", "technical", "c"),
            json!({ "source": "card", "reason": "review", "key": "task:d", "class": null, "taskId": "d" }),
            card("task:e", "decision", "e"),
            json!({ "source": "card", "reason": "parked", "key": "task:f", "class": "money" }),
            json!({ "source": "entry", "reason": "decision", "key": "entry:g", "since": 1, "due": null }),
        ];
        assert_eq!(badge_count("needs-you", &waits, 700_000_000), 8);
        assert_eq!(badge_count("lit", &waits, 700_000_000), 2);
        assert_eq!(badge_count("lit", &waits, 600_000_000), 4, "a decision and an entry not yet seven days old count");
    }
}
