//! Standing cleanup of the attachments folder: the planner
//! (`lib/media-cleanup.ts`) and its glue (`services/media-cleanup-service.ts`).
//! Off by default, and it only ever moves to the Trash.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use topics_server_core::js::{iso_time, stringify};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_files::paths;

use super::util::{js_round, ext_lower, join_text, mtime_ms, names};

pub const SIX_HOURS: Duration = Duration::from_secs(6 * 60 * 60);
/// The first round runs this long after start.
pub const FIRST_ROUND: Duration = Duration::from_secs(5 * 60);
const DAY_MS: f64 = 86_400_000.0;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupRule {
    pub enabled: bool,
    pub proof_days: f64,
    pub video_days: f64,
    pub dedupe: bool,
    pub junk_folders: bool,
}

pub const DEFAULT_CLEANUP_RULE: CleanupRule = CleanupRule { enabled: false, proof_days: 3.0, video_days: 1.0, dedupe: true, junk_folders: true };

#[derive(Debug, Clone, PartialEq)]
pub struct InventoryEntry {
    pub path: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Default)]
pub struct KeepContext {
    pub person_paths: HashSet<String>,
    pub live_paths: HashSet<String>,
    pub upload_dirs: Vec<String>,
    pub live_dirs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub path: String,
    pub size: u64,
    pub reason: &'static str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_dir: bool,
}

fn is_inside(p: &str, dir: &str) -> bool {
    p == dir || (p.starts_with(dir) && (dir.ends_with('/') || p[dir.len()..].starts_with('/')))
}

fn is_protected(path: &str, ctx: &KeepContext) -> bool {
    ctx.person_paths.contains(path)
        || ctx.live_paths.contains(path)
        || ctx.live_dirs.iter().any(|d| is_inside(path, d))
        || ctx.upload_dirs.iter().any(|d| is_inside(path, d))
}

fn folder_holds_protected(dir: &str, ctx: &KeepContext) -> bool {
    ctx.person_paths.iter().chain(&ctx.live_paths).any(|p| is_inside(p, dir))
        || ctx.live_dirs.iter().any(|d| is_inside(d, dir))
        || ctx.upload_dirs.iter().any(|d| is_inside(d, dir) || is_inside(dir, d))
}

/// Which entries leave, and why. `hash_of` is asked only for files that share a size.
pub fn plan_cleanup(entries: &[InventoryEntry], ctx: &KeepContext, rule: &CleanupRule, now: f64, hash_of: impl Fn(&str) -> Option<String>) -> Vec<Verdict> {
    if !rule.enabled {
        return Vec::new();
    }
    let mut out: Vec<Verdict> = Vec::new();
    let mut taken: HashSet<&str> = HashSet::new();
    fn take<'a>(e: &'a InventoryEntry, reason: &'static str, out: &mut Vec<Verdict>, taken: &mut HashSet<&'a str>) {
        taken.insert(&e.path);
        out.push(Verdict { path: e.path.clone(), size: e.size, reason, is_dir: e.is_dir });
    }
    if rule.junk_folders {
        for e in entries.iter().filter(|e| e.is_dir && !folder_holds_protected(&e.path, ctx)) {
            take(e, "junk-folder", &mut out, &mut taken);
        }
    }
    let evidence: Vec<&InventoryEntry> = entries
        .iter()
        .filter(|e| !e.is_dir && !taken.contains(e.path.as_str()) && !out.iter().any(|v| v.is_dir && is_inside(&e.path, &v.path)))
        .filter(|e| matches!(ext_lower(&e.path).as_str(), ".png" | ".jpg" | ".jpeg" | ".webp" | ".gif" | ".webm" | ".mp4" | ".mov"))
        .collect();
    let mut keepers: HashSet<&str> = HashSet::new();
    if rule.dedupe {
        for group in grouped(evidence.iter().filter(|e| e.size > 0), |e| Some(e.size)) {
            if group.len() < 2 {
                continue;
            }
            for copies in grouped(group.iter(), |e| hash_of(&e.path)) {
                if copies.len() < 2 {
                    continue;
                }
                // A protected copy if there is one, else the oldest.
                let keep = copies.iter().find(|c| is_protected(&c.path, ctx)).or_else(|| copies.iter().min_by(|a, b| a.mtime_ms.total_cmp(&b.mtime_ms)));
                let Some(&keep) = keep else { continue };
                keepers.insert(&keep.path);
                for &c in &copies {
                    if c.path != keep.path && !is_protected(&c.path, ctx) {
                        take(c, "duplicate", &mut out, &mut taken);
                    }
                }
            }
        }
    }
    for e in &evidence {
        if taken.contains(e.path.as_str()) || keepers.contains(e.path.as_str()) || is_protected(&e.path, ctx) {
            continue;
        }
        let age = now - e.mtime_ms;
        let video = matches!(ext_lower(&e.path).as_str(), ".webm" | ".mp4" | ".mov");
        if video && age > rule.video_days * DAY_MS {
            take(e, "test-video", &mut out, &mut taken);
        } else if age > rule.proof_days * DAY_MS {
            take(e, "old-proof", &mut out, &mut taken);
        }
    }
    out
}

/// Groups in first-seen order, as a JavaScript Map.
fn grouped<'a, 'e: 'a, K: std::hash::Hash + Eq>(items: impl Iterator<Item = &'a &'e InventoryEntry>, key: impl Fn(&InventoryEntry) -> Option<K>) -> Vec<Vec<&'e InventoryEntry>> {
    let mut at = HashMap::new();
    let mut groups: Vec<Vec<&InventoryEntry>> = Vec::new();
    for &e in items {
        let Some(k) = key(e) else { continue };
        let i = *at.entry(k).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[i].push(e);
    }
    groups
}

/// Lists the attachments folder; `.git` and `node_modules` are one entry each.
pub fn inventory_media(root: &Path) -> Vec<InventoryEntry> {
    fn walk(dir: &Path, out: &mut Vec<InventoryEntry>) {
        let Ok(entries) = names(dir) else { return };
        for name in entries {
            let full = join_text(dir, &name);
            let Ok(meta) = std::fs::symlink_metadata(&full) else { continue };
            let path = full.to_string_lossy().into_owned();
            if meta.is_dir() {
                if name == ".git" || name == "node_modules" {
                    out.push(InventoryEntry { path, size: folder_size(&full), mtime_ms: mtime_ms(&meta), is_dir: true });
                } else {
                    walk(&full, out);
                }
            } else if meta.is_file() {
                out.push(InventoryEntry { path, size: meta.len(), mtime_ms: mtime_ms(&meta), is_dir: false });
            }
        }
    }
    let mut out = Vec::new();
    walk(&paths::resolve(root), &mut out);
    out
}

fn folder_size(dir: &Path) -> u64 {
    let Ok(entries) = names(dir) else { return 0 };
    entries
        .iter()
        .map(|name| {
            let full = dir.join(name);
            match std::fs::symlink_metadata(&full) {
                Ok(m) if m.is_dir() => folder_size(&full),
                Ok(m) if m.is_file() => m.len(),
                _ => 0,
            }
        })
        .sum()
}

pub fn sha1_of_file(path: &str) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hash = Sha1::new();
    let mut block = vec![0u8; 1 << 20];
    loop {
        match file.read(&mut block) {
            Ok(0) => break,
            Ok(n) => hash.update(&block[..n]),
            Err(_) => return None,
        }
    }
    Some(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// What the cleanup remembers: which files left and when.
pub fn read_cleanup_log(file: &Path) -> Value {
    let raw = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    let field = |key: &str, empty: Value| raw.as_ref().and_then(|r| r.get(key)).filter(|v| !v.is_null()).cloned().unwrap_or(empty);
    json!({ "removed": field("removed", json!({})), "runs": field("runs", json!([])) })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub count: u64,
    pub freed_bytes: u64,
    pub failed: u64,
    pub at: String,
}

/// Moves every verdict through `trash` and records it. A failure keeps the file.
pub fn apply_cleanup(verdicts: &[Verdict], root: &Path, log_file: &Path, trash: impl Fn(&Path) -> bool, now: i64) -> std::io::Result<CleanupReport> {
    let base = paths::resolve(root).to_string_lossy().into_owned();
    let log = read_cleanup_log(log_file);
    let mut removed: Map<String, Value> = log["removed"].as_object().cloned().unwrap_or_default();
    let mut runs: Vec<Value> = log["runs"].as_array().cloned().unwrap_or_default();
    let mut report = CleanupReport { count: 0, freed_bytes: 0, failed: 0, at: iso_time(now) };
    for v in verdicts {
        let path = paths::resolve(&v.path);
        let text = path.to_string_lossy().into_owned();
        if !is_inside(&text, &base) || text == base || !path.exists() || !trash(&path) {
            report.failed += 1;
            continue;
        }
        removed.insert(text, Value::from(report.at.clone()));
        report.count += 1;
        report.freed_bytes += v.size;
    }
    runs.push(json!({ "at": report.at, "count": report.count, "freedBytes": report.freed_bytes }));
    let cut = runs.len().saturating_sub(100);
    runs.drain(..cut);
    if let Some(dir) = log_file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(log_file, stringify(&json!({ "removed": removed, "runs": runs })))?;
    Ok(report)
}

#[derive(Debug, Clone)]
pub struct MediaCleanupPaths {
    pub media_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub data_dir: PathBuf,
}

fn rule_file(p: &MediaCleanupPaths) -> PathBuf {
    p.data_dir.join("media-cleanup-rule.json")
}

pub fn cleanup_log_file(data_dir: &Path) -> PathBuf {
    data_dir.join("media-cleanup-log.json")
}

/// Anything unusable falls back to the default of that field.
pub fn normalize_rule(raw: &Value) -> CleanupRule {
    let days = |key: &str, default: f64| raw.get(key).and_then(Value::as_f64).filter(|v| (1.0..=3650.0).contains(v)).map_or(default, f64::floor);
    CleanupRule {
        enabled: raw.get("enabled") == Some(&Value::Bool(true)),
        proof_days: days("proofDays", DEFAULT_CLEANUP_RULE.proof_days),
        video_days: days("videoDays", DEFAULT_CLEANUP_RULE.video_days),
        dedupe: raw.get("dedupe") != Some(&Value::Bool(false)),
        junk_folders: raw.get("junkFolders") != Some(&Value::Bool(false)),
    }
}

pub fn read_cleanup_rule(p: &MediaCleanupPaths) -> CleanupRule {
    std::fs::read(rule_file(p)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).map_or(DEFAULT_CLEANUP_RULE, |v| normalize_rule(&v))
}

pub fn write_cleanup_rule(p: &MediaCleanupPaths, rule: &CleanupRule) -> std::io::Result<()> {
    std::fs::create_dir_all(&p.data_dir)?;
    let value = serde_json::to_value(rule).unwrap_or_default();
    std::fs::write(rule_file(p), stringify(&value))
}

fn resolved(path: &str) -> String {
    paths::resolve(path).to_string_lossy().into_owned()
}

/// Every absolute path a JSON array column or a `MEDIA:` line names.
fn paths_in(text: Option<&str>, into: &mut HashSet<String>) {
    static MEDIA: OnceLock<Regex> = OnceLock::new();
    let Some(text) = text.filter(|t| !t.is_empty()) else { return };
    if text.starts_with('[') {
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) {
            into.extend(items.iter().filter_map(Value::as_str).map(resolved));
        }
    }
    let media = MEDIA.get_or_init(|| Regex::new(r#"MEDIA:[\s\u{feff}]*(/[^\s\u{feff}"'`)\]]+)"#).expect("static pattern"));
    into.extend(media.captures_iter(text).map(|m| resolved(&m[1])));
}

/// What always stays. A failed query stops the round: an empty keep-set would
/// make people's files look useless.
pub fn collect_keep_context(db: &Connection, p: &MediaCleanupPaths) -> rusqlite::Result<KeepContext> {
    let mut ctx = KeepContext { upload_dirs: vec![resolved(&p.uploads_dir.to_string_lossy())], ..Default::default() };
    let each = |sql: &str, visit: &mut dyn FnMut(Option<String>, Option<String>)| -> rusqlite::Result<()> {
        let mut statement = db.prepare(sql)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let text = |i: usize| row.get::<_, Option<String>>(i).unwrap_or(None);
            visit(text(0), text(1));
        }
        Ok(())
    };
    let pair = |into: &mut HashSet<String>, a: Option<String>, b: Option<String>| {
        paths_in(b.as_deref(), into);
        paths_in(a.as_deref(), into);
    };
    each("SELECT content, media FROM messages WHERE role = 'user'", &mut |c, m| pair(&mut ctx.person_paths, c, m))?;
    each("SELECT m.content, m.media FROM messages m JOIN topic_pinned_messages p ON p.message_id = m.id", &mut |c, m| pair(&mut ctx.live_paths, c, m))?;
    each(
        "SELECT m.content, m.media FROM messages m WHERE m.session_key IN (SELECT t.session_key FROM topics t JOIN topic_pinned_messages p ON p.topic_id = t.id WHERE t.archived = 0)",
        &mut |c, m| pair(&mut ctx.live_paths, c, m),
    )?;
    each("SELECT DISTINCT project_path, NULL FROM topics WHERE archived = 0 AND project_path IS NOT NULL AND project_path != ''", &mut |path, _| {
        ctx.live_dirs.extend(path.map(|p| resolved(&p)));
    })?;
    each("SELECT preview_image, description FROM tasks WHERE archived = 0 AND status != 'done'", &mut |image, description| {
        if let Some(image) = image.filter(|i| !i.is_empty()) {
            ctx.live_paths.insert(resolved(&image));
        }
        paths_in(description.as_deref(), &mut ctx.live_paths);
    })?;
    each("SELECT c.media, c.content FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE t.archived = 0 AND t.status != 'done'", &mut |media, content| {
        paths_in(media.as_deref(), &mut ctx.live_paths);
        paths_in(content.as_deref(), &mut ctx.live_paths);
    })?;
    Ok(ctx)
}

/// What would leave right now.
pub fn preview_cleanup(db: &Connection, p: &MediaCleanupPaths, rule: &CleanupRule, now: f64) -> rusqlite::Result<Vec<Verdict>> {
    if !p.media_dir.exists() {
        return Ok(Vec::new());
    }
    let inventory = inventory_media(&p.media_dir);
    Ok(plan_cleanup(&inventory, &collect_keep_context(db, p)?, rule, now, sha1_of_file))
}

/// One round; `None` while the rule is off. The caller runs it on the primary machine only.
pub fn run_media_cleanup(db: &Connection, p: &MediaCleanupPaths, now: i64, trash: impl Fn(&Path) -> bool) -> Result<Option<CleanupReport>, String> {
    let rule = read_cleanup_rule(p);
    if !rule.enabled {
        return Ok(None);
    }
    let verdicts = preview_cleanup(db, p, &rule, now as f64).map_err(|e| e.to_string())?;
    let report = apply_cleanup(&verdicts, &p.media_dir, &cleanup_log_file(&p.data_dir), trash, now).map_err(|e| e.to_string())?;
    eprintln!("[media-cleanup] {} moved to the Trash, {} MB freed, {} kept after a failure", report.count, js_round(report.freed_bytes as f64 / 1_048_576.0), report.failed);
    Ok(Some(report))
}

/// The date a path left, or `None` when the cleanup never took it.
pub fn removed_at(data_dir: &Path, path: &str) -> Option<String> {
    read_cleanup_log(&cleanup_log_file(data_dir))["removed"].get(resolved(path)).and_then(Value::as_str).map(str::to_owned)
}
