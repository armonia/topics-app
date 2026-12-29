//! `server/usage/project-calls.ts`: every model call in a window, tagged with
//! its project, its surface and its chat.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection};

use super::api::CacheCost;
use super::history::{Weighed, HOUR_MS};
use super::js::{self, column_f64, column_text, filled, num};
use super::ledger::{covered_by_ledger, ledger_coverage};
use super::model_pricing::{model_price, CLAUDE_NEWEST_OPUS};
use super::ports::Workspace;
use super::pricing::calculate_cost_with_cache;
use super::project_quota::FolderResolver;
use super::shapes::usage_family;
use super::transcripts::TranscriptCalls;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CallTokens {
    pub input: f64,
    pub output: f64,
    pub cache_write: f64,
    pub cache_read: f64,
    pub cache_write1h: f64,
}

impl CallTokens {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("input", num(self.input)),
            ("output", num(self.output)),
            ("cacheWrite", num(self.cache_write)),
            ("cacheRead", num(self.cache_read)),
            ("cacheWrite1h", num(self.cache_write1h)),
        ]))
    }
}

/// List price of one call in micro-dollars: the weight the points are split by.
/// A model the table cannot price weighs as the newest Opus, never as free.
pub fn call_weight(model: Option<&str>, t: &CallTokens, newest_opus: &str) -> f64 {
    let fallback = if model_price(newest_opus).is_some() { newest_opus } else { CLAUDE_NEWEST_OPUS };
    let priced = filled(model).filter(|m| model_price(m).is_some()).unwrap_or(fallback);
    let write1h = t.cache_write1h.min(t.cache_write);
    calculate_cost_with_cache(&CacheCost {
        model: priced,
        fresh_input_tokens: t.input,
        output_tokens: t.output,
        fast_mode: false,
        cache_read_tokens: t.cache_read,
        cache_creation_tokens: t.cache_write - write1h,
        cache_creation1h_tokens: write1h,
    }) * 1_000_000.0
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaCall {
    pub ts: f64,
    pub weight: f64,
    pub surface: &'static str,
    /// Shared: a week holds hundreds of thousands of calls of a few chats.
    pub project_id: Option<Arc<str>>,
    pub project_path: Option<Arc<str>>,
    pub chat_id: Option<Arc<str>>,
    pub family: &'static str,
    pub points: Option<f64>,
    /// The same spend also sits on a row of `messages`: whoever counts those rows skips this call.
    pub on_message: bool,
    /// The model that answered, when the source names one.
    pub model: Option<String>,
    /// Whose words asked for this call. Not part of `to_value`.
    pub asked: Option<Asked>,
}

/// Where to look for the request behind a call.
#[derive(Debug, Clone, PartialEq)]
pub struct Asked {
    pub session_key: String,
    pub at_ms: f64,
    pub record_id: Option<String>,
}

impl Weighed for QuotaCall {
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

impl QuotaCall {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("ts", num(self.ts)),
            ("weight", num(self.weight)),
            ("surface", self.surface.into()),
            ("chatId", self.chat_id.as_deref().into()),
            ("family", self.family.into()),
            ("projectId", self.project_id.as_deref().into()),
            ("projectPath", self.project_path.as_deref().into()),
        ]))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptFile {
    pub path: PathBuf,
    pub mtime_ms: f64,
    pub session_id: String,
    pub nested: bool,
}

const OLD_FILE_AGE_MS: f64 = 9.0 * 24.0 * HOUR_MS;
const OLD_STAT_REFRESH_MS: f64 = 6.0 * HOUR_MS;

/// The mtimes of files far older than the window, not asked again for a while.
#[derive(Default)]
pub struct OldStats {
    seen: HashMap<PathBuf, f64>,
    reset_at: f64,
}

fn mtime_ms(path: &Path) -> Option<f64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    modified.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs_f64() * 1000.0)
}

struct Lister<'a> {
    stats: &'a mut OldStats,
    now: f64,
    out: Vec<TranscriptFile>,
}

impl Lister<'_> {
    fn add(&mut self, path: PathBuf, session_id: &str, nested: bool) {
        let mtime = match self.stats.seen.get(&path) {
            Some(known) => Some(*known),
            None => mtime_ms(&path).inspect(|m| {
                if *m < self.now - OLD_FILE_AGE_MS {
                    self.stats.seen.insert(path.clone(), *m);
                }
            }),
        };
        if let Some(mtime_ms) = mtime {
            self.out.push(TranscriptFile { path, mtime_ms, session_id: session_id.to_string(), nested });
        }
    }

    /// The `.jsonl` files under a session's folder.
    fn walk(&mut self, dir: &Path, session_id: &str, depth: u32) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            if depth < 4 && e.file_type().is_ok_and(|t| t.is_dir()) {
                self.walk(&e.path(), session_id, depth + 1);
            } else if e.file_name().to_string_lossy().ends_with(".jsonl") {
                self.add(e.path(), session_id, true);
            }
        }
    }
}

/// Every transcript under `~/.claude/projects`: a session's own file and the
/// nested ones.
pub fn list_transcripts(root: &Path, stats: &mut OldStats) -> Vec<TranscriptFile> {
    let now = js::now_ms();
    if now - stats.reset_at > OLD_STAT_REFRESH_MS {
        stats.seen.clear();
        stats.reset_at = now;
    }
    let mut lister = Lister { stats, now, out: Vec::new() };
    for dir in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let Ok(entries) = std::fs::read_dir(dir.path()) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                lister.walk(&e.path(), &name, 0);
            } else if let Some(session) = name.strip_suffix(".jsonl") {
                lister.add(e.path(), session, false);
            }
        }
    }
    lister.out
}

const MAX_DEPTH: usize = 8;

struct Topic {
    id: Arc<str>,
    session_key: String,
    project_path: Option<String>,
    model: Option<String>,
}

struct Sub {
    parent: String,
    session: Option<String>,
    claude_id: Option<String>,
    cwd: String,
    model: Option<String>,
    created_at: String,
}

#[derive(Default)]
struct Owners {
    topics: Vec<Topic>,
    by_session: HashMap<String, usize>,
    by_id: HashMap<String, usize>,
    subs: Vec<Sub>,
    sub_by_session: HashMap<String, usize>,
    sub_by_claude_id: HashMap<String, usize>,
    claude_sessions: HashMap<String, String>,
    /// A card's chat → the project its task names.
    cards: HashMap<String, Option<String>>,
    automated: HashSet<String>,
}

struct Root<'a> {
    topic: Option<&'a Topic>,
    via_subagent: bool,
    sub: Option<&'a Sub>,
}

impl Owners {
    /// The chat a session belongs to, climbing out of subagents.
    fn root_of(&self, session: &str) -> Root<'_> {
        let mut k = session;
        let mut sub = None;
        for _ in 0..MAX_DEPTH {
            let Some(at) = self.sub_by_session.get(k) else { break };
            let s = &self.subs[*at];
            sub.get_or_insert(s);
            k = &s.parent;
        }
        Root { topic: self.by_session.get(k).map(|at| &self.topics[*at]), via_subagent: sub.is_some(), sub }
    }
}

fn pairs(db: &Connection, sql: &str) -> rusqlite::Result<Vec<(String, Option<String>)>> {
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?)))?;
    rows.collect()
}

/// A database without one of these tables simply has no such chats.
fn ids(db: &Connection, sql: &str) -> Vec<String> {
    let read = || -> rusqlite::Result<Vec<String>> {
        let mut stmt = db.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok(column_text(r, 0)?.unwrap_or_default()))?;
        rows.collect()
    };
    read().unwrap_or_default()
}

fn load_owners(db: &Connection, workspace: &dyn Workspace) -> rusqlite::Result<Owners> {
    let mut o = Owners::default();
    {
        let mut stmt = db.prepare("SELECT id, name, session_key, project_path, model FROM topics")?;
        let rows = stmt.query_map([], |r| {
            Ok(Topic {
                id: column_text(r, 0)?.unwrap_or_default().into(),
                session_key: column_text(r, 2)?.unwrap_or_default(),
                project_path: column_text(r, 3)?,
                model: column_text(r, 4)?,
            })
        })?;
        o.topics = rows.collect::<rusqlite::Result<_>>()?;
        let mut stmt = db.prepare("SELECT parent_session_key, session_key, claude_session_id, cwd, runtime, model, created_at FROM subagents")?;
        let rows = stmt.query_map([], |r| {
            Ok(Sub {
                parent: column_text(r, 0)?.unwrap_or_default(),
                session: column_text(r, 1)?,
                claude_id: column_text(r, 2)?,
                cwd: column_text(r, 3)?.unwrap_or_default(),
                model: column_text(r, 5)?,
                created_at: column_text(r, 6)?.unwrap_or_default(),
            })
        })?;
        o.subs = rows.collect::<rusqlite::Result<_>>()?;
    }
    for (at, t) in o.topics.iter().enumerate() {
        o.by_session.insert(t.session_key.clone(), at);
        o.by_id.insert(t.id.to_string(), at);
    }
    for (at, s) in o.subs.iter().enumerate() {
        if let Some(sk) = filled(s.session.as_deref()) {
            o.sub_by_session.insert(sk.to_string(), at);
        }
        if let Some(id) = filled(s.claude_id.as_deref()) {
            o.sub_by_claude_id.insert(id.to_string(), at);
        }
    }
    for (session, claude_id) in pairs(db, "SELECT session_key, claude_session_id FROM claude_code_sessions")? {
        if let Some(claude_id) = claude_id {
            o.claude_sessions.insert(claude_id, session);
        }
    }
    for (topic, _) in pairs(db, "SELECT topic_id, NULL FROM system_chats WHERE kind IN ('task', 'attempt')")? {
        o.cards.insert(topic, None);
    }
    let of_tasks = "SELECT assigned_topic_id topic, project_id FROM tasks WHERE assigned_topic_id IS NOT NULL
     UNION ALL SELECT chat_id, project_id FROM tasks WHERE chat_id IS NOT NULL
     UNION ALL SELECT a.topic_id, t.project_id FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE a.topic_id IS NOT NULL";
    for (topic, project) in pairs(db, of_tasks)? {
        o.cards.insert(topic, project);
    }
    o.automated.extend(ids(db, "SELECT topic_id id FROM system_chats"));
    o.automated.extend(ids(db, "SELECT channel_topic_id id FROM tasks WHERE channel_topic_id IS NOT NULL"));
    if let Ok(rows) = pairs(db, "SELECT id, icon FROM topics WHERE icon IS NOT NULL") {
        o.automated.extend(rows.into_iter().filter(|(_, icon)| icon.as_deref().is_some_and(|i| workspace.is_channel_icon(i))).map(|(id, _)| id));
    }
    for sk in ids(db, "SELECT session_key id FROM channel_recalls") {
        if let Some(at) = o.by_session.get(&sk) {
            o.automated.insert(o.topics[*at].id.to_string());
        }
    }
    Ok(o)
}

fn surface_of(card: bool, subagent: bool) -> &'static str {
    match (card, subagent) {
        (true, true) => "cardSubagent",
        (false, true) => "chatSubagent",
        (true, false) => "card",
        (false, false) => "chat",
    }
}

pub struct CollectOptions<'a> {
    pub since_ms: f64,
    pub until_ms: f64,
    pub files: &'a [TranscriptFile],
}

/// The id and the folder of a project.
type Place = (Option<Arc<str>>, Option<Arc<str>>);

struct Collect<'a> {
    owners: Owners,
    /// Where each chat's calls from a folder go: asked once and not once per call.
    places: RefCell<HashMap<(Option<Arc<str>>, bool), HashMap<Option<String>, Place>>>,
    folders: &'a FolderResolver,
    newest_opus: String,
    calls: Vec<QuotaCall>,
}

impl Collect<'_> {
    /// The project of a call: the card's task, else the chat's folder, else the
    /// call's own folder (registered only when `strict`).
    fn place(&self, topic: Option<&Topic>, folder: Option<&str>, strict: bool) -> Place {
        let mut places = self.places.borrow_mut();
        let of_chat = places.entry((topic.map(|t| t.id.clone()), strict)).or_default();
        let folder = folder.map(str::to_string);
        if let Some(known) = of_chat.get(&folder) {
            return known.clone();
        }
        let (id, path) = self.find_place(topic, folder.as_deref(), strict);
        let place = (id.map(Arc::from), path.map(Arc::from));
        of_chat.insert(folder, place.clone());
        place
    }

    fn find_place(&self, topic: Option<&Topic>, folder: Option<&str>, strict: bool) -> (Option<String>, Option<String>) {
        if let Some(topic) = topic {
            if let Some(project) = self.owners.cards.get(&*topic.id).and_then(|p| filled(p.as_deref())) {
                return (Some(project.to_string()), self.folders.path_of_id(project));
            }
            if let Some(f) = filled(topic.project_path.as_deref()).map(|p| self.folders.resolve(p)) {
                if filled(f.id.as_deref()).is_some() {
                    return (f.id, Some(f.path));
                }
            }
        }
        let Some(folder) = filled(folder) else { return (None, None) };
        let r = self.folders.resolve(folder);
        if filled(r.id.as_deref()).is_none() || (strict && !r.registered) {
            return (None, None);
        }
        (r.id, Some(r.path))
    }

    fn call(&self, ts: f64, weight: f64, surface: &'static str, topic: Option<&Topic>, folder: Option<&str>, strict: bool, on_message: bool) -> QuotaCall {
        let (project_id, project_path) = self.place(topic, folder, strict);
        let automated = topic.is_some_and(|t| self.owners.automated.contains(&*t.id));
        QuotaCall {
            ts,
            weight,
            surface,
            chat_id: topic.map(|t| t.id.clone()),
            family: usage_family(surface, automated),
            project_id,
            project_path,
            points: None,
            on_message,
            model: None,
            asked: None,
        }
    }

    fn chat_surface(&self, topic: Option<&Topic>, subagent: bool) -> &'static str {
        surface_of(topic.is_some_and(|t| self.owners.cards.contains_key(&*t.id)), subagent)
    }

    fn weight(&self, model: Option<&str>, tokens: CallTokens) -> f64 {
        call_weight(model, &tokens, &self.newest_opus)
    }

    /// Native chats and subagents: the counts are on the assistant message.
    fn native(&mut self, db: &Connection, o: &CollectOptions<'_>) -> rusqlite::Result<()> {
        let mut stmt = db.prepare(
            "SELECT m.session_key sk, m.timestamp ts, m.model model, COALESCE(m.usage_prompt_tokens,0) p, COALESCE(m.usage_completion_tokens,0) o,
        COALESCE(m.cache_read_tokens,0) cr, COALESCE(m.cache_creation_tokens,0) cw, COALESCE(m.cache_creation_1h_tokens,0) cw1h
     FROM messages m
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ?
       AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)
       AND (EXISTS (SELECT 1 FROM topics t WHERE t.session_key = m.session_key AND t.provider = 'topics')
         OR EXISTS (SELECT 1 FROM subagents s WHERE s.session_key = m.session_key AND s.runtime = 'topics'))",
        )?;
        let coverage = ledger_coverage(db)?;
        let mut rows = stmt.query([js::iso(o.since_ms), js::iso(o.until_ms)])?;
        while let Some(r) = rows.next()? {
            let sk = column_text(r, 0)?.unwrap_or_default();
            let ts = js::parse_date(&column_text(r, 1)?.unwrap_or_default());
            if !ts.is_finite() || covered_by_ledger(&coverage, &sk, ts) {
                continue;
            }
            let root = self.owners.root_of(&sk);
            let model = column_text(r, 2)?
                .or_else(|| root.sub.and_then(|s| s.model.clone()))
                .or_else(|| root.topic.and_then(|t| t.model.clone()));
            let (p, out, cr, cw, cw1h) = (column_f64(r, 3)?, column_f64(r, 4)?, column_f64(r, 5)?, column_f64(r, 6)?, column_f64(r, 7)?);
            // The prompt total includes the cache: fresh input is the remainder.
            let tokens = CallTokens { input: (p - cr - cw).max(0.0), output: out, cache_write: cw, cache_read: cr, cache_write1h: cw1h };
            let weight = self.weight(model.as_deref(), tokens);
            let surface = self.chat_surface(root.topic, root.via_subagent);
            let mut call = self.call(ts, weight, surface, root.topic, root.sub.map(|s| s.cwd.as_str()), false, true);
            call.model = model;
            call.asked = Some(Asked { session_key: sk.clone(), at_ms: ts, record_id: None });
            self.calls.push(call);
        }
        Ok(())
    }

    /// Claude Code transcripts: a chat's own, its subagents', and sessions
    /// Topics never opened.
    fn transcripts(&mut self, o: &CollectOptions<'_>, reader: &mut TranscriptCalls) {
        let mut out = Vec::new();
        for file in o.files {
            // A file untouched since the window opened holds no call inside it.
            if file.mtime_ms < o.since_ms || file.mtime_ms > o.until_ms + HOUR_MS {
                continue;
            }
            let sk = self.owners.claude_sessions.get(&file.session_id).filter(|s| !s.is_empty());
            let sub = self.owners.sub_by_claude_id.get(&file.session_id).map(|at| &self.owners.subs[*at]);
            let root = sk.map(|s| self.owners.root_of(s)).or_else(|| sub.map(|s| self.owners.root_of(&s.parent)));
            let subagent = file.nested || sub.is_some() || root.as_ref().is_some_and(|r| r.via_subagent);
            let topic = root.and_then(|r| r.topic);
            // A subagent answers to whoever was speaking when it was born, not to whoever writes while it works.
            let born = sub.map_or(f64::NAN, |s| js::parse_date(&s.created_at));
            let asker = filled(sk.map(String::as_str).or_else(|| sub.map(|s| s.parent.as_str())));
            for c in reader.read(&file.path) {
                if c.ts <= o.since_ms || c.ts > o.until_ms {
                    continue;
                }
                let weight = self.weight(c.model.as_deref(), c.tokens);
                let asked = asker.map(|session| Asked {
                    session_key: session.to_string(),
                    at_ms: if born.is_finite() && sk.is_none() { born } else { c.ts },
                    record_id: None,
                });
                let mut call = match topic {
                    Some(topic) => {
                        let folder = c.cwd.as_deref().or_else(|| sub.map(|s| s.cwd.as_str()));
                        self.call(c.ts, weight, self.chat_surface(Some(topic), subagent), Some(topic), folder, false, !subagent)
                    }
                    None => self.call(c.ts, weight, "outside", None, c.cwd.as_deref(), true, false),
                };
                call.model = c.model.as_deref().map(str::to_string);
                call.asked = asked;
                out.push(call);
            }
        }
        self.calls.append(&mut out);
    }

    /// One-shot calls (a title, a judge) count for the chat they ran for.
    fn records(&mut self, db: &Connection, o: &CollectOptions<'_>) -> rusqlite::Result<()> {
        let mut stmt = db.prepare(
            "SELECT u.timestamp ts, u.purpose purpose, u.session_key sk, u.topic_id topic_id, u.model model, u.project_path folder,
        COALESCE(u.input_tokens,0) i, COALESCE(u.output_tokens,0) o, COALESCE(u.cache_read_tokens,0) cr,
        COALESCE(u.cache_creation_tokens,0) cw, COALESCE(u.cache_creation_1h_tokens,0) cw1h, u.id id
     FROM usage_records u WHERE u.timestamp > ? AND u.timestamp <= ? AND u.measured = 1",
        )?;
        let mut rows = stmt.query(params![js::bind(o.since_ms), js::bind(o.until_ms)])?;
        while let Some(r) = rows.next()? {
            let ts = column_f64(r, 0)?;
            let purpose = column_text(r, 1)?;
            let sk = column_text(r, 2)?.unwrap_or_default();
            let topic_id = column_text(r, 3)?;
            let model = column_text(r, 4)?;
            let folder = column_text(r, 5)?;
            let (i, out, cr, cw, cw1h) = (column_f64(r, 6)?, column_f64(r, 7)?, column_f64(r, 8)?, column_f64(r, 9)?, column_f64(r, 10)?);
            let by_id = filled(topic_id.as_deref()).and_then(|id| self.owners.by_id.get(id)).map(|at| &self.owners.topics[*at]);
            let topic = by_id.or_else(|| self.owners.root_of(&sk).topic);
            let input = if purpose.as_deref() == Some("subagent") { (i - cr - cw).max(0.0) } else { i };
            let weight = self.weight(model.as_deref(), CallTokens { input, output: out, cache_write: cw, cache_read: cr, cache_write1h: cw1h });
            let mut call = self.call(ts, weight, "single", topic, filled(folder.as_deref()), false, purpose.as_deref() == Some("subagent"));
            call.model = model;
            call.asked = Some(Asked { session_key: sk.clone(), at_ms: ts, record_id: column_text(r, 11)? });
            self.calls.push(call);
        }
        Ok(())
    }

    /// Cards run on a node: their spend arrives as the card's own ledger.
    fn node_cards(&mut self, db: &Connection, o: &CollectOptions<'_>) -> rusqlite::Result<()> {
        let mut stmt = db.prepare(
            "SELECT id, project_id, updated_at, COALESCE(agent_tokens,0) tokens, COALESCE(agent_cache_read_tokens,0) cr
     FROM tasks WHERE node_run_id IS NOT NULL AND (COALESCE(agent_tokens,0) > 0 OR COALESCE(agent_cost_cents,0) > 0)",
        )?;
        let mut ledger = db.prepare("SELECT at, cents FROM agent_spend WHERE task_id = ? AND cents > 0")?;
        let mut cards = stmt.query([])?;
        while let Some(c) = cards.next()? {
            let id = column_text(c, 0)?.unwrap_or_default();
            let project_id: Option<Arc<str>> = column_text(c, 1)?.map(Arc::from);
            let project_path: Option<Arc<str>> = filled(project_id.as_deref()).and_then(|p| self.folders.path_of_id(p)).map(Arc::from);
            let booked = ledger
                .query_map([&id], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_f64(r, 1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let rows: Vec<(f64, f64)> = if booked.is_empty() {
                let tokens = CallTokens { input: column_f64(c, 3)?, cache_read: column_f64(c, 4)?, ..CallTokens::default() };
                vec![(js::parse_date(&column_text(c, 2)?.unwrap_or_default()), self.weight(None, tokens))]
            } else {
                booked.into_iter().map(|(at, cents)| (js::parse_date(&at), cents * 10_000.0)).collect()
            };
            for (ts, weight) in rows {
                if ts.is_finite() && ts > o.since_ms && ts <= o.until_ms {
                    self.calls.push(QuotaCall {
                        ts,
                        weight,
                        surface: "card",
                        chat_id: None,
                        family: "topics",
                        project_id: project_id.clone(),
                        project_path: project_path.clone(),
                        points: None,
                        on_message: false,
                        model: None,
                        asked: None,
                    });
                }
            }
        }
        Ok(())
    }
}

/// Every call in the window.
pub fn collect_project_calls(
    db: &Connection,
    workspace: &dyn Workspace,
    folders: &FolderResolver,
    reader: &mut TranscriptCalls,
    o: &CollectOptions<'_>,
) -> rusqlite::Result<Vec<QuotaCall>> {
    let owners = load_owners(db, workspace)?;
    let mut c = Collect { owners, places: RefCell::default(), folders, newest_opus: workspace.newest_claude_opus(), calls: Vec::new() };
    c.native(db, o)?;
    c.transcripts(o, reader);
    c.records(db, o)?;
    c.node_cards(db, o)?;
    Ok(c.calls)
}
