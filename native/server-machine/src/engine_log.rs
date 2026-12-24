//! `server/system/engine-log.ts` and the two readers of the channel database
//! (`server/routes/agent-channels.ts`): the tail of the channel engine's logs.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::js::{self, object};
use crate::Env;

const LEVELS: [&str; 4] = ["error", "warn", "info", "debug"];
const TAIL_BYTES: u64 = 256 * 1024;
const LIMIT: usize = 200;

pub fn registry_home(env: &Env) -> PathBuf {
    match env.filled("JARVIS_CHANNELS_HOME") {
        Some(home) => PathBuf::from(home),
        None => default_home(env),
    }
}

fn default_home(env: &Env) -> PathBuf {
    env.user_home.join("Library").join("Application Support").join("jarvis-channels")
}

pub fn channels_db_path(env: &Env) -> PathBuf {
    match env.filled("JARVIS_CHANNELS_DB") {
        Some(path) => PathBuf::from(path),
        None => default_home(env).join("channels.sqlite"),
    }
}

fn open(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()
}

fn has_column(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    let mut stmt = db.prepare("PRAGMA table_info(turns)")?;
    let names = stmt.query_map([], |r| r.get::<_, String>("name"))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|n| n == name))
}

fn texts(db: &Connection, sql: &str, columns: usize) -> rusqlite::Result<Vec<Vec<String>>> {
    let mut stmt = db.prepare(sql)?;
    let rows = stmt.query_map([], |r| {
        (0..columns)
            .map(|i| {
                Ok(match r.get_ref(i)? {
                    rusqlite::types::ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned(),
                    rusqlite::types::ValueRef::Integer(n) => n.to_string(),
                    _ => String::new(),
                })
            })
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    rows.collect()
}

fn read_turn_channels(path: &Path) -> Vec<String> {
    let read = || -> rusqlite::Result<Vec<String>> {
        let Some(db) = open(path) else { return Ok(Vec::new()) };
        if !has_column(&db, "channel")? {
            return Ok(Vec::new());
        }
        let rows = texts(&db, "SELECT DISTINCT channel FROM turns WHERE channel IS NOT NULL AND channel <> ''", 1)?;
        Ok(rows.into_iter().flatten().collect())
    };
    read().unwrap_or_default()
}

/// The last title of every chat (`<chat>`) and of every thread (`<chat>:<thread>`).
pub(crate) fn read_channel_titles(path: &Path) -> HashMap<String, String> {
    let read = || -> rusqlite::Result<HashMap<String, String>> {
        let mut out = HashMap::new();
        let Some(db) = open(path) else { return Ok(out) };
        let titled = "json_extract(meta, '$.chat_title') <> ''";
        let has_thread = has_column(&db, "thread")?;
        let chats = format!(
            "SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns WHERE id IN (SELECT max(id) FROM turns WHERE {titled} GROUP BY chat)"
        );
        let mut keep = |sql: &str, threaded: bool| -> rusqlite::Result<()> {
            for row in texts(&db, sql, if threaded { 3 } else { 2 })? {
                let (key, title) = match row.as_slice() {
                    [chat, title] => (chat.clone(), title),
                    [chat, thread, title] => (format!("{chat}:{thread}"), title),
                    _ => continue,
                };
                if !title.is_empty() {
                    out.insert(key, title.clone());
                }
            }
            Ok(())
        };
        keep(&chats, false)?;
        if has_thread {
            keep(
                &format!("SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns WHERE (thread IS NULL OR thread = '') AND id IN (SELECT max(id) FROM turns WHERE {titled} AND (thread IS NULL OR thread = '') GROUP BY chat)"),
                false,
            )?;
            keep(
                &format!("SELECT chat, thread, json_extract(meta, '$.chat_title') AS title FROM turns WHERE thread IS NOT NULL AND thread <> '' AND id IN (SELECT max(id) FROM turns WHERE {titled} AND thread IS NOT NULL AND thread <> '' GROUP BY chat, thread)"),
                true,
            )?;
            // Threads the bridge opened itself have a title before anyone answers in them.
            if !texts(&db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'", 1)?.is_empty() {
                for row in texts(&db, "SELECT chat, thread, title, link, card FROM threads ORDER BY rowid", 3)? {
                    if let [chat, thread, title] = row.as_slice() {
                        out.entry(format!("{chat}:{thread}")).or_insert_with(|| title.clone());
                    }
                }
            }
            prefix_with_channel(&mut out);
        }
        Ok(out)
    };
    read().unwrap_or_default()
}

/// A thread says the channel it lives in: `#channel › Thread title`.
fn prefix_with_channel(titles: &mut HashMap<String, String>) {
    let renamed: Vec<(String, String)> = titles
        .iter()
        .filter_map(|(key, title)| {
            let mut parts = key.split(':');
            let chat = parts.next()?;
            parts.next().filter(|t| !t.is_empty())?;
            let parent = titles.get(chat).filter(|p| !p.is_empty())?;
            (title != parent && !title.starts_with(&format!("{parent} › ")))
                .then(|| (key.clone(), format!("{parent} › {}", title.strip_prefix('#').unwrap_or(title))))
        })
        .collect();
    titles.extend(renamed);
}

fn json_file(path: PathBuf) -> Value {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}

fn non_empty(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

struct Known {
    channels: HashSet<String>,
    accounts: HashSet<String>,
    /// account -> agent, and the agent of an account nobody owns.
    owners: HashMap<String, String>,
    default_agent: String,
    /// cron job id -> agent.
    jobs: HashMap<String, String>,
    titles: HashMap<String, String>,
}

impl Known {
    fn read(home: &Path, db: &Path) -> Known {
        let engine = json_file(home.join("engine.json"));
        let agents = engine.get("agents").and_then(Value::as_object);
        let mut accounts: HashSet<String> = ["default".to_owned()].into();
        let (mut owners, mut default_agent, mut first) = (HashMap::new(), String::new(), String::new());
        for (id, def) in agents.into_iter().flatten() {
            let account = non_empty(def.get("account"));
            if let Some(account) = account {
                accounts.insert(account.to_owned());
            }
            // Only an agent with a workspace can own a line.
            if !def.get("workspace").is_some_and(Value::is_string) {
                continue;
            }
            if first.is_empty() {
                first = id.clone();
            }
            match account {
                Some(account) => {
                    owners.insert(account.to_owned(), id.clone());
                }
                None if default_agent.is_empty() => default_agent = id.clone(),
                None => {}
            }
        }
        if default_agent.is_empty() {
            default_agent = first;
        }
        let config = json_file(home.join("config.json"));
        let declared: HashSet<String> = config.get("channels").and_then(Value::as_object).map(|c| c.keys().cloned().collect()).unwrap_or_default();
        let channels = if declared.is_empty() { read_turn_channels(db).into_iter().collect() } else { declared };
        let mut jobs = HashMap::new();
        for job in json_file(home.join("jobs.json")).as_array().into_iter().flatten() {
            let run = job.get("run");
            if let (Some(id), Some("agent"), Some(agent)) =
                (non_empty(job.get("id")), run.and_then(|r| r.get("kind")).and_then(Value::as_str), non_empty(run.and_then(|r| r.get("agent"))))
            {
                jobs.insert(id.to_owned(), agent.to_owned());
            }
        }
        Known { channels, accounts, owners, default_agent, jobs, titles: read_channel_titles(db) }
    }

    fn owner(&self, account: &str) -> Option<String> {
        Some(self.owners.get(account).unwrap_or(&self.default_agent).clone()).filter(|a| !a.is_empty())
    }

    /// `(account, chat)` of a channel prefix.
    fn parse_prefix(&self, prefix: &str) -> (String, String) {
        let parts: Vec<&str> = prefix.split(':').filter(|p| !p.is_empty()).collect();
        let Some(at) = parts.iter().position(|p| self.channels.contains(*p)) else { return Default::default() };
        let (mut account, mut chat_from) = ("", at + 1);
        if at > 0 {
            account = parts[at - 1];
        } else if let Some(next) = parts.get(1).filter(|p| self.accounts.contains(**p)) {
            account = next;
            chat_from = 2;
        }
        (account.to_owned(), parts.get(chat_from..).map(|p| p.join(":")).unwrap_or_default())
    }
}

struct Line {
    time: Option<String>,
    level: &'static str,
    agent: Option<String>,
    chat: Option<String>,
    text: String,
}

fn engine_line(raw: &str, known: &Known, pattern: &Regex) -> Line {
    let m = pattern.captures(raw);
    let prefix = m.as_ref().and_then(|c| c.get(2)).map_or("", |g| g.as_str());
    let time = m.as_ref().and_then(|c| c.get(1)).map(|g| g.as_str().to_owned());
    let text = match m.as_ref().and_then(|c| c.get(0)) {
        Some(all) => js::trim(&raw[all.end()..]).to_owned(),
        None => raw.to_owned(),
    };
    let (mut agent, mut chat) = (None, None);
    if let Some(id) = prefix.strip_prefix("cli:") {
        agent = Some(id.to_owned()).filter(|a| !a.is_empty());
    } else if let Some(job) = prefix.strip_prefix("cron:") {
        agent = known.jobs.get(job.strip_suffix(':').unwrap_or(job)).cloned();
    } else if !prefix.is_empty() {
        let (account, id) = known.parse_prefix(prefix);
        agent = known.owner(&account);
        if !id.is_empty() {
            let base = id.split(':').next().unwrap_or("");
            chat = Some(known.titles.get(&id).or_else(|| known.titles.get(base)).cloned().unwrap_or(id));
        }
    }
    Line { time, level: "error", agent, chat, text }
}

fn process_line(raw: &str, known: &Known, errors: &Regex) -> Line {
    let cut = raw.find(':');
    let account = js::trim(cut.map_or("", |c| &raw[..c]));
    let text = cut.map_or_else(|| raw.to_owned(), |c| js::trim(&raw[c + 1..]).to_owned());
    let agent = if account.is_empty() { None } else { known.owner(account) };
    Line { time: None, level: if errors.is_match(raw) { "error" } else { "info" }, agent, chat: None, text }
}

/// The last lines of a file. `None` when it cannot be read.
fn tail_lines(path: &Path) -> Option<Vec<String>> {
    let mut file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let start = size.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes).ok()?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    // A cut at the front leaves half a line: drop it.
    if start > 0 {
        text = text.find('\n').map_or_else(|| text.clone(), |at| text[at + 1..].to_owned());
    }
    Some(text.split('\n').filter(|l| !js::trim(l).is_empty()).map(str::to_owned).collect())
}

fn patterns() -> Option<&'static (Regex, Regex)> {
    static PATTERNS: OnceLock<Option<(Regex, Regex)>> = OnceLock::new();
    PATTERNS
        .get_or_init(|| {
            Some((
                Regex::new(r"^([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}) (\S+)").ok()?,
                // The last alternative is the engine's own wording.
                Regex::new(r"(?i)error|failed|non riuscito").ok()?,
            ))
        })
        .as_ref()
}

/// The last lines of EACH file that pass the filters. `None` when a file that is there cannot be read.
pub fn read(env: &Env, agent: Option<&str>, level: Option<&str>) -> Option<Value> {
    let home = registry_home(env);
    let (engine, live) = (home.join("engine.log"), home.join("process.log"));
    let (has_engine, has_live) = (engine.exists(), live.exists());
    let answer = |exists: bool, lines: Vec<Value>| {
        object([("path", engine.to_string_lossy().into_owned().into()), ("exists", exists.into()), ("lines", Value::Array(lines))])
    };
    if !has_engine && !has_live {
        return Some(answer(false, Vec::new()));
    }
    let known = Known::read(&home, &channels_db_path(env));
    let (engine_pattern, errors) = patterns()?;
    let rank = |level: &str| LEVELS.iter().position(|l| *l == level);
    let wanted = level.and_then(rank).unwrap_or(LEVELS.len() - 1);
    let agent = agent.filter(|a| !a.is_empty());
    let keep = |lines: Vec<Line>| {
        let kept: Vec<Line> = lines
            .into_iter()
            .filter(|l| rank(l.level).unwrap_or(0) <= wanted)
            .filter(|l| agent.is_none_or(|a| l.agent.as_deref() == Some(a)))
            .collect();
        let skip = kept.len().saturating_sub(LIMIT);
        let opt = |v: Option<String>| v.map_or(Value::Null, Value::from);
        kept.into_iter()
            .skip(skip)
            .map(|l| object([("time", opt(l.time)), ("level", l.level.into()), ("agent", opt(l.agent)), ("chat", opt(l.chat)), ("text", l.text.into())]))
            .collect::<Vec<_>>()
    };
    let mut lines = Vec::new();
    if has_engine {
        lines.extend(keep(tail_lines(&engine)?.iter().map(|l| engine_line(l, &known, engine_pattern)).collect()));
    }
    if has_live {
        lines.extend(keep(tail_lines(&live)?.iter().map(|l| process_line(l, &known, errors)).collect()));
    }
    Some(answer(true, lines))
}
