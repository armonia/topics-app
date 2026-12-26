//! What a project has spent of the weekly quota (`project-quota.ts`) and which
//! project a folder belongs to (`project-folders.ts`). The worker of
//! `project-quota-worker.ts` is a thread here.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use serde_json::{Map, Value};
use topics_server_core::rusqlite::{self, Connection};

use super::history::{points_per_hour, read_history, split_points, HOUR_MS};
use super::js::{self, column_text, filled, num, opt_num, round1};
use super::message_quota::{self, message_quota_pct, message_spend, quota_hours, quota_rates, QuotaRates, Spend};
use super::ports::Workspace;
use super::project_calls::{collect_project_calls, CollectOptions, TranscriptFile};
use super::project_limit::{LimitUnit, ProjectLimits};
use super::shapes::{QUOTA_SURFACES, USAGE_FAMILIES};
use super::transcripts::TranscriptCalls;

// ── project-folders ──

const CASE_INSENSITIVE: bool = cfg!(any(windows, target_os = "macos"));

fn fold(s: &str) -> String {
    if CASE_INSENSITIVE {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedFolder {
    /// The project's registered folder, or the canonical folder itself.
    pub path: String,
    pub registered: bool,
    /// `None` for the home folder.
    pub id: Option<String>,
}

impl ResolvedFolder {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([("path", self.path.as_str().into()), ("registered", self.registered.into()), ("id", self.id.clone().into())]))
    }
}

/// Longest-prefix folder to project, built once per computation.
pub struct FolderResolver {
    /// `(id, path)` of the registered projects, archived left out.
    pub projects: Vec<(String, String)>,
    /// Longest first.
    prefixes: Vec<(String, String)>,
    home: String,
    root_key: String,
    by_slug: HashMap<String, String>,
    by_id: HashMap<String, String>,
    real: RefCell<HashMap<String, String>>,
    id_of: Arc<dyn Workspace>,
}

/// Real path when it exists.
fn real_of(folder: &str, real: &RefCell<HashMap<String, String>>) -> String {
    real.borrow_mut()
        .entry(folder.to_string())
        .or_insert_with(|| topics_server_core::paths::real(std::path::Path::new(folder)).map_or_else(|_| folder.to_string(), |p| p.to_string_lossy().into_owned()))
        .clone()
}

/// Forward slashes, no trailing slash, folded case where the disk folds it.
fn folder_key(folder: &str, real: &RefCell<HashMap<String, String>>) -> String {
    fold(real_of(folder, real).replace('\\', "/").trim_end_matches('/'))
}

impl FolderResolver {
    pub fn path_of_id(&self, project_id: &str) -> Option<String> {
        self.by_id.get(project_id).cloned()
    }

    fn of(&self, path: &str) -> ResolvedFolder {
        ResolvedFolder { path: path.to_string(), registered: true, id: Some(self.id_of.project_id_for_path(path)) }
    }

    pub fn resolve(&self, folder: &str) -> ResolvedFolder {
        let key = folder_key(folder, &self.real);
        if let Some((_, project)) = self.prefixes.iter().find(|(p, _)| key == *p || key.strip_prefix(p.as_str()).is_some_and(|r| r.starts_with('/'))) {
            return self.of(project);
        }
        if let Some(rest) = key.strip_prefix(&self.root_key) {
            if let Some(project) = self.by_slug.get(rest.split('/').next().unwrap_or("")) {
                return self.of(project);
            }
        }
        // The home folder holds scratch sessions, never a project of its own.
        if key == self.home {
            return ResolvedFolder { path: folder.to_string(), registered: false, id: None };
        }
        let canonical = real_of(folder, &self.real);
        let canonical = canonical.trim_end_matches(['\\', '/']).to_string();
        let id = Some(self.id_of.project_id_for_path(&canonical));
        ResolvedFolder { path: canonical, registered: false, id }
    }
}

/// From `projects` and `worktrees`; a folder under `<worktrees root>/<slug>/` is
/// the project's even when its worktree row is gone.
pub fn build_folder_resolver(
    db: &Connection,
    workspace: Arc<dyn Workspace>,
    home: &Path,
    worktrees_root: &Path,
) -> rusqlite::Result<FolderResolver> {
    let real = RefCell::new(HashMap::new());
    let pairs = |sql: &str| -> rusqlite::Result<Vec<(String, String)>> {
        let mut stmt = db.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?.unwrap_or_default())))?;
        rows.collect()
    };
    let rows = pairs(
        "SELECT w.abs_path path, p.path project_path FROM worktrees w JOIN projects p ON p.id = w.project_id
     UNION ALL
     SELECT p.path path, p.path project_path FROM projects p",
    )?;
    let mut prefixes: Vec<(String, String)> = rows.into_iter().map(|(path, project)| (folder_key(&path, &real), project)).collect();
    prefixes.sort_by_key(|(key, _)| std::cmp::Reverse(key.encode_utf16().count()));
    let home = folder_key(&home.to_string_lossy(), &real);
    let root_key = folder_key(&worktrees_root.to_string_lossy(), &real) + "/";
    let by_slug = pairs("SELECT slug, path FROM projects")?.into_iter().map(|(slug, path)| (fold(&slug), path)).collect();
    let projects: Vec<(String, String)> = pairs("SELECT path, path FROM projects WHERE archived = 0")?
        .into_iter()
        .map(|(path, _)| (workspace.project_id_for_path(&path), path))
        .collect();
    let by_id = projects.iter().cloned().collect();
    Ok(FolderResolver { projects, prefixes, home, root_key, by_slug, by_id, real, id_of: workspace })
}

// ── project-quota ──

const TOP_CHATS: usize = 5;

#[derive(Debug, Clone, Copy, Default)]
struct Bucket {
    w24: f64,
    w7: f64,
    p24: f64,
    p7: f64,
}

impl Bucket {
    fn add(&mut self, weight: f64, points: f64, in_24h: bool) {
        self.w7 += weight;
        self.p7 += points;
        if in_24h {
            self.w24 += weight;
            self.p24 += points;
        }
    }

    fn points(&self, history: bool) -> [(&'static str, Value); 2] {
        [("points24h", opt_num(history.then(|| round1(self.p24)))), ("points7d", opt_num(history.then(|| round1(self.p7))))]
    }
}

struct Totals {
    key: Option<String>,
    path: Option<String>,
    all: Bucket,
    surfaces: HashMap<&'static str, Bucket>,
    families: HashMap<&'static str, Bucket>,
    /// `(chat, surface, bucket)` in the order first seen.
    chats: Vec<(String, &'static str, Bucket)>,
}

#[derive(Default)]
struct Table {
    rows: Vec<Totals>,
    index: HashMap<Option<String>, usize>,
}

impl Table {
    fn of(&mut self, key: Option<&str>, path: Option<&str>) -> &mut Totals {
        let key = key.map(str::to_string);
        let at = *self.index.entry(key.clone()).or_insert_with(|| {
            self.rows.push(Totals {
                key,
                path: path.map(str::to_string),
                all: Bucket::default(),
                surfaces: HashMap::new(),
                families: HashMap::new(),
                chats: Vec::new(),
            });
            self.rows.len() - 1
        });
        &mut self.rows[at]
    }
}

/// Where the calls of a quota count come from.
pub struct QuotaSources<'a> {
    pub home: &'a Path,
    pub history_file: &'a Path,
    pub files: &'a [TranscriptFile],
    pub transcripts: &'a mut TranscriptCalls,
}

/// One count: the table, and the hourly factors a single message is priced with.
#[derive(Debug, Clone)]
pub struct Counted {
    pub data: Value,
    pub rates: Option<Arc<QuotaRates>>,
}

/// The share of each chat with messages of its own, summed as the chat shows
/// them; `None` for a chat whose messages cannot be priced.
fn message_shares(db: &Connection, rates: Option<&QuotaRates>, since_ms: f64, until_ms: f64) -> rusqlite::Result<Vec<(String, Option<f64>)>> {
    let mut stmt = db.prepare(
        "SELECT t.id, t.provider, m.timestamp, m.model, m.usage_prompt_tokens, m.usage_completion_tokens,
        m.cache_read_tokens, m.cache_creation_tokens, m.cache_creation_1h_tokens
     FROM messages m JOIN topics t ON t.session_key = m.session_key
     WHERE m.role = 'assistant' AND m.timestamp > ? AND m.timestamp <= ? AND (m.usage_prompt_tokens > 0 OR m.usage_completion_tokens > 0)",
    )?;
    let mut rows = stmt.query([js::iso(since_ms), js::iso(until_ms)])?;
    let mut shares: Vec<(String, Option<f64>)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    while let Some(r) = rows.next()? {
        let topic = column_text(r, 0)?.unwrap_or_default();
        let provider = column_text(r, 1)?;
        let mut message = js::object([("timestamp", column_text(r, 2)?.into()), ("model", column_text(r, 3)?.into())]);
        for (at, key) in ["usagePromptTokens", "usageCompletionTokens", "cacheReadTokens", "cacheCreationTokens", "cacheCreation1hTokens"].iter().enumerate() {
            message.insert((*key).into(), num(js::column_f64(r, at + 4)?));
        }
        let pct = rates.and_then(|rates| message_quota_pct(&Value::Object(message), rates, provider.as_deref()));
        let at = *index.entry(topic.clone()).or_insert_with(|| {
            shares.push((topic, None));
            shares.len() - 1
        });
        if let Some(pct) = pct {
            shares[at].1 = Some(shares[at].1.unwrap_or(0.0) + message_quota::rounded(pct));
        }
    }
    Ok(shares)
}

/// `ProjectQuotaResult`: points of the last 24 h and 7 d per project.
pub fn project_quota(
    db: &Connection,
    workspace: Arc<dyn Workspace>,
    limits: &ProjectLimits,
    sources: QuotaSources<'_>,
    now: f64,
) -> rusqlite::Result<Counted> {
    let since = now - 7.0 * 24.0 * HOUR_MS;
    let since_24h = now - 24.0 * HOUR_MS;
    let folders = build_folder_resolver(db, workspace.clone(), sources.home, &workspace.worktrees_root())?;
    let options = CollectOptions { since_ms: since, until_ms: now, files: sources.files };
    let mut calls = collect_project_calls(db, &*workspace, &folders, sources.transcripts, &options)?;
    let history = read_history(sources.history_file);
    let quota_history = history.is_some();
    let mut rates = None;
    if let Some(history) = &history {
        let hour_points = points_per_hour(history, since, now);
        split_points(&mut calls, &hour_points);
        let newest_opus = workspace.newest_claude_opus();
        let mut spend = message_spend(db, since, now, &newest_opus)?;
        spend.extend(calls.iter().filter(|c| !c.on_message).map(|c| Spend { ts: c.ts, weight: c.weight }));
        rates = Some(Arc::new(quota_rates(&spend, &hour_points, quota_hours(history), since, now, &newest_opus)));
    }

    let mut table = Table::default();
    // Registered projects with no calls still get their row.
    for (id, path) in &folders.projects {
        table.of(Some(id), Some(path));
    }
    let pairs = |sql: &str| -> rusqlite::Result<HashMap<String, Option<String>>> {
        let mut stmt = db.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((column_text(r, 0)?.unwrap_or_default(), column_text(r, 1)?)))?;
        rows.collect()
    };
    let chat_names = pairs("SELECT id, name FROM topics")?;
    let chat_models = pairs("SELECT id, model FROM topics")?;
    for c in &calls {
        let project = filled(c.project_id.as_deref());
        let e = table.of(project, c.project_path.as_deref().filter(|_| project.is_some()));
        if e.path.is_none() {
            e.path.clone_from(&c.project_path);
        }
        let points = c.points.unwrap_or(0.0);
        let in_24h = c.ts > since_24h;
        e.all.add(c.weight, points, in_24h);
        e.surfaces.entry(c.surface).or_default().add(c.weight, points, in_24h);
        e.families.entry(c.family).or_default().add(c.weight, points, in_24h);
        if let (Some(chat), Some(_)) = (filled(c.chat_id.as_deref()), project) {
            let at = e.chats.iter().position(|(id, ..)| id == chat).unwrap_or_else(|| {
                let surface = if c.surface == "card" || c.surface == "cardSubagent" { "card" } else { "chat" };
                e.chats.push((chat.to_string(), surface, Bucket::default()));
                e.chats.len() - 1
            });
            e.chats[at].2.add(c.weight, points, in_24h);
        }
    }

    // Every chat's points, not only each project's top ones.
    let mut chat_points = Map::new();
    if quota_history {
        let split = table.rows.iter().flat_map(|e| e.chats.iter().map(|(chat, _, b)| (chat.clone(), Some(round1(b.p24))))).collect::<Vec<_>>();
        let mut points: HashMap<String, Option<f64>> = split.into_iter().collect();
        points.extend(message_shares(db, rates.as_deref(), since_24h, now)?);
        chat_points.extend(points.into_iter().filter_map(|(chat, p)| p.map(|p| (chat, num(p)))));
    }

    let descending = |x: f64, y: f64| y.partial_cmp(&x).unwrap_or(std::cmp::Ordering::Equal);
    let mut rows: Vec<(f64, Value)> = table
        .rows
        .into_iter()
        .map(|mut e| {
            let rank = |b: &Bucket| if quota_history { (b.p24, b.p7) } else { (b.w24, b.w7) };
            e.chats.sort_by(|a, b| {
                let (x, y) = (rank(&a.2), rank(&b.2));
                descending(x.0, y.0).then_with(|| descending(x.1, y.1))
            });
            let top: Vec<Value> = e
                .chats
                .iter()
                .take(TOP_CHATS)
                .map(|(chat, surface, b)| {
                    let title = chat_names.get(chat).cloned().flatten().unwrap_or_else(|| chat.clone());
                    let mut row = js::object([
                        ("topicId", chat.as_str().into()),
                        ("title", title.into()),
                        ("surface", (*surface).into()),
                        ("model", chat_models.get(chat).cloned().flatten().into()),
                    ]);
                    row.extend(js::object(b.points(quota_history)));
                    Value::Object(row)
                })
                .collect();
            let outside = e.surfaces.get("outside").copied().unwrap_or_default();
            let grouped = |names: &[&str], by: &HashMap<&'static str, Bucket>| {
                let map: Map<String, Value> = names
                    .iter()
                    .map(|n| (n.to_string(), Value::Object(js::object(by.get(n).copied().unwrap_or_default().points(quota_history)))))
                    .collect();
                Value::Object(map)
            };
            let mut row = js::object([("projectId", e.key.into()), ("projectPath", e.path.into())]);
            row.extend(js::object(e.all.points(quota_history)));
            row.extend(js::object([
                ("weighted24h", num(js::round(e.all.w24))),
                ("weighted7d", num(js::round(e.all.w7))),
                ("limit", Value::Null),
                ("limitUnit", "pct".into()),
                ("limitValue", Value::Null),
                ("measured24h", Value::Null),
                ("brakeCents24h", num(js::round((e.all.w24 - outside.w24).max(0.0) / 10_000.0))),
                ("brakePoints24h", opt_num(quota_history.then(|| round1((e.all.p24 - outside.p24).max(0.0))))),
                ("surfaces", grouped(&QUOTA_SURFACES, &e.surfaces)),
                ("families", grouped(&USAGE_FAMILIES, &e.families)),
                ("topChats", top.into()),
            ]));
            let spent = if quota_history { round1(e.all.p7) } else { js::round(e.all.w7) };
            (spent, Value::Object(row))
        })
        .collect();
    rows.sort_by(|a, b| descending(a.0, b.0));

    let result = js::object([
        ("quotaHistory", quota_history.into()),
        ("projects", rows.into_iter().map(|(_, v)| v).collect::<Vec<_>>().into()),
        ("rates", rates.as_deref().map_or(Value::Null, QuotaRates::to_value)),
        ("chatPoints24h", Value::Object(chat_points)),
    ]);
    let data = with_limits(db, &*workspace, limits, Value::Object(result))?;
    Ok(Counted { data, rates })
}

/// Each row's current limit, apart from the count: a minute-old count still
/// shows a limit changed a second ago.
pub fn with_limits(db: &Connection, workspace: &dyn Workspace, limits: &ProjectLimits, mut result: Value) -> rusqlite::Result<Value> {
    limits.context(db, workspace, js::now_ms());
    for p in result["projects"].as_array_mut().into_iter().flatten() {
        let Some(id) = p["projectId"].as_str().map(str::to_string) else { continue };
        limits.note_agent_home(&id, p["projectPath"].as_str());
        let s = limits.setting(db, workspace, &id, js::now_ms())?;
        let measured = p[if s.unit == LimitUnit::Currency { "brakeCents24h" } else { "brakePoints24h" }].clone();
        p["limit"] = opt_num(s.limit);
        p["limitUnit"] = s.unit.as_str().into();
        p["limitValue"] = opt_num(s.value);
        p["measured24h"] = measured;
    }
    Ok(result)
}

pub const PROJECT_QUOTA_TTL_MS: f64 = 5.0 * 60_000.0;

/// One count, run off the caller's thread. Blocking.
pub type QuotaRunner = Arc<dyn Fn(f64) -> Result<Counted, String> + Send + Sync>;
/// The limits applied to a count, on the main connection.
pub type ApplyLimits = Arc<dyn Fn(Value) -> Result<Value, String> + Send + Sync>;

#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    pub at: f64,
    pub data: Value,
    pub rates: Option<Arc<QuotaRates>>,
}

#[derive(Default)]
struct Slot {
    reading: Option<Reading>,
    stale: bool,
    pending: bool,
    /// Runs completed, to wait for the one in flight.
    done: u64,
}

/// The shared reading of one database: the last one now, a new one behind.
#[derive(Clone)]
pub struct SharedProjectQuota {
    runner: QuotaRunner,
    limits: ApplyLimits,
    slot: Arc<(Mutex<Slot>, Condvar)>,
}

impl SharedProjectQuota {
    pub fn new(runner: QuotaRunner, limits: ApplyLimits) -> Self {
        Self { runner, limits, slot: Arc::default() }
    }

    fn lock(&self) -> MutexGuard<'_, Slot> {
        self.slot.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts a count unless one is running; returns the run to wait for.
    fn start(&self, now: f64) -> u64 {
        let mut slot = self.lock();
        let target = slot.done + 1;
        if slot.pending {
            return target;
        }
        slot.pending = true;
        drop(slot);
        let this = self.clone();
        std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let counted = (this.runner)(now)?;
                Ok::<_, String>(Counted { data: (this.limits)(counted.data)?, ..counted })
            }))
                .unwrap_or_else(|_| Err("the count panicked".into()));
            let mut slot = this.lock();
            match outcome {
                Ok(Counted { data, rates }) => {
                    slot.reading = Some(Reading { at: now, data, rates });
                    slot.stale = false;
                }
                Err(why) => eprintln!("[project-quota] recompute failed: {why}"),
            }
            slot.pending = false;
            slot.done += 1;
            this.slot.1.notify_all();
        });
        target
    }

    fn wait(&self, run: u64) -> Option<Reading> {
        let mut slot = self.lock();
        while slot.done < run {
            slot = self.slot.1.wait(slot).unwrap_or_else(|e| e.into_inner());
        }
        slot.reading.clone()
    }

    /// `messageQuotaField`: the message's share to four decimals, `None` when it
    /// cannot be told. From the last reading, without starting one: every history
    /// page and every usage frame asks.
    pub fn message_quota_pct(&self, message: &Value, provider: Option<&str>) -> Option<f64> {
        let rates = self.lock().reading.as_ref().and_then(|r| r.rates.clone())?;
        message_quota_pct(message, &rates, provider).map(message_quota::rounded)
    }

    /// Recomputes (or joins the run in flight) and waits for it.
    pub fn refresh(&self, now: f64) -> Option<Reading> {
        let run = self.start(now);
        self.wait(run)
    }

    /// The last reading, at once; a stale one is recomputed behind.
    pub fn shared(&self, now: f64) -> Option<Reading> {
        let (hit, fresh) = {
            let slot = self.lock();
            let fresh = slot.reading.as_ref().is_some_and(|r| !slot.stale && now >= r.at && now - r.at < PROJECT_QUOTA_TTL_MS);
            (slot.reading.clone(), fresh)
        };
        if !fresh {
            self.start(now);
        }
        hit
    }

    /// A reading started after this call.
    pub fn fresh(&self, now: f64) -> Option<Reading> {
        let running = {
            let slot = self.lock();
            slot.pending.then_some(slot.done + 1)
        };
        if let Some(run) = running {
            self.wait(run);
        }
        self.refresh(now)
    }

    /// The shared reading, waiting for the first one if there is none.
    pub fn shared_or_wait(&self, now: f64) -> Option<Reading> {
        self.shared(now).or_else(|| self.refresh(now))
    }

    /// After a unit change: the limits applied again now, a recount behind.
    pub fn forget(&self) {
        let Some(reading) = self.lock().reading.clone() else { return };
        let Ok(data) = (self.limits)(reading.data) else { return };
        let mut slot = self.lock();
        slot.reading = Some(Reading { at: reading.at, data, rates: reading.rates });
        slot.stale = true;
    }
}

/// The project id a `cwd` folds onto, registered or not.
pub fn project_id_of_folder(db: &Connection, workspace: Arc<dyn Workspace>, home: &Path, folder: &str) -> rusqlite::Result<String> {
    let resolver = build_folder_resolver(db, workspace.clone(), home, &workspace.worktrees_root())?;
    Ok(resolver.resolve(folder).id.unwrap_or_else(|| workspace.project_id_for_path(folder)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_reading_is_served_at_once_and_recounted_only_when_old() {
        let runs = Arc::new(AtomicUsize::new(0));
        let counted = runs.clone();
        let shared = SharedProjectQuota::new(
            Arc::new(move |_| Ok(Counted { data: Value::from(counted.fetch_add(1, Ordering::SeqCst)), rates: None })),
            Arc::new(Ok),
        );
        assert_eq!(shared.shared_or_wait(1_000.0).map(|r| r.data), Some(Value::from(0)));
        assert_eq!(shared.shared(2_000.0).map(|r| r.data), Some(Value::from(0)));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        assert_eq!(shared.fresh(3_000.0).map(|r| r.at), Some(3_000.0));
        shared.forget();
        // Stale: the old one now, a new count behind.
        assert_eq!(shared.shared(4_000.0).map(|r| r.data), Some(Value::from(1)));
        assert_eq!(shared.fresh(5_000.0).map(|r| r.at), Some(5_000.0));
    }
}
