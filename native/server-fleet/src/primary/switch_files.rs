//! What a switch ships out of `media/` (`primary-switch-files.ts`): what the DB
//! cites plus what changed in the last days.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use topics_server_core::rusqlite::{self, types::ValueRef, Connection};
use unicode_normalization::UnicodeNormalization;

use super::store::decode_component;

pub const MEDIA_RECENT_DAYS: u64 = 3;

/// Files under the media folder, keyed by NFC name, valued by the name on disk.
pub type FileIndex = HashMap<String, String>;

fn nfc(text: &str) -> String {
    text.nfc().collect()
}

/// Every file under `root`, relative with forward slashes; links never followed.
fn walk_relative(root: &Path) -> std::io::Result<Vec<String>> {
    let mut out = Vec::new();
    if !root.exists() {
        return Ok(out);
    }
    let mut dirs = vec![String::new()];
    while let Some(rel_dir) = dirs.pop() {
        for entry in std::fs::read_dir(root.join(&rel_dir))? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if rel_dir.is_empty() { name } else { format!("{rel_dir}/{name}") };
            let kind = entry.file_type()?;
            if kind.is_dir() {
                dirs.push(rel);
            } else if kind.is_file() {
                out.push(rel);
            }
        }
    }
    Ok(out)
}

pub fn build_file_index(media_dir: &Path) -> std::io::Result<FileIndex> {
    Ok(walk_relative(media_dir)?.into_iter().map(|rel| (nfc(&rel), rel)).collect())
}

fn prefixes_of(media_dir: &str, home: &str) -> Vec<String> {
    let mut out = vec![media_dir.to_string()];
    if let Some(rest) = media_dir.strip_prefix(home) {
        if rest.is_empty() || rest.starts_with(std::path::MAIN_SEPARATOR) {
            out.push(format!("~{rest}"));
        }
    }
    out
}

/// The longest prefix of `tail` (at most 400 UTF-16 units) that names a file.
fn longest_existing_file<'a>(index: &'a FileIndex, tail: &str) -> Option<&'a String> {
    let mut units = 0;
    let mut ends = Vec::new();
    for (at, c) in tail.char_indices() {
        units += c.len_utf16();
        if units > 400 {
            break;
        }
        ends.push(at + c.len_utf8());
    }
    ends.into_iter().rev().find_map(|end| index.get(&tail[..end]))
}

/// Every occurrence of `anchor`, each with what follows up to a line break, quote or backtick.
fn tails_after<'a>(line: &'a str, anchor: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = line.get(from..).and_then(|rest| rest.find(anchor)) {
        let start = from + found + anchor.len();
        let rest = &line[start..];
        out.push(&rest[..rest.find(['\r', '\n', '"', '`']).unwrap_or(rest.len())]);
        from = start + 1;
        while from < line.len() && !line.is_char_boundary(from) {
            from += 1;
        }
    }
    out
}

fn decode_maybe(text: &str) -> String {
    decode_component(text).unwrap_or_else(|| text.to_string())
}

fn refs_in_line(line: &str, index: &FileIndex, prefixes: &[String], out: &mut Vec<String>) {
    let add_relative = |tail: &str, out: &mut Vec<String>| out.extend(longest_existing_file(index, tail).cloned());
    for prefix in prefixes {
        for tail in tails_after(line, prefix) {
            add_relative(tail.trim_start_matches('/'), out);
        }
    }
    for anchor in ["MEDIA:", "/api/media?path=", "file://"] {
        for tail in tails_after(line, anchor) {
            let decoded = decode_maybe(tail);
            if let Some(rest) = prefixes.iter().find_map(|p| decoded.strip_prefix(p.as_str())) {
                add_relative(rest.trim_start_matches('/'), out);
            }
        }
    }
    for tail in tails_after(line, "/media/") {
        add_relative(&decode_maybe(tail), out);
    }
}

/// Every reference to a media file found in `text`.
pub fn media_refs_in_text(text: &str, index: &FileIndex, prefixes: &[String]) -> Vec<String> {
    let normalized = nfc(text).replace("\\/", "/");
    let mut out = Vec::new();
    for line in normalized.split('\n') {
        refs_in_line(line, index, prefixes, &mut out);
    }
    out
}

/// `path.resolve`, lexically.
fn resolve(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(path) };
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn relative_media_file(path: &str, home: &str, media_dir: &Path, index: &FileIndex) -> Option<String> {
    let expanded = match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => Path::new(home).join(rest.trim_start_matches('/')),
        _ => PathBuf::from(path),
    };
    let rel = resolve(&expanded).strip_prefix(resolve(media_dir)).ok()?.to_string_lossy().replace('\\', "/");
    if rel.is_empty() || rel.starts_with("..") {
        return None;
    }
    index.get(&nfc(&rel)).cloned()
}

fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn names(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(sql)?.query_map([], |r| r.get(0))?.collect()
}

/// Every media file a chat, a task or a view cites: every text column of every
/// table. A query that fails is an error, never "cites nothing".
pub fn cited_media_relative_paths(
    db: &Connection,
    media_dir: &Path,
    home: &str,
    index: &FileIndex,
    decode: &dyn Fn(&[u8]) -> Option<String>,
) -> Result<HashSet<String>, String> {
    let mut out = HashSet::new();
    if index.is_empty() {
        return Ok(out);
    }
    let prefixes = prefixes_of(&media_dir.to_string_lossy(), home);
    let said = |e: rusqlite::Error| e.to_string();
    let mut derived = HashSet::new();
    for name in names(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'").map_err(said)? {
        for suffix in ["data", "idx", "content", "docsize", "config"] {
            derived.insert(format!("{name}_{suffix}"));
        }
        derived.insert(name);
    }
    for table in names(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map_err(said)? {
        if derived.contains(&table) {
            continue;
        }
        let columns: Vec<String> = db
            .prepare(&format!("PRAGMA table_info({})", quote(&table)))
            .map_err(said)?
            .query_map([], |r| r.get(1))
            .and_then(Iterator::collect)
            .map_err(said)?;
        if columns.is_empty() {
            continue;
        }
        let select = columns.iter().map(|c| quote(c)).collect::<Vec<_>>().join(", ");
        let mut statement = db.prepare(&format!("SELECT {select} FROM {}", quote(&table))).map_err(said)?;
        let mut rows = statement.query([]).map_err(said)?;
        while let Some(row) = rows.next().map_err(said)? {
            for (i, column) in columns.iter().enumerate() {
                let value = row.get_ref(i).map_err(said)?;
                let text = match value {
                    ValueRef::Text(t) => Some(String::from_utf8_lossy(t).into_owned()),
                    _ => None,
                };
                if let Some(text) = &text {
                    if table == "tasks" && column == "preview_image" && !text.is_empty() {
                        out.extend(relative_media_file(text, home, media_dir, index));
                    } else if table == "task_comments" && column == "media" {
                        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) {
                            for path in items.iter().filter_map(Value::as_str).filter(|p| !p.is_empty()) {
                                out.extend(relative_media_file(path, home, media_dir, index));
                            }
                        }
                    }
                }
                let text = match value {
                    // Only a zstd frame is a compressed column.
                    ValueRef::Blob(b) if b.len() > 4 && b.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) => decode(b),
                    _ => text,
                };
                if let Some(text) = text {
                    out.extend(media_refs_in_text(&text, index, &prefixes));
                }
            }
        }
    }
    Ok(out)
}

/// The cited files plus the recent ones, in JavaScript's sort order.
pub fn working_set_media_relative_paths(
    db: &Connection,
    media_dir: &Path,
    home: &str,
    now: SystemTime,
    decode: &dyn Fn(&[u8]) -> Option<String>,
) -> Result<Vec<String>, String> {
    let index = build_file_index(media_dir).map_err(|e| e.to_string())?;
    let cited = cited_media_relative_paths(db, media_dir, home, &index, decode)?;
    let recent = Duration::from_secs(MEDIA_RECENT_DAYS * 24 * 60 * 60);
    let mut out = Vec::new();
    for rel in index.values() {
        if !cited.contains(rel) {
            let modified = std::fs::metadata(media_dir.join(rel)).and_then(|m| m.modified()).map_err(|e| e.to_string())?;
            if now.duration_since(modified).is_ok_and(|age| age > recent) {
                continue;
            }
        }
        out.push(rel.clone());
    }
    out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(out)
}
