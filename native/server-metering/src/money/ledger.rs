//! The three ledgers of consumption: side calls (`side-calls.ts`), the native
//! children (`subagent-ledger.ts`) and the card actions (`card-actions.ts`).
//! The write functions take the connection of whoever owns the table.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, params, Connection};

use super::api::CacheCost;
use super::js::{self, bind_opt, column_f64, column_opt_f64, column_text, filled, number, positive_of};
use super::pricing::{calculate_cost_with_cache, model_price};

/// One priced call made outside a turn. `tokens` is `None` when not measured.
#[derive(Debug, Clone, PartialEq)]
pub struct SideCall {
    pub at: f64,
    pub purpose: String,
    pub provider: String,
    pub model: String,
    pub session_key: Option<String>,
    pub duration_ms: f64,
    pub error: Option<String>,
    pub tokens: Option<SideTokens>,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SideTokens {
    pub prompt: f64,
    pub completion: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub cache_creation1h: f64,
}

impl SideCall {
    pub fn to_value(&self) -> Value {
        let mut out = js::object([
            ("at", js::num(self.at)),
            ("purpose", self.purpose.as_str().into()),
            ("provider", self.provider.as_str().into()),
            ("model", self.model.as_str().into()),
        ]);
        if let Some(key) = &self.session_key {
            out.insert("sessionKey".into(), key.as_str().into());
        }
        out.insert("durationMs".into(), js::num(self.duration_ms));
        if let Some(error) = &self.error {
            out.insert("error".into(), error.as_str().into());
        }
        out.insert("measured".into(), self.tokens.is_some().into());
        let t = self.tokens;
        let fields = [
            ("promptTokens", t.map(|t| t.prompt)),
            ("completionTokens", t.map(|t| t.completion)),
            ("cacheReadTokens", t.map(|t| t.cache_read)),
            ("cacheCreationTokens", t.map(|t| t.cache_creation)),
            ("cacheCreation1hTokens", t.map(|t| t.cache_creation1h)),
            ("costUsd", self.cost_usd),
        ];
        for (key, value) in fields {
            out.insert(key.into(), js::opt_num(value));
        }
        Value::Object(out)
    }
}

/// The answer of one `complete()`. `args` has Bun's shape: `provider`,
/// `options {purpose, sessionKey}`, `result {usage, error}`, `thrown` (the
/// message of the error), `runModel`, `durationMs`, `at`.
pub fn side_call_of(args: &Value) -> SideCall {
    let usage = &args["result"]["usage"];
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let model = text(&usage["model"]).or_else(|| text(&args["runModel"])).unwrap_or_else(|| "unknown".into());
    let failure = args.get("thrown").and_then(|t| t.as_str()).or_else(|| args["result"]["error"].as_str());
    let mut call = SideCall {
        at: args["at"].as_f64().unwrap_or(0.0),
        purpose: args["options"]["purpose"].as_str().unwrap_or("other").to_string(),
        provider: args["provider"].as_str().unwrap_or_default().to_string(),
        model,
        session_key: text(&args["options"]["sessionKey"]),
        duration_ms: args["durationMs"].as_f64().unwrap_or(0.0),
        error: filled(failure).map(|f| js::slice_utf16(f, 200).to_string()),
        tokens: None,
        cost_usd: None,
    };
    let n = |key: &str| positive_of(&usage[key]);
    let own = usage["costUsd"].as_f64().filter(|c| c.is_finite());
    let empty = n("promptTokens") == 0.0
        && n("completionTokens") == 0.0
        && n("cacheReadTokens") == 0.0
        && n("cacheCreationTokens") == 0.0
        && own.is_none_or(|c| c <= 0.0);
    if !js::truthy(usage) || empty {
        return call;
    }
    let read = n("cacheReadTokens");
    let write = n("cacheCreationTokens");
    let write1h = n("cacheCreation1hTokens").min(write);
    call.cost_usd = own.map(|c| c.max(0.0)).or_else(|| {
        model_price(&call.model).is_some().then(|| {
            calculate_cost_with_cache(&CacheCost {
                model: &call.model,
                fresh_input_tokens: (n("promptTokens") - read - write).max(0.0),
                output_tokens: n("completionTokens"),
                fast_mode: false,
                cache_read_tokens: read,
                cache_creation_tokens: write - write1h,
                cache_creation1h_tokens: write1h,
            })
        })
    });
    call.tokens = Some(SideTokens {
        prompt: n("promptTokens"),
        completion: n("completionTokens"),
        cache_read: read,
        cache_creation: write,
        cache_creation1h: write1h,
    });
    call
}

pub fn format_side_call_log(c: &SideCall) -> String {
    let mut line = format!("[sidecall] at={} purpose={} provider={} model={}", js::iso(c.at), c.purpose, c.provider, c.model);
    if let Some(key) = &c.session_key {
        line.push_str(&format!(" session={key}"));
    }
    match c.tokens {
        Some(t) => line.push_str(&format!(
            " input={} cache_read={} cache_write={} cache_write_1h={} output={} usd={}",
            number(t.prompt - t.cache_read - t.cache_creation),
            number(t.cache_read),
            number(t.cache_creation),
            number(t.cache_creation1h),
            number(t.completion),
            c.cost_usd.map_or_else(|| "?".into(), |usd| js::to_fixed(usd, 4)),
        )),
        None => line.push_str(" unmeasured"),
    }
    line.push_str(&format!(" ms={}", number(c.duration_ms)));
    if let Some(error) = &c.error {
        line.push_str(&format!(" failed={}", Value::from(error.as_str())));
    }
    line
}

/// The row of a side call in `usage_records`.
pub fn record_side_call(db: &Connection, c: &SideCall) -> rusqlite::Result<()> {
    let t = c.tokens;
    db.prepare_cached(
        "INSERT INTO usage_records (timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd,
           purpose, provider, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, duration_ms, measured, error)
         VALUES (?, ?, (SELECT id FROM topics WHERE session_key = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?
    .execute(params![
        js::bind(c.at),
        c.session_key.as_deref().unwrap_or("side-call"),
        c.session_key,
        c.model,
        bind_opt(t.map(|t| t.prompt)),
        bind_opt(t.map(|t| t.completion)),
        bind_opt(t.map(|t| t.prompt + t.completion)),
        c.cost_usd,
        c.purpose,
        c.provider,
        bind_opt(t.map(|t| t.cache_read)),
        bind_opt(t.map(|t| t.cache_creation)),
        bind_opt(t.map(|t| t.cache_creation1h)),
        js::bind(c.duration_ms),
        i64::from(t.is_some()),
        c.error,
    ])?;
    Ok(())
}

/// The model a call ran on: the provider's answer, the model asked, its default.
pub fn run_model_of(completion_model: Option<&str>, asked: Option<&str>, default_model: Option<&str>) -> String {
    filled(completion_model).or(filled(asked)).or(filled(default_model)).unwrap_or("").to_string()
}

// ── subagent ledger ──

/// The last ledger row time (ms) per child session.
pub fn ledger_coverage(db: &Connection) -> rusqlite::Result<HashMap<String, f64>> {
    let mut stmt = db.prepare("SELECT session_key sk, MAX(timestamp) mx FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key")?;
    let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_f64(r, 1)?)))?;
    rows.collect()
}

/// Whether the message at `ts_ms` of this session is already in a ledger row.
pub fn covered_by_ledger(coverage: &HashMap<String, f64>, session_key: &str, ts_ms: f64) -> bool {
    coverage.get(session_key).copied().unwrap_or(-1.0) >= ts_ms
}

pub const LEDGER_JOIN: &str = "LEFT JOIN (SELECT session_key sk, MAX(timestamp) mx FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key) lg ON lg.sk = m.session_key";
pub const LEDGER_UNCOVERED: &str = "(lg.mx IS NULL OR lg.mx < CAST(strftime('%s', m.timestamp) AS INTEGER) * 1000)";

// ── card actions ──

#[derive(Debug, Clone, PartialEq)]
pub struct CardRequest {
    /// `write`, `read_one` or `read_wide`.
    pub kind: &'static str,
    pub project_id: Option<String>,
    pub task_ref: Option<String>,
}

impl CardRequest {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("kind", self.kind.into()),
            ("projectId", self.project_id.clone().into()),
            ("taskRef", self.task_ref.clone().into()),
        ]))
    }
}

/// `decodeURIComponent`; an escape it cannot read is its `URIError`.
fn decode(s: &str) -> Result<String, String> {
    let malformed = || "URI error".to_string();
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = s.get(at + 1..at + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit())).ok_or_else(malformed)?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| malformed())?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).map_err(|_| malformed())
}

static BOARD_TASK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^/api/boards/([^/]+)/tasks/([^/]+)(/[^?]*)?$").ok());
static BOARD_LIST: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^/api/boards/([^/]+)/tasks/?$").ok());
static ALL_BOARDS_TASK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^/api/all-boards/tasks/([^/]+)(/peek)?$").ok());

fn captures<'a>(re: &LazyLock<Option<Regex>>, s: &'a str) -> Option<regex::Captures<'a>> {
    re.as_ref()?.captures(s)
}

/// What a request does to the board; `None` when it is not a board request. The
/// error is Bun's `URIError` on a path with a broken escape.
pub fn classify_card_request(method: &str, pathname: &str) -> Result<Option<CardRequest>, String> {
    let m = method.to_uppercase();
    let read = m == "GET" || m == "HEAD";
    let one = if read { "read_one" } else { "write" };
    if let Some(r) = captures(&BOARD_LIST, pathname) {
        let kind = if read { "read_wide" } else { "write" };
        return Ok(Some(CardRequest { kind, project_id: Some(decode(&r[1])?), task_ref: None }));
    }
    if let Some(r) = captures(&BOARD_TASK, pathname) {
        return Ok(Some(CardRequest { kind: one, project_id: Some(decode(&r[1])?), task_ref: Some(decode(&r[2])?) }));
    }
    if let Some(r) = captures(&ALL_BOARDS_TASK, pathname) {
        if !r[1].starts_with("by-") {
            return Ok(Some(CardRequest { kind: one, project_id: None, task_ref: Some(decode(&r[1])?) }));
        }
    }
    let wide = pathname.starts_with("/api/all-boards/") || pathname.starts_with("/api/boards/");
    Ok(wide.then_some(CardRequest { kind: "read_wide", project_id: None, task_ref: None }))
}

/// A full id or the start of one. A range, not `LIKE`: that reads the whole table, whose
/// rows are large, and this runs at every request about a card.
const CARD_OF: &str = "SELECT id, project_id AS projectId FROM tasks WHERE id >= ?1 AND id <= ?1 || iif(length(?1) < 36, char(1114111), '') LIMIT 2";

/// The card behind a full id or an 8-character prefix, with its board.
fn resolve_card(db: &Connection, task_ref: &str, project_id: Option<&str>) -> rusqlite::Result<Option<(String, Option<String>)>> {
    let mut stmt = db.prepare_cached(CARD_OF)?;
    let mut rows = stmt
        .query_map([task_ref], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.len() == 1 {
        return Ok(rows.pop());
    }
    Ok(filled(project_id).map(|p| (task_ref.to_string(), Some(p.to_string()))))
}

/// Stores one completed card request; wide reads and failures leave no trace.
pub fn record_card_request(db: &Connection, method: &str, pathname: &str, status: f64, at: f64) -> Result<bool, String> {
    if status >= 400.0 {
        return Ok(false);
    }
    let Some(c) = classify_card_request(method, pathname)?.filter(|c| c.kind != "read_wide") else { return Ok(false) };
    let stored = || -> rusqlite::Result<bool> {
        let mut task_id = None;
        let mut project_id = c.project_id.clone();
        if let Some(task_ref) = filled(c.task_ref.as_deref()) {
            let Some((id, project)) = resolve_card(db, task_ref, c.project_id.as_deref())? else { return Ok(false) };
            task_id = Some(id);
            project_id = project;
        }
        let Some(project_id) = filled(project_id.as_deref()) else { return Ok(false) };
        let changed = db
            .prepare_cached("INSERT OR IGNORE INTO card_actions (at, task_id, project_id, kind) VALUES (?, ?, ?, ?)")?
            .execute(params![js::bind(at), task_id, project_id, c.kind])?;
        Ok(changed > 0)
    };
    Ok(stored().unwrap_or(false))
}

/// The register from `since_ms` on, with each board's folder.
pub fn read_card_actions(db: &Connection, since_ms: f64) -> Vec<Value> {
    let read = || -> rusqlite::Result<Vec<Value>> {
        let mut stmt = db.prepare(
            "SELECT a.at, a.task_id AS taskId, a.project_id AS projectId, p.path AS projectPath, a.kind
             FROM card_actions a LEFT JOIN projects p ON p.id = a.project_id WHERE a.at >= ? ORDER BY a.at",
        )?;
        let rows = stmt.query_map([js::bind(since_ms)], |r| {
            let row: Map<String, Value> = js::object([
                ("at", js::opt_num(column_opt_f64(r, 0)?)),
                ("taskId", column_text(r, 1)?.into()),
                ("projectId", column_text(r, 2)?.into()),
                ("projectPath", column_text(r, 3)?.into()),
                ("kind", column_text(r, 4)?.into()),
            ]);
            Ok(Value::Object(row))
        })?;
        rows.collect()
    };
    read().unwrap_or_default()
}

static LOG_LINE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z) \[HTTP\] \S+ (GET|POST|PATCH|PUT|DELETE) (\S+) ([0-9]{3}) ").ok()
});

/// Fills the register from the server log and the cards' comments. Idempotent.
pub fn backfill_card_actions<'a>(db: &Connection, log_lines: impl IntoIterator<Item = &'a str>, since_ms: f64) -> Result<usize, String> {
    let mut n = 0;
    for line in log_lines {
        let Some(m) = captures(&LOG_LINE, line) else { continue };
        let at = js::parse_date(&m[1]);
        let status = m[4].parse().unwrap_or(f64::NAN);
        if at >= since_ms && record_card_request(db, &m[2], &m[3], status, at)? {
            n += 1;
        }
    }
    let comments = db.execute(
        "INSERT OR IGNORE INTO card_actions (at, task_id, project_id, kind)
         SELECT CAST(strftime('%s', c.created_at) AS INTEGER) * 1000 + CAST(substr(strftime('%f', c.created_at), 4) AS INTEGER), c.task_id, t.project_id, 'write'
         FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE c.created_at >= ?",
        [js::iso(since_ms)],
    );
    Ok(n + comments.unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers PERF-IDLE-READS-01
    #[test]
    fn the_card_of_a_request_is_found_without_reading_every_card() {
        let db = Connection::open_in_memory().expect("open");
        db.execute_batch("CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT); INSERT INTO tasks VALUES ('abcd1234-0000-4000-8000-000000000001', 'p'), ('abcd1235-0000-4000-8000-000000000002', 'q');").expect("cards");
        let plan: String = db.query_row(&format!("EXPLAIN QUERY PLAN {CARD_OF}"), ["abcd1234"], |r| r.get(3)).expect("plan");
        assert!(plan.starts_with("SEARCH tasks"), "{plan}");
        let board = |task_ref: &str| resolve_card(&db, task_ref, Some("asked")).expect("read").and_then(|(_, board)| board);
        assert_eq!(board("abcd1234").as_deref(), Some("p"));
        assert_eq!(board("abcd1235-0000-4000-8000-000000000002").as_deref(), Some("q"));
        // Two cards, or none: the board of the address is the one counted.
        assert_eq!((board("abcd").as_deref(), board("ffff").as_deref()), (Some("asked"), Some("asked")));
    }
}
