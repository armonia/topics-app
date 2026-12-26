//! `GET /api/usage/people` and `/:personId`: `server/usage/person-usage.ts`, with
//! `channelOnlyPeople` of `server/lib/person-identities.ts`. The counting rules
//! are in the header of the first.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_core::js::iso_time;

use crate::transcripts::{self, Tokens};
use crate::{js, sql};

const HOUR_MS: i64 = 3_600_000;
const MAX_DEPTH: usize = 8;
const QUOTA_RESET_MIN_DROP: f64 = 5.0;
/// The wire value of `NO_AUTHOR`.
const NO_AUTHOR: &str = "senza autore"; // allow-italian: the value Bun answers with

fn weigh(u: Tokens) -> f64 {
    u.input + 5.0 * u.output + 1.25 * u.cache_write + 0.1 * u.cache_read
}

fn round1(x: f64) -> f64 {
    js::round(x * 10.0) / 10.0
}

struct Call {
    ts: Option<i64>,
    weight: f64,
    person: Option<String>,
    chat: String,
    request_id: Option<String>,
    request: String,
    points: f64,
}

#[derive(Clone)]
struct Mark {
    ts: i64,
    person: Option<String>,
    message_id: Option<String>,
    text: String,
}

/// The calls of one window with their authors, and what the answer says of the window.
pub struct Computed {
    calls: Vec<Call>,
    days: f64,
    since: String,
    until: String,
    history: bool,
    total_points: Option<f64>,
    attributed_points: Option<f64>,
}

impl Computed {
    /// The fields of `PeopleUsageMeta`, in the order Bun writes them.
    fn meta(&self) -> serde_json::Map<String, Value> {
        let figure = |x: Option<f64>| x.map_or(Value::Null, js::num);
        let Value::Object(map) = json!({
            "days": js::num(self.days), "since": self.since, "until": self.until, "quotaHistory": self.history,
            "totalPoints": figure(self.total_points), "attributedPoints": figure(self.attributed_points),
        }) else {
            return serde_json::Map::new();
        };
        map
    }
}

/// The request text: after the last `<messaggio da=...>` if any, on one line.
pub fn request_text(content: &str) -> String {
    const OPEN: &str = "<messaggio da=\""; // allow-italian: the tag the channels write
    let mut after = None;
    let mut from = 0;
    while let Some(found) = content[from..].find(OPEN) {
        let value = from + found + OPEN.len();
        // `<messaggio da="[^"]*"[^>]*>`
        match content[value..].find('"').and_then(|q| content[value + q + 1..].find('>').map(|g| value + q + 1 + g + 1)) {
            Some(end) => {
                after = Some(end);
                from = end;
            }
            None => from = value,
        }
    }
    let body = match after {
        Some(start) => content[start..].split("</messaggio>").next().unwrap_or(""), // allow-italian: the tag the channels write
        None => content,
    };
    let body = strip_preamble(body).unwrap_or(body);
    let line = js::collapse_spaces(body);
    js::utf16_prefix(js::trim(&line), 220).to_string()
}

/// The preamble of the group channels, the same for everyone.
fn strip_preamble(body: &str) -> Option<&str> {
    let rest = body.trim_start().strip_prefix("Richiesta del gruppo «")?; // allow-italian: the preamble the channels write
    let rest = &rest[rest.find('»')?..];
    let rest = rest.strip_prefix("», fatta da ")?; // allow-italian: the preamble the channels write
    let rest = &rest[rest.find(',')?..];
    let rest = rest.strip_prefix(", riassunta")?; // allow-italian: the preamble the channels write
    Some(rest[rest.find(':')? + 1..].trim_start())
}

/// Who was speaking in a session at an instant.
fn last_before(line: &[Mark], ts: i64) -> Option<&Mark> {
    let (mut lo, mut hi, mut found) = (0isize, line.len() as isize - 1, None);
    while lo <= hi {
        let mid = (lo + hi) / 2;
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

struct Sub {
    parent: String,
    session: Option<String>,
    claude_session: Option<String>,
    cwd: String,
    runtime: Option<String>,
    born: Option<i64>,
}

struct Authors {
    lines: HashMap<String, Vec<Mark>>,
    parent: HashMap<String, (String, Option<i64>)>,
}

impl Authors {
    fn root_of(&self, session: &str) -> String {
        let mut key = session;
        for _ in 0..MAX_DEPTH {
            match self.parent.get(key) {
                Some((parent, _)) => key = parent,
                None => break,
            }
        }
        key.to_string()
    }

    /// A subagent has no author of its own: it inherits who spoke in the parent at its birth.
    fn at(&self, session: &str, ts: Option<i64>) -> Option<&Mark> {
        let (mut key, mut at) = (session, ts);
        for _ in 0..MAX_DEPTH {
            if key.is_empty() {
                break;
            }
            if let Some((parent, born)) = self.parent.get(key) {
                key = parent;
                at = *born;
                continue;
            }
            return last_before(self.lines.get(key)?, at?);
        }
        None
    }

    fn call(&self, ts: Option<i64>, weight: f64, session: &str, mark: Option<&Mark>, person: Option<String>) -> Call {
        Call {
            ts,
            weight,
            person,
            chat: self.root_of(session),
            request_id: mark.and_then(|m| m.message_id.clone()),
            request: mark.map(|m| m.text.clone()).unwrap_or_default(),
            points: 0.0,
        }
    }
}

/// The calls of the native engine. The sessions are listed first, so that each
/// seeks its window in `idx_messages_spend`, which covers the statement: asked
/// row by row with `EXISTS`, the planner walks the whole history of every chat.
const NATIVE_ROWS: &str = "SELECT m.session_key, m.timestamp, COALESCE(m.usage_prompt_tokens,0), COALESCE(m.usage_completion_tokens,0), \
     COALESCE(m.cache_read_tokens,0), COALESCE(m.cache_creation_tokens,0) FROM messages m \
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? \
     AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0) \
     AND m.session_key IN (SELECT session_key FROM topics WHERE provider = 'topics' \
     UNION SELECT session_key FROM subagents WHERE runtime = 'topics')";

fn collect(db: &Connection, home: &Path, cache: &transcripts::Cache, since: i64, until: i64) -> rusqlite::Result<Vec<Call>> {
    let week_before = since - 7 * 24 * HOUR_MS;
    let mut authors = Authors { lines: HashMap::new(), parent: HashMap::new() };

    // Rows written by the machine continue the work of whoever asked for it.
    let mut statement = db.prepare(
        "SELECT id, session_key, timestamp, author_person_id, substr(content, 1, 4000), \
         (blocks LIKE '%\"kind\":\"dispatched-envelope\"%' AND content NOT LIKE '%<messaggio da=%') \
         FROM messages WHERE role = 'user' AND timestamp > ? AND timestamp <= ? \
         AND (blocks IS NULL OR (blocks NOT LIKE '%\"kind\":\"subagent-result\"%' AND blocks NOT LIKE '%\"kind\":\"process-exit\"%' \
         AND blocks NOT LIKE '%\"kind\":\"goal-nudge\"%' AND blocks NOT LIKE '%\"kind\":\"hook-nudge\"%' \
         AND blocks NOT LIKE '%\"kind\":\"scheduled-job\"%')) ORDER BY timestamp", // allow-italian: the tag the channels write
    )?;
    let mut rows = statement.query([iso_time(week_before), iso_time(until)])?;
    while let Some(r) = rows.next()? {
        let Some(ts) = sql::text(r, 2).as_deref().and_then(js::date_parse) else { continue };
        let line = authors.lines.entry(sql::text(r, 1).unwrap_or_default()).or_default();
        if sql::figure(r, 5) != 0.0 && !line.is_empty() {
            continue;
        }
        line.push(Mark { ts, person: sql::text(r, 3), message_id: sql::text(r, 0), text: request_text(&sql::text(r, 4).unwrap_or_default()) });
    }

    let mut statement = db.prepare("SELECT parent_session_key, session_key, claude_session_id, cwd, runtime, created_at FROM subagents")?;
    let subs = statement
        .query_map([], |r| {
            Ok(Sub {
                parent: sql::text(r, 0).unwrap_or_default(),
                session: sql::text(r, 1),
                claude_session: sql::text(r, 2),
                cwd: sql::text(r, 3).unwrap_or_default(),
                runtime: sql::text(r, 4),
                born: sql::text(r, 5).as_deref().and_then(js::date_parse),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for s in &subs {
        if let Some(session) = s.session.as_deref().filter(|s| !s.is_empty()) {
            authors.parent.insert(session.to_string(), (s.parent.clone(), s.born));
        }
    }

    let mut calls = Vec::new();
    // The ledger row wins over the messages of a turn it already holds.
    let coverage: HashMap<String, f64> = db
        .prepare("SELECT session_key, MAX(timestamp) FROM usage_records WHERE purpose = 'subagent' GROUP BY session_key")?
        .query_map([], |r| Ok((sql::text(r, 0).unwrap_or_default(), sql::figure(r, 1))))?
        .collect::<rusqlite::Result<_>>()?;

    let mut statement = db.prepare(NATIVE_ROWS)?;
    let mut rows = statement.query([iso_time(since), iso_time(until)])?;
    while let Some(r) = rows.next()? {
        let session = sql::text(r, 0).unwrap_or_default();
        let ts = sql::text(r, 1).as_deref().and_then(js::date_parse);
        if ts.is_some_and(|ts| coverage.get(&session).copied().unwrap_or(-1.0) >= ts as f64) {
            continue;
        }
        let (prompt, output, read, write) = (sql::figure(r, 2), sql::figure(r, 3), sql::figure(r, 4), sql::figure(r, 5));
        let weight = weigh(Tokens { input: (prompt - read - write).max(0.0), output, cache_write: write, cache_read: read });
        let mark = authors.at(&session, ts);
        calls.push(authors.call(ts, weight, &session, mark, mark.and_then(|m| m.person.clone())));
    }

    // Claude Code subagents: the calls live in their transcript.
    let mut finder = transcripts::Finder::new(home);
    let (mut files, mut born_of) = (Vec::new(), Vec::new());
    for s in &subs {
        let Some(id) = s.claude_session.as_deref().filter(|id| !id.is_empty()) else { continue };
        if s.runtime.as_deref() == Some("topics") {
            continue;
        }
        let Some(born) = s.born.filter(|born| *born <= until && *born >= week_before) else { continue };
        let Some(file) = finder.find(&s.cwd, id) else { continue };
        files.push(file);
        born_of.push((s, born));
    }
    let paths: Vec<&Path> = files.iter().map(PathBuf::as_path).collect();
    for ((s, born), read) in born_of.into_iter().zip(cache.read_all(&paths)) {
        let mark = authors.at(&s.parent, Some(born));
        for c in read.iter() {
            if c.ts <= since || c.ts > until {
                continue;
            }
            calls.push(authors.call(Some(c.ts), weigh(c.tokens), &s.parent, mark, mark.and_then(|m| m.person.clone())));
        }
    }

    // Registry rows: calls outside the engine.
    let mut statement = db.prepare(
        "SELECT timestamp, session_key, author_person_id, purpose, label, COALESCE(input_tokens,0), COALESCE(output_tokens,0), \
         COALESCE(cache_read_tokens,0), COALESCE(cache_creation_tokens,0) \
         FROM usage_records WHERE timestamp > ? AND timestamp <= ? AND measured = 1",
    )?;
    let mut rows = statement.query([since, until])?;
    while let Some(r) = rows.next()? {
        let ts = sql::number(r, 0).map(|t| t as i64);
        let session = sql::text(r, 1).unwrap_or_default();
        let person = sql::text(r, 2);
        let purpose = sql::text(r, 3);
        let (input, output, read, write) = (sql::figure(r, 5), sql::figure(r, 6), sql::figure(r, 7), sql::figure(r, 8));
        let input = if purpose.as_deref() == Some("subagent") { (input - read - write).max(0.0) } else { input };
        let weight = weigh(Tokens { input, output, cache_write: write, cache_read: read });
        let mark = if person.as_deref().is_some_and(|p| !p.is_empty()) { None } else { authors.at(&session, ts) };
        let mut call = authors.call(ts, weight, &session, mark, person.or_else(|| mark.and_then(|m| m.person.clone())));
        if call.request.is_empty() {
            let label = sql::text(r, 4).map(|l| js::trim(&l).to_string()).filter(|l| !l.is_empty());
            call.request = label.or(purpose).unwrap_or_default();
        }
        calls.push(call);
    }
    Ok(calls)
}

/// Sums by hour, in the order the hours first appear (the order of a `Map`).
#[derive(Default)]
struct Hours {
    list: Vec<(i64, f64)>,
    at: HashMap<i64, usize>,
}

impl Hours {
    fn add(&mut self, hour: i64, x: f64) {
        let at = *self.at.entry(hour).or_insert_with(|| {
            self.list.push((hour, 0.0));
            self.list.len() - 1
        });
        self.list[at].1 += x;
    }

    fn get(&self, hour: i64) -> f64 {
        self.at.get(&hour).map_or(0.0, |at| self.list[*at].1)
    }
}

/// Points per hour: the rises of the weekly % of every Claude account.
fn points_per_hour(history: &str, since: i64, until: i64) -> Hours {
    let mut lines: Vec<Value> = history.split('\n').filter_map(|l| serde_json::from_str(l).ok()).collect();
    let time = |l: &Value| l["t"].as_f64().unwrap_or(0.0);
    lines.sort_by(|a, b| time(a).total_cmp(&time(b)));
    let mut out = Hours::default();
    let mut previous: HashMap<String, f64> = HashMap::new();
    for line in &lines {
        let Some(series) = line["s"].as_object() else { continue };
        for (key, v) in series {
            let Some(v) = v.as_f64().filter(|_| key.starts_with("claude|") && key.ends_with("|7d")) else { continue };
            let t = (time(line) * 1000.0) as i64;
            let p = previous.get(key).copied();
            // A small drop is read noise: the previous value is kept.
            if p.is_some_and(|p| v < p && p - v < QUOTA_RESET_MIN_DROP) {
                continue;
            }
            if let Some(p) = p.filter(|_| t >= since && t <= until) {
                let rise = if v >= p { v - p } else { v };
                if rise > 0.0 {
                    out.add(t.div_euclid(HOUR_MS), rise);
                }
            }
            previous.insert(key.clone(), v);
        }
    }
    out
}

/// `days` already clamped; `history` is the quota history file, `home` where the transcripts are.
pub fn compute(db: &Connection, home: &Path, history: &Path, cache: &transcripts::Cache, days: f64, now: i64) -> rusqlite::Result<Computed> {
    let since = now - (days * 24.0 * HOUR_MS as f64) as i64;
    let mut calls = collect(db, home, cache, since, now)?;
    let history = std::fs::read(history).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    let (mut total_points, mut attributed_points) = (None, None);
    if let Some(history) = &history {
        let points = points_per_hour(history, since, now);
        let hour = |c: &Call| c.ts.map(|t| t.div_euclid(HOUR_MS));
        let mut weights = Hours::default();
        for c in &calls {
            if let Some(h) = hour(c) {
                weights.add(h, c.weight);
            }
        }
        for c in &mut calls {
            if let Some(h) = hour(c) {
                let total = weights.get(h);
                c.points = if total > 0.0 { points.get(h) * c.weight / total } else { 0.0 };
            }
        }
        total_points = Some(points.list.iter().fold(0.0, |a, (_, x)| a + x));
        attributed_points = Some(calls.iter().fold(0.0, |a, c| a + c.points));
    }
    Ok(Computed { calls, days, since: iso_time(since), until: iso_time(now), history: history.is_some(), total_points, attributed_points })
}

fn pairs(db: &Connection, query: &str) -> rusqlite::Result<HashMap<String, Option<String>>> {
    db.prepare(query)?.query_map([], |r| Ok((sql::text(r, 0).unwrap_or_default(), sql::text(r, 1))))?.collect()
}

fn channel_only(db: &Connection) -> rusqlite::Result<HashSet<String>> {
    db.prepare(
        "SELECT DISTINCT pi.person_id FROM person_identities pi JOIN people p ON p.id = pi.person_id \
         WHERE p.remote_id IS NULL AND p.email IS NULL \
         AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.person_id = pi.person_id) \
         AND NOT EXISTS (SELECT 1 FROM org_members o WHERE o.person_id = pi.person_id) \
         AND NOT EXISTS (SELECT 1 FROM installation_owners i WHERE i.person_id = pi.person_id)",
    )?
    .query_map([], |r| Ok(sql::text(r, 0).unwrap_or_default()))?
    .collect()
}

fn name_of(names: &HashMap<String, Option<String>>, person: Option<&str>) -> String {
    match person.filter(|p| !p.is_empty()) {
        Some(p) => names.get(p).cloned().flatten().unwrap_or_else(|| p.to_string()),
        None => NO_AUTHOR.to_string(),
    }
}

/// The body of `GET /api/usage/people`, without `cachedAt`.
pub fn people(c: &Computed, db: &Connection) -> rusqlite::Result<serde_json::Map<String, Value>> {
    let names = pairs(db, "SELECT id, display_name FROM people")?;
    let mergeable = channel_only(db)?;
    let mut groups: Vec<(Option<&str>, f64, f64)> = Vec::new();
    let mut at: HashMap<Option<&str>, usize> = HashMap::new();
    for call in &c.calls {
        let person = call.person.as_deref();
        let i = *at.entry(person).or_insert_with(|| {
            groups.push((person, 0.0, 0.0));
            groups.len() - 1
        });
        groups[i].1 += call.weight;
        groups[i].2 += call.points;
    }
    let total_weight = c.calls.iter().fold(0.0, |a, x| a + x.weight);
    let total_points = c.attributed_points.unwrap_or(0.0);
    // Ordered on the full values, then the rounded weight.
    let key = |g: &(Option<&str>, f64, f64)| if c.history { g.2 } else { g.1 };
    groups.sort_by(|a, b| key(b).total_cmp(&key(a)).then_with(|| js::round(b.1).total_cmp(&js::round(a.1))));
    let rows: Vec<Value> = groups
        .iter()
        .map(|&(person, weight, points)| {
            let share = if c.history && total_points > 0.0 {
                100.0 * points / total_points
            } else if total_weight > 0.0 {
                100.0 * weight / total_weight
            } else {
                0.0
            };
            json!({
                "personId": person,
                "name": name_of(&names, person),
                "weighted": js::num(js::round(weight)),
                "accountPct": if c.history { js::num(round1(points)) } else { Value::Null },
                "sharePct": js::num(round1(share)),
                "canMerge": person.is_some_and(|p| mergeable.contains(p)),
            })
        })
        .collect();
    let mut body = c.meta();
    body.insert("people".into(), Value::Array(rows));
    Ok(body)
}

struct Asked<'a> {
    chat: &'a str,
    request_id: Option<&'a str>,
    request: &'a str,
    calls: u64,
    weighted: f64,
    points: f64,
    first: Option<i64>,
}

/// The body of `GET /api/usage/people/:personId`, without `cachedAt`; `None` is the calls with no author.
pub fn person(c: &Computed, db: &Connection, who: Option<&str>) -> rusqlite::Result<serde_json::Map<String, Value>> {
    let names = pairs(db, "SELECT id, display_name FROM people")?;
    let chats = pairs(db, "SELECT session_key, name FROM topics")?;
    let mut groups: Vec<Asked<'_>> = Vec::new();
    let mut at: HashMap<(&str, &str), usize> = HashMap::new();
    for call in c.calls.iter().filter(|x| x.person.as_deref() == who) {
        let key = (call.chat.as_str(), call.request_id.as_deref().unwrap_or(&call.request));
        let i = *at.entry(key).or_insert_with(|| {
            groups.push(Asked { chat: &call.chat, request_id: call.request_id.as_deref(), request: &call.request, calls: 0, weighted: 0.0, points: 0.0, first: call.ts });
            groups.len() - 1
        });
        let g = &mut groups[i];
        g.calls += 1;
        g.weighted += call.weight;
        g.first = g.first.zip(call.ts).map(|(a, b)| a.min(b));
        g.points += call.points;
    }
    let percent = |g: &Asked<'_>| if c.history { round1(g.points) } else { 0.0 };
    groups.sort_by(|a, b| percent(b).total_cmp(&percent(a)).then_with(|| js::round(b.weighted).total_cmp(&js::round(a.weighted))));
    let requests: Vec<Value> = groups
        .iter()
        .map(|g| {
            json!({
                "chatKey": g.chat,
                "chatName": chats.get(g.chat).cloned().flatten().unwrap_or_else(|| g.chat.to_string()),
                "requestId": g.request_id,
                "request": g.request,
                "at": g.first.map(iso_time),
                "calls": g.calls,
                "weighted": js::num(js::round(g.weighted)),
                "accountPct": if c.history { js::num(percent(g)) } else { Value::Null },
            })
        })
        .collect();
    let mut body = c.meta();
    body.insert("personId".into(), who.map_or(Value::Null, Value::from));
    body.insert("name".into(), Value::from(name_of(&names, who)));
    body.insert("requests".into(), Value::Array(requests));
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_is_what_follows_the_envelope_and_the_preamble() {
        assert_eq!(request_text("  two\n\nlines "), "two lines");
        assert_eq!(request_text("x <messaggio da=\"a\" t=\"1\">old</messaggio> <messaggio da=\"b\">new   one</messaggio> tail"), "new one");
        assert_eq!(request_text("Richiesta del gruppo «g», fatta da Ada, riassunta così: do it"), "do it"); // allow-italian: the preamble the channels write
    }

    #[test]
    fn the_native_rows_are_sought_in_the_spend_index() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp TEXT NOT NULL,
                 cost_cents INTEGER, usage_prompt_tokens INTEGER, usage_completion_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER);
             CREATE INDEX idx_messages_timestamp ON messages(timestamp);
             CREATE TABLE topics (session_key TEXT UNIQUE, provider TEXT);
             CREATE TABLE subagents (session_key TEXT, runtime TEXT);",
        )
        .unwrap();
        db.execute_batch(include_str!("../../../server/db/migrations/20261222223953-messages-spend-index.sql")).unwrap();
        let mut statement = db.prepare(&format!("EXPLAIN QUERY PLAN {NATIVE_ROWS}")).unwrap();
        let plan: Vec<String> = statement.query_map(["a", "b"], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(plan.iter().any(|l| l.contains("COVERING INDEX idx_messages_spend (session_key=? AND timestamp>?")), "{plan:#?}");
    }

    #[test]
    fn a_drop_of_a_point_is_noise_and_a_big_one_a_reset() {
        let lines: String = [(0, 30.0), (3600, 31.0), (7200, 30.0), (10800, 31.0), (14400, 2.0)]
            .iter()
            .map(|(t, v)| format!("{{\"t\":{t},\"s\":{{\"claude|a|7d\":{v}}}}}\n"))
            .collect();
        let points = points_per_hour(&lines, 0, 20_000_000);
        assert_eq!(points.list, vec![(1, 1.0), (4, 2.0)]);
    }
}
