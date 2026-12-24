//! The boot photograph of every chat's last message, one line each, with its cache.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::watch;
use topics_server_core::rusqlite::{self, params, Connection, OpenFlags, OptionalExtension};

use super::text::{group, is_space, js_regexes, replace_all, slice, squeeze, trim, units};
use crate::ports::evidence::{ChatTexts, PortResult};

/// Raw characters read to get [`PREVIEW_MAX_CHARS`] clean ones.
const PREVIEW_SOURCE_CHARS: usize = 600;
/// Rows looked at when the newest one is pruned to nothing (a turn of code only).
const PREVIEW_FALLBACK_DEPTH: usize = 6;
/// Covers the windows that ask together after a reload.
const PREVIEW_CACHE_TTL: Duration = Duration::from_secs(5);
/// Twin of `TOPIC_PREVIEW_MAX` in `client/src/state/topicPreviews.ts`.
const PREVIEW_MAX_CHARS: usize = 120;
/// Twin of `CHAT_CONTEXT_PREFIX` in `server/context/assemble.ts`, inside a `LIKE`.
const CONTEXT_ENVELOPE_PREFIX: &str = "[Chat messages since your last reply";
/// Topics read per slice: writers get their turn in between.
const PREVIEW_SLICE_TOPICS: usize = 25;

js_regexes! {
    CODE_BLOCK = r"```[\s\S]*?```", "";
    OPEN_CODE_BLOCK = r"```[\s\S]*$", "";
    REMINDER = r"<system-reminder>[\s\S]*?<\/system-reminder>", "";
    IMAGE = r"!\[[^\]]*\]\([^)]*\)", "";
    LINK = r"\[([^\]]*)\]\([^)]*\)", "";
    // The markers pile up («> > quote»): all of them go in one pass, or a second
    // pass would find more and the text would not be the client's.
    LINE_MARKERS = r"^[ \t]{0,3}(?:(?:#{1,6}|>|[-*+]|\d+\.)[ \t]+)+", "m";
    RULE_LINE = r"^[ \t]{0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$", "m";
    STRONG = r"\*\*|~~", "";
    EMPHASIS = r"\*([^\s*][^*\n]*?[^\s*]|[^\s*])\*", "";
    DATE = r"^\d{4}-\d{2}-\d{2}", "";
    ZONED = r"^\d{4}-\d{2}-\d{2}$|(?:Z|[+-]\d{2}:?\d{2})$", "";
}

/// A message pruned to the one line under a chat's name: prose only. Applying it
/// twice changes nothing.
pub fn topic_preview_text(texts: &impl ChatTexts, raw: &str) -> String {
    let mut s = texts.readable_error_text(&texts.readable_answers(raw));
    for pattern in [&*CODE_BLOCK, &*OPEN_CODE_BLOCK, &*REMINDER, &*IMAGE] {
        s = replace_all(pattern, &s, |_| " ");
    }
    s = replace_all(&LINK, &s, |m| group(m, &s, 1).unwrap_or_default());
    s = replace_all(&LINE_MARKERS, &s, |_| "");
    s = replace_all(&RULE_LINE, &s, |_| " ");
    // `_` stays: tool names and keys are full of it.
    s = replace_all(&STRONG, &s, |_| "");
    s = replace_all(&EMPHASIS, &s, |m| group(m, &s, 1).unwrap_or_default());
    s = s.replace('`', "");
    let line = squeeze(&s);
    let line = trim(&line);
    if units(line) <= PREVIEW_MAX_CHARS {
        return line.to_owned();
    }
    format!("{}…", slice(line, PREVIEW_MAX_CHARS - 1).trim_end_matches(is_space))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TopicPreview {
    pub text: String,
    /// `user` or `assistant`.
    pub role: &'static str,
    /// Milliseconds; 0 when the time cannot be read.
    pub at: i64,
}

/// By topic id, in the order of the table.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TopicPreviewsBody(pub Vec<(String, TopicPreview)>);

impl Serialize for TopicPreviewsBody {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().map(|(id, preview)| (id, preview)))
    }
}

type Built = PortResult<Arc<TopicPreviewsBody>>;

struct Cached {
    until: Instant,
    stamp: (i64, i64),
    body: Arc<TopicPreviewsBody>,
}

struct Inner<T> {
    texts: T,
    path: PathBuf,
    /// A connection of its own: `PRAGMA data_version` means something only when
    /// it is always asked on the same one.
    db: Mutex<Option<Connection>>,
    /// By `archived`: the boot photograph and the archive do not evict each other.
    cache: Mutex<HashMap<bool, Cached>>,
    building: Mutex<HashMap<bool, watch::Receiver<Option<Built>>>>,
}

pub struct TopicPreviews<T> {
    inner: Arc<Inner<T>>,
}

fn lock<V>(mutex: &Mutex<V>) -> MutexGuard<'_, V> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct Row {
    rowid: i64,
    topic_id: String,
    session_key: String,
    role: String,
    text: String,
    at: String,
}

impl<T: ChatTexts> TopicPreviews<T> {
    /// `path`: Bun's database, opened read-only at the first request.
    pub fn new(path: PathBuf, texts: T) -> Self {
        let inner = Inner { texts, path, db: Mutex::new(None), cache: Mutex::default(), building: Mutex::default() };
        Self { inner: Arc::new(inner) }
    }

    /// Windows asking together share one build.
    pub async fn payload(&self, archived: bool) -> Built {
        let inner = self.inner.clone();
        let (stamp, cached) = blocking(move || {
            let stamp = inner.query(write_stamp)?;
            let fresh = lock(&inner.cache).get(&archived).filter(|c| c.until > Instant::now() && c.stamp == stamp).map(|c| c.body.clone());
            Ok((stamp, fresh))
        })
        .await?;
        if let Some(body) = cached {
            return Ok(body);
        }
        let mut built = {
            let mut building = lock(&self.inner.building);
            match building.get(&archived) {
                Some(running) => running.clone(),
                None => {
                    let (done, receiver) = watch::channel(None);
                    building.insert(archived, receiver.clone());
                    let inner = self.inner.clone();
                    tokio::spawn(async move {
                        let builder = inner.clone();
                        let result = blocking(move || builder.build(archived, stamp)).await;
                        lock(&inner.building).remove(&archived);
                        let _ = done.send(Some(result));
                    });
                    receiver
                }
            }
        };
        let result = built.wait_for(Option::is_some).await.map_err(|e| e.to_string())?;
        result.clone().unwrap_or_else(|| Err("no preview".into()))
    }
}

async fn blocking<V: Send + 'static>(work: impl FnOnce() -> PortResult<V> + Send + 'static) -> PortResult<V> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

/// Changes on every write to the database, edits in place included. The stamp is
/// read before the first slice: a write that lands during a build makes it stale.
fn write_stamp(db: &Connection) -> rusqlite::Result<(i64, i64)> {
    Ok((db.query_row("SELECT total_changes()", [], |r| r.get(0))?, db.query_row("PRAGMA data_version", [], |r| r.get(0))?))
}

impl<T: ChatTexts> Inner<T> {
    fn query<V>(&self, run: impl FnOnce(&Connection) -> rusqlite::Result<V>) -> PortResult<V> {
        let mut slot = lock(&self.db);
        if slot.is_none() {
            let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
            db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
            *slot = Some(db);
        }
        slot.as_ref().map_or_else(|| Err("no database".into()), |db| run(db).map_err(|e| e.to_string()))
    }

    fn build(&self, archived: bool, stamp: (i64, i64)) -> Built {
        let mut body = TopicPreviewsBody::default();
        let mut after = 0;
        loop {
            let read = self.query(|db| {
                let rows = self.last_messages(db, archived, after)?;
                for row in &rows {
                    after = row.rowid;
                    if let Some(preview) = self.preview(db, row)? {
                        body.0.push((row.topic_id.clone(), preview));
                    }
                }
                Ok(rows.len())
            })?;
            if read < PREVIEW_SLICE_TOPICS {
                break;
            }
            std::thread::yield_now();
        }
        let body = Arc::new(body);
        lock(&self.cache).insert(archived, Cached { until: Instant::now() + PREVIEW_CACHE_TTL, stamp, body: body.clone() });
        Ok(body)
    }

    fn preview(&self, db: &Connection, row: &Row) -> rusqlite::Result<Option<TopicPreview>> {
        let made = |text: String, role: &str, at: &str| -> rusqlite::Result<Option<TopicPreview>> {
            Ok(Some(TopicPreview { text, role: if role == "user" { "user" } else { "assistant" }, at: parse_time(db, at)? }))
        };
        let text = topic_preview_text(&self.texts, &row.text);
        if !text.is_empty() {
            return made(text, &row.role, &row.at);
        }
        for (role, source, at) in self.candidates(db, &row.session_key)? {
            let text = topic_preview_text(&self.texts, &source);
            if !text.is_empty() {
                return made(text, &role, &at);
            }
        }
        Ok(None)
    }

    /// Not a message: no text, a turn in flight, a context envelope, a row the
    /// machine wrote.
    fn speaks(&self, alias: &str) -> String {
        format!(
            "COALESCE({alias}partial, 0) = 0 AND trim({alias}content) <> '' AND {alias}content NOT LIKE '{CONTEXT_ENVELOPE_PREFIX}%' AND NOT {}",
            self.texts.machine_row_sql().replace("blocks", &format!("{alias}blocks"))
        )
    }

    /// One indexed search per topic, stopped at the first row that speaks: a window
    /// over `messages` read and sorted the whole table.
    fn last_messages(&self, db: &Connection, archived: bool, after: i64) -> rusqlite::Result<Vec<Row>> {
        let sql = format!(
            "SELECT t.rowid, t.id, t.session_key, m.role, substr(m.content, 1, {PREVIEW_SOURCE_CHARS}), m.timestamp
             FROM topics t
             JOIN messages m ON m.rowid = (
               SELECT p.rowid FROM messages p WHERE p.session_key = t.session_key AND {} ORDER BY p.sort_order DESC LIMIT 1
             )
             WHERE t.archived = ? AND t.rowid > ? ORDER BY t.rowid LIMIT ?",
            self.speaks("p.")
        );
        let mut query = db.prepare_cached(&sql)?;
        let rows = query.query_map(params![i64::from(archived), after, PREVIEW_SLICE_TOPICS as i64], |r| {
            Ok(Row { rowid: r.get(0)?, topic_id: r.get(1)?, session_key: r.get(2)?, role: r.get(3)?, text: r.get(4)?, at: r.get(5)? })
        })?;
        rows.collect()
    }

    /// Role, text and time of the newest rows that speak.
    fn candidates(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Vec<(String, String, String)>> {
        let sql = format!(
            "SELECT role, substr(content, 1, {PREVIEW_SOURCE_CHARS}), timestamp FROM messages
             WHERE session_key = ? AND {} ORDER BY sort_order DESC LIMIT {PREVIEW_FALLBACK_DEPTH}",
            self.speaks("")
        );
        let mut query = db.prepare_cached(&sql)?;
        let rows = query.query_map([session_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect()
    }
}

/// `Date.parse(at) || 0` for the ways a time is stored: ISO, and SQLite's own
/// with a space. A time without a zone is local, a date alone is UTC.
fn parse_time(db: &Connection, at: &str) -> rusqlite::Result<i64> {
    if DATE.find(at).is_none() {
        return Ok(0);
    }
    let sql = if ZONED.find(at).is_some() { "SELECT unixepoch(?, 'subsec')" } else { "SELECT unixepoch(?, 'utc', 'subsec')" };
    let seconds: Option<f64> = db.prepare_cached(sql)?.query_row([at], |r| r.get(0)).optional()?.flatten();
    Ok(seconds.map_or(0, |s| (s * 1000.0).round() as i64))
}
