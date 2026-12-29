//! Who spent the weekly quota (`person-usage.ts`, `shared/person-usage.ts`):
//! per person and per request. The points of the history are split by weight.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, params, Connection};

use super::history::{points_per_hour, read_history, split_points, Weighed, HOUR_MS};
use super::js::{self, column_f64, column_text, filled, num, opt_num, round1};
use super::ledger::{covered_by_ledger, ledger_coverage};
use super::ports::Workspace;
use super::transcripts::TranscriptCalls;

const MAX_DEPTH: usize = 8;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct TokenUsage {
    pub input: f64,
    pub output: f64,
    pub cache_write: f64,
    pub cache_read: f64,
}

pub fn weigh_tokens(u: &TokenUsage) -> f64 {
    u.input + 5.0 * u.output + 1.25 * u.cache_write + 0.1 * u.cache_read
}

#[derive(Debug, Clone, PartialEq)]
pub struct Call {
    pub ts: f64,
    pub weight: f64,
    pub person_id: Option<String>,
    /// The root session: the chat that produced the call.
    pub chat_key: String,
    pub request_id: Option<String>,
    pub request_text: String,
    /// `native`, `claude-code` or `record`.
    pub source: &'static str,
    pub points: Option<f64>,
}

impl Weighed for Call {
    fn ts(&self) -> f64 {
        self.ts
    }
    fn weight(&self) -> f64 {
        self.weight
    }
    fn set_points(&mut self, points: f64) {
        self.points = Some(points);
    }
}

impl Call {
    pub fn to_value(&self) -> Value {
        let mut out = js::object([
            ("ts", num(self.ts)),
            ("weight", num(self.weight)),
            ("personId", self.person_id.clone().into()),
            ("chatKey", self.chat_key.as_str().into()),
            ("requestId", self.request_id.clone().into()),
            ("requestText", self.request_text.as_str().into()),
            ("source", self.source.into()),
        ]);
        if let Some(points) = self.points {
            out.insert("points".into(), num(points));
        }
        Value::Object(out)
    }
}

pub(super) struct Mark {
    pub(super) ts: f64,
    pub(super) person_id: Option<String>,
    pub(super) message_id: Option<String>,
    pub(super) text: String,
}

/// Who was speaking at `ts`: binary search on the line of user messages.
fn last_before(line: &[Mark], ts: f64) -> Option<&Mark> {
    let (mut lo, mut hi, mut found) = (0i64, line.len() as i64 - 1, None);
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        let mark = &line[mid as usize];
        if mark.ts <= ts {
            found = Some(mark);
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    found
}

static TAG: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r#"<messaggio da="[^"]*"[^>]*>"#).ok());
static PREAMBLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s*Richiesta del gruppo «[^»]*», fatta da [^,]*, riassunta[^:]*:\s*").ok());
static SPACES: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\s+").ok());

/// The text after the last `<messaggio da=…>`, on one line, 220 characters.
pub fn request_text_of(content: &str) -> String {
    let last = TAG.as_ref().and_then(|re| re.find_iter(content).last());
    let body = match last {
        Some(tag) => content[tag.end()..].split("</messaggio>").next().unwrap_or(""),
        None => content,
    };
    let body = PREAMBLE.as_ref().map_or(body.into(), |re| re.replace(body, ""));
    let body = SPACES.as_ref().map_or_else(|| body.clone(), |re| re.replace_all(&body, " ").into_owned().into());
    js::slice_utf16(body.trim(), 220).to_string()
}

/// The calls of one Claude Code subagent: `(ts, usage)`.
pub type ReadTranscript<'a> = dyn FnMut(&str, &str) -> Vec<(f64, TokenUsage)> + 'a;

/// The reader over the transcripts on disk.
pub fn transcript_reader<'a>(
    workspace: &'a dyn Workspace,
    calls: &'a mut TranscriptCalls,
) -> impl FnMut(&str, &str) -> Vec<(f64, TokenUsage)> + 'a {
    move |cwd, sid| {
        let Some(file) = workspace.find_claude_transcript(cwd, sid) else { return Vec::new() };
        calls
            .read(&file)
            .into_iter()
            .map(|c| {
                let t = c.tokens;
                (c.ts, TokenUsage { input: t.input, output: t.output, cache_write: t.cache_write, cache_read: t.cache_read })
            })
            .collect()
    }
}

pub(super) struct Sub {
    parent: String,
    session: Option<String>,
    claude_id: Option<String>,
    cwd: String,
    runtime: Option<String>,
    created: f64,
}

pub(super) struct Authors {
    lines: HashMap<String, Vec<Mark>>,
    /// child session → (parent session, when it was born)
    parent: HashMap<String, (String, f64)>,
}

impl Authors {
    fn root_of<'a>(&'a self, sk: &'a str) -> &'a str {
        let mut k = sk;
        for _ in 0..MAX_DEPTH {
            let Some((parent, _)) = self.parent.get(k) else { break };
            k = parent;
        }
        k
    }

    /// The author at that instant; a subagent inherits it from its parent at birth.
    pub(super) fn at(&self, sk: &str, ts: f64) -> Option<&Mark> {
        let (mut k, mut t) = (sk, ts);
        for _ in 0..MAX_DEPTH {
            if k.is_empty() {
                break;
            }
            match self.parent.get(k) {
                Some((parent, born)) => (k, t) = (parent, *born),
                None => return self.lines.get(k).and_then(|line| last_before(line, t)),
            }
        }
        None
    }

    fn call(&self, ts: f64, weight: f64, sk: &str, mark: Option<&Mark>, source: &'static str, person: Option<Option<String>>) -> Call {
        Call {
            ts,
            weight,
            person_id: person.unwrap_or_else(|| mark.and_then(|m| m.person_id.clone())),
            chat_key: self.root_of(sk).to_string(),
            request_id: mark.and_then(|m| m.message_id.clone()),
            request_text: mark.map_or_else(String::new, |m| m.text.clone()),
            source,
            points: None,
        }
    }
}

/// The messages that say who asked, and the subagents that inherit them.
pub(super) fn author_index(db: &Connection, since_ms: f64, until_ms: f64) -> rusqlite::Result<(Vec<Sub>, Authors)> {
    let week = 7.0 * 24.0 * HOUR_MS;
    // Rows written by the machine continue the work of whoever asked for it.
    let mut lines: HashMap<String, Vec<Mark>> = HashMap::new();
    {
        let mut stmt = db.prepare(
            r#"SELECT id, session_key sk, timestamp ts, author_person_id pid, substr(content, 1, 4000) text,
      (blocks LIKE '%"kind":"dispatched-envelope"%' AND content NOT LIKE '%<messaggio da=%') machine
    FROM messages WHERE role = 'user' AND timestamp > ? AND timestamp <= ?
      AND (blocks IS NULL OR (blocks NOT LIKE '%"kind":"subagent-result"%' AND blocks NOT LIKE '%"kind":"process-exit"%'
        AND blocks NOT LIKE '%"kind":"goal-nudge"%' AND blocks NOT LIKE '%"kind":"hook-nudge"%'
        AND blocks NOT LIKE '%"kind":"scheduled-job"%'))
    ORDER BY timestamp"#,
        )?;
        let mut rows = stmt.query([js::iso(since_ms - week), js::iso(until_ms)])?;
        while let Some(r) = rows.next()? {
            let ts = js::parse_date(&column_text(r, 2)?.unwrap_or_default());
            if !ts.is_finite() {
                continue;
            }
            let line = lines.entry(column_text(r, 1)?.unwrap_or_default()).or_default();
            // A machine notice inside a conversation someone started continues it.
            if column_f64(r, 5)? != 0.0 && !line.is_empty() {
                continue;
            }
            line.push(Mark {
                ts,
                person_id: column_text(r, 3)?,
                message_id: column_text(r, 0)?,
                text: request_text_of(&column_text(r, 4)?.unwrap_or_default()),
            });
        }
    }

    let subs: Vec<Sub> = {
        let mut stmt = db.prepare("SELECT parent_session_key psk, session_key sk, claude_session_id csid, cwd, runtime, created_at\n    FROM subagents")?;
        let rows = stmt.query_map([], |r| {
            Ok(Sub {
                parent: column_text(r, 0)?.unwrap_or_default(),
                session: column_text(r, 1)?,
                claude_id: column_text(r, 2)?,
                cwd: column_text(r, 3)?.unwrap_or_default(),
                runtime: column_text(r, 4)?,
                created: js::parse_date(&column_text(r, 5)?.unwrap_or_default()),
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let parent = subs
        .iter()
        .filter_map(|s| filled(s.session.as_deref()).map(|sk| (sk.to_string(), (s.parent.clone(), s.created))))
        .collect();
    Ok((subs, Authors { lines, parent }))
}

/// Every call in the window, each with its author.
pub fn collect_calls(db: &Connection, since_ms: f64, until_ms: f64, read: &mut ReadTranscript<'_>) -> rusqlite::Result<Vec<Call>> {
    let week = 7.0 * 24.0 * HOUR_MS;
    let (subs, authors) = author_index(db, since_ms, until_ms)?;

    let mut calls = Vec::new();
    // The native engine: chats and subagents.
    {
        let mut stmt = db.prepare(
            "SELECT m.session_key sk, m.timestamp ts, COALESCE(m.usage_prompt_tokens,0) p, COALESCE(m.usage_completion_tokens,0) o,
      COALESCE(m.cache_read_tokens,0) cr, COALESCE(m.cache_creation_tokens,0) cw
    FROM messages m
    WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ?
      AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)
      AND (EXISTS (SELECT 1 FROM topics t WHERE t.session_key = m.session_key AND t.provider = 'topics')
        OR EXISTS (SELECT 1 FROM subagents s WHERE s.session_key = m.session_key AND s.runtime = 'topics'))",
        )?;
        let coverage = ledger_coverage(db)?;
        let mut rows = stmt.query([js::iso(since_ms), js::iso(until_ms)])?;
        while let Some(r) = rows.next()? {
            let sk = column_text(r, 0)?.unwrap_or_default();
            let ts = js::parse_date(&column_text(r, 1)?.unwrap_or_default());
            if covered_by_ledger(&coverage, &sk, ts) {
                continue;
            }
            let (p, o, cr, cw) = (column_f64(r, 2)?, column_f64(r, 3)?, column_f64(r, 4)?, column_f64(r, 5)?);
            let weight = weigh_tokens(&TokenUsage { input: (p - cr - cw).max(0.0), output: o, cache_write: cw, cache_read: cr });
            calls.push(authors.call(ts, weight, &sk, authors.at(&sk, ts), "native", None));
        }
    }

    // Claude Code subagents: their calls are in their transcript.
    for s in &subs {
        let Some(csid) = filled(s.claude_id.as_deref()).filter(|_| s.runtime.as_deref() != Some("topics")) else { continue };
        if !s.created.is_finite() || s.created > until_ms || s.created < since_ms - week {
            continue;
        }
        let mark = authors.at(&s.parent, s.created);
        for (ts, usage) in read(&s.cwd, csid) {
            if ts <= since_ms || ts > until_ms {
                continue;
            }
            calls.push(authors.call(ts, weigh_tokens(&usage), &s.parent, mark, "claude-code", None));
        }
    }

    // Registry rows: calls outside the engine.
    let mut stmt = db.prepare(
        "SELECT timestamp ts, session_key sk, author_person_id pid, purpose, label, COALESCE(input_tokens,0) i, COALESCE(output_tokens,0) o,
      COALESCE(cache_read_tokens,0) cr, COALESCE(cache_creation_tokens,0) cw
    FROM usage_records WHERE timestamp > ? AND timestamp <= ? AND measured = 1",
    )?;
    let mut rows = stmt.query(params![js::bind(since_ms), js::bind(until_ms)])?;
    while let Some(r) = rows.next()? {
        let ts = column_f64(r, 0)?;
        let sk = column_text(r, 1)?.unwrap_or_default();
        let pid = column_text(r, 2)?;
        let purpose = column_text(r, 3)?;
        let (i, o, cr, cw) = (column_f64(r, 5)?, column_f64(r, 6)?, column_f64(r, 7)?, column_f64(r, 8)?);
        let input = if purpose.as_deref() == Some("subagent") { (i - cr - cw).max(0.0) } else { i };
        let weight = weigh_tokens(&TokenUsage { input, output: o, cache_write: cw, cache_read: cr });
        let mark = if filled(pid.as_deref()).is_some() { None } else { authors.at(&sk, ts) };
        let person = pid.or_else(|| mark.and_then(|m| m.person_id.clone()));
        let mut call = authors.call(ts, weight, &sk, mark, "record", Some(person));
        // The caller's label says what the call did; the purpose is only its kind.
        if call.request_text.is_empty() {
            let label = column_text(r, 4)?;
            call.request_text = filled(label.as_deref().map(str::trim)).or(filled(purpose.as_deref())).unwrap_or("").to_string();
        }
        calls.push(call);
    }
    Ok(calls)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Meta {
    pub days: f64,
    pub since: String,
    pub until: String,
    pub quota_history: bool,
    pub total_points: Option<f64>,
    pub attributed_points: Option<f64>,
}

impl Meta {
    fn entries(&self) -> Map<String, Value> {
        js::object([
            ("days", num(self.days)),
            ("since", self.since.as_str().into()),
            ("until", self.until.as_str().into()),
            ("quotaHistory", self.quota_history.into()),
            ("totalPoints", opt_num(self.total_points)),
            ("attributedPoints", opt_num(self.attributed_points)),
        ])
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Computed {
    pub calls: Vec<Call>,
    pub meta: Meta,
}

impl Computed {
    pub fn to_value(&self) -> Value {
        let calls: Vec<Value> = self.calls.iter().map(Call::to_value).collect();
        Value::Object(js::object([("calls", calls.into()), ("meta", Value::Object(self.meta.entries()))]))
    }
}

pub fn compute_calls(db: &Connection, days: f64, now: f64, history_file: &Path, read: &mut ReadTranscript<'_>) -> rusqlite::Result<Computed> {
    let since = now - days * 24.0 * HOUR_MS;
    let mut calls = collect_calls(db, since, now, read)?;
    let history = read_history(history_file);
    let (mut total, mut attributed) = (None, None);
    if let Some(history) = &history {
        let hours = points_per_hour(history, since, now);
        split_points(&mut calls, &hours);
        total = Some(hours.total());
        attributed = Some(calls.iter().fold(0.0, |s, c| s + c.points.unwrap_or(0.0)));
    }
    let meta = Meta {
        days,
        since: js::iso(since),
        until: js::iso(now),
        quota_history: history.is_some(),
        total_points: total,
        attributed_points: attributed,
    };
    Ok(Computed { calls, meta })
}

fn names_of(db: &Connection) -> rusqlite::Result<HashMap<String, String>> {
    let mut stmt = db.prepare("SELECT id, display_name FROM people")?;
    let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?.into_iter().filter_map(|(id, name)| name.map(|n| (id, n))).collect())
}

pub const NO_AUTHOR: &str = "senza autore";

fn name_of(names: &HashMap<String, String>, person: Option<&str>) -> String {
    filled(person).map_or_else(|| NO_AUTHOR.into(), |id| names.get(id).cloned().unwrap_or_else(|| id.to_string()))
}

/// Descending by the first key, then by the second.
fn descending(a: (f64, f64), b: (f64, f64)) -> std::cmp::Ordering {
    let order = |x: f64, y: f64| y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal);
    order(a.0, b.0).then_with(|| order(a.1, b.1))
}

/// `PeopleUsage`.
pub fn people_usage(c: &Computed, db: &Connection, workspace: &dyn Workspace) -> rusqlite::Result<Value> {
    let names = names_of(db)?;
    let channel_only: HashSet<String> = workspace.channel_only_people(db)?;
    let mut order: Vec<(Option<&str>, f64, f64)> = Vec::new();
    let mut index: HashMap<Option<&str>, usize> = HashMap::new();
    for call in &c.calls {
        let id = call.person_id.as_deref();
        let at = *index.entry(id).or_insert_with(|| {
            order.push((id, 0.0, 0.0));
            order.len() - 1
        });
        order[at].1 += call.weight;
        order[at].2 += call.points.unwrap_or(0.0);
    }
    let total_weight = c.calls.iter().fold(0.0, |s, x| s + x.weight);
    let total_points = c.meta.attributed_points.unwrap_or(0.0);
    let history = c.meta.quota_history;
    let mut rows: Vec<((f64, f64), Value)> = order
        .iter()
        .map(|&(id, weight, points)| {
            let share = if history && total_points > 0.0 {
                100.0 * points / total_points
            } else if total_weight > 0.0 {
                100.0 * weight / total_weight
            } else {
                0.0
            };
            let row = js::object([
                ("personId", id.map(str::to_string).into()),
                ("name", name_of(&names, id).into()),
                ("weighted", num(js::round(weight))),
                ("accountPct", opt_num(history.then(|| round1(points)))),
                ("sharePct", num(round1(share))),
                ("canMerge", id.is_some_and(|id| channel_only.contains(id)).into()),
            ]);
            // Ordered on the full values: rounded, small rows came out equal.
            ((if history { points } else { weight }, js::round(weight)), Value::Object(row))
        })
        .collect();
    rows.sort_by(|a, b| descending(a.0, b.0));
    let mut out = c.meta.entries();
    out.insert("people".into(), rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>().into());
    Ok(Value::Object(out))
}

struct Request<'a> {
    call: &'a Call,
    chat_name: String,
    first: f64,
    calls: f64,
    weighted: f64,
    points: f64,
}

/// `PersonUsageDetail`.
pub fn person_detail(c: &Computed, db: &Connection, person_id: Option<&str>) -> rusqlite::Result<Value> {
    let names = names_of(db)?;
    let mut stmt = db.prepare("SELECT session_key, name FROM topics")?;
    let chats: HashMap<String, String> = stmt
        .query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?.unwrap_or_default())))?
        .collect::<rusqlite::Result<_>>()?;
    let mut order: Vec<Request<'_>> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for call in c.calls.iter().filter(|call| call.person_id.as_deref() == person_id) {
        let key = format!("{}\u{0}{}", call.chat_key, call.request_id.as_deref().unwrap_or(&call.request_text));
        let at = *index.entry(key).or_insert_with(|| {
            let chat_name = chats.get(&call.chat_key).cloned().unwrap_or_else(|| call.chat_key.clone());
            order.push(Request { call, chat_name, first: call.ts, calls: 0.0, weighted: 0.0, points: 0.0 });
            order.len() - 1
        });
        let r = &mut order[at];
        r.calls += 1.0;
        r.weighted += call.weight;
        r.first = r.first.min(call.ts);
        r.points += call.points.unwrap_or(0.0);
    }
    let history = c.meta.quota_history;
    let mut requests: Vec<((f64, f64), Value)> = order
        .into_iter()
        .map(|r| {
            let pct = history.then(|| round1(r.points));
            let weighted = js::round(r.weighted);
            let row = js::object([
                ("chatKey", r.call.chat_key.as_str().into()),
                ("chatName", r.chat_name.into()),
                ("requestId", r.call.request_id.clone().into()),
                ("request", r.call.request_text.as_str().into()),
                ("at", js::iso(r.first).into()),
                ("calls", num(r.calls)),
                ("weighted", num(weighted)),
                ("accountPct", opt_num(pct)),
            ]);
            ((pct.unwrap_or(0.0), weighted), Value::Object(row))
        })
        .collect();
    requests.sort_by(|a, b| descending(a.0, b.0));
    let mut out = c.meta.entries();
    out.insert("personId".into(), person_id.map(str::to_string).into());
    out.insert("name".into(), name_of(&names, person_id).into());
    out.insert("requests".into(), requests.into_iter().map(|(_, v)| v).collect::<Vec<_>>().into());
    Ok(Value::Object(out))
}
