//! The «waiting for you» inbox (`server/attention/waiting-items.ts`): a JSON
//! file of its own, or memory.

use std::path::PathBuf;

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;

use super::js::{head, parse_date, string_of, text, trim, truthy};

const WHY_MAX: usize = 1500;
const TITLE_MAX: usize = 200;
const FROM_MAX: usize = 80;

/// `None`: no date. `Some(None)`: not a date.
fn as_ms(v: Option<&Value>) -> Option<Option<f64>> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::Number(n)) => Some(n.as_f64()),
        Some(other) => Some(parse_date(&string_of(other)).map(|ms| ms as f64)),
    }
}

/// A reason in words when the input is not an item. `kinds`: `WAITING_KINDS`.
pub fn validate_waiting_open(input: &Value, kinds: &[&str]) -> Option<String> {
    let kind = input.get("tipo").map(string_of).unwrap_or_else(|| "undefined".into()); // allow-italian: wire field of the hub
    if !kinds.contains(&kind.as_str()) {
        return Some(format!("tipo: {}", kinds.join(", "))); // allow-italian: wire field of the hub
    }
    if !input["title"].as_str().is_some_and(|t| !trim(t).is_empty()) {
        return Some("title required".into());
    }
    if as_ms(input.get("due")) == Some(None) {
        return Some("due is not a date".into());
    }
    // claude:// opens a session in the desktop app
    if let Some(link) = input.get("link").filter(|l| truthy(Some(l))).map(string_of) {
        if !["http://", "https://", "#", "claude://"].iter().any(|p| link.starts_with(p)) {
            return Some("link: http(s), #page or claude://".into());
        }
    }
    None
}

/// Login-style items are one row, whoever raised them.
fn identity(key: Option<&str>, from: &str, title: &str) -> String {
    let access = |k: &str| {
        let k = k.to_ascii_lowercase();
        ["access", "login"].iter().any(|p| k.strip_prefix(p).is_some_and(|rest| rest.is_empty() || rest.starts_with([':', '-', '_'])))
    };
    match key.filter(|k| !k.is_empty()) {
        Some(k) if access(k) => "access".into(),
        Some(k) => format!("key:{k}"),
        None => format!("title:{from}|{}", trim(head(title, TITLE_MAX)).to_lowercase()),
    }
}

fn identity_of(row: &Map<String, Value>) -> String {
    identity(text(row, "key"), text(row, "from").unwrap_or(""), text(row, "title").unwrap_or(""))
}

fn number(row: &Map<String, Value>, key: &str) -> Option<f64> {
    row.get(key).and_then(Value::as_f64)
}

fn hub_ids(row: &Map<String, Value>) -> Vec<String> {
    row.get("hubIds").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

fn is_open(row: &Map<String, Value>, t: f64) -> bool {
    let expired = number(row, "ttl").is_some_and(|ttl| number(row, "seenAt").or_else(|| number(row, "at")).unwrap_or(0.0) + ttl <= t);
    let closed = match row.get("closed").filter(|c| truthy(Some(c))) {
        None => false,
        Some(c) => !c["until"].as_f64().is_some_and(|until| until <= t),
    };
    !closed && !expired
}

/// The `link` of a card: `#task=<id>`.
fn named_card(link: &str) -> Option<&str> {
    let mut rest = link;
    while let Some(at) = rest.find("#task=") {
        rest = &rest[at + 6..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or(rest.len()).min(80);
        if end >= 6 {
            return Some(&rest[..end]);
        }
    }
    None
}

fn public(row: &Map<String, Value>) -> Value {
    Value::Object(row.iter().filter(|(k, _)| *k != "hubIds" && *k != "closed").map(|(k, v)| (k.clone(), v.clone())).collect())
}

/// What the store needs to know about a card.
#[derive(Debug, Clone)]
pub struct CardLookup {
    pub status: String,
    /// True while the card waits for a person.
    pub waits: bool,
}

pub type CardOf = Box<dyn Fn(&str) -> Option<CardLookup> + Send>;
pub type Clock = Box<dyn Fn() -> i64 + Send>;
/// A new item's id: four random bytes, hex.
pub type NewId = Box<dyn FnMut() -> String + Send>;

pub fn random_id() -> String {
    let mut bytes = [0u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        bytes = topics_server_core::js::now_ms().to_le_bytes()[..4].try_into().unwrap_or_default();
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub struct WaitingStore {
    file: Option<PathBuf>,
    now: Clock,
    card_of: Option<CardOf>,
    kinds: Vec<String>,
    pub new_id: NewId,
    rows: Vec<Map<String, Value>>,
}

impl WaitingStore {
    /// `kinds`: `WAITING_KINDS` of `shared/waiting-kind`. `file` `None` keeps all in memory.
    pub fn new(file: Option<PathBuf>, now: Clock, card_of: Option<CardOf>, kinds: &[&str]) -> Self {
        let mut rows: Vec<Map<String, Value>> = Vec::new();
        let saved = file.as_ref().and_then(|f| std::fs::read_to_string(f).ok()).and_then(|t| serde_json::from_str::<Value>(&t).ok());
        for row in saved.as_ref().and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object) {
            if truthy(row.get("id")) && truthy(row.get("title")) {
                let mut row = row.clone();
                if row.get("hubIds").is_none_or(Value::is_null) {
                    row.insert("hubIds".into(), json!([]));
                }
                match rows.iter_mut().find(|r| r.get("id") == row.get("id")) {
                    Some(slot) => *slot = row,
                    None => rows.push(row),
                }
            }
        }
        Self { file, now, card_of, kinds: kinds.iter().map(|k| k.to_string()).collect(), new_id: Box::new(random_id), rows }
    }

    /// Best-effort: the in-memory inbox keeps working.
    fn persist(&self) {
        let Some(file) = &self.file else { return };
        let body = stringify(&Value::Array(self.rows.iter().cloned().map(Value::Object).collect()));
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(file, body);
    }

    fn open_rows(&self) -> Vec<Value> {
        let t = (self.now)() as f64;
        self.rows.iter().filter(|r| is_open(r, t)).map(public).collect()
    }

    pub fn open(&mut self, input: &Value, hub_id: Option<&str>, at: Option<f64>) -> Value {
        let t = (self.now)() as f64;
        let said = |k: &str| input.get(k).filter(|v| truthy(Some(v))).map(string_of);
        let key = said("key").map(|k| head(&k, 80).to_string());
        let mut task_id = said("taskId").map(|k| head(trim(&k), 80).to_string());
        if task_id.as_deref().is_none_or(str::is_empty) {
            if let Some(card_of) = &self.card_of {
                let link = input.get("link").map(string_of).unwrap_or_default();
                if let Some(named) = named_card(&link) {
                    // Only a card that waits for a person: leaving that state closes the item later.
                    if card_of(named).is_some_and(|c| c.waits && c.status != "done" && c.status != "archived") {
                        task_id = Some(named.to_string());
                    }
                }
            }
        }
        let ttl = input.get("ttl").filter(|v| !v.is_null()).and_then(|v| v.as_f64().or_else(|| trim(&string_of(v)).parse().ok())).filter(|n: &f64| n.is_finite() && *n > 0.0);
        let recommended = said("recommended").map(|r| head(&r, 300).to_string());
        let not_null = |k: &str| input.get(k).filter(|v| !v.is_null()).map(string_of).unwrap_or_default();
        let from = head(&not_null("from"), FROM_MAX).to_string();
        let title = head(&input.get("title").map(string_of).unwrap_or_else(|| "undefined".into()), TITLE_MAX).to_string();
        let id = identity(key.as_deref(), &from, &title);
        let same: Vec<Map<String, Value>> = self.rows.iter().filter(|r| identity_of(r) == id && is_open(r, t)).cloned().collect();
        let since = same.iter().filter_map(|r| number(r, "at")).fold(at.unwrap_or(t), f64::min);
        let mut ids: Vec<String> = Vec::new();
        for hub in same.iter().flat_map(hub_ids).chain(hub_id.filter(|h| !h.is_empty()).map(str::to_string)) {
            if !ids.contains(&hub) {
                ids.push(hub);
            }
        }
        self.rows.retain(|r| !same.iter().any(|s| s.get("id") == r.get("id")));
        let due = as_ms(input.get("due"));
        let row_id = same.first().and_then(|r| r.get("id")).cloned().unwrap_or_else(|| json!((self.new_id)()));
        let mut row = Map::new();
        row.insert("id".into(), row_id);
        if let Some(kind) = input.get("tipo") { // allow-italian: wire field of the hub
            row.insert("tipo".into(), kind.clone()); // allow-italian: wire field of the hub
        }
        row.insert("title".into(), json!(title));
        row.insert("why".into(), json!(head(&not_null("why"), WHY_MAX)));
        row.insert("link".into(), said("link").map(Value::from).unwrap_or(Value::Null));
        row.insert("from".into(), json!(from));
        row.insert("at".into(), json!(since));
        if let Some(due) = due {
            row.insert("due".into(), due.map(Value::from).unwrap_or(Value::Null));
        }
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            row.insert("key".into(), json!(key));
        }
        if let Some(task_id) = task_id.filter(|k| !k.is_empty()) {
            row.insert("taskId".into(), json!(task_id));
        }
        if let Some(recommended) = recommended.filter(|k| !k.is_empty()) {
            row.insert("recommended".into(), json!(recommended));
        }
        if let Some(ttl) = ttl {
            row.insert("ttl".into(), json!(ttl));
        }
        row.insert("seenAt".into(), json!(t));
        row.insert("hubIds".into(), json!(ids));
        let out = public(&row);
        self.rows.push(row);
        self.persist();
        out
    }

    fn close_row(row: &mut Map<String, Value>, at: f64, until: Option<f64>) {
        row.insert("closed".into(), json!({ "at": at, "until": until }));
    }

    /// Closes (or snoozes with `until`); false when no such item is open.
    pub fn close(&mut self, id: &str, until: Option<&Value>) -> bool {
        let t = (self.now)() as f64;
        let Some(row) = self.rows.iter_mut().find(|r| text(r, "id") == Some(id)).filter(|r| is_open(r, t)) else { return false };
        Self::close_row(row, t, as_ms(until).flatten());
        self.persist();
        true
    }

    pub fn list(&self) -> Vec<Value> {
        let mut out = self.open_rows();
        let due = |v: &Value| v["due"].as_f64().unwrap_or(f64::INFINITY);
        out.sort_by(|a, b| due(a).total_cmp(&due(b)).then_with(|| a["at"].as_f64().unwrap_or(0.0).total_cmp(&b["at"].as_f64().unwrap_or(0.0))));
        out
    }

    /// The hub ids behind an item.
    pub fn hub_ids_of(&self, id: &str) -> Vec<String> {
        self.rows.iter().find(|r| text(r, "id") == Some(id)).map(hub_ids).unwrap_or_default()
    }

    /// Closes the items whose card left review or reached done.
    pub fn sync_cards(&mut self, lookup: Option<&dyn Fn(&str) -> Option<CardLookup>>) -> usize {
        let t = (self.now)() as f64;
        let stored = self.card_of.as_deref();
        let Some(lookup) = lookup.or(stored.map(|f| f as &dyn Fn(&str) -> Option<CardLookup>)) else { return 0 };
        let mut n = 0;
        for row in &mut self.rows {
            let Some(task_id) = text(row, "taskId").filter(|id| !id.is_empty()) else { continue };
            if !is_open(row, t) {
                continue;
            }
            let Some(card) = lookup(task_id) else { continue };
            if card.status == "done" || card.status == "archived" || !card.waits {
                Self::close_row(row, t, None);
                n += 1;
            }
        }
        if n > 0 {
            self.persist();
        }
        n
    }

    /// Ingests the hub's current list.
    pub fn ingest_hub_items(&mut self, items: &[Value]) -> bool {
        let mut changed = false;
        let t = (self.now)() as f64;
        let kinds: Vec<String> = self.kinds.clone();
        let kinds: Vec<&str> = kinds.iter().map(String::as_str).collect();
        for h in items {
            let Some(id) = h["id"].as_str() else { continue };
            if validate_waiting_open(h, &kinds).is_some() {
                continue;
            }
            // Closed here and not yet on the hub: leave it closed.
            if self.rows.iter().any(|r| hub_ids(r).iter().any(|x| x == id) && !is_open(r, t)) {
                continue;
            }
            let before = self.open_rows();
            self.open(h, Some(id), h["at"].as_f64());
            if self.open_rows() != before {
                changed = true;
            }
        }
        // A tombstone has done its job once the hub no longer lists the item.
        let listed: Vec<&str> = items.iter().filter_map(|i| i["id"].as_str()).collect();
        self.rows.retain(|r| {
            let ids = hub_ids(r);
            if ids.is_empty() || ids.iter().any(|id| listed.contains(&id.as_str())) {
                return true;
            }
            let forever = r.get("closed").map(|c| c["until"].is_null());
            let drop = forever.unwrap_or(true) || is_open(r, t);
            changed |= drop;
            !drop
        });
        if changed {
            self.persist();
        }
        changed
    }
}
