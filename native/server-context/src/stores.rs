//! `server/memory/{stores,roles,recall,retire,index-budget}.ts`, the parts of
//! `server/agents/{registry,config-files}.ts` they need, and
//! `server/routes/memory-stores.ts`.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde_json::{json, Map, Value};

use crate::{expand, fail, js, ok, Host, Paths, Reply, Request, State};

const INDEX_FILE: &str = "MEMORY.md";
const ARCHIVE_FILE: &str = "ARCHIVE.md";
const INDEX_MAX_LINES: usize = 200;
const INDEX_MAX_CHARS: usize = 25_000;
const INDEX_WARN_RATIO: f64 = 0.6;
const RECALL_MAX_CHARS: usize = 4000;

pub fn read_text(path: &Path) -> String {
    std::fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

pub struct Card {
    pub file: String,
    pub name: String,
    description: String,
    kind: String,
}

pub struct Index {
    pub path: PathBuf,
    lines: usize,
    chars: usize,
}

pub struct Store {
    pub id: String,
    /// The agent whose own folder this is; `None` for a project store.
    owner: Option<String>,
    pub path: PathBuf,
    pub index: Option<Index>,
    pub cards: Vec<Card>,
    received_by: Vec<String>,
    readable_by: Vec<String>,
}

/// Time, size, then name, description and type.
type Parsed = (SystemTime, u64, [String; 3]);

/// Parsed cards, kept while the file's time and size stay the same.
#[derive(Default)]
pub struct CardCache(Mutex<HashMap<PathBuf, Parsed>>);

/// The block between the leading `---` lines.
fn front_matter(text: &str) -> Option<&str> {
    let rest = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n"))?;
    let mut at = 0;
    while let Some(found) = rest[at..].find("\n---") {
        let end = at + found;
        let after = &rest[end + 4..];
        if after.is_empty() || after.starts_with('\n') || after.starts_with("\r\n") {
            let block = &rest[..end];
            return Some(block.strip_suffix('\r').unwrap_or(block));
        }
        at = end + 1;
    }
    None
}

/// `key: value` lines, the last of a key winning, one pair of quotes removed.
fn field(block: &str, wanted: &str) -> Option<String> {
    let mut found = None;
    for line in block.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some((key, value)) = line.split_once(':') else { continue };
        if js::trim(key) != wanted || key.starts_with(char::is_whitespace) {
            continue;
        }
        let value = js::trim(value);
        let quoted =
            value.len() >= 2 && (value.starts_with('"') && value.ends_with('"') || value.starts_with('\'') && value.ends_with('\''));
        found = Some(if quoted {
            value[1..value.len() - 1].to_string()
        } else {
            value.to_string()
        });
    }
    found
}

/// `/^\s*type:\s*(\S+)/m` on the block.
fn card_type(block: &str) -> String {
    let mut lines = block.split('\n');
    while let Some(line) = lines.next() {
        let Some(rest) = line.trim_start().strip_prefix("type:") else {
            continue;
        };
        // `\s*` may run over the line break.
        let value = std::iter::once(rest).chain(lines.clone()).find_map(|l| l.split_whitespace().next());
        return value.unwrap_or_default().to_string();
    }
    String::new()
}

impl CardCache {
    /// Every `.md` of the folder but the index and the archive.
    fn cards(&self, folder: &Path) -> Vec<Card> {
        let Ok(entries) = std::fs::read_dir(folder) else {
            return Vec::new();
        };
        let mut files: Vec<String> = entries
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.ends_with(".md") && n != INDEX_FILE && n != ARCHIVE_FILE)
            .collect();
        files.sort_by(|a, b| js::cmp(a, b));
        files.into_iter().map(|file| self.card(folder, file)).collect()
    }

    fn card(&self, folder: &Path, file: String) -> Card {
        let path = folder.join(&file);
        let stat = std::fs::metadata(&path).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let cached = stat.and_then(|(time, size)| cache.get(&path).filter(|c| c.0 == time && c.1 == size).map(|c| c.2.clone()));
        let [name, description, kind] = cached.unwrap_or_else(|| {
            let text = read_text(&path);
            let block = front_matter(&text).unwrap_or("");
            let parsed = [
                field(block, "name")
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| file.strip_suffix(".md").unwrap_or(&file).to_string()),
                field(block, "description").unwrap_or_default(),
                card_type(block),
            ];
            if let Some((time, size)) = stat {
                cache.insert(path.clone(), (time, size, parsed.clone()));
            }
            parsed
        });
        Card {
            file,
            name,
            description,
            kind,
        }
    }
}

fn read_index(folder: &Path) -> Option<Index> {
    let path = folder.join(INDEX_FILE);
    if !path.exists() {
        return None;
    }
    let text = read_text(&path);
    let lines = if text.is_empty() { 0 } else { text.split('\n').count() };
    Some(Index {
        path,
        lines,
        chars: js::len(&text),
    })
}

/// `engine.json`'s `agents`, in declaration order.
fn engine_agents(engine_home: &Path) -> Map<String, Value> {
    read_json(&engine_home.join("engine.json"))
        .and_then(|e| e["agents"].as_object().cloned())
        .unwrap_or_default()
}

/// The keys of an object as JavaScript lists them: array indexes first, in
/// number order, then the rest as written.
fn js_entries(object: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut entries: Vec<_> = object.iter().collect();
    entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
    entries
}

/// Every store of this machine: each agent's own folder, then each project
/// memory, then the grants of `engine.json` on top.
pub fn discover(paths: &Paths, cache: &CardCache) -> Vec<Store> {
    let agents = engine_agents(&paths.engine_home);
    let mut stores: Vec<Store> = Vec::new();
    let store = |id: String, owner: Option<String>, path: PathBuf| Store {
        index: read_index(&path),
        cards: cache.cards(&path),
        received_by: owner.iter().cloned().collect(),
        readable_by: Vec::new(),
        id,
        owner,
        path,
    };
    for (id, def) in js_entries(&agents) {
        let Some(workspace) = def["workspace"].as_str() else { continue };
        let folder = expand(&paths.home, workspace).join("memory");
        stores.push(store(format!("agent:{id}"), Some(id.clone()), folder));
    }
    let projects = paths.claude_home.join("projects");
    for entry in std::fs::read_dir(&projects).into_iter().flatten().filter_map(Result::ok) {
        let folder = entry.path().join("memory");
        if !folder.is_dir() {
            continue;
        }
        let id = format!("project:{}", entry.file_name().to_string_lossy());
        stores.push(store(id, None, folder));
    }
    for (agent, def) in js_entries(&agents) {
        for grant in def["memory"].as_array().into_iter().flatten() {
            let (Some(id), Some(scope @ ("shared" | "readonly"))) = (grant["storeId"].as_str(), grant["scope"].as_str()) else {
                continue;
            };
            let Some(found) = stores.iter_mut().find(|s| s.id == id) else {
                continue;
            };
            let list = if scope == "shared" {
                &mut found.received_by
            } else {
                &mut found.readable_by
            };
            if !list.contains(agent) {
                list.push(agent.clone());
            }
        }
    }
    stores
}

/// `memory-stores.json`: role overrides and the outside systems.
struct Roles {
    roles: HashMap<String, String>,
    outside: Vec<Value>,
}

fn is_role(value: &Value) -> Option<&str> {
    value.as_str().filter(|r| matches!(*r, "source" | "reader" | "index" | "retired"))
}

fn roles(engine_home: &Path) -> Roles {
    let raw = read_json(&engine_home.join("memory-stores.json")).unwrap_or(Value::Null);
    let overrides = raw["roles"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, r)| Some((id.clone(), is_role(r)?.to_string())))
        .collect();
    let outside = raw["outside"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| {
            let id = o["id"].as_str()?;
            let role = is_role(&o["role"])?;
            let label = o["label"].as_str().filter(|l| !l.is_empty()).unwrap_or(id);
            let mut system = json!({ "id": id, "label": label, "role": role, "injects": o["injects"] == json!(true) });
            for key in ["storeId", "dataDir", "settingsFile", "hookMarker"] {
                if let Some(text) = o[key].as_str() {
                    system[key] = json!(text);
                }
            }
            Some(system)
        })
        .collect();
    Roles { roles: overrides, outside }
}

fn role_of<'a>(store: &Store, config: &'a Roles) -> &'a str {
    config.roles.get(&store.id).map_or("source", String::as_str)
}

fn label(store: &Store) -> String {
    if let Some(owner) = &store.owner {
        return owner.clone();
    }
    let name = store.id.strip_prefix("project:").unwrap_or(&store.id);
    let parts: Vec<&str> = name.split('-').filter(|p| !p.is_empty()).collect();
    let tail = parts[parts.len().saturating_sub(2)..].join("-");
    if tail.is_empty() {
        store.id.clone()
    } else {
        tail
    }
}

/// What counts as broken in a store. The texts are the ones Bun shows.
fn problems(store: &Store) -> Vec<Value> {
    let mut out = Vec::new();
    let name = label(store);
    let cards = store.cards.len();
    let mut push = |kind: &str, text: String| out.push(json!({ "storeId": store.id, "kind": kind, "text": text }));
    if cards > 0 && store.received_by.is_empty() {
        push("unreceived", format!("\"{name}\" ha {cards} schede ma nessun agente la riceve"));
        // allow-italian: Bun's text
    }
    if cards > 0 && store.index.is_none() {
        push("index-missing", format!("\"{name}\" ha schede ma non ha un indice (MEMORY.md)"));
        // allow-italian: Bun's text
    }
    let Some(index) = &store.index else { return out };
    if index.lines > INDEX_MAX_LINES || index.chars > INDEX_MAX_CHARS {
        push(
            "index-over-limit",
            format!("l'indice di \"{name}\" supera il limite ({INDEX_MAX_LINES} righe / {INDEX_MAX_CHARS} caratteri)"),
        ); // allow-italian: Bun's text
    } else if index.chars as f64 > INDEX_MAX_CHARS as f64 * INDEX_WARN_RATIO
        || index.lines as f64 > INDEX_MAX_LINES as f64 * INDEX_WARN_RATIO
    {
        let share = (index.chars as f64 / INDEX_MAX_CHARS as f64).max(index.lines as f64 / INDEX_MAX_LINES as f64);
        let percent = js::round(share * 100.0) as i64;
        out.push(json!({
            "storeId": store.id,
            "kind": "index-near-limit",
            "percent": percent,
            "text": format!("l'indice della memoria di \"{name}\" è al {percent}% del limite"), // allow-italian: Bun's text
        }));
    }
    out
}

fn view(store: &Store, config: &Roles) -> Value {
    json!({
        "id": store.id,
        "kind": if store.owner.is_some() { "agent" } else { "project" },
        "ownerAgentId": store.owner,
        "path": store.path.to_string_lossy(),
        "index": store.index.as_ref().map(|i| json!({
            "path": i.path.to_string_lossy(),
            "lines": i.lines,
            "chars": i.chars,
            "overLimit": i.lines > INDEX_MAX_LINES || i.chars > INDEX_MAX_CHARS,
        })),
        "cards": store.cards.iter().map(|c| json!({ "file": c.file, "name": c.name, "description": c.description, "type": c.kind })).collect::<Vec<_>>(),
        "receivedBy": store.received_by,
        "readableBy": store.readable_by,
        "role": role_of(store, config),
    })
}

/// About 80 UTF-16 units each side of the match.
fn snippet(text: &str, query: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let lower = text.to_lowercase();
    let Some(byte) = lower.find(query) else {
        return js::trim(js::head(text, 160)).to_string();
    };
    let at = js::len(&lower[..byte]);
    let start = at.saturating_sub(80).min(units.len());
    let end = units.len().min(at + js::len(query) + 80).max(start);
    let cut = String::from_utf16_lossy(&units[start..end]);
    // A pair cut in half at an edge is dropped.
    let cut = cut.trim_matches('\u{fffd}');
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        js::trim(cut),
        if end < units.len() { "…" } else { "" }
    )
}

struct Hit {
    body: Value,
    cost: usize,
}

/// Every card whose name, description or body contains the query.
fn search<'a>(stores: impl Iterator<Item = &'a Store>, query: &str) -> Vec<Hit> {
    let query = js::trim(query).to_lowercase();
    let mut out = Vec::new();
    if query.is_empty() {
        return out;
    }
    for store in stores {
        for card in &store.cards {
            let text = read_text(&store.path.join(&card.file));
            if !format!("{}\n{}\n{text}", card.name, card.description)
                .to_lowercase()
                .contains(&query)
            {
                continue;
            }
            let around = if text.is_empty() {
                snippet(&format!("{}\n{}", card.name, card.description), &query)
            } else {
                snippet(&text, &query)
            };
            out.push(Hit {
                cost: js::len(&card.name) + js::len(&around),
                body: json!({ "storeId": store.id, "file": card.file, "name": card.name, "description": card.description, "type": card.kind, "snippet": around }),
            });
        }
    }
    out
}

/// The `source` stores only, capped in characters.
fn recall(stores: &[Store], config: &Roles, query: &str) -> Vec<Value> {
    let mut used = 0;
    search(stores.iter().filter(|s| role_of(s, config) == "source"), query)
        .into_iter()
        .take_while(|hit| {
            used += hit.cost;
            used <= RECALL_MAX_CHARS
        })
        .map(|hit| hit.body)
        .collect()
}

/// Copy into `backups/`, then an atomic write; the backup's path.
fn safe_write(file: &Path, data: &str, home: &Path) -> std::io::Result<Option<String>> {
    let dir = home.join("backups");
    std::fs::create_dir_all(&dir)?;
    let mut backup = None;
    if file.exists() {
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        let copy = dir.join(format!("{name}.{}", js::iso(js::now_ms()).replace([':', '.'], "-")));
        std::fs::copy(file, &copy)?;
        backup = Some(copy.to_string_lossy().into_owned());
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(format!(".tmp-{}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, file)?;
    Ok(backup)
}

/// A card is one `.md` under its store's folder.
fn card_path(folder: &Path, file: &str) -> Result<PathBuf, String> {
    if !file.ends_with(".md") {
        return Err("card file must end in .md".into());
    }
    // `path.resolve` then `relative`: `..` collapses, and what leaves the folder is refused.
    let mut inside = PathBuf::new();
    let mut escaped = false;
    for part in Path::new(file).components() {
        match part {
            Component::Normal(name) => inside.push(name),
            Component::CurDir => {}
            Component::ParentDir => escaped |= !inside.pop(),
            Component::RootDir | Component::Prefix(_) => escaped = true,
        }
    }
    // An absolute name that points back inside is as good as a relative one.
    if escaped && Path::new(file).is_absolute() {
        if let Ok(rest) = Path::new(file).strip_prefix(folder) {
            if rest.components().all(|c| matches!(c, Component::Normal(_))) {
                (inside, escaped) = (rest.to_path_buf(), false);
            }
        }
    }
    if escaped || inside.as_os_str().is_empty() || file.contains('\0') {
        return Err("invalid card file".into());
    }
    Ok(folder.join(inside))
}

/// The card's text goes to the end of `ARCHIVE.md`, the file goes away.
fn archive_card(folder: &Path, file: &str) -> Result<(String, Option<String>), String> {
    let path = card_path(folder, file)?;
    // A card that is not there would still create and rewrite ARCHIVE.md.
    if !path.exists() {
        return Err("unknown card".into());
    }
    let content = read_text(&path);
    let archive = folder.join(ARCHIVE_FILE);
    let existing = read_text(&archive);
    let gap = if existing.is_empty() { "" } else { "\n\n" };
    let next = format!("{}\n", js::trim(&format!("{existing}{gap}{content}")));
    safe_write(&archive, &next, folder).map_err(|e| e.to_string())?;
    let mut backup = None;
    if path.exists() {
        backup = safe_write(&path, &content, folder).map_err(|e| e.to_string())?;
    }
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    Ok((archive.to_string_lossy().into_owned(), backup))
}

/// Moves the data folder into a dated archive and takes the system's hooks out of
/// the settings file, after a copy. Nothing is deleted.
fn retire(data_dir: Option<PathBuf>, archive_root: &Path, settings_file: Option<PathBuf>, marker: &str) -> Result<Value, String> {
    let stamp = js::iso(js::now_ms())[..10].to_string();
    let io = |e: std::io::Error| e.to_string();
    let mut archived = None;
    if let Some(data) = data_dir.filter(|d| d.exists()) {
        std::fs::create_dir_all(archive_root).map_err(io)?;
        let to = archive_root.join(format!("{stamp}-{}", data.file_name().unwrap_or_default().to_string_lossy()));
        if to.exists() {
            return Err(format!("archive target already exists: {}", to.display()));
        }
        std::fs::rename(&data, &to).map_err(io)?;
        archived = Some(to.to_string_lossy().into_owned());
    }

    let mut backup = None;
    let mut removed = 0;
    if let Some(file) = settings_file.filter(|f| f.exists()) {
        let mut settings: Value = serde_json::from_slice(&std::fs::read(&file).map_err(io)?).map_err(|e| e.to_string())?;
        if let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) {
            let events: Vec<String> = hooks.keys().cloned().collect();
            for event in events {
                let Some(groups) = hooks[&event].as_array() else { continue };
                let mut kept = Vec::new();
                for group in groups {
                    let inner = group["hooks"].as_array();
                    let others: Vec<Value> = inner
                        .into_iter()
                        .flatten()
                        .filter(|h| {
                            let mine = h["command"].as_str().is_some_and(|c| c.contains(marker));
                            removed += i64::from(mine);
                            !mine
                        })
                        .cloned()
                        .collect();
                    if inner.is_none() {
                        kept.push(group.clone());
                    } else if !others.is_empty() {
                        let mut next = group.clone();
                        next["hooks"] = Value::Array(others);
                        kept.push(next);
                    }
                }
                if kept.is_empty() {
                    hooks.shift_remove(&event);
                } else {
                    hooks.insert(event, Value::Array(kept));
                }
            }
            if removed > 0 {
                let mut copy = file.as_os_str().to_owned();
                copy.push(format!(".bak-{stamp}"));
                std::fs::copy(&file, &copy).map_err(io)?;
                backup = Some(PathBuf::from(copy).to_string_lossy().into_owned());
                let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
                std::fs::write(&file, format!("{text}\n")).map_err(io)?;
            }
        }
    }
    Ok(json!({ "ok": true, "archivedTo": archived, "settingsBackup": backup, "hooksRemoved": removed }))
}

fn extra_docs(paths: &Paths) -> Vec<PathBuf> {
    paths
        .docs_extra
        .split(':')
        .map(js::trim)
        .filter(|p| !p.is_empty())
        .map(|p| expand(&paths.home, p))
        .collect()
}

pub fn handle<H: Host>(state: &State, host: &H, req: &Request) -> Option<Reply> {
    let paths = host.paths();
    let load = || discover(paths, &state.cards);
    let query = || req.param("q").unwrap_or_default();
    let docs = || state.docs.lock().unwrap_or_else(|e| e.into_inner());
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/api/memory-stores") => {
            let stores = load();
            let config = roles(&paths.engine_home);
            let views: Vec<Value> = stores.iter().map(|s| view(s, &config)).collect();
            let found: Vec<Value> = stores.iter().flat_map(problems).collect();
            Some(ok(json!({ "stores": views, "problems": found, "outside": config.outside })))
        }
        ("POST", "/api/memory-stores/retire") => {
            let Some(body) = req.json() else {
                return Some(fail(400, "invalid JSON body"));
            };
            // `body.system` of `null` throws in Bun, after the config is read.
            if body.is_null() {
                return Some(fail(500, "Internal Server Error"));
            }
            let config = roles(&paths.engine_home);
            let found = config
                .outside
                .iter()
                .find(|o| o["id"].as_str() == body["system"].as_str() && body["system"].is_string());
            let Some(system) = found else {
                return Some(fail(404, "unknown system"));
            };
            if system["role"] != "retired" {
                return Some(fail(409, "system is not marked retired in memory-stores.json"));
            }
            let folder = |key: &str| system[key].as_str().filter(|p| !p.is_empty()).map(|p| expand(&paths.home, p));
            let marker = system["hookMarker"].as_str().or_else(|| system["id"].as_str()).unwrap_or_default();
            let _lock = state.settings_writes.lock().unwrap_or_else(|e| e.into_inner());
            Some(
                match retire(
                    folder("dataDir"),
                    &paths.engine_home.join("memory-archive"),
                    folder("settingsFile"),
                    marker,
                ) {
                    Ok(body) => ok(body),
                    Err(error) => fail(400, error),
                },
            )
        }
        ("GET", "/api/memory-stores/recall") => Some(ok(json!({ "results": recall(&load(), &roles(&paths.engine_home), &query()) }))),
        ("GET", "/api/memory-stores/search") => {
            let results: Vec<Value> = search(load().iter(), &query()).into_iter().map(|h| h.body).collect();
            Some(ok(json!({ "results": results })))
        }
        ("GET", "/api/memory-stores/docs-search") => {
            let mut index = docs();
            let stats = index.refresh(&load(), &extra_docs(paths));
            // `Number(limit) || 10`, then `slice(0, max(1, limit))`.
            let limit = req
                .param("limit")
                .and_then(|l| js::trim(&l).parse::<f64>().ok())
                .filter(|n| *n != 0.0 && !n.is_nan())
                .unwrap_or(10.0);
            Some(ok(
                json!({ "results": index.search(&query(), limit.max(1.0) as usize), "stats": stats.json() }),
            ))
        }
        ("GET", "/api/memory-stores/docs-stats") => Some(ok(docs().refresh(&load(), &extra_docs(paths)).json())),
        ("POST", "/api/memory-stores/docs-reindex") => {
            let mut index = docs();
            index.reset();
            let mut body = json!({ "ok": true });
            if let (Some(out), Value::Object(stats)) = (body.as_object_mut(), index.refresh(&load(), &extra_docs(paths)).json()) {
                out.extend(stats);
            }
            Some(ok(body))
        }
        ("GET", "/api/memory-stores/turn") => {
            let agent = req.param("agent").unwrap_or_default();
            if agent.is_empty() {
                return Some(fail(400, "agent required"));
            }
            let blocks: Vec<Value> = load()
                .iter()
                .filter(|s| s.received_by.contains(&agent))
                .filter_map(|s| {
                    let index = s.index.as_ref()?;
                    let content = read_text(&index.path);
                    (!js::trim(&content).is_empty())
                        .then(|| json!({ "store": s.id, "path": index.path.to_string_lossy(), "content": content }))
                })
                .collect();
            Some(ok(Value::Array(blocks)))
        }
        _ => card_route(state, host, req),
    }
}

/// `/api/memory-stores/:id/cards/:file` and `.../archive`.
fn card_route<H: Host>(state: &State, host: &H, req: &Request) -> Option<Reply> {
    let rest = req.path.strip_prefix("/api/memory-stores/")?;
    let parts: Vec<&str> = rest.split('/').collect();
    let (store_id, file, archive) = match parts[..] {
        [store, "cards", file] => (store, file, false),
        [store, "cards", file, "archive"] => (store, file, true),
        _ => return None,
    };
    let method = req.method.as_str();
    if store_id.is_empty() || file.is_empty() || !(method == "POST" || (method == "GET" && !archive)) {
        return None;
    }
    let store_id = js::decode(store_id)?;
    let stores = discover(host.paths(), &state.cards);
    let Some(store) = stores.iter().find(|s| s.id == store_id) else {
        return Some(fail(404, "unknown store"));
    };
    let file = js::decode(file)?;
    if method == "GET" {
        // A name the guard refuses is an uncaught throw in Bun.
        return Some(match card_path(&store.path, &file) {
            Ok(path) => ok(json!({ "content": read_text(&path) })),
            Err(error) => fail(500, error),
        });
    }
    if archive {
        return Some(match archive_card(&store.path, &file) {
            Ok((path, backup)) => ok(json!({ "ok": true, "archivePath": path, "backup": backup })),
            Err(error) => fail(400, error),
        });
    }
    let Some(body) = req.json() else {
        return Some(fail(400, "invalid JSON body"));
    };
    if body.is_null() {
        return Some(fail(500, "Internal Server Error"));
    }
    let Some(content) = body["content"].as_str() else {
        return Some(fail(400, "content required"));
    };
    let written = card_path(&store.path, &file).and_then(|path| {
        std::fs::create_dir_all(&store.path)
            .and_then(|()| safe_write(&path, content, &store.path))
            .map_err(|e| e.to_string())
    });
    Some(match written {
        Ok(backup) => ok(json!({ "ok": true, "backup": backup })),
        Err(error) => fail(400, error),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn card_stays_in_its_folder() {
        let folder = Path::new("/s/memory");
        assert!(card_path(folder, "a.md").is_ok());
        assert!(card_path(folder, "sub/../a.md").is_ok());
        for bad in ["a.txt", "../a.md", "/etc/a.md", "x/../../a.md"] {
            assert!(card_path(folder, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn front_matter_and_type() {
        let text = "---\nname: \"heron\"\ndescription: a bird\nmeta:\n  type: user\n---\n\nbody\n";
        let block = front_matter(text).unwrap_or("");
        assert_eq!(field(block, "name").as_deref(), Some("heron"));
        assert_eq!(field(block, "type"), None);
        assert_eq!(card_type(block), "user");
    }
}
