//! `server/services/bridge-topic-map.ts`: the channel bridge's topic map
//! (read-only), inverted to topic id -> channel and thread ids.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::util::{js_entries, js_trim, truthy};

const CACHE_TTL: Duration = Duration::from_secs(60);

/// `override_path` is the environment's override; else `topics.json` next to the
/// channels database.
pub fn bridge_topic_map_path(override_path: Option<&str>, channels_db: &Path) -> PathBuf {
    match override_path.map(js_trim).filter(|s| !s.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => channels_db.parent().unwrap_or(Path::new(".")).join("topics.json"),
    }
}

fn is_snowflake(s: &str) -> bool {
    s.len() >= 5 && s.bytes().all(|b| b.is_ascii_digit())
}

fn read_map(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()
}

/// The entries of the file: an object's, or an array's by index.
fn entries(data: &Value) -> Vec<(String, &Value)> {
    match data {
        Value::Object(map) => js_entries(map).into_iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

/// A string entry is its topic id.
fn field<'a>(value: &'a Value, name: &str) -> Option<&'a str> {
    match value {
        Value::String(s) if name == "id" => Some(s.as_str()),
        _ => value.get(name).and_then(Value::as_str),
    }
    .filter(|s| !s.is_empty())
}

pub fn parse_bridge_topic_map(text: &str) -> HashMap<String, Vec<String>> {
    serde_json::from_str(text).map(|data| invert(&data)).unwrap_or_default()
}

fn invert(data: &Value) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for (key, value) in entries(data) {
        let ids: Vec<&str> = key.split(':').filter(|s| is_snowflake(s)).collect();
        if ids.is_empty() || !truthy(Some(value)) {
            continue;
        }
        for name in ["id", "topic_id", "topicId", "session_key", "sessionKey"] {
            let Some(reference) = field(value, name) else { continue };
            let list = out.entry(reference.to_string()).or_default();
            for id in &ids {
                if !list.iter().any(|known| known == id) {
                    list.push(id.to_string());
                }
            }
        }
    }
    out
}

struct Cached {
    at: Instant,
    path: PathBuf,
    by_topic: HashMap<String, Vec<String>>,
}

/// One per process: the file is read at most once a minute.
#[derive(Default)]
pub struct BridgeTopicMap {
    cache: Mutex<Option<Cached>>,
}

impl BridgeTopicMap {
    /// The channel and thread ids of a topic (by id or session key).
    pub fn ids_of_topic(&self, reference: &str, path: &Path) -> Vec<String> {
        if reference.is_empty() {
            return Vec::new();
        }
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if cache.as_ref().is_none_or(|c| c.path != path || c.at.elapsed() > CACHE_TTL) {
            let by_topic = read_map(path).map(|data| invert(&data)).unwrap_or_default();
            *cache = Some(Cached { at: Instant::now(), path: path.to_path_buf(), by_topic });
        }
        cache.as_ref().and_then(|c| c.by_topic.get(reference)).cloned().unwrap_or_default()
    }
}

/// The session key of the topic a thread (or channel) id belongs to.
pub fn session_key_of_bridge_thread(thread_id: &str, path: &Path) -> Option<String> {
    if !is_snowflake(thread_id) {
        return None;
    }
    let data = read_map(path)?;
    // Plain `discord:` entries win; two keys at the same level are refused.
    let (mut plain, mut scoped) = (HashSet::new(), HashSet::new());
    for (key, value) in entries(&data) {
        if key.split(':').rfind(|s| !s.is_empty()) != Some(thread_id) || !truthy(Some(value)) {
            continue;
        }
        if let Some(reference) = ["session_key", "sessionKey", "id"].iter().find_map(|n| field(value, n)) {
            let pool = if key.starts_with("discord:") { &mut plain } else { &mut scoped };
            pool.insert(reference.to_string());
        }
    }
    let pool = if plain.is_empty() { scoped } else { plain };
    (pool.len() == 1).then(|| pool.into_iter().next()).flatten()
}
