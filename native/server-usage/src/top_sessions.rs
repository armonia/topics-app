//! `server/usage/top-sessions.ts` and the disk half of `top-sessions-send.ts`:
//! the heaviest Claude sessions of the last 24 hours, read from the transcripts
//! (`<config dir>/projects/<folder>/<id>.jsonl`, subagents counted for the
//! parent). Transcript text is never kept, only numbers.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};
use topics_server_core::js::iso_time;

use crate::js;

const HOUR_MS: i64 = 3_600_000;
const WINDOW_24H_MS: i64 = 24 * HOUR_MS;
const WINDOW_WEEK_MS: i64 = 7 * 24 * HOUR_MS;
const PROJECT_DOMINANCE: f64 = 0.5;
const LONG_OPEN_MS: f64 = (24 * HOUR_MS) as f64;
const TOP_COUNT: usize = 5;
const BUCKET_MS: i64 = 5 * 60_000;
/// A transcript written more recently than this belongs to a live session.
pub const LIVE_SESSION_MS: i64 = 5 * 60_000;

/// A map that lists in insertion order, as a JavaScript `Map`.
#[derive(Clone)]
struct Ordered<V> {
    at: HashMap<String, usize>,
    items: Vec<(String, V)>,
}

impl<V> Default for Ordered<V> {
    fn default() -> Self {
        Self { at: HashMap::new(), items: Vec::new() }
    }
}

impl<V> Ordered<V> {
    fn entry(&mut self, key: &str, make: impl FnOnce() -> V) -> &mut V {
        let at = match self.at.get(key) {
            Some(&at) => at,
            None => {
                self.items.push((key.to_string(), make()));
                self.at.insert(key.to_string(), self.items.len() - 1);
                self.items.len() - 1
            }
        };
        &mut self.items[at].1
    }
}

#[derive(Clone, Default)]
struct Bucket {
    weighted: f64,
    context_sum: f64,
    turns: f64,
    by_model: Ordered<f64>,
}

#[derive(Clone)]
struct Sums {
    cwd: Option<String>,
    title: Option<String>,
    first_prompt: Option<String>,
    entrypoint: Option<String>,
    first_at: f64,
    last_at: f64,
    /// Keyed by the bucket index.
    buckets: Ordered<Bucket>,
}

impl Default for Sums {
    fn default() -> Self {
        Self { cwd: None, title: None, first_prompt: None, entrypoint: None, first_at: f64::INFINITY, last_at: 0.0, buckets: Ordered::default() }
    }
}

fn model_factor(model: &str) -> f64 {
    let m = model.to_lowercase();
    if m.contains("opus") || m.contains("fable") {
        5.0
    } else if m.contains("haiku") {
        0.25
    } else {
        1.0
    }
}

fn origin_of(entrypoint: Option<&str>) -> &'static str {
    let e = entrypoint.unwrap_or("").to_lowercase();
    if e.contains("desktop") {
        "desktop"
    } else if e == "cli" || e.is_empty() {
        "cli"
    } else {
        "topics"
    }
}

fn prompt_text(content: &Value) -> Option<String> {
    let raw = match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|c| c["text"].as_str().unwrap_or("")).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    };
    let collapsed = js::collapse_spaces(&raw);
    let t = js::trim(&collapsed);
    (!t.is_empty() && !t.starts_with('<')).then(|| js::utf16_prefix(t, 80).to_string())
}

/// JavaScript's `!value` for a string slot.
fn empty(slot: &Option<String>) -> bool {
    slot.as_deref().is_none_or(str::is_empty)
}

fn add_line(sums: &mut Sums, subagent: bool, line: &str, now: i64) {
    if line.is_empty() {
        return;
    }
    let Ok(r) = serde_json::from_str::<Value>(line) else { return };
    let at = r["timestamp"].as_str().and_then(js::date_parse);
    let kind = r["type"].as_str();
    if !subagent {
        if kind == Some("custom-title") {
            if let Some(title) = r["customTitle"].as_str().map(js::trim).filter(|t| !t.is_empty()) {
                sums.title = Some(title.to_string());
            }
        }
        if empty(&sums.cwd) {
            if let Some(cwd) = r["cwd"].as_str() {
                sums.cwd = Some(cwd.to_string());
            }
        }
        if empty(&sums.entrypoint) {
            if let Some(entry) = r["entrypoint"].as_str() {
                sums.entrypoint = Some(entry.to_string());
            }
        }
        if empty(&sums.first_prompt) && kind == Some("user") && r["isSidechain"] != Value::Bool(true) && r["message"].is_object() {
            sums.first_prompt = prompt_text(&r["message"]["content"]);
        }
        if let Some(at) = at {
            sums.first_at = sums.first_at.min(at as f64);
            sums.last_at = sums.last_at.max(at as f64);
        }
    }
    let usage = &r["message"]["usage"];
    let Some(at) = at else { return };
    if kind != Some("assistant") || !usage.is_object() || now - at > WINDOW_WEEK_MS {
        return;
    }
    let n = |name: &str| usage[name].as_f64().filter(|v| v.is_finite()).unwrap_or(0.0);
    let model = r["message"]["model"].as_str().unwrap_or("unknown");
    let weight = (n("input_tokens") + 5.0 * n("output_tokens") + 1.25 * n("cache_creation_input_tokens") + 0.1 * n("cache_read_input_tokens")) * model_factor(model);
    let bucket = sums.buckets.entry(&at.div_euclid(BUCKET_MS).to_string(), Bucket::default);
    bucket.weighted += weight;
    *bucket.by_model.entry(model, || 0.0) += weight;
    if !subagent {
        bucket.context_sum += n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
        bucket.turns += 1.0;
    }
}

fn merge(into: &mut Sums, from: &Sums) {
    into.cwd = into.cwd.take().or_else(|| from.cwd.clone());
    into.title = into.title.take().or_else(|| from.title.clone());
    into.first_prompt = into.first_prompt.take().or_else(|| from.first_prompt.clone());
    into.entrypoint = into.entrypoint.take().or_else(|| from.entrypoint.clone());
    into.first_at = into.first_at.min(from.first_at);
    into.last_at = into.last_at.max(from.last_at);
    for (idx, b) in &from.buckets.items {
        let t = into.buckets.entry(idx, Bucket::default);
        t.weighted += b.weighted;
        t.context_sum += b.context_sum;
        t.turns += b.turns;
        for (m, v) in &b.by_model.items {
            *t.by_model.entry(m, || 0.0) += v;
        }
    }
}

struct FileState {
    size: u64,
    mtime_ms: f64,
    /// Bytes consumed so far; always the end of a complete line.
    offset: u64,
    sums: Sums,
}

fn read_from(state: &mut FileState, subagent: bool, path: &Path, now: i64) -> std::io::Result<()> {
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::Start(state.offset))?;
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        // A line without its newline is still being written: the next scan reads it.
        if read == 0 || line.last() != Some(&b'\n') {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&line[..read - 1]);
        add_line(&mut state.sums, subagent, text.strip_suffix('\r').unwrap_or(&text), now);
        state.offset += read as u64;
    }
}

fn names(path: &Path) -> Vec<String> {
    fs::read_dir(path).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).collect()
}

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// What the scans remember: how far each file was read.
#[derive(Default)]
pub struct Scanner {
    files: HashMap<PathBuf, FileState>,
}

impl Scanner {
    fn scan(&mut self, root: &Path, now: i64) -> Ordered<Sums> {
        let mut seen = HashSet::new();
        let mut totals = Ordered::default();
        for folder in names(root) {
            let dir = root.join(folder);
            for entry in names(&dir) {
                if let Some(id) = entry.strip_suffix(".jsonl") {
                    self.visit(dir.join(&entry), id, false, now, &mut seen, &mut totals);
                } else {
                    let subagents = dir.join(&entry).join("subagents");
                    for f in names(&subagents).into_iter().filter(|f| f.ends_with(".jsonl")) {
                        self.visit(subagents.join(f), &entry, true, now, &mut seen, &mut totals);
                    }
                }
            }
        }
        self.files.retain(|path, _| !path.starts_with(root) || seen.contains(path));
        totals
    }

    fn visit(&mut self, path: PathBuf, id: &str, subagent: bool, now: i64, seen: &mut HashSet<PathBuf>, totals: &mut Ordered<Sums>) {
        let Ok(meta) = fs::metadata(&path) else { return };
        let (size, mtime) = (meta.len(), mtime_ms(&meta));
        if now as f64 - mtime > WINDOW_WEEK_MS as f64 {
            return;
        }
        seen.insert(path.clone());
        let fresh = || FileState { size: 0, mtime_ms: 0.0, offset: 0, sums: Sums::default() };
        let known = self.files.contains_key(&path);
        let state = self.files.entry(path.clone()).or_insert_with(fresh);
        let grew = known && size > state.size;
        let same = known && size == state.size && mtime == state.mtime_ms;
        if known && !grew && !same {
            *state = fresh();
        }
        if !same {
            state.size = size;
            state.mtime_ms = mtime;
            // Unreadable now: the next scan retries from the offset.
            let _ = read_from(state, subagent, &path, now);
        }
        merge(totals.entry(id, Sums::default), &state.sums);
    }

    /// The answer of `topSessions`: `{generatedAt, sessions}`.
    pub fn top(&mut self, root: &Path, now: i64) -> Vec<Value> {
        aggregate(&self.scan(root, now), now)
    }
}

/// The body around the sessions.
pub fn result(sessions: Vec<Value>, now: i64) -> Value {
    json!({ "generatedAt": iso_time(now), "sessions": sessions })
}

struct Windowed<'a> {
    id: &'a str,
    sums: &'a Sums,
    weighted24h: f64,
    weighted7d: f64,
    context_sum: f64,
    turns: f64,
    by_model: Ordered<f64>,
}

fn window<'a>(id: &'a str, sums: &'a Sums, now: i64) -> Windowed<'a> {
    let mut w = Windowed { id, sums, weighted24h: 0.0, weighted7d: 0.0, context_sum: 0.0, turns: 0.0, by_model: Ordered::default() };
    for (idx, b) in &sums.buckets.items {
        let at = idx.parse::<i64>().unwrap_or(0) * BUCKET_MS;
        if at > now || now - (at + BUCKET_MS) > WINDOW_WEEK_MS {
            continue;
        }
        w.weighted7d += b.weighted;
        if now - at <= WINDOW_24H_MS {
            w.weighted24h += b.weighted;
            w.context_sum += b.context_sum;
            w.turns += b.turns;
            for (m, v) in &b.by_model.items {
                *w.by_model.entry(m, || 0.0) += v;
            }
        }
    }
    w
}

fn aggregate(by_session: &Ordered<Sums>, now: i64) -> Vec<Value> {
    let mut all: Vec<Windowed> = by_session.items.iter().map(|(id, sums)| window(id, sums, now)).collect();
    let total24h: f64 = all.iter().fold(0.0, |s, a| s + a.weighted24h);
    let total7d: f64 = all.iter().fold(0.0, |s, a| s + a.weighted7d);
    let mut projects: HashMap<String, (f64, u32)> = HashMap::new();
    for a in all.iter().filter(|a| a.weighted24h > 0.0) {
        let p = projects.entry(a.sums.cwd.clone().unwrap_or_default()).or_default();
        p.0 += a.weighted24h;
        p.1 += 1;
    }
    all.retain(|a| a.weighted24h > 0.0);
    all.sort_by(|a, b| b.weighted24h.total_cmp(&a.weighted24h));
    all.truncate(TOP_COUNT);
    all.into_iter()
        .map(|a| {
            let (weighted, count) = projects.get(a.sums.cwd.as_deref().unwrap_or("")).copied().unwrap_or_default();
            let mut models: Vec<&(String, f64)> = a.by_model.items.iter().collect();
            models.sort_by(|x, y| y.1.total_cmp(&x.1));
            let model = models.first().map_or("unknown", |m| m.0.as_str());
            let open_ms = if a.sums.first_at.is_finite() { (now as f64 - a.sums.first_at).max(0.0) } else { 0.0 };
            let of_project = if weighted > 0.0 { a.weighted24h / weighted } else { 0.0 };
            let of_all = if total24h > 0.0 { a.weighted24h / total24h } else { 0.0 };
            json!({
                "id": a.id,
                "title": a.sums.title.as_ref().or(a.sums.first_prompt.as_ref()).map_or("", String::as_str),
                "origin": origin_of(a.sums.entrypoint.as_deref()),
                "cwd": a.sums.cwd,
                "model": model,
                "points24h": js::num(js::round(a.weighted24h)),
                "weekShare": js::num(if total7d > 0.0 { a.weighted7d / total7d } else { 0.0 }),
                "avgContext": js::num(if a.turns > 0.0 { js::round(a.context_sum / a.turns) } else { 0.0 }),
                "openMs": js::num(open_ms),
                "shareOfProject": js::num(of_project),
                "dominatesProject": count >= 2 && of_project >= PROJECT_DOMINANCE,
                "hog": open_ms > LONG_OPEN_MS && of_all >= PROJECT_DOMINANCE,
            })
        })
        .collect()
}

/// `claudeProjectsRoot`.
pub fn projects_root(home: &Path, config_dir: Option<&str>) -> PathBuf {
    config_dir.filter(|d| !d.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".claude")).join("projects")
}

/// When the transcript of this session was last written.
pub fn last_write_ms(root: &Path, session_id: &str) -> Option<f64> {
    names(root).into_iter().find_map(|folder| fs::metadata(root.join(folder).join(format!("{session_id}.jsonl"))).ok().map(|m| mtime_ms(&m)))
}

/// `^[0-9a-fA-F-]{8,64}$`: the only ids handed to the CLI.
pub fn is_session_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_weighed_with_its_subagents_and_read_from_where_it_was_left() {
        let root = std::env::temp_dir().join(format!("top-sessions-{}", std::process::id()));
        let folder = root.join("p");
        fs::create_dir_all(folder.join("abc/subagents")).unwrap();
        let now = topics_server_core::js::now_ms();
        let line = |tokens: u32| format!("{{\"type\":\"assistant\",\"timestamp\":\"{}\",\"cwd\":\"/x\",\"message\":{{\"model\":\"claude-sonnet\",\"usage\":{{\"input_tokens\":{tokens},\"output_tokens\":2}}}}}}\n", iso_time(now - 1000));
        fs::write(folder.join("abc.jsonl"), line(10)).unwrap();
        fs::write(folder.join("abc/subagents/a.jsonl"), line(100)).unwrap();
        let mut scanner = Scanner::default();
        let first = scanner.top(&root, now);
        assert_eq!(first[0]["points24h"], 130);
        assert_eq!(first[0]["avgContext"], 10);
        assert_eq!(first[0]["shareOfProject"], 1);
        let more = fs::read_to_string(folder.join("abc.jsonl")).unwrap() + &line(1);
        fs::write(folder.join("abc.jsonl"), more).unwrap();
        assert_eq!(scanner.top(&root, now)[0]["points24h"], 141);
        fs::remove_dir_all(root).unwrap();
    }
}
