//! `server/memory/stores.ts`: the agents' and projects' memory folders.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::{Duration, SystemTime};
use std::{fs, io, mem};

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::files::{entries, read_json, read_utf8, resolve, safe_write};
use super::identity::JS_SPACE;
use super::registry::AgentRecord;
use crate::jsx;
use crate::ports::IndexBudget;

/// `MEMORY_INDEX_MAX_LINES` and `..._CHARS` of `server/lib/native-parity.ts`.
pub const MEMORY_INDEX_MAX_LINES: usize = 200;
pub const MEMORY_INDEX_MAX_CHARS: usize = 25_000;

const INDEX_FILE: &str = "MEMORY.md";
const ARCHIVE_FILE: &str = "ARCHIVE.md";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StoreKind {
    Agent,
    Project,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStoreIndex {
    pub path: String,
    pub lines: usize,
    pub chars: usize,
    pub over_limit: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryCard {
    pub file: String,
    pub name: String,
    pub description: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStore {
    pub id: String,
    pub kind: StoreKind,
    pub owner_agent_id: Option<String>,
    pub path: String,
    pub index: Option<MemoryStoreIndex>,
    pub cards: Vec<MemoryCard>,
    pub received_by: Vec<String>,
    pub readable_by: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryStoreProblem {
    #[serde(rename = "storeId")]
    pub store_id: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<Value>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResult {
    pub store_id: String,
    pub file: String,
    pub name: String,
    pub description: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryGrant {
    pub store_id: String,
    /// `"shared"` or `"readonly"`.
    pub scope: String,
}

/// Agent id to grants, in the order of `engine.json`.
pub type MemoryStoresConfig = Vec<(String, Vec<MemoryGrant>)>;

pub fn store_label(id: &str, kind: StoreKind, owner_agent_id: Option<&str>) -> String {
    if kind == StoreKind::Agent {
        return owner_agent_id.unwrap_or(id).to_string();
    }
    let parts: Vec<&str> = id.strip_prefix("project:").unwrap_or(id).split('-').filter(|p| !p.is_empty()).collect();
    let label = parts[parts.len().saturating_sub(2)..].join("-");
    if label.is_empty() {
        id.to_string()
    } else {
        label
    }
}

fn label_of(store: &MemoryStore) -> String {
    store_label(&store.id, store.kind, store.owner_agent_id.as_deref())
}

fn read_safe(path: &Path) -> String {
    read_utf8(path).unwrap_or_default()
}

/// `$CLAUDE_CONFIG_DIR` (with a leading `~`), else `~/.claude`.
pub fn claude_config_home(home: &str, config_dir: Option<&str>) -> PathBuf {
    match config_dir.map(jsx::trim).filter(|d| !d.is_empty()) {
        Some(dir) => {
            let expanded = match dir.strip_prefix('~') {
                Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
                _ => dir.to_string(),
            };
            resolve(Path::new(""), &expanded)
        }
        None => Path::new(home).join(".claude"),
    }
}

pub fn claude_projects_home(home: &str, config_dir: Option<&str>) -> PathBuf {
    claude_config_home(home, config_dir).join("projects")
}

fn front_matter_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\A---\r?\n((?s:.)*?)\r?\n---(?:\r?\n|\z)").ok()).as_ref()
}

fn front_matter_block(text: &str) -> &str {
    front_matter_regex().and_then(|re| re.captures(text)).and_then(|m| m.get(1)).map_or("", |m| m.as_str())
}

/// `name` and `description` of `parseFrontMatter` (`server/lib/agent-profiles.ts`).
fn front_matter(block: &str) -> (Option<String>, Option<String>) {
    static LINE: OnceLock<Option<Regex>> = OnceLock::new();
    let line_re = LINE.get_or_init(|| {
        Regex::new(&format!(r"\A([A-Za-z][0-9A-Za-z_-]*){JS_SPACE}*:{JS_SPACE}*([^\n\r\u{{2028}}\u{{2029}}]*)\z")).ok()
    });
    let (mut name, mut description) = (None, None);
    let Some(line_re) = line_re else { return (name, description) };
    for line in block.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(m) = line_re.captures(line) else { continue };
        let (Some(key), Some(value)) = (m.get(1), m.get(2)) else { continue };
        let mut value = jsx::trim(value.as_str());
        let quoted = value.len() >= 2 && ['"', '\''].iter().any(|&q| value.starts_with(q) && value.ends_with(q));
        if quoted {
            value = &value[1..value.len() - 1];
        }
        match key.as_str() {
            "name" => name = Some(value.to_string()),
            "description" => description = Some(value.to_string()),
            _ => {}
        }
    }
    (name, description)
}

fn type_of(block: &str) -> String {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    let re = RE.get_or_init(|| {
        let not_space = JS_SPACE.replacen('[', "[^", 1);
        RegexBuilder::new(&format!(r"^{JS_SPACE}*type:{JS_SPACE}*({not_space}+)")).multi_line(true).build().ok()
    });
    re.as_ref().and_then(|re| re.captures(block)).and_then(|m| m.get(1)).map(|m| m.as_str().to_string()).unwrap_or_default()
}

fn read_index(store: &Path) -> Option<MemoryStoreIndex> {
    let path = store.join(INDEX_FILE);
    if !path.exists() {
        return None;
    }
    let raw = read_safe(&path);
    let lines = if raw.is_empty() { 0 } else { raw.split('\n').count() };
    let chars = jsx::len(&raw);
    let over_limit = lines > MEMORY_INDEX_MAX_LINES || chars > MEMORY_INDEX_MAX_CHARS;
    Some(MemoryStoreIndex { path: path.to_string_lossy().into_owned(), lines, chars, over_limit })
}

/// Names in the order the filesystem gives them, as Bun's `readdirSync`.
fn names_of(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|it| it.filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default()
}

/// The cards of a folder as last read, each with the date and the size its file had.
type Kept = HashMap<String, (SystemTime, u64, MemoryCard)>;

/// A file written less than this before it is read may be written again under the same date.
const SETTLED: Duration = Duration::from_secs(2);

/// The health list asks for every card of every project twice a minute, as long as a window is
/// open: four thousand files, 80 ms of processor, to read again what nobody had written (2/1).
fn read_cards(store: &Path) -> Vec<MemoryCard> {
    static KEPT: Mutex<Option<HashMap<PathBuf, Kept>>> = Mutex::new(None);
    let lock = || KEPT.lock().unwrap_or_else(PoisonError::into_inner);
    let mut kept = lock().get_or_insert_default().remove(store).unwrap_or_default();
    let cards = read_cards_past(store, &mut kept, read_utf8);
    lock().get_or_insert_default().insert(store.to_path_buf(), kept);
    cards
}

/// `read` is asked only for the files that changed since `kept`; those that are gone leave it.
fn read_cards_past(store: &Path, kept: &mut Kept, read: impl Fn(&Path) -> io::Result<String>) -> Vec<MemoryCard> {
    let mut names = names_of(store);
    names.retain(|n| n.ends_with(".md") && n != INDEX_FILE && n != ARCHIVE_FILE);
    // `Array.prototype.sort`: by UTF-16 code units.
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut before = mem::take(kept);
    names
        .into_iter()
        .map(|file| {
            let path = store.join(&file);
            // Asked before the read: what is written meanwhile does not pass for known.
            let stamp = fs::metadata(&path).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
            let known = before.remove(&file).filter(|(at, size, _)| stamp == Some((*at, *size)));
            if let Some(known) = known {
                let card = known.2.clone();
                kept.insert(file, known);
                return card;
            }
            let text = read(&path);
            let settled = stamp.filter(|(at, _)| text.is_ok() && at.elapsed().is_ok_and(|age| age >= SETTLED));
            let card = card_of(&file, &text.unwrap_or_default());
            if let Some((at, size)) = settled {
                kept.insert(file, (at, size, card.clone()));
            }
            card
        })
        .collect()
}

fn card_of(file: &str, text: &str) -> MemoryCard {
    let block = front_matter_block(text);
    let (name, description) = front_matter(block);
    // `slice(0, -3)` drops one suffix only.
    let stem = file.strip_suffix(".md").unwrap_or(file).to_string();
    MemoryCard {
        name: name.filter(|n| !n.is_empty()).unwrap_or(stem),
        description: description.unwrap_or_default(),
        kind: type_of(block),
        file: file.to_string(),
    }
}

fn find_project_memory_dirs(root: &Path) -> Vec<PathBuf> {
    names_of(root).into_iter().map(|n| root.join(n).join("memory")).filter(|dir| dir.is_dir()).collect()
}

pub fn read_memory_stores_config(engine_home: &Path) -> Result<MemoryStoresConfig, String> {
    let file = engine_home.join("engine.json");
    let Ok(engine) = read_json(&file) else { return Ok(Vec::new()) };
    if engine.is_null() {
        return Err("null is not an object (evaluating 'engine.agents')".into());
    }
    let mut out = Vec::new();
    for (id, def) in engine.get("agents").map(entries).unwrap_or_default() {
        let Some(raw) = def.get("memory").and_then(Value::as_array) else { continue };
        let grants: Vec<MemoryGrant> = raw
            .iter()
            .filter_map(|g| {
                let store_id = g.get("storeId")?.as_str()?.to_string();
                let scope = g.get("scope")?.as_str().filter(|s| matches!(*s, "shared" | "readonly"))?.to_string();
                Some(MemoryGrant { store_id, scope })
            })
            .collect();
        if !grants.is_empty() {
            out.push((id, grants));
        }
    }
    Ok(out)
}

pub fn discover_stores(agents: &[AgentRecord], projects_home: &Path, config: &MemoryStoresConfig) -> Vec<MemoryStore> {
    let mut stores: Vec<MemoryStore> = Vec::new();
    // `Map.set`: a repeated id keeps its place and takes the new value.
    let mut set = |store: MemoryStore| match stores.iter_mut().find(|s| s.id == store.id) {
        Some(slot) => *slot = store,
        None => stores.push(store),
    };
    let store = |id: String, kind, owner: Option<String>, path: PathBuf| MemoryStore {
        id,
        kind,
        index: read_index(&path),
        cards: read_cards(&path),
        path: path.to_string_lossy().into_owned(),
        received_by: owner.iter().cloned().collect(),
        owner_agent_id: owner,
        readable_by: Vec::new(),
    };
    for agent in agents {
        let path = Path::new(&agent.workspace).join("memory");
        set(store(format!("agent:{}", agent.id), StoreKind::Agent, Some(agent.id.clone()), path));
    }
    for path in find_project_memory_dirs(projects_home) {
        let parent = path.parent().and_then(Path::file_name).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        set(store(format!("project:{parent}"), StoreKind::Project, None, path));
    }
    for (agent_id, grants) in config {
        for grant in grants {
            let Some(store) = stores.iter_mut().find(|s| s.id == grant.store_id) else { continue };
            let list = if grant.scope == "shared" { &mut store.received_by } else { &mut store.readable_by };
            if !list.contains(agent_id) {
                list.push(agent_id.clone());
            }
        }
    }
    stores
}

pub fn stores_for_turn<'a>(agent_id: &str, stores: &'a [MemoryStore]) -> Vec<&'a MemoryStore> {
    stores.iter().filter(|s| s.received_by.iter().any(|a| a == agent_id)).collect()
}

pub fn store_problems(store: &MemoryStore, budget: &dyn IndexBudget) -> Vec<MemoryStoreProblem> {
    let mut problems = Vec::new();
    let mut push = |kind, percent: Option<f64>, text: String| {
        let percent = percent.map(|p| serde_json::from_str(&jsx::number(p)).unwrap_or(Value::Null));
        problems.push(MemoryStoreProblem { store_id: store.id.clone(), kind, percent, text });
    };
    let label = label_of(store);
    let cards = store.cards.len();
    if cards > 0 && store.received_by.is_empty() {
        push("unreceived", None, format!("\"{label}\" ha {cards} schede ma nessun agente la riceve")); // allow-italian: text Bun shows
    }
    if cards > 0 && store.index.is_none() {
        push("index-missing", None, format!("\"{label}\" ha schede ma non ha un indice (MEMORY.md)")); // allow-italian: text Bun shows
    }
    if let Some(index) = &store.index {
        if index.over_limit {
            let text = format!("l'indice di \"{label}\" supera il limite ({MEMORY_INDEX_MAX_LINES} righe / {MEMORY_INDEX_MAX_CHARS} caratteri)"); // allow-italian: text Bun shows
            push("index-over-limit", None, text);
        } else if budget.index_near_limit(index.chars, index.lines) {
            let percent = budget.index_usage_percent(index.chars, index.lines);
            let text = format!("l'indice della memoria di \"{label}\" è al {}% del limite", jsx::number(percent)); // allow-italian: text Bun shows
            push("index-near-limit", Some(percent), text);
        }
    }
    problems
}

/// About 80 UTF-16 units on each side of the first match, indices as JavaScript counts them.
fn snippet_around(text: &str, query: &str) -> String {
    const RADIUS: usize = 80;
    let units: Vec<u16> = text.encode_utf16().collect();
    let lower: Vec<u16> = text.to_lowercase().encode_utf16().collect();
    let needle: Vec<u16> = query.to_lowercase().encode_utf16().collect();
    let cut = |from: usize, to: usize| {
        let to = to.min(units.len());
        String::from_utf16_lossy(&units[from.min(to)..to])
    };
    let Some(at) = lower.windows(needle.len().max(1)).position(|w| w == needle.as_slice()) else {
        return jsx::trim(&cut(0, RADIUS * 2)).to_string();
    };
    let start = at.saturating_sub(RADIUS);
    let end = units.len().min(at + query.encode_utf16().count() + RADIUS);
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        jsx::trim(&cut(start, end)),
        if end < units.len() { "…" } else { "" }
    )
}

pub fn search_stores(stores: &[MemoryStore], query: &str) -> Vec<MemorySearchResult> {
    let q = jsx::trim(query).to_lowercase();
    let mut results = Vec::new();
    if q.is_empty() {
        return results;
    }
    for store in stores {
        for card in &store.cards {
            let text = read_safe(&Path::new(&store.path).join(&card.file));
            let haystack = format!("{}\n{}\n{text}", card.name, card.description).to_lowercase();
            if !haystack.contains(&q) {
                continue;
            }
            let fallback = format!("{}\n{}", card.name, card.description);
            results.push(MemorySearchResult {
                store_id: store.id.clone(),
                file: card.file.clone(),
                name: card.name.clone(),
                description: card.description.clone(),
                kind: card.kind.clone(),
                snippet: snippet_around(if text.is_empty() { &fallback } else { &text }, &q),
            });
        }
    }
    results
}

fn safe_card_path(store: &str, file: &str) -> Result<PathBuf, String> {
    if !file.ends_with(".md") {
        return Err("card file must end in .md".into());
    }
    let base = resolve(Path::new(""), store);
    let full = resolve(Path::new(store), file);
    // Inside the store and not the store itself: `relative(store, full)` neither climbs nor is empty.
    let inside = full.strip_prefix(&base).is_ok_and(|rel| matches!(rel.components().next(), Some(Component::Normal(_))));
    if !inside {
        return Err("invalid card file".into());
    }
    Ok(full)
}

pub fn read_card(store: &str, file: &str) -> Result<String, String> {
    Ok(read_safe(&safe_card_path(store, file)?))
}

/// Returns the backup path, if the card existed.
pub fn write_card(store: &str, file: &str, content: &str) -> Result<Option<String>, String> {
    let path = safe_card_path(store, file)?;
    fs::create_dir_all(store).map_err(|e| e.to_string())?;
    safe_write(&path, content, Path::new(store), jsx::now_ms()).map_err(|e| e.to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Archived {
    pub archive_path: String,
    pub backup: Option<String>,
}

pub fn archive_card(store: &str, file: &str) -> Result<Archived, String> {
    let path = safe_card_path(store, file)?;
    // A card that is not there would still create and rewrite ARCHIVE.md.
    if !path.exists() {
        return Err("unknown card".into());
    }
    let content = read_safe(&path);
    let archive_path = Path::new(store).join(ARCHIVE_FILE);
    let existing = read_safe(&archive_path);
    let separator = if existing.is_empty() { "" } else { "\n\n" };
    let merged = format!("{}\n", jsx::trim(&format!("{existing}{separator}{content}")));
    let fail = |e: std::io::Error| e.to_string();
    safe_write(&archive_path, &merged, Path::new(store), jsx::now_ms()).map_err(fail)?;
    let backup = if path.exists() { safe_write(&path, &content, Path::new(store), jsx::now_ms()).map_err(fail)? } else { None };
    if path.exists() {
        fs::remove_file(&path).map_err(fail)?;
    }
    Ok(Archived { archive_path: archive_path.to_string_lossy().into_owned(), backup })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// @covers PERF-ROUNDS-02
    #[test]
    fn a_card_nobody_wrote_is_not_read_again() {
        let store = std::env::temp_dir().join(format!("memory-cards-kept-{}", std::process::id()));
        let _ = fs::remove_dir_all(&store);
        fs::create_dir_all(&store).unwrap();
        let write = |file: &str, name: &str, age: u64| {
            let path = store.join(file);
            fs::write(&path, format!("---\nname: {name}\n---\n")).unwrap();
            let at = SystemTime::now() - Duration::from_secs(age);
            fs::File::options().write(true).open(path).unwrap().set_modified(at).unwrap();
        };
        let (mut kept, asked) = (Kept::new(), RefCell::new(Vec::new()));
        let mut round = || {
            let cards = read_cards_past(&store, &mut kept, |path| {
                asked.borrow_mut().push(path.file_name().unwrap().to_string_lossy().into_owned());
                read_utf8(path)
            });
            (cards.into_iter().map(|c| c.name).collect::<Vec<_>>().join(" "), asked.take().join(" "))
        };
        let said = |names: &str, read: &str| (names.to_string(), read.to_string());
        write("a.md", "one", 90);
        write("b.md", "two", 90);
        assert_eq!(round(), said("one two", "a.md b.md"));
        assert_eq!(round(), said("one two", ""));
        // Same length, another date.
        write("a.md", "ten", 60);
        assert_eq!(round(), said("ten two", "a.md"));
        // Written just now: it may be written again under the same date.
        write("b.md", "six", 0);
        assert_eq!(round(), said("ten six", "b.md"));
        assert_eq!(round(), said("ten six", "b.md"));
        // Gone, and back with the date and the size it had.
        fs::remove_file(store.join("a.md")).unwrap();
        write("b.md", "six", 30);
        assert_eq!(round(), said("six", "b.md"));
        write("a.md", "new", 60);
        assert_eq!(round(), said("new six", "a.md"));
        fs::remove_dir_all(&store).unwrap();
    }

    /// The way the health list takes: the card shown follows its file.
    #[test]
    fn the_stores_show_what_the_files_say_now() {
        let root = std::env::temp_dir().join(format!("memory-stores-now-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let store = root.join("-a-project/memory");
        fs::create_dir_all(&store).unwrap();
        let shown = || discover_stores(&[], &root, &Vec::new()).remove(0).cards.remove(0).description;
        for (words, age) in [("before", 90), ("after!", 60)] {
            fs::write(store.join("x.md"), format!("---\ndescription: {words}\n---\n")).unwrap();
            let at = SystemTime::now() - Duration::from_secs(age);
            fs::File::options().write(true).open(store.join("x.md")).unwrap().set_modified(at).unwrap();
            assert_eq!((shown(), shown()), (words.to_string(), words.to_string()));
        }
        fs::remove_dir_all(&root).unwrap();
    }
}
