//! The attention store (`server/attention/store.ts`): the only writer of
//! `subject_attention`. Timers are deadlines: whoever owns the store asks
//! [`AttentionStore::next_timer`] and calls [`AttentionStore::run_timers`].

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, types::ValueRef, Connection, Row};

use super::background::TaskChange;
use super::compose::*;
use super::entry::{Entry, LiveCard, LiveInputs, SavedRow};
use super::js::{iso, or_null, parse_date, string_of, text, truthy};
use crate::notices::routing::{route_notice, NoticePreference};
use crate::notices::types::notice_type_of_subject;
use crate::api::{task_id_of_subject, terminal_id_of_subject, topic_id_of_subject};
use crate::ports::AttentionPorts;

/// `TurnEnd`: how a turn closed.
#[derive(Debug, Clone, Default)]
pub struct TurnEnd {
    pub turn_id: Option<String>,
    /// `done`, `error`, or nothing to announce.
    pub outcome: Option<String>,
    pub detail: Option<String>,
    /// The tasks the turn left in flight, when the caller knows them.
    pub background: Option<TaskMap>,
    /// An error the system resumes by itself.
    pub resumes: bool,
    pub at: Option<String>,
}

impl TurnEnd {
    pub fn from_value(v: &Value) -> Self {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Self {
            turn_id: s("turnId"),
            outcome: s("outcome").filter(|o| !o.is_empty()),
            detail: s("detail"),
            background: v.get("background").and_then(Value::as_object).cloned(),
            resumes: truthy(v.get("resumes")),
            at: s("at"),
        }
    }
}

/// What the store re-reads at every start (`AttentionBootReader`).
pub trait BootReader {
    /// Is the process that holds this subject's tasks still alive?
    fn live_process(&self, _subject: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn command_owed(&self, _subject: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn subagent_owed(&self, _subject: &str) -> Result<bool, String> {
        Ok(false)
    }
    /// Is the plan panel of this call still unanswered on its row?
    fn plan_waiting(&self, _subject: &str, _tool_call_id: &str) -> Result<bool, String> {
        Ok(false)
    }
    /// Cards in review or parked: `{taskId, status, since?, detail?, projectId?, title?}`.
    fn cards(&self) -> Result<Vec<Value>, String> {
        Ok(Vec::new())
    }
    fn archived(&self, _subjects: &[String]) -> Result<HashSet<String>, String> {
        Ok(HashSet::new())
    }
    fn closed(&self, _subjects: &[String]) -> Result<HashSet<String>, String> {
        Ok(HashSet::new())
    }
    fn dispatched(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct Recompose {
    live: bool,
    boot: bool,
    turn_closed: bool,
    force: bool,
}

const LIVE: Recompose = Recompose { live: true, boot: false, turn_closed: false, force: false };
const NOT_LIVE: Recompose = Recompose { live: false, boot: false, turn_closed: false, force: false };

/// More than the hooks still on their way.
const FINISHED_KEEP: usize = 64;
const BOOT_FRAMES_MAX: usize = 20;
/// What a window holds for a quiet subject: nothing.
const NOT_LISTED: &str = "not-listed";
/// On a saved turn: it answered the agent that runs this sub-agent, which got the result.
const FOR_PARENT: &str = "forParent";

struct Dwell {
    subject: String,
    timer: Option<(i64, u64)>,
}

#[derive(Default)]
struct Entries {
    list: Vec<Entry>,
    at: HashMap<String, usize>,
}

impl Entries {
    fn clear(&mut self) {
        self.list.clear();
        self.at.clear();
    }
    fn push(&mut self, e: Entry) -> usize {
        let i = self.list.len();
        self.at.insert(e.row.subject.clone(), i);
        self.list.push(e);
        i
    }
}

/// What a socket has in front.
#[derive(Debug, Clone)]
pub struct Focus {
    pub subject: Option<String>,
    pub awake: bool,
    /// A click of the person, not a layout the window restored.
    pub chosen: bool,
}

pub type TasksObserver = Box<dyn FnMut(&str) + Send>;
pub type BadgeSource = Box<dyn Fn() -> Result<i64, String> + Send>;

pub struct AttentionStore {
    ports: Box<dyn AttentionPorts>,
    /// How long an emptied background waits for the wake's turn.
    pub grace_ms: i64,
    /// How long a chosen sub-agent stays in front before it counts as engaged.
    pub engage_dwell_ms: i64,
    entries: Entries,
    /// The table of a store held in memory: what survives a simulated restart.
    memory: Vec<SavedRow>,
    loaded_from: Option<Option<u64>>,
    focus: HashMap<String, Focus>,
    dwells: HashMap<String, Dwell>,
    badge_source: Option<BadgeSource>,
    tasks_emptied: Option<TasksObserver>,
    boot_news: Option<Vec<usize>>,
    armed: u64,
}

fn column(row: &Row, name: &str) -> Value {
    match row.get_ref(name) {
        Ok(ValueRef::Integer(n)) => json!(n),
        Ok(ValueRef::Real(n)) => json!(n),
        Ok(ValueRef::Text(t)) => json!(String::from_utf8_lossy(t)),
        _ => Value::Null,
    }
}

fn read_row(r: &Row) -> (SavedRow, bool) {
    let opt = |name: &str| match column(r, name) {
        Value::Null => None,
        v => Some(string_of(&v)),
    };
    let number = |name: &str| match column(r, name) {
        Value::Number(n) => n.as_i64().unwrap_or_else(|| n.as_f64().unwrap_or(0.0) as i64),
        Value::String(s) => s.trim().parse().unwrap_or(0),
        _ => 0,
    };
    let json_object = |name: &str| opt(name).and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.as_object().cloned());
    let state = string_of(&column(r, "state"));
    let renamed = state == "background";
    let row = SavedRow {
        subject: string_of(&column(r, "subject")),
        state: if renamed { "working".into() } else { state },
        reason: opt("reason"),
        outcome: opt("outcome"),
        detail: opt("detail"),
        since: string_of(&column(r, "since")),
        epoch: number("epoch"),
        epoch_cause: opt("epoch_cause"),
        seen_epoch: number("seen_epoch"),
        last_turn: json_object("last_turn"),
        seen_at: opt("seen_at"),
        background: json_object("background").unwrap_or_default(),
        asked_at: opt("asked_at"),
        updated_at: string_of(&column(r, "updated_at")),
    };
    (row, renamed)
}

fn load_rows(db: &Connection) -> topics_server_core::rusqlite::Result<Vec<(SavedRow, bool)>> {
    let mut statement = db.prepare("SELECT * FROM subject_attention")?;
    let rows = statement.query_map([], |r| Ok(read_row(r)))?.collect();
    rows
}

fn write_row(db: &Connection, row: &SavedRow) -> topics_server_core::rusqlite::Result<usize> {
    db.execute(
        "INSERT INTO subject_attention
           (subject, state, reason, outcome, detail, since, epoch, epoch_cause, seen_epoch, last_turn, seen_at, background, asked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subject) DO UPDATE SET
           state = excluded.state, reason = excluded.reason, outcome = excluded.outcome, detail = excluded.detail,
           since = excluded.since, epoch = excluded.epoch, epoch_cause = excluded.epoch_cause,
           seen_epoch = excluded.seen_epoch, last_turn = excluded.last_turn, seen_at = excluded.seen_at,
           background = excluded.background, asked_at = excluded.asked_at, updated_at = excluded.updated_at",
        params![
            row.subject, row.state, row.reason, row.outcome, row.detail, row.since, row.epoch, row.epoch_cause, row.seen_epoch,
            row.last_turn.as_ref().map(|t| stringify(&Value::Object(t.clone()))),
            row.seen_at,
            (!row.background.is_empty()).then(|| stringify(&Value::Object(row.background.clone()))),
            row.asked_at,
            row.updated_at
        ],
    )
}

/// `at`, or one millisecond past `prev` when the clock has not moved.
fn after(prev: Option<&str>, at: &str) -> String {
    match prev {
        Some(prev) if !prev.is_empty() && at <= prev => parse_date(prev).map(|ms| iso(ms + 1)).unwrap_or_else(|| at.to_string()),
        _ => at.to_string(),
    }
}

fn later_of(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (a.filter(|a| !a.is_empty()), b.filter(|b| !b.is_empty())) {
        (None, _) => b.map(str::to_string),
        (Some(a), None) => Some(a.to_string()),
        (Some(a), Some(b)) => Some(if a > b { a } else { b }.to_string()),
    }
}

fn task_list(map: &TaskMap) -> Vec<Value> {
    let ordered: Value = serde_json::from_str(&stringify(&Value::Object(map.clone()))).unwrap_or(Value::Null);
    let keys: Vec<String> = ordered.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    keys.iter()
        .filter_map(|id| {
            let mut out = Map::from_iter([("id".to_string(), json!(id))]);
            if let Some(task) = map.get(id)?.as_object() {
                out.extend(task.clone());
            }
            Some(Value::Object(out))
        })
        .collect()
}

/// A wait ends as `processCountingTaskCount` of a map that may be absent.
fn is_quiet(s: &Value) -> bool {
    s["state"] == "idle" && !truthy(s.get("lit")) && !truthy(s.get("unread")) && !truthy(s.get("turnUnseen")) && s["background"].as_array().is_some_and(Vec::is_empty)
}

fn frame_key(s: &Value) -> String {
    let tasks: Vec<Value> = s["background"].as_array().into_iter().flatten().map(|t| json!([t["id"], t["kind"], t["label"], u8::from(truthy(t.get("recurring")))])).collect();
    stringify(&json!([
        s["state"], s["reason"], s["outcome"], s["detail"], s["epoch"], s["seenEpoch"], s["unread"], s["turnUnseen"], tasks, s["permissionCall"],
        s.get("projectId"), s.get("cardTitle"),
    ]))
}

impl AttentionStore {
    pub fn new(ports: Box<dyn AttentionPorts>) -> Self {
        Self {
            ports,
            grace_ms: 5_000,
            engage_dwell_ms: SEEN_DWELL_MS,
            entries: Entries::default(),
            memory: Vec::new(),
            loaded_from: None,
            focus: HashMap::new(),
            dwells: HashMap::new(),
            badge_source: None,
            tasks_emptied: None,
            boot_news: None,
            armed: 0,
        }
    }

    pub fn ports(&self) -> &dyn AttentionPorts {
        self.ports.as_ref()
    }

    fn now_iso(&self) -> String {
        iso(self.ports.now_ms())
    }

    /// The table goes back to what the database says (`reloadAttentionTable`).
    pub fn reload_table(&mut self) {
        self.entries.clear();
        self.dwells.clear();
        self.loaded_from = None;
    }

    fn ensure_loaded(&mut self) {
        let generation = self.ports.db_generation();
        let mut loaded = None;
        let stale = self.loaded_from != Some(Some(generation));
        // The table is read only when it is going to be used: every write asks
        // here first, and reading it each time kept the boot from ever ending.
        let ran = self.ports.with_db(&mut |db| {
            if stale {
                loaded = Some(load_rows(db));
            }
        });
        let source = ran.then_some(generation);
        if self.loaded_from == Some(source) {
            return;
        }
        self.entries.clear();
        self.loaded_from = Some(source);
        let rows = match loaded {
            Some(Ok(rows)) => rows,
            Some(Err(error)) => {
                eprintln!("[attention] load failed: {error}");
                Vec::new()
            }
            None => self.memory.iter().map(|r| (r.clone(), false)).collect(),
        };
        // One allocation of the right size, not a doubling that ends half empty.
        self.entries.list.reserve_exact(rows.len());
        self.entries.at.reserve(rows.len());
        for (row, renamed) in rows {
            self.entries.push(Entry::loaded(row, renamed));
        }
    }

    /// Returns whether the row is in the table.
    fn persist(&mut self, row: &SavedRow) -> bool {
        let mut written = None;
        if !self.ports.with_db(&mut |db| written = Some(write_row(db, row))) {
            match self.memory.iter_mut().find(|r| r.subject == row.subject) {
                Some(slot) => *slot = row.clone(),
                None => self.memory.push(row.clone()),
            }
            return true;
        }
        match written {
            Some(Ok(_)) => true,
            Some(Err(error)) => {
                eprintln!("[attention] write failed: {error}");
                false
            }
            None => false,
        }
    }

    fn persist_if_changed(&mut self, i: usize) {
        let key = self.entries.list[i].row.fingerprint();
        if self.entries.list[i].saved_key == Some(key) {
            return;
        }
        self.entries.list[i].row.updated_at = self.now_iso();
        let row = self.entries.list[i].row.clone();
        self.entries.list[i].saved_key = self.persist(&row).then_some(key);
    }

    fn blank_row(&self, subject: &str) -> SavedRow {
        let at = self.now_iso();
        SavedRow {
            subject: subject.to_string(),
            state: "idle".into(),
            reason: None,
            outcome: None,
            detail: None,
            since: at.clone(),
            epoch: 0,
            epoch_cause: None,
            seen_epoch: 0,
            last_turn: None,
            seen_at: None,
            background: Map::new(),
            asked_at: None,
            updated_at: at,
        }
    }

    fn entry_of(&mut self, subject: &str) -> usize {
        self.ensure_loaded();
        match self.entries.at.get(subject) {
            Some(&i) => i,
            None => {
                let e = Entry::new(self.blank_row(subject));
                self.entries.push(e)
            }
        }
    }

    fn peek(&mut self, subject: &str) -> Option<usize> {
        self.ensure_loaded();
        self.entries.at.get(subject).copied()
    }

    fn is_engaged(&mut self, i: usize) -> bool {
        if !self.entries.list[i].engaged && self.ports.subagent_engaged(&self.entries.list[i].row.subject) {
            self.entries.list[i].engaged = true;
        }
        self.entries.list[i].engaged
    }

    /// An answer to the person they have not read yet: the agent's next turn does not put it out.
    fn owes_the_person(&mut self, i: usize) -> bool {
        let row = &self.entries.list[i].row;
        let unread = is_turn_unseen(row.last_turn.as_ref(), row.seen_at.as_deref());
        unread && !row.last_turn.as_ref().is_some_and(|t| truthy(t.get(FOR_PARENT))) && self.is_engaged(i)
    }

    fn compose(&mut self, i: usize, for_announce: bool) -> Composition {
        let for_parent = self.entries.list[i].row.last_turn.as_ref().is_some_and(|t| truthy(t.get(FOR_PARENT)));
        let quiet = self.ports.is_subagent(&self.entries.list[i].row.subject) && (for_parent || !self.is_engaged(i));
        let e = &self.entries.list[i];
        compose_attention(&Inputs {
            archived: e.live.archived,
            deleted: e.live.deleted,
            closed: e.live.closed,
            dispatched: e.live.dispatched,
            holds: e.live.holds.iter().map(|(_, h)| h).collect(),
            card: e.live.card.as_ref().map(|c| &c.card),
            turn_open: e.live.turn_open,
            last_turn: e.row.last_turn.as_ref(),
            seen_at: if for_announce { None } else { e.row.seen_at.as_deref() },
            background: Some(&e.row.background),
            background_grace: e.live.background_grace,
            quiet,
        })
    }

    fn snapshot(&self, e: &Entry) -> Value {
        let r = &e.row;
        let unread = topic_id_of_subject(&r.subject).map(|t| self.ports.unread_of(t)).unwrap_or(0);
        let permission_call = e.live.hold("permission").filter(|_| r.reason.as_deref() == Some("permission")).and_then(|h| h.id.strip_prefix("permission:"));
        let mut out = json!({
            "subject": r.subject,
            "state": r.state,
            "reason": or_null(r.reason.as_deref()),
            "outcome": or_null(r.outcome.as_deref()),
            "detail": or_null(r.detail.as_deref()),
            "since": r.since,
            "epoch": r.epoch,
            "seenEpoch": r.seen_epoch,
            "lit": is_lit(&r.state),
            "unread": unread,
            "turnUnseen": is_turn_unseen(r.last_turn.as_ref(), r.seen_at.as_deref()),
            "lastTurnAt": or_null(r.last_at()),
            "background": task_list(&r.background),
            "permissionCall": or_null(permission_call),
        });
        if let Some(card) = &e.live.card {
            let word = |k: &str| card.words.as_ref().and_then(|w| text(w, k)).map(str::to_string);
            if let Some(project) = card.project_id.clone().or_else(|| word("projectId")).filter(|p| !p.is_empty()) {
                out["projectId"] = json!(project);
            }
            if let Some(title) = card.title.clone().or_else(|| word("name")).filter(|t| !t.is_empty()) {
                out["cardTitle"] = json!(title);
            }
        }
        out
    }

    fn snapshot_at(&self, i: usize) -> Value {
        self.snapshot(&self.entries.list[i])
    }

    /// The state of one subject; an unknown subject is `idle`.
    pub fn get_attention(&mut self, subject: &str) -> Value {
        match self.peek(subject) {
            Some(i) => self.snapshot_at(i),
            None => {
                let e = Entry::new(self.blank_row(subject));
                self.snapshot(&e)
            }
        }
    }

    /// The rows a window holds: every subject that is not idle, and the idle ones that still say something.
    fn window_rows(&mut self) -> Vec<(usize, Value)> {
        self.ensure_loaded();
        let unread = self.ports.unread_topics();
        let mut rows = Vec::new();
        for (i, e) in self.entries.list.iter().enumerate() {
            if e.row.state == "idle"
                && unread.as_ref().is_some_and(|u| !u.contains(topic_id_of_subject(&e.row.subject).unwrap_or("")))
                && !is_turn_unseen(e.row.last_turn.as_ref(), e.row.seen_at.as_deref())
                && e.row.background.is_empty()
            {
                continue;
            }
            let snap = self.snapshot(e);
            if !is_quiet(&snap) {
                rows.push((i, snap));
            }
        }
        rows
    }

    /// The frame a new socket of the person receives.
    pub fn init_frame(&mut self) -> Value {
        let rows: Vec<Value> = self.window_rows().into_iter().map(|(_, s)| s).collect();
        json!({ "type": "attention:init", "rows": rows })
    }

    /// A history row no transition wrote; `None` when the log did not write it.
    pub fn record_history_row(&mut self, input: &Value) -> Option<Value> {
        let row = match self.ports.record_row(input) {
            Ok(row) => row?,
            Err(error) => {
                eprintln!("[attention] history row failed: {error}");
                return None;
            }
        };
        self.ports.broadcast(json!({ "type": "attention:history", "row": row }));
        Some(row)
    }

    /// How many subjects are lit; with `only_waiting`, those that wait for the
    /// person: the number of the push badge, as of the Dock. A finished turn and
    /// a card only in review or parked are not in it.
    pub fn lit_subject_count(&mut self, only_waiting: bool) -> usize {
        self.ensure_loaded();
        let waits = |e: &Entry| e.row.state == "needs-you" && !(task_id_of_subject(&e.row.subject).is_some() && matches!(e.row.reason.as_deref(), Some("review" | "parked")));
        self.entries.list.iter().filter(|e| is_lit(&e.row.state) && (!only_waiting || waits(e))).count()
    }

    /// Every subject that is not idle.
    pub fn list_snapshots(&mut self) -> Vec<Value> {
        self.ensure_loaded();
        self.entries.list.iter().filter(|e| e.row.state != "idle").map(|e| self.snapshot(e)).collect()
    }

    /// Every subject whose saved task map holds an external wait.
    pub fn subjects_with_external_waits(&mut self) -> Vec<String> {
        self.ensure_loaded();
        self.entries.list.iter().filter(|e| e.row.background.values().any(|t| is_external_wait_kind(kind_of(t)))).map(|e| e.row.subject.clone()).collect()
    }

    /// Who says the number the push badge carries; none: the lit subjects that wait for the person.
    pub fn set_badge_source(&mut self, source: Option<BadgeSource>) {
        self.badge_source = source;
    }

    pub fn push_badge_count(&mut self) -> i64 {
        if let Some(Ok(n)) = self.badge_source.as_ref().map(|f| f()) {
            return n;
        }
        self.lit_subject_count(true) as i64
    }

    /// Finished subjects older than `after_hours` become seen. Returns how many.
    pub fn age_finished_subjects(&mut self, after_hours: f64, now_ms: i64) -> usize {
        self.ensure_loaded();
        let snaps: Vec<Value> = self.entries.list.iter().filter(|e| e.row.state == "finished").map(|e| self.snapshot(e)).collect();
        let aged = aged_finished(&snaps, now_ms, after_hours);
        if aged.is_empty() {
            return 0;
        }
        let items: Vec<Value> = aged.iter().map(|r| json!({ "subject": r["subject"], "epoch": r["epoch"], "turnAt": r["lastTurnAt"] })).collect();
        self.mark_seen(&items, false);
        aged.len()
    }

    /// The tasks that count for the process of this subject.
    pub fn counting_tasks(&mut self, subject: &str) -> usize {
        self.peek(subject).map(|i| process_counting_task_count(&self.entries.list[i].row.background)).unwrap_or(0)
    }

    /// Who hears that a rewrite took out the last counting task.
    pub fn observe_tasks_emptied(&mut self, observer: Option<TasksObserver>) {
        self.tasks_emptied = observer;
    }

    fn note_tasks_emptied(&mut self, subject: &str, before: usize, now: usize) {
        if before == 0 || now != 0 {
            return;
        }
        if let Some(observer) = &mut self.tasks_emptied {
            observer(subject);
        }
    }

    fn in_front(&self, subject: &str) -> bool {
        self.focus.values().any(|f| f.awake && f.subject.as_deref() == Some(subject))
    }

    fn fact_of(&self, subject: &str, c: &Composition, row: &SavedRow, description: Option<&Map<String, Value>>) -> Option<Value> {
        let topic = or_null(topic_id_of_subject(subject));
        let terminal = or_null(terminal_id_of_subject(subject));
        let task = or_null(task_id_of_subject(subject));
        let d = |k: &str| description.and_then(|d| d.get(k)).cloned().unwrap_or(Value::Null);
        let name = d("name");
        let turn_detail = or_null(row.last_turn.as_ref().and_then(|t| text(t, "detail")));
        if c.state == "finished" {
            return Some(if c.outcome == Some("error") {
                json!({ "kind": "error", "subject": subject, "topicId": topic, "terminalId": terminal, "name": name, "error": turn_detail })
            } else {
                json!({ "kind": "finished", "subject": subject, "topicId": topic, "terminalId": terminal, "name": name, "detail": turn_detail })
            });
        }
        if c.state != "needs-you" {
            return None;
        }
        Some(match c.reason.as_deref() {
            Some("review") => json!({ "kind": "review", "subject": subject, "projectId": d("projectId"), "taskId": task, "taskTitle": name, "question": d("question"), "isAsk": d("isAsk") }),
            Some("parked") => json!({ "kind": "parked", "subject": subject, "projectId": d("projectId"), "taskId": task, "taskTitle": name, "state": d("parkState") }),
            reason => json!({ "kind": "waiting", "subject": subject, "reason": reason.unwrap_or("question"), "topicId": topic, "terminalId": terminal, "taskId": task, "projectId": d("projectId"), "name": name, "prompt": or_null(c.detail.as_deref()) }),
        })
    }

    fn recompose(&mut self, subject: &str, opts: Recompose) -> Value {
        let i = self.entry_of(subject);
        {
            // Closed: every turn that closes now is seen as it closes.
            let e = &mut self.entries.list[i];
            if (e.live.archived || e.live.deleted || e.live.closed) && is_turn_unseen(e.row.last_turn.as_ref(), e.row.seen_at.as_deref()) {
                e.row.seen_at = e.row.last_at().map(str::to_string);
            }
        }
        let mut composition = self.compose(i, false);
        let mut new_epoch = false;
        let mut born_seen = false;
        let cause = if is_lit(composition.state) { composition.cause.clone().filter(|c| !c.is_empty()) } else { None };
        if let Some(cause) = cause {
            let front = opts.live && self.in_front(subject);
            // Only a question announced live can ring again (NOTIF-ROUTE-07).
            let asked = (opts.live && composition.state == "needs-you").then(|| self.now_iso());
            let e = &mut self.entries.list[i];
            let changed = e.row.epoch_cause.as_deref() != Some(cause.as_str());
            let late = composition.state == "finished" && e.row.last_turn.as_ref().is_some_and(|t| truthy(t.get("late")));
            if changed && (e.same_epoch_causes.contains(&cause) || (opts.boot && !e.same_epoch_causes.is_empty()) || late) {
                // The same epoch under another of its causes: no bump, no announce.
                if !e.same_epoch_causes.is_empty() {
                    e.same_epoch_causes.insert(cause.clone());
                }
                e.row.epoch_cause = Some(cause);
            } else if changed {
                e.same_epoch_causes.clear();
                e.row.epoch += 1;
                e.row.epoch_cause = Some(cause);
                new_epoch = true;
                e.row.asked_at = asked;
                if front {
                    // Born seen: no count, no unseen row, no push.
                    born_seen = true;
                    e.row.seen_epoch = e.row.epoch;
                    if composition.state == "finished" && e.row.last_turn.is_some() {
                        e.row.seen_at = later_of(e.row.seen_at.as_deref(), e.row.last_at());
                    }
                    composition = self.compose(i, false);
                }
            }
        }
        if opts.live && opts.turn_closed && !is_lit(composition.state) {
            let unseen = {
                let e = &self.entries.list[i];
                is_turn_unseen(e.row.last_turn.as_ref(), e.row.seen_at.as_deref())
            };
            if unseen && self.in_front(subject) {
                let e = &mut self.entries.list[i];
                e.row.seen_at = e.row.last_at().map(str::to_string);
                composition = self.compose(i, false);
            }
        }
        let now = self.now_iso();
        {
            let row = &mut self.entries.list[i].row;
            if composition.state != row.state || composition.reason != row.reason || composition.outcome != row.outcome.as_deref() {
                row.since = now;
            }
            row.state = composition.state.to_string();
            row.reason = composition.reason.clone();
            row.outcome = composition.outcome.map(str::to_string);
            row.detail = composition.detail.clone();
        }
        self.persist_if_changed(i);

        let mut announce = None;
        let mut history = None;
        if new_epoch && opts.live {
            let mut description = self.ports.describe(subject).and_then(|v| v.as_object().cloned());
            if let Some(words) = self.entries.list[i].live.card.as_ref().and_then(|c| c.words.clone()) {
                description.get_or_insert_with(Map::new).extend(words);
            }
            let spoken = if composition.state == "idle" { self.compose(i, true) } else { composition.clone() };
            let fact = self.fact_of(subject, &spoken, &self.entries.list[i].row, description.as_ref());
            let words = fact.as_ref().and_then(|fact| self.ports.build_announcement(fact));
            if let Some(words) = words {
                // The row is written always, born seen when the subject was in front.
                let mut record = words["record"].clone();
                if born_seen {
                    record["seen"] = json!(true);
                }
                history = match self.ports.record_row(&record) {
                    Ok(row) => row,
                    Err(error) => {
                        eprintln!("[attention] history row failed: {error}");
                        None
                    }
                };
                let kind = fact.as_ref().and_then(|f| f["kind"].as_str()).unwrap_or("");
                let notice = notice_type_of_subject(subject, kind != "finished" && kind != "error", kind == "error");
                let silenced = description.as_ref().is_some_and(|d| truthy(d.get("silenced")));
                // Silenced and born seen are facts of the subject; the channels are each person's.
                let route = route_notice(silenced, born_seen, &NoticePreference::default(), self.ports.now_ms(), "UTC");
                if route.announce {
                    let push = &words["push"];
                    let mut out = json!({ "title": push["title"], "body": push["body"], "tag": subject, "url": push.get("url").filter(|u| !u.is_null()).cloned().unwrap_or(json!("/")), "noticeType": notice });
                    for key in ["actions", "requests"] {
                        if truthy(push.get(key)) {
                            out[key] = push[key].clone();
                        }
                    }
                    announce = Some(out);
                    if route.push {
                        let mut payload = push.clone();
                        payload["badge"] = json!(self.push_badge_count());
                        if let Err(error) = self.ports.send_push(payload, notice) {
                            eprintln!("[attention] push failed: {error}");
                        }
                    }
                }
            }
        }

        let snap = self.snapshot_at(i);
        let key = frame_key(&snap);
        let said = self.already_said(i, &snap, &key);
        match &mut self.boot_news {
            Some(news) if !opts.live && !opts.force => {
                if !said && !news.contains(&i) {
                    news.push(i);
                }
            }
            _ => {
                if opts.force || announce.is_some() || history.is_some() || !said {
                    self.entries.list[i].sent_key = Some(key);
                    let mut frame = json!({ "type": "attention:updated", "row": snap, "live": opts.live });
                    if let Some(announce) = announce {
                        frame["announce"] = announce;
                        frame["bornSeen"] = json!(born_seen);
                    }
                    if let Some(history) = history {
                        frame["history"] = history;
                    }
                    self.ports.broadcast(frame);
                }
            }
        }
        snap
    }

    fn already_said(&self, i: usize, snap: &Value, key: &str) -> bool {
        match self.entries.list[i].sent_key.as_deref() {
            Some(sent) => sent == key || (sent == NOT_LISTED && is_quiet(snap)),
            None => false,
        }
    }

    // ── Inputs ──────────────────────────────────────────────────────────────

    fn clear_grace(&mut self, i: usize) {
        self.entries.list[i].grace = None;
        self.entries.list[i].live.background_grace = false;
    }

    fn arm_grace(&mut self, i: usize) {
        self.clear_grace(i);
        self.armed += 1;
        let deadline = self.ports.now_ms().saturating_add(self.grace_ms);
        let e = &mut self.entries.list[i];
        e.live.background_grace = true;
        e.grace = Some((deadline, self.armed));
    }

    /// The last counting task left with no turn open: hold `working` for the grace.
    fn arm_grace_on_last_task(&mut self, i: usize, before: &TaskMap) {
        let e = &self.entries.list[i];
        let counted: Vec<&Value> = before.values().filter(|t| !is_recurring(t) && !is_external_wait_kind(kind_of(t))).collect();
        if counted.is_empty() || counting_task_count(&e.row.background) > 0 || e.live.turn_open {
            return;
        }
        if counted.iter().all(|t| kind_of(t) == "wake") || self.grace_ms <= 0 {
            return;
        }
        self.arm_grace(i);
    }

    /// The map without the subject's servers.
    fn without_servers(&self, subject: &str, tasks: &TaskMap) -> TaskMap {
        tasks.iter().filter(|(id, _)| !self.ports.is_server_task(subject, id)).map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    /// A turn opens. `dispatched`: a board agent's turn, whose subject is its card.
    /// The questions still open, `(subject, first announced at)`: what may ring again (NOTIF-ROUTE-07).
    pub fn open_questions(&mut self) -> Vec<(String, String)> {
        self.ensure_loaded();
        let rows = self.entries.list.iter().map(|e| &e.row);
        rows.filter(|row| row.state == "needs-you").filter_map(|row| Some((row.subject.clone(), row.asked_at.clone()?))).collect()
    }

    pub fn turn_started(&mut self, subject: &str, dispatched: Option<bool>, archived: Option<bool>) -> Value {
        let i = self.entry_of(subject);
        self.clear_grace(i);
        let live = &mut self.entries.list[i].live;
        live.turn_open = true;
        // The plan panel is answered by the turn it opens.
        live.drop_hold("plan");
        if let Some(dispatched) = dispatched {
            live.dispatched = dispatched;
        }
        if let Some(archived) = archived {
            live.archived = archived;
        }
        self.recompose(subject, LIVE)
    }

    fn replace_map(&mut self, i: usize, subject: &str, tasks: &TaskMap) {
        let before = process_counting_task_count(&self.entries.list[i].row.background);
        let next = self.without_servers(subject, tasks);
        let now = process_counting_task_count(&next);
        self.entries.list[i].row.background = next;
        self.note_tasks_emptied(subject, before, now);
    }

    /// A turn closes.
    pub fn turn_ended(&mut self, subject: &str, end: TurnEnd) -> Value {
        let i = self.entry_of(subject);
        if let Some(background) = &end.background {
            self.replace_map(i, subject, background);
        }
        if end.resumes {
            // The resend reopens the turn: until then the subject stays at work.
            self.entries.list[i].live.turn_open = true;
            return self.recompose(subject, LIVE);
        }
        self.entries.list[i].live.turn_open = false;
        self.entries.list[i].carried_holds.clear();
        self.clear_grace(i);
        if let Some(outcome) = &end.outcome {
            let now = self.ports.now_ms();
            let for_parent = self.ports.is_subagent(subject) && self.ports.answers_parent(subject) && !self.owes_the_person(i);
            let e = &mut self.entries.list[i];
            let id = end.turn_id.clone().filter(|id| !id.is_empty()).unwrap_or_else(|| format!("turn-{now}"));
            let at = after(e.row.last_at(), &end.at.clone().unwrap_or_else(|| iso(now)));
            let mut turn = Map::from_iter([("id".to_string(), json!(id)), ("outcome".to_string(), json!(outcome)), ("at".to_string(), json!(at))]);
            if let Some(detail) = end.detail.as_ref().filter(|d| !d.is_empty()) {
                turn.insert("detail".into(), json!(detail));
            }
            if for_parent {
                turn.insert(FOR_PARENT.into(), json!(true));
            }
            e.row.last_turn = Some(turn);
            e.last_turn_live = true;
        }
        self.recompose(subject, Recompose { turn_closed: end.outcome.is_some(), ..LIVE })
    }

    /// The whole task map of a subject, as its source knows it now.
    pub fn set_background_tasks(&mut self, subject: &str, tasks: &TaskMap) -> Value {
        let i = self.entry_of(subject);
        // A task that just became a server did not return: it arms no grace.
        let before = self.without_servers(subject, &self.entries.list[i].row.background);
        self.replace_map(i, subject, tasks);
        self.arm_grace_on_last_task(i, &before);
        self.recompose(subject, LIVE)
    }

    /// The late mark: once no task in flight across the restart is left, recurring crons aside.
    fn mark_late(&mut self, i: usize) {
        let e = &mut self.entries.list[i];
        let held = e.row.background.iter().any(|(id, t)| !is_recurring(t) && !is_external_wait_kind(kind_of(t)) && e.restored.contains(id));
        if !held {
            if let Some(turn) = &mut e.row.last_turn {
                turn.insert("late".into(), json!(true));
            }
        }
    }

    /// Tasks leave: their reports arrived. `late`: read after the fact by a reattach.
    pub fn finish_background_tasks(&mut self, subject: &str, ids: &[String], late: bool) -> bool {
        let i = self.entry_of(subject);
        let e = &mut self.entries.list[i];
        for id in ids {
            let was_late = late || e.finished_tasks.iter().any(|(k, l)| k == id && *l);
            e.finished_tasks.retain(|(k, _)| k != id);
            e.finished_tasks.push((id.clone(), was_late));
        }
        // Over the cap the ends read late go first.
        let mut over = e.finished_tasks.len().saturating_sub(FINISHED_KEEP);
        e.finished_tasks.retain(|(_, l)| {
            let go = over > 0 && *l;
            over -= usize::from(go);
            !go
        });
        let over = e.finished_tasks.len().saturating_sub(FINISHED_KEEP);
        e.finished_tasks.drain(..over);
        let gone: Vec<&String> = ids.iter().filter(|id| e.row.background.contains_key(*id)).collect();
        if gone.is_empty() {
            return false;
        }
        let before = e.row.background.clone();
        for id in &gone {
            e.row.background.shift_remove(*id);
        }
        if !late && gone.iter().any(|id| e.restored.contains(*id)) {
            e.last_turn_live = true;
        }
        if late && !e.last_turn_live {
            self.mark_late(i);
            self.recompose(subject, NOT_LIVE);
            return true;
        }
        self.arm_grace_on_last_task(i, &before);
        self.recompose(subject, LIVE);
        true
    }

    /// A batch of changes from one hook, in one recomposition.
    pub fn apply_task_changes(&mut self, subject: &str, changes: &[TaskChange]) -> bool {
        if changes.is_empty() {
            return false;
        }
        let i = self.entry_of(subject);
        let before = self.without_servers(subject, &self.entries.list[i].row.background);
        let e = &mut self.entries.list[i];
        let mut next = e.row.background.clone();
        let mut replaced: HashSet<String> = HashSet::new();
        let mut late_out = false;
        let finished = |e: &Entry, id: &str| e.finished_tasks.iter().find(|(k, _)| k == id).map(|(_, l)| *l);
        for change in changes {
            match change {
                // A new or ended CLI session clears the CLI's waits, not the chat's external ones.
                TaskChange::Clear => next.retain(|_, t| is_external_wait_kind(kind_of(t))),
                TaskChange::Remove { id } => {
                    next.shift_remove(id);
                }
                TaskChange::RemoveKind { kind } => next.retain(|_, t| kind_of(t) != kind),
                TaskChange::RemoveOneShotCrons => next.retain(|_, t| !(kind_of(t) == "cron" && !is_recurring(t))),
                TaskChange::Add { id, task, replaces } => {
                    if finished(e, id).is_some() || replaces.as_ref().is_some_and(|r| finished(e, r).is_some()) {
                        // A hook that arrives after the task's end: the task stays out.
                        if let Some(old) = replaces {
                            if next.get(old).is_some_and(|held| !is_recurring(held)) && e.restored.contains(old) {
                                if finished(e, id).or_else(|| finished(e, old)).unwrap_or(false) {
                                    late_out = true;
                                } else {
                                    e.last_turn_live = true;
                                }
                            }
                            next.shift_remove(old);
                            replaced.insert(old.clone());
                        }
                        continue;
                    }
                    let previous = replaces.as_ref().and_then(|r| next.get(r)).and_then(|t| t.get("startedAt")).cloned();
                    if let Some(old) = replaces {
                        next.shift_remove(old);
                        replaced.insert(old.clone());
                        if e.restored.contains(old) {
                            e.restored.insert(id.clone());
                        }
                    }
                    let started = previous.filter(|v| !v.is_null()).or_else(|| next.get(id).and_then(|t| t.get("startedAt")).filter(|v| !v.is_null()).cloned());
                    let mut task = task.clone();
                    if let (Some(object), Some(started)) = (task.as_object_mut(), started) {
                        object.insert("startedAt".into(), started);
                    }
                    next.insert(id.clone(), task);
                }
            }
        }
        // A late `PostToolUse` re-keying a Bash that already listens does not bring it back.
        let next = self.without_servers(subject, &next);
        let e = &mut self.entries.list[i];
        if stringify(&Value::Object(next.clone())) == stringify(&Value::Object(e.row.background.clone())) {
            return false;
        }
        if before.iter().any(|(id, t)| !next.contains_key(id) && !replaced.contains(id) && !is_recurring(t) && e.restored.contains(id)) {
            e.last_turn_live = true;
        }
        let counting = counting_task_count(&next);
        e.row.background = next;
        if late_out && !e.last_turn_live {
            self.mark_late(i);
            self.recompose(subject, NOT_LIVE);
            return true;
        }
        if counting > 0 {
            self.clear_grace(i);
        } else {
            self.arm_grace_on_last_task(i, &before);
        }
        self.recompose(subject, LIVE);
        true
    }

    /// A wait opens. The same id again is the same wait.
    pub fn open_hold(&mut self, subject: &str, source: &str, kind: &str, id: &str, said: Option<&str>, since: Option<&str>) -> Value {
        let i = self.entry_of(subject);
        let now = self.now_iso();
        let e = &mut self.entries.list[i];
        let previous = e.live.hold(source).map(|h| (h.id.clone(), h.since.clone()));
        // The first wait of this kind after a restart may be the carried one, said again.
        let saved = e.carried_text.as_deref().filter(|t| !t.is_empty());
        let same_words = match (said.filter(|t| !t.is_empty()), saved) {
            (Some(said), Some(saved)) => said == saved,
            _ => true,
        };
        let carried = if previous.is_none() && same_words { e.carried_holds.remove(kind) } else { None };
        let id = carried.filter(|c| !c.is_empty()).unwrap_or_else(|| id.to_string());
        let since = match previous {
            Some((previous_id, previous_since)) if previous_id == id => previous_since,
            _ => since.map(str::to_string).unwrap_or(now),
        };
        let hold = Hold { kind: kind.to_string(), id, text: said.map(str::to_string), since };
        match e.live.holds.iter_mut().find(|(s, _)| s == source) {
            Some(slot) => slot.1 = hold,
            None => e.live.holds.push((source.to_string(), hold)),
        }
        self.recompose(subject, LIVE)
    }

    /// A wait ends.
    pub fn close_hold(&mut self, subject: &str, source: &str) -> Option<Value> {
        let i = self.peek(subject)?;
        self.entries.list[i].live.hold(source)?;
        self.entries.list[i].live.drop_hold(source);
        Some(self.recompose(subject, LIVE))
    }

    fn see_everything(&mut self, i: usize) {
        let row = &mut self.entries.list[i].row;
        row.seen_epoch = row.epoch;
        if row.last_turn.is_some() {
            row.seen_at = later_of(row.seen_at.as_deref(), row.last_at());
        }
        self.ports.mark_rows_seen(&self.entries.list[i].row.subject, None);
    }

    /// The board card's state: `{status, since?, detail?, words?}` or none.
    pub fn set_card(&mut self, subject: &str, card: Option<&Value>) -> Value {
        if card.is_none() && self.peek(subject).is_none() {
            return self.get_attention(subject);
        }
        let i = self.entry_of(subject);
        let previous = self.entries.list[i].live.card.as_ref().map(|c| (c.card.status.clone(), c.card.since.clone()));
        let card_cause = self.entries.list[i].row.epoch_cause.clone().filter(|c| c.starts_with("card:"));
        let Some(card) = card else {
            let e = &self.entries.list[i];
            if previous.is_none() && !(card_cause.is_some() && is_lit(&e.row.state)) {
                return self.snapshot_at(i);
            }
            self.entries.list[i].live.card = None;
            if card_cause.is_some() {
                self.see_everything(i);
            }
            return self.recompose(subject, LIVE);
        };
        let status = card["status"].as_str().unwrap_or("").to_string();
        let since = previous
            .filter(|(s, _)| *s == status)
            .map(|(_, since)| since)
            // After a restart the cause remembers when the card entered this state.
            .or_else(|| self.since_of_cause(i, &status))
            .or_else(|| card["since"].as_str().map(str::to_string))
            .unwrap_or_else(|| self.now_iso());
        let detail = card["detail"].as_str().map(str::to_string);
        self.entries.list[i].live.card = Some(Box::new(LiveCard { card: Card { status, since, detail }, words: card["words"].as_object().cloned(), project_id: None, title: None }));
        self.recompose(subject, LIVE)
    }

    fn since_of_cause(&self, i: usize, status: &str) -> Option<String> {
        let cause = self.entries.list[i].row.epoch_cause.as_deref()?;
        cause.strip_prefix(&format!("card:{status}:")).filter(|s| !s.is_empty()).map(str::to_string)
    }

    /// Archived, deleted, closed: the subject goes idle and everything of it is seen.
    pub fn set_closed(&mut self, subject: &str, archived: Option<bool>, deleted: Option<bool>, closed: Option<bool>) -> Value {
        let i = self.entry_of(subject);
        let closes = [archived, deleted, closed].contains(&Some(true));
        let live = &mut self.entries.list[i].live;
        if let Some(v) = archived {
            live.archived = v;
        }
        if let Some(v) = deleted {
            live.deleted = v;
        }
        if let Some(v) = closed {
            live.closed = v;
        }
        if closes {
            self.see_everything(i);
            self.clear_grace(i);
        }
        self.recompose(subject, LIVE)
    }

    /// A subject deleted for good: seen and idle for every window, then its memory
    /// goes too. The caller removes its row of `subject_attention`.
    pub fn forget(&mut self, subject: &str) {
        self.set_closed(subject, None, Some(true), None);
        let Some(gone) = self.entries.at.remove(subject) else { return };
        self.entries.list.remove(gone);
        self.entries.at.values_mut().filter(|i| **i > gone).for_each(|i| *i -= 1);
        if let Some(news) = &mut self.boot_news {
            news.retain(|i| *i != gone);
            news.iter_mut().filter(|i| **i > gone).for_each(|i| *i -= 1);
        }
        self.memory.retain(|row| row.subject != subject);
    }

    /// The process of a subject is gone: its tasks go with it.
    pub fn process_ended(&mut self, subject: &str, end: &ProcessEnd) -> Value {
        let i = self.entry_of(subject);
        let now = self.now_iso();
        let e = &mut self.entries.list[i];
        let survivors = survivors_of_process_end(&e.row.background, end);
        let counted = lost_with_process(&e.row.background, &survivors, end);
        let in_flight = (e.live.turn_open && !end.turn_closed_by_route) || counted > 0;
        e.row.background = survivors;
        e.carried_holds.clear();
        if !end.turn_closed_by_route {
            e.live.turn_open = false;
        }
        self.clear_grace(i);
        let e = &mut self.entries.list[i];
        e.live.drop_hold("phase");
        if in_flight && !end.by_person && !end.resumes {
            let detail = if counted > 0 {
                format!("Il processo è finito con {counted} {} in volo", if counted == 1 { "compito" } else { "compiti" })
            } else {
                "Il processo è finito a metà turno".to_string()
            };
            let turn = json!({ "id": format!("end:{}:{now}", end.cause), "outcome": "error", "at": now, "detail": detail });
            e.row.last_turn = turn.as_object().cloned();
            if end.cause != "restart" {
                e.last_turn_live = true;
            }
        }
        self.recompose(subject, if end.cause == "restart" { NOT_LIVE } else { LIVE })
    }

    // ── The seen ────────────────────────────────────────────────────────────

    fn engage(&mut self, subject: &str) -> usize {
        let i = self.entry_of(subject);
        if !self.entries.list[i].engaged && self.ports.is_subagent(subject) {
            self.ports.engage_subagent(subject);
        }
        self.entries.list[i].engaged = true;
        i
    }

    /// The one door of the seen: items are `{subject, epoch, turnAt?}`.
    pub fn mark_seen(&mut self, items: &[Value], guest: bool) -> Vec<Value> {
        let mut out = Vec::new();
        if guest {
            return out;
        }
        for item in items {
            let Some(subject) = item["subject"].as_str().filter(|s| !s.is_empty()) else { continue };
            let i = self.engage(subject);
            let row = &mut self.entries.list[i].row;
            let epoch = item["epoch"].as_f64().filter(|e| e.is_finite()).map(|e| e.floor().max(0.0) as i64).unwrap_or(0);
            let covers = epoch >= row.epoch;
            row.seen_epoch = row.seen_epoch.max(epoch.min(row.epoch));
            let mut seen_to = None;
            if let (Some(turn_at), Some(last)) = (item["turnAt"].as_str().filter(|t| !t.is_empty()), row.last_at()) {
                seen_to = Some(if turn_at < last { turn_at } else { last }.to_string());
            }
            // The epoch of the last turn, seen whole, covers that turn too.
            if row.last_turn.is_some() && covers && row.epoch_cause.as_deref().is_some_and(|c| c.ends_with(&format!(":{}", row.last_id().unwrap_or("")))) {
                seen_to = later_of(seen_to.as_deref(), row.last_at());
            }
            if seen_to.as_deref().is_some_and(|s| !s.is_empty()) {
                row.seen_at = later_of(row.seen_at.as_deref(), seen_to.as_deref());
            }
            let since = row.since.clone();
            if let Some(topic) = topic_id_of_subject(subject) {
                self.ports.reset_unread(topic);
            }
            // A row of a newer epoch was written after the list was read.
            self.ports.mark_rows_seen(subject, (!covers).then_some(since.as_str()));
            out.push(self.recompose(subject, Recompose { force: true, ..LIVE }));
        }
        out
    }

    /// The chat's unread changed.
    pub fn note_unread_changed(&mut self, topic_id: &str) {
        let subject = format!("topic:{topic_id}");
        if self.peek(&subject).is_some() {
            self.recompose(&subject, LIVE);
        }
    }

    /// The `focus` frame of a socket; a guest's does not count.
    pub fn set_socket_focus(&mut self, socket: &str, focus: Option<Focus>, guest: bool) {
        if guest {
            return;
        }
        match &focus {
            Some(f) => {
                self.focus.insert(socket.to_string(), f.clone());
            }
            None => {
                self.focus.remove(socket);
            }
        }
        self.arm_engage_dwell(socket, focus.as_ref());
    }

    fn dwell_timer(&mut self) -> (i64, u64) {
        self.armed += 1;
        (self.ports.now_ms().saturating_add(self.engage_dwell_ms), self.armed)
    }

    /// A sub-agent the person chose, kept in front for the seen's dwell, is engaged.
    fn arm_engage_dwell(&mut self, socket: &str, focus: Option<&Focus>) {
        let subject = focus.and_then(|f| f.subject.as_deref());
        if let (Some(pending), Some(f)) = (self.dwells.get(socket), focus) {
            if subject == Some(pending.subject.as_str()) {
                let timer = if !f.awake { None } else { Some(pending.timer.unwrap_or_else(|| self.dwell_timer())) };
                if let Some(pending) = self.dwells.get_mut(socket) {
                    pending.timer = timer;
                }
                return;
            }
        }
        self.dwells.remove(socket);
        let (Some(f), Some(subject)) = (focus, subject.filter(|s| !s.is_empty())) else { return };
        if !f.chosen || !self.ports.is_subagent(subject) || self.peek(subject).is_some_and(|i| self.entries.list[i].engaged) {
            return;
        }
        let timer = f.awake.then(|| self.dwell_timer());
        self.dwells.insert(socket.to_string(), Dwell { subject: subject.to_string(), timer });
    }

    pub fn forget_socket(&mut self, socket: &str) {
        self.focus.remove(socket);
        self.dwells.remove(socket);
    }

    // ── Timers ──────────────────────────────────────────────────────────────

    fn due(&self) -> impl Iterator<Item = ((i64, u64), Option<&str>, &str)> {
        let graces = self.entries.list.iter().filter_map(|e| Some((e.grace?, None, e.row.subject.as_str())));
        let dwells = self.dwells.iter().filter_map(|(socket, d)| Some((d.timer?, Some(socket.as_str()), d.subject.as_str())));
        graces.chain(dwells)
    }

    /// When [`Self::run_timers`] has something to do.
    pub fn next_timer(&self) -> Option<i64> {
        self.due().map(|(t, _, _)| t.0).min()
    }

    /// Fires every timer due at `now_ms`, earliest first.
    pub fn run_timers(&mut self, now_ms: i64) {
        loop {
            let first = self.due().filter(|(t, _, _)| t.0 <= now_ms).min_by_key(|(t, _, _)| *t).map(|(_, socket, subject)| (socket.map(str::to_string), subject.to_string()));
            let Some((socket, subject)) = first else { return };
            match socket {
                None => {
                    let Some(&i) = self.entries.at.get(&subject) else { return };
                    self.clear_grace(i);
                    self.recompose(&subject, LIVE);
                }
                Some(socket) => {
                    let still = self.focus.get(&socket).is_some_and(|f| f.awake && f.subject.as_deref() == Some(subject.as_str()));
                    if !still {
                        if let Some(d) = self.dwells.get_mut(&socket) {
                            d.timer = None;
                        }
                        continue;
                    }
                    self.dwells.remove(&socket);
                    self.engage(&subject);
                    self.recompose(&subject, LIVE);
                }
            }
        }
    }

    // ── Every start ─────────────────────────────────────────────────────────

    /// Many pieces of news of a start go as one `attention:init`.
    fn send_boot_news(&mut self, subjects: &[usize]) {
        let mut news: Vec<(usize, Value)> = Vec::new();
        for &i in subjects {
            if i >= self.entries.list.len() {
                continue;
            }
            let snap = self.snapshot_at(i);
            if !self.already_said(i, &snap, &frame_key(&snap)) {
                news.push((i, snap));
            }
        }
        if news.is_empty() {
            return;
        }
        let mut frames = Vec::new();
        if news.len() <= BOOT_FRAMES_MAX {
            frames.extend(news.iter().map(|(_, row)| json!({ "type": "attention:updated", "row": row, "live": false })));
        } else {
            let rows = self.window_rows();
            frames.push(json!({ "type": "attention:init", "rows": rows.iter().map(|(_, s)| s.clone()).collect::<Vec<_>>() }));
            for (i, snap) in rows {
                match news.iter_mut().find(|(j, _)| *j == i) {
                    Some(slot) => slot.1 = snap,
                    None => news.push((i, snap)),
                }
            }
        }
        for (i, snap) in &news {
            self.entries.list[*i].sent_key = Some(frame_key(snap));
        }
        for frame in frames {
            self.ports.broadcast(frame);
        }
    }

    /// The store reads its table and the re-read inputs again, ends the
    /// subjects whose process is gone and recomposes all with `live: false`.
    /// A reader that fails stops it; what changed until then is still said.
    pub fn recompose_on_boot(&mut self, reader: &dyn BootReader) -> Result<(), String> {
        // What this process already said before the recomposition survives the reread.
        let mut prior: Vec<(String, LiveInputs)> = Vec::new();
        let mut closed_live: HashSet<String> = HashSet::new();
        let mut graced: Vec<String> = Vec::new();
        let mut kept: Vec<(String, HashSet<String>, Vec<(String, bool)>)> = Vec::new();
        for e in &self.entries.list {
            let subject = e.row.subject.clone();
            if e.live.turn_open || !e.live.holds.is_empty() {
                prior.push((subject.clone(), LiveInputs { holds: e.live.holds.clone(), turn_open: e.live.turn_open, ..Default::default() }));
            }
            if e.last_turn_live {
                closed_live.insert(subject.clone());
            }
            if e.live.background_grace {
                graced.push(subject.clone());
            }
            kept.push((subject, e.restored.clone(), e.finished_tasks.clone()));
        }
        // What the windows hold now.
        let given: HashMap<usize, Value> = self.window_rows().into_iter().collect();
        let held: HashMap<String, String> = self
            .entries
            .list
            .iter()
            .enumerate()
            .map(|(i, e)| {
                let key = e.sent_key.clone().unwrap_or_else(|| given.get(&i).map(frame_key).unwrap_or_else(|| NOT_LISTED.into()));
                (e.row.subject.clone(), key)
            })
            .collect();
        self.loaded_from = None;
        self.ensure_loaded();
        for e in &mut self.entries.list {
            let subject = &e.row.subject;
            e.grace = None;
            e.live = prior.iter().find(|(s, _)| s == subject).map(|(_, l)| l.clone()).unwrap_or_default();
            if closed_live.contains(subject) {
                e.last_turn_live = true;
            }
            if let Some((_, restored, finished)) = kept.iter().find(|(s, _, _)| s == subject) {
                e.restored = restored.clone();
                e.finished_tasks = finished.clone();
            }
            if !e.live.holds.is_empty() {
                e.carried_holds.clear();
            }
            e.sent_key = held.get(subject).cloned();
        }
        for (subject, live) in &prior {
            if !self.entries.at.contains_key(subject) {
                let i = self.entry_of(subject);
                self.entries.list[i].live = live.clone();
            }
        }
        for (subject, _, finished) in &kept {
            if !finished.is_empty() && self.entries.at.get(subject).is_none_or(|&i| self.entries.list[i].finished_tasks.is_empty()) {
                let i = self.entry_of(subject);
                self.entries.list[i].finished_tasks = finished.clone();
            }
        }
        for subject in &graced {
            let i = self.entry_of(subject);
            self.arm_grace(i);
        }
        for c in reader.cards()? {
            let subject = format!("task:{}", c["taskId"].as_str().unwrap_or(""));
            let i = self.entry_of(&subject);
            let status = c["status"].as_str().unwrap_or("").to_string();
            let since = self.since_of_cause(i, &status).or_else(|| c["since"].as_str().map(str::to_string)).unwrap_or_else(|| self.now_iso());
            let s = |k: &str| c[k].as_str().map(str::to_string);
            self.entries.list[i].live.card = Some(Box::new(LiveCard { card: Card { status, since, detail: s("detail") }, words: None, project_id: s("projectId"), title: s("title") }));
        }
        let subjects: Vec<String> = self.entries.list.iter().map(|e| e.row.subject.clone()).collect();
        let archived = reader.archived(&subjects)?;
        let closed = reader.closed(&subjects)?;
        for e in &mut self.entries.list {
            if archived.contains(&e.row.subject) {
                e.live.archived = true;
            }
            if closed.contains(&e.row.subject) {
                e.live.closed = true;
            }
        }
        for subject in reader.dispatched()? {
            let i = self.entry_of(&subject);
            self.entries.list[i].live.dispatched = true;
        }
        // A saved plan panel lives on its row, not in a bridge: it is read again.
        for i in 0..self.entries.list.len() {
            let e = &self.entries.list[i];
            let Some(plan) = e.carried_holds.get("plan").filter(|p| !p.is_empty()).cloned() else { continue };
            if e.live.hold("plan").is_some() || !reader.plan_waiting(&e.row.subject, &plan)? {
                continue;
            }
            let e = &mut self.entries.list[i];
            let hold = Hold { kind: "plan".into(), id: plan, text: e.row.detail.clone(), since: e.row.since.clone() };
            e.live.holds.push(("plan".into(), hold));
            e.carried_holds.remove("plan");
        }
        self.boot_news = Some(Vec::new());
        let subjects: Vec<String> = self.entries.list.iter().map(|e| e.row.subject.clone()).collect();
        let done = self.recompose_all(reader, &subjects);
        let news = self.boot_news.take().unwrap_or_default();
        self.send_boot_news(&news);
        done
    }

    fn recompose_all(&mut self, reader: &dyn BootReader, subjects: &[String]) -> Result<(), String> {
        for subject in subjects {
            if !reader.live_process(subject)? {
                let end = ProcessEnd { cause: "restart".into(), commands_owed: reader.command_owed(subject)?, subagents_owed: reader.subagent_owed(subject)?, ..Default::default() };
                let i = self.entry_of(subject);
                let background = &self.entries.list[i].row.background;
                let survivors = survivors_of_process_end(background, &end);
                if lost_with_process(background, &survivors, &end) > 0 {
                    self.process_ended(subject, &end);
                    continue;
                }
                self.entries.list[i].row.background = survivors;
            }
            self.recompose(subject, Recompose { boot: true, ..NOT_LIVE });
        }
        Ok(())
    }
}
