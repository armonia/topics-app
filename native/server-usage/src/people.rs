//! `GET /api/usage/people` and `/:personId`: `server/usage/person-usage.ts`, with
//! `channelOnlyPeople` of `scripts/lib/person-identities.ts`. The counting rules
//! are in the header of the first.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension};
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

/// What a user message says of its session: who speaks from there on, and what was asked.
struct Mark {
    ts: i64,
    session: String,
    person: Option<Arc<str>>,
    message_id: Option<String>,
    text: String,
    /// Written by the machine: it opens a line, it does not change who speaks.
    machine: bool,
}

/// Calls with one author, one chat and one request.
struct Group {
    person: Option<Arc<str>>,
    chat: Arc<str>,
    mark: Option<Arc<Mark>>,
    /// What stands for the request when no message does.
    label: Option<String>,
    calls: Calls,
}

enum Calls {
    One(Option<i64>, f64),
    /// Shared with the cache of the files: a week holds hundreds of thousands of them.
    Transcript(Arc<Vec<transcripts::Call>>),
}

impl Group {
    fn request_id(&self) -> Option<&str> {
        self.mark.as_ref().and_then(|m| m.message_id.as_deref())
    }

    fn request(&self) -> &str {
        let said = self.mark.as_ref().map_or("", |m| m.text.as_str());
        if said.is_empty() { self.label.as_deref().unwrap_or("") } else { said }
    }
}

struct Quota {
    /// Points per hour, and the weight of the calls they are split across.
    points: Hours,
    weights: Hours,
}

impl Quota {
    fn of(&self, ts: Option<i64>, weight: f64) -> f64 {
        let Some(hour) = ts.map(|t| t.div_euclid(HOUR_MS)) else { return 0.0 };
        let total = self.weights.get(hour);
        if total > 0.0 { self.points.get(hour) * weight / total } else { 0.0 }
    }
}

/// The calls of one window with their authors, and what the answer says of the window.
pub struct Computed {
    groups: Vec<Group>,
    window: (i64, i64),
    days: f64,
    quota: Option<Quota>,
    total_points: Option<f64>,
    attributed_points: Option<f64>,
}

impl Computed {
    /// The calls of a group inside the window: when, how much and how many points.
    fn calls<'a>(&'a self, group: &'a Group) -> impl Iterator<Item = (Option<i64>, f64, f64)> + 'a {
        let (since, until) = self.window;
        let (one, many) = match &group.calls {
            Calls::One(ts, weight) => (Some((*ts, *weight)), &[][..]),
            Calls::Transcript(calls) => (None, calls.as_slice()),
        };
        let many = many.iter().filter(move |c| c.ts > since && c.ts <= until).map(|c| (Some(c.ts), weigh(c.tokens())));
        one.into_iter().chain(many).map(|(ts, weight)| (ts, weight, self.quota.as_ref().map_or(0.0, |q| q.of(ts, weight))))
    }

    /// The fields of `PeopleUsageMeta`, in the order Bun writes them.
    fn meta(&self) -> serde_json::Map<String, Value> {
        let figure = |x: Option<f64>| x.map_or(Value::Null, js::num);
        let Value::Object(map) = json!({
            "days": js::num(self.days), "since": iso_time(self.window.0), "until": iso_time(self.window.1), "quotaHistory": self.quota.is_some(),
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
fn last_before(line: &[Arc<Mark>], ts: i64) -> Option<&Arc<Mark>> {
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

#[derive(Default)]
struct Authors {
    lines: HashMap<String, Vec<Arc<Mark>>>,
    parent: HashMap<String, (String, Option<i64>)>,
    roots: HashMap<String, Arc<str>>,
}

impl Authors {
    fn root_of(&mut self, session: &str) -> Arc<str> {
        if let Some(root) = self.roots.get(session) {
            return root.clone();
        }
        let mut key = session;
        for _ in 0..MAX_DEPTH {
            match self.parent.get(key) {
                Some((parent, _)) => key = parent,
                None => break,
            }
        }
        let root: Arc<str> = key.into();
        self.roots.insert(session.to_string(), root.clone());
        root
    }

    /// A subagent has no author of its own: it inherits who spoke in the parent at its birth.
    fn at(&self, session: &str, ts: Option<i64>) -> Option<Arc<Mark>> {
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
            return last_before(self.lines.get(key)?, at?).cloned();
        }
        None
    }
}

/// The user messages already read, by row. Finding the authors of a window means
/// opening every message in it; the index alone says which rows are new or gone.
#[derive(Default)]
pub struct Messages {
    rows: HashMap<i64, (i64, Option<Arc<Mark>>)>,
    people: HashSet<Arc<str>>,
}

/// A row this young is read again: its marks may still be on their way.
const SETTLED_MS: i64 = HOUR_MS;

/// Rows written by the machine continue the work of whoever asked for it.
const MARK_ROW: &str = "SELECT id, session_key, author_person_id, substr(content, 1, 4000), \
     (blocks LIKE '%\"kind\":\"dispatched-envelope\"%' AND content NOT LIKE '%<messaggio da=%') \
     FROM messages WHERE rowid = ? AND role = 'user' \
     AND (blocks IS NULL OR (blocks NOT LIKE '%\"kind\":\"subagent-result\"%' AND blocks NOT LIKE '%\"kind\":\"process-exit\"%' \
     AND blocks NOT LIKE '%\"kind\":\"goal-nudge\"%' AND blocks NOT LIKE '%\"kind\":\"hook-nudge\"%' \
     AND blocks NOT LIKE '%\"kind\":\"scheduled-job\"%'))"; // allow-italian: the tag the channels write

impl Messages {
    fn person(&mut self, id: String) -> Arc<str> {
        if let Some(known) = self.people.get(id.as_str()) {
            return known.clone();
        }
        let id: Arc<str> = id.into();
        self.people.insert(id.clone());
        id
    }

    /// Who spoke in each session of the window, in order of time.
    fn lines(&mut self, db: &Connection, since: i64, until: i64) -> rusqlite::Result<HashMap<String, Vec<Arc<Mark>>>> {
        let mut known = std::mem::take(&mut self.rows);
        let mut lines: HashMap<String, Vec<Arc<Mark>>> = HashMap::new();
        let mut one = db.prepare(MARK_ROW)?;
        let mut listed = db.prepare("SELECT rowid, timestamp FROM messages WHERE timestamp > ? AND timestamp <= ? ORDER BY timestamp")?;
        let mut listed = listed.query([iso_time(since), iso_time(until)])?;
        while let Some(r) = listed.next()? {
            let row: i64 = r.get(0)?;
            let Some(ts) = sql::text(r, 1).as_deref().and_then(js::date_parse) else { continue };
            let kept = known.remove(&row).filter(|(at, _)| *at == ts && until - ts > SETTLED_MS);
            let mark = match kept {
                Some((_, mark)) => mark,
                None => {
                    let read = one
                        .query_row([row], |r| {
                            Ok((sql::text(r, 0), sql::text(r, 1).unwrap_or_default(), sql::text(r, 2), request_text(&sql::text(r, 3).unwrap_or_default()), sql::figure(r, 4) != 0.0))
                        })
                        .optional()?;
                    read.map(|(message_id, session, person, text, machine)| {
                        let person = person.map(|p| self.person(p));
                        Arc::new(Mark { ts, session, person, message_id, text, machine })
                    })
                }
            };
            if let Some(mark) = &mark {
                match lines.get_mut(&mark.session) {
                    Some(line) if mark.machine && !line.is_empty() => {}
                    Some(line) => line.push(mark.clone()),
                    None => drop(lines.insert(mark.session.clone(), vec![mark.clone()])),
                }
            }
            self.rows.insert(row, (ts, mark));
        }
        Ok(lines)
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

fn collect(db: &Connection, home: &Path, kept: &mut Kept, since: i64, until: i64) -> rusqlite::Result<Vec<Group>> {
    let week_before = since - 7 * 24 * HOUR_MS;
    let mut authors = Authors { lines: kept.messages.lines(db, week_before, until)?, ..Authors::default() };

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

    let mut groups = Vec::new();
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
        let person = mark.as_ref().and_then(|m| m.person.clone());
        groups.push(Group { person, chat: authors.root_of(&session), mark, label: None, calls: Calls::One(ts, weight) });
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
    for ((s, born), read) in born_of.into_iter().zip(kept.transcripts.read_all(&paths)) {
        if read.is_empty() {
            continue;
        }
        let mark = authors.at(&s.parent, Some(born));
        let person = mark.as_ref().and_then(|m| m.person.clone());
        groups.push(Group { person, chat: authors.root_of(&s.parent), mark, label: None, calls: Calls::Transcript(read) });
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
        let person = match person {
            Some(id) => Some(kept.messages.person(id)),
            None => mark.as_ref().and_then(|m| m.person.clone()),
        };
        let label = match mark.as_ref().is_some_and(|m| !m.text.is_empty()) {
            true => None,
            false => sql::text(r, 4).map(|l| js::trim(&l).to_string()).filter(|l| !l.is_empty()).or(purpose),
        };
        groups.push(Group { person, chat: authors.root_of(&session), mark, label, calls: Calls::One(ts, weight) });
    }
    Ok(groups)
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

/// What stays from one count to the next.
#[derive(Default)]
pub struct Kept {
    messages: Messages,
    transcripts: transcripts::Cache,
}

impl Kept {
    /// The authors of the messages may have changed.
    pub fn forget_authors(&mut self) {
        self.messages = Messages::default();
    }
}

/// `days` already clamped; `history` is the quota history file, `home` where the transcripts are.
pub fn compute(db: &Connection, home: &Path, history: &Path, kept: &mut Kept, days: f64, now: i64) -> rusqlite::Result<Computed> {
    let since = now - (days * 24.0 * HOUR_MS as f64) as i64;
    let groups = collect(db, home, kept, since, now)?;
    let mut computed = Computed { groups, window: (since, now), days, quota: None, total_points: None, attributed_points: None };
    if let Ok(history) = std::fs::read(history) {
        let points = points_per_hour(&String::from_utf8_lossy(&history), since, now);
        let mut weights = Hours::default();
        for (ts, weight, _) in computed.groups.iter().flat_map(|g| computed.calls(g)) {
            if let Some(ts) = ts {
                weights.add(ts.div_euclid(HOUR_MS), weight);
            }
        }
        computed.total_points = Some(points.list.iter().fold(0.0, |a, (_, x)| a + x));
        computed.quota = Some(Quota { points, weights });
        computed.attributed_points = Some(computed.groups.iter().flat_map(|g| computed.calls(g)).fold(0.0, |a, (_, _, points)| a + points));
    }
    Ok(computed)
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
    let mut total_weight = 0.0;
    for (person, (_, weight, points)) in c.groups.iter().flat_map(|g| c.calls(g).map(|call| (g.person.as_deref(), call))) {
        let i = *at.entry(person).or_insert_with(|| {
            groups.push((person, 0.0, 0.0));
            groups.len() - 1
        });
        groups[i].1 += weight;
        groups[i].2 += points;
        total_weight += weight;
    }
    let history = c.quota.is_some();
    let total_points = c.attributed_points.unwrap_or(0.0);
    // Ordered on the full values, then the rounded weight.
    let key = |g: &(Option<&str>, f64, f64)| if history { g.2 } else { g.1 };
    groups.sort_by(|a, b| key(b).total_cmp(&key(a)).then_with(|| js::round(b.1).total_cmp(&js::round(a.1))));
    let rows: Vec<Value> = groups
        .iter()
        .map(|&(person, weight, points)| {
            let share = if history && total_points > 0.0 {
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
                "accountPct": if history { js::num(round1(points)) } else { Value::Null },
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
    let of_person = c.groups.iter().filter(|g| g.person.as_deref() == who);
    for (asked, (ts, weight, points)) in of_person.flat_map(|g| c.calls(g).map(move |call| (g, call))) {
        let key = (&*asked.chat, asked.request_id().unwrap_or(asked.request()));
        let i = *at.entry(key).or_insert_with(|| {
            groups.push(Asked { chat: &asked.chat, request_id: asked.request_id(), request: asked.request(), calls: 0, weighted: 0.0, points: 0.0, first: ts });
            groups.len() - 1
        });
        let g = &mut groups[i];
        g.calls += 1;
        g.weighted += weight;
        g.first = g.first.zip(ts).map(|(a, b)| a.min(b));
        g.points += points;
    }
    let percent = |g: &Asked<'_>| if c.quota.is_some() { round1(g.points) } else { 0.0 };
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
                "accountPct": if c.quota.is_some() { js::num(percent(g)) } else { Value::Null },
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
        db.execute_batch(include_str!("../../../runtime/db/migrations/20261222223953-messages-spend-index.sql")).unwrap();
        let mut statement = db.prepare(&format!("EXPLAIN QUERY PLAN {NATIVE_ROWS}")).unwrap();
        let plan: Vec<String> = statement.query_map(["a", "b"], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(plan.iter().any(|l| l.contains("COVERING INDEX idx_messages_spend (session_key=? AND timestamp>?")), "{plan:#?}");
    }

    /// A message already read is not opened again; one added or removed is seen.
    #[test]
    fn the_messages_already_read_are_kept_by_row() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, timestamp TEXT, blocks TEXT, author_person_id TEXT)").unwrap();
        const NOW: i64 = 1_800_000_000_000;
        let say = |id: &str, role: &str, ago: i64, blocks: Option<&str>| {
            db.execute("INSERT INTO messages VALUES (?1, 's', ?2, 'ask ' || ?1, ?3, ?4, 'ada')", (id, role, iso_time(NOW - ago), blocks)).unwrap();
        };
        let mut messages = Messages::default();
        let mut read = |forget: bool| -> Vec<String> {
            if forget {
                messages = Messages::default();
            }
            let lines = messages.lines(&db, 0, NOW).unwrap();
            lines.get("s").into_iter().flatten().map(|m| format!("{} {}", m.person.as_deref().unwrap_or("-"), m.text)).collect()
        };
        say("a", "user", 5 * HOUR_MS, None);
        say("x", "assistant", 4 * HOUR_MS, None);
        say("job", "user", 4 * HOUR_MS, Some(r#"[{"kind":"scheduled-job"}]"#));
        say("notice", "user", 3 * HOUR_MS, Some(r#"[{"kind":"dispatched-envelope"}]"#));
        say("b", "user", 1_000, None);
        assert_eq!(read(false), ["ada ask a", "ada ask b"]);
        db.execute_batch("UPDATE messages SET author_person_id = 'bob'").unwrap();
        say("late", "user", 2 * HOUR_MS, None);
        assert_eq!(read(false), ["ada ask a", "ada ask late", "bob ask b"], "only the settled rows are kept");
        db.execute_batch("DELETE FROM messages WHERE id = 'a'").unwrap();
        assert_eq!(read(false), ["ada ask notice", "ada ask late", "bob ask b"], "a notice opens the line once nobody spoke before it");
        assert_eq!(read(true), ["bob ask notice", "ada ask late", "bob ask b"]);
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
