//! Where a channel chat lives, from the channel bridge's own database, read-only
//! (`server/services/channel-place.ts`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::types::Value as Sql;
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};

use super::js;

const CACHE: Duration = Duration::from_secs(60);
const TURNS: &str = "SELECT chat, thread, json_extract(meta, '$.chat_title') AS title, json_extract(meta, '$.guild_title') AS guild
   FROM turns WHERE id IN (SELECT max(id) FROM turns WHERE json_extract(meta, '$.chat_title') <> '' GROUP BY chat, coalesce(thread, ''))";

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ChannelPlace {
    pub server: Option<Value>,
    pub channel: Option<String>,
    pub thread: Option<String>,
}

impl ChannelPlace {
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        if let Some(server) = &self.server {
            out.insert("server".into(), server.clone());
        }
        if let Some(channel) = &self.channel {
            out.insert("channel".into(), channel.clone().into());
        }
        if let Some(thread) = &self.thread {
            out.insert("thread".into(), thread.clone().into());
        }
        Value::Object(out)
    }
}

/// Places keyed in the order they were first written.
pub type Places = Vec<(String, ChannelPlace)>;

fn put(places: &mut Places, key: String, place: ChannelPlace, replace: bool) {
    match places.iter_mut().find(|p| p.0 == key) {
        Some(found) if replace => found.1 = place,
        Some(_) => {}
        None => places.push((key, place)),
    }
}

struct Turn {
    chat: Value,
    thread: Value,
    title: Value,
    guild: Value,
}

fn json(v: Sql) -> Value {
    match v {
        Sql::Null => Value::Null,
        Sql::Integer(i) => i.into(),
        Sql::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        Sql::Text(s) => s.into(),
        Sql::Blob(_) => Value::Null,
    }
}

fn template(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map(js::number_text).unwrap_or_default(),
        _ => "null".into(),
    }
}

/// The latest titled turns, and the threads the bridge opened.
type Rows = (Vec<Turn>, Vec<Turn>);

fn rows(db: &Connection) -> rusqlite::Result<Rows> {
    let read = |sql: &str, guild: bool| -> rusqlite::Result<Vec<Turn>> {
        db.prepare(sql)?
            .query_map([], |r| {
                Ok(Turn {
                    chat: json(r.get(0)?),
                    thread: json(r.get(1)?),
                    title: json(r.get(2)?),
                    guild: if guild { json(r.get(3)?) } else { Value::Null },
                })
            })?
            .collect()
    };
    let turns = read(TURNS, true)?;
    let has_threads = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'")?.exists([])?;
    let opened = if has_threads { read("SELECT chat, thread, title FROM threads", false)? } else { Vec::new() };
    Ok((turns, opened))
}

fn without_hash(s: &str) -> String {
    s.strip_prefix('#').unwrap_or(s).to_owned()
}

fn norm(s: &str) -> String {
    without_hash(js::trim(s)).to_lowercase()
}

/// `parent` of a chat: its title and guild, from the rows without a thread.
fn parents(turns: &[Turn]) -> Vec<(&Value, &Value, &Value)> {
    turns.iter().filter(|r| !js::truthy(&r.thread) && js::truthy(&r.title)).map(|r| (&r.chat, &r.title, &r.guild)).collect()
}

/// The rows of the bridge, or `None` when a query fails (nothing is known then).
/// An error is a database that exists and cannot be opened.
fn load(path: &Path) -> Result<Option<Rows>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    Ok(rows(&db).ok())
}

/// Every titled chat and thread, keyed by its normalized title.
pub fn read_channel_places(path: &Path) -> Result<Places, String> {
    let mut out = Places::new();
    let Some((turns, opened)) = load(path)? else { return Ok(out) };
    let parent_of = parents(&turns);
    for r in turns.iter().chain(&opened) {
        if !js::truthy(&r.title) {
            continue;
        }
        let parent = parent_of.iter().rev().find(|p| *p.0 == r.chat);
        let server = [Some(&r.guild), parent.map(|p| p.2)].into_iter().flatten().find(|g| js::truthy(g)).cloned();
        // A title that is not text makes the TypeScript throw: what was read so far is the answer.
        let Some(title) = r.title.as_str() else { return Ok(out) };
        let threaded = js::truthy(&r.thread);
        let place = if threaded {
            let channel = match parent {
                Some(p) => match p.1.as_str() {
                    Some(t) => Some(without_hash(t)),
                    None => return Ok(out),
                },
                None => None,
            };
            ChannelPlace { server, channel, thread: Some(without_hash(title)) }
        } else {
            ChannelPlace { server, channel: Some(without_hash(title)), thread: None }
        };
        put(&mut out, norm(title), place, !threaded);
    }
    Ok(out)
}

/// The same places keyed by `<chat>` or `<chat>:<thread>`.
pub fn read_channel_places_by_id(path: &Path) -> Result<Places, String> {
    let mut out = Places::new();
    let Some((turns, opened)) = load(path)? else { return Ok(out) };
    let parent_of = parents(&turns);
    for r in turns.iter().chain(&opened) {
        let parent = parent_of.iter().rev().find(|p| *p.0 == r.chat);
        let server = [Some(&r.guild), parent.map(|p| p.2)].into_iter().flatten().find(|g| js::truthy(g)).cloned();
        let threaded = js::truthy(&r.thread);
        let key = if threaded { format!("{}:{}", template(&r.chat), template(&r.thread)) } else { template(&r.chat) };
        let mut place = ChannelPlace { server, ..Default::default() };
        if let Some(p) = parent.filter(|_| threaded) {
            let Some(t) = p.1.as_str() else { return Ok(out) };
            place.channel = Some(without_hash(t));
        }
        if threaded && js::truthy(&r.title) {
            let Some(t) = r.title.as_str() else { return Ok(out) };
            place.thread = Some(without_hash(t));
        }
        if place != ChannelPlace::default() {
            put(&mut out, key, place, true);
        }
    }
    Ok(out)
}

struct Cached {
    at: Instant,
    path: PathBuf,
    by_title: Places,
}

/// The place of the chat called `name`, cached for a minute. `path` is the
/// bridge database (`channelsDbPath`, resolved by whoever calls).
pub fn channel_place_of(name: &str, path: &Path) -> Result<Option<ChannelPlace>, String> {
    static CACHED: Mutex<Option<Cached>> = Mutex::new(None);
    if js::trim(name).is_empty() {
        return Ok(None);
    }
    let mut cache = CACHED.lock().unwrap_or_else(|p| p.into_inner());
    if cache.as_ref().is_none_or(|c| c.path != path || c.at.elapsed() > CACHE) {
        *cache = Some(Cached { at: Instant::now(), path: path.to_owned(), by_title: read_channel_places(path)? });
    }
    let wanted = norm(name);
    Ok(cache.as_ref().and_then(|c| c.by_title.iter().find(|p| p.0 == wanted)).map(|p| p.1.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::mac_bridge::tests::Scratch;

    #[test]
    fn threads_hang_from_their_channel() {
        let dir = Scratch::new("channels");
        let path = dir.0.join("channels.sqlite");
        assert_eq!(read_channel_places(&path), Ok(Vec::new()));
        let db = Connection::open(&path).expect("db");
        db.execute_batch(
            r##"CREATE TABLE turns(id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT);
               CREATE TABLE threads(chat TEXT, thread TEXT, title TEXT);
               INSERT INTO turns(chat,thread,meta) VALUES('1',NULL,'{"chat_title":"#general","guild_title":"Home"}');
               INSERT INTO threads VALUES('1','9','Plans')"##,
        )
        .expect("rows");
        let thread = channel_place_of(" plans ", &path).expect("read").expect("known");
        assert_eq!((thread.server, thread.channel.as_deref(), thread.thread.as_deref()), (Some("Home".into()), Some("general"), Some("Plans")));
        let by_id = read_channel_places_by_id(&path).expect("read");
        assert_eq!(by_id.iter().map(|p| p.0.as_str()).collect::<Vec<_>>(), ["1", "1:9"]);
    }
}
