//! `server/services/chat-evidence.ts`, the end of a chat's evidence folder: what
//! the chat showed moves to its attachments and the stored paths follow it.
//! `CardCloser::close_chat` then takes the folder to the Trash (WORKTREE-23).

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;
use topics_server_core::chat_evidence::sessions_writing_into;
use topics_server_core::rusqlite::types::Value as SqlValue;
use topics_server_core::rusqlite::{self, params, params_from_iter, Connection, OptionalExtension};
use topics_server_core::{Db, DbError};

const KEPT_TEXT: [&str; 4] = ["md", "markdown", "txt", "prompt"];
/// Files that show other files by naming them: a kept one takes those along.
const LINKING: [&str; 7] = ["html", "htm", "xhtml", "svg", "css", "md", "markdown"];
/// Message rows read in one step: the database is free between two steps.
const STEP: i64 = 500;
/// The same for the writers' own rows, which are read whole.
const OWN_STEP: usize = 200;

/// Every column outside `messages` where a shown path is stored. Plain text in all of them.
const PLAIN_COLUMNS: [(&str, &str); 9] = [
    ("tasks", "preview_image"), ("tasks", "preview_rejected"), ("tasks", "description"), ("tasks", "delivery_summary"),
    ("task_comments", "media"), ("task_comments", "content"), ("open_questions", "options_json"),
    ("ui_state", "value"), ("topics", "browser_state"),
];
const MESSAGE_COLUMNS: [&str; 4] = ["content", "media", "blocks", "tool_calls"];

struct Cell {
    table: &'static str,
    column: &'static str,
    rowid: i64,
    value: String,
}

/// The tools whose arguments and answer the person sees as pictures or files.
fn showing_tool(name: &str) -> bool {
    static TOOL: OnceLock<Regex> = OnceLock::new();
    TOOL.get_or_init(|| Regex::new(r"open_browser_pane|ask_user_question|AskUserQuestion|comment_task|update_task|_view\b").expect("a valid pattern")).is_match(name)
}

/// The text of a `blocks` or `tool_calls` value that the person sees.
fn shown_in_json(value: &str) -> String {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(value) else { return value.to_string() };
    let shown = |item: &Value| {
        if item["kind"] == "thinking" {
            return None;
        }
        let call = if item["kind"] == "tool" { item.get("toolCall") } else { item.get("name").filter(|n| n.is_string()).map(|_| item) };
        match call {
            Some(call) if !showing_tool(call["name"].as_str().unwrap_or_default()) => None,
            _ => Some(item.to_string()),
        }
    };
    items.iter().filter_map(shown).collect::<Vec<_>>().join("\n")
}

/// `encodeURI` and `encodeURIComponent`: `keep` are the marks left as they are.
fn percent(text: &str, keep: &str) -> String {
    text.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || keep.as_bytes().contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// The ways a path under `<kind>/<id>/` is written: plain, Windows, inside JSON,
/// and in a URL. On Windows a chat also mixes the two separators: it appends
/// `/shot.png` to the folder it was told with backslashes, or the other way round.
fn spellings(kind: &str, topic_id: &str, rel: &str) -> Vec<String> {
    let path = format!("{kind}/{topic_id}/{rel}");
    let mut out = Vec::new();
    for folder in ['/', '\\'] {
        for file in ['/', '\\'] {
            let written = format!("{kind}{folder}{topic_id}{file}{}", rel.replace('/', &file.to_string()));
            let quoted = Value::from(written.as_str()).to_string();
            out.push(written);
            out.push(quoted[1..quoted.len() - 1].to_string());
        }
    }
    out.push(percent(&path, "-_.!~*'();/?:@&=+$,#"));
    out.push(percent(&path, "-_.!~*'()"));
    out
}

fn files_under(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            files_under(&entry.path(), out)?;
        } else if kind.is_file() {
            out.push(entry.path());
        }
    }
    Ok(())
}

fn has_extension(file: &Path, among: &[&str]) -> bool {
    file.extension().is_some_and(|e| among.contains(&e.to_string_lossy().to_lowercase().as_str()))
}

fn columns_of(db: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement.query_map([], |r| r.get::<_, String>(1))?.collect();
    names
}

/// A stored value as text; a packed one is opened.
fn unpacked(stored: &SqlValue) -> rusqlite::Result<Option<String>> {
    Ok(match stored {
        SqlValue::Text(text) => Some(text.clone()),
        SqlValue::Blob(packed) => {
            let bytes = zstd::stream::decode_all(&packed[..])
                .map_err(|e| rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Blob, Box::new(e)))?;
            Some(String::from_utf8_lossy(&bytes).into_owned())
        }
        _ => None,
    })
}

/// Runs `sql`, which selects the rowid and then `columns`, and keeps the values that name the chat.
fn add(db: &Connection, cells: &mut Vec<Cell>, topic_id: &str, table: &'static str, columns: &[&'static str], sql: &str, args: &[SqlValue]) -> rusqlite::Result<()> {
    let mut statement = db.prepare_cached(sql)?;
    let mut rows = statement.query(params_from_iter(args))?;
    while let Some(row) = rows.next()? {
        let rowid: i64 = row.get(0)?;
        for (at, column) in columns.iter().enumerate() {
            if let Some(value) = unpacked(&row.get(at + 1)?)?.filter(|v| v.contains(topic_id)) {
                cells.push(Cell { table, column, rowid, value });
            }
        }
    }
    Ok(())
}

fn marks(count: usize) -> String {
    if count == 0 { "NULL".to_string() } else { vec!["?"; count].join(",") }
}

/// Every stored value that names a file of this chat. The messages are the large
/// table: they are read in steps, each on a reader of its own, so nobody who
/// writes waits for the search; of the other chats only what was written since
/// this one exists.
fn cells_naming(db: &Db, topic_id: &str) -> Result<Vec<Cell>, DbError> {
    let like = SqlValue::Text(format!("%chat-evidence%{topic_id}%"));
    let mut cells = Vec::new();
    let stored = db.read_blocking(|c| {
        for (table, column) in PLAIN_COLUMNS {
            if columns_of(c, table)?.iter().any(|n| n == column) {
                let sql = format!("SELECT rowid, {column} FROM {table} WHERE {column} LIKE ?");
                add(c, &mut cells, topic_id, table, &[column], &sql, std::slice::from_ref(&like))?;
            }
        }
        columns_of(c, "messages")
    })?;
    let whole: Vec<&'static str> = MESSAGE_COLUMNS.into_iter().filter(|m| stored.iter().any(|n| n == m)).collect();
    if whole.is_empty() {
        return Ok(cells);
    }

    // A packed column cannot be searched by SQL: the writers' own rows are read whole.
    let (keys, own) = db.read_blocking(|c| {
        let keys = sessions_writing_into(c, topic_id)?;
        let mut statement = c.prepare(&format!("SELECT rowid FROM messages WHERE session_key IN ({})", marks(keys.len())))?;
        let own = statement.query_map(params_from_iter(&keys), |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((keys, own))
    })?;
    for step in own.chunks(OWN_STEP) {
        let sql = format!("SELECT rowid, {} FROM messages WHERE rowid IN ({})", whole.join(", "), marks(step.len()));
        let args: Vec<SqlValue> = step.iter().map(|id| SqlValue::Integer(*id)).collect();
        db.read_blocking(|c| add(c, &mut cells, topic_id, "messages", &whole, &sql, &args))?;
    }

    // Any other chat, by its plain text. A row older than this chat cannot name its folder.
    let plain: Vec<&'static str> = whole.into_iter().filter(|m| *m == "content" || *m == "media").collect();
    if plain.is_empty() {
        return Ok(cells);
    }
    let (since, first, last) = db.read_blocking(|c| {
        let born: Option<String> = c.query_row("SELECT created_at FROM topics WHERE id = ?", [topic_id], |r| r.get(0)).optional()?.flatten();
        // The day alone, so two ways of writing a date still compare; `+rowid` keeps SQLite on the timestamp index.
        let day = |b: &str| b.get(..10).filter(|d| d.bytes().enumerate().all(|(i, x)| if i == 4 || i == 7 { x == b'-' } else { x.is_ascii_digit() })).map(str::to_owned);
        let since = born.as_deref().and_then(day).unwrap_or_default();
        let first: Option<i64> = c.query_row("SELECT MIN(+rowid) FROM messages WHERE timestamp >= ?", [&since], |r| r.get(0))?;
        let last: Option<i64> = c.query_row("SELECT MAX(rowid) FROM messages", [], |r| r.get(0))?;
        Ok((since, first, last))
    })?;
    let (Some(first), Some(last)) = (first, last) else { return Ok(cells) };
    let sql = format!(
        "SELECT rowid, {} FROM messages WHERE rowid >= ? AND rowid < ? AND timestamp >= ? AND session_key NOT IN ({}) AND ({})",
        plain.join(", "),
        marks(keys.len()),
        plain.iter().map(|m| format!("{m} LIKE ?")).collect::<Vec<_>>().join(" OR "),
    );
    let mut at = first;
    while at <= last {
        let mut args = vec![SqlValue::Integer(at), SqlValue::Integer(at + STEP), SqlValue::Text(since.clone())];
        args.extend(keys.iter().cloned().map(SqlValue::Text));
        args.extend(plain.iter().map(|_| like.clone()));
        db.read_blocking(|c| add(c, &mut cells, topic_id, "messages", &plain, &sql, &args))?;
        at += STEP;
    }
    Ok(cells)
}

/// An attribute, a CSS `url()` or `@import`, a `srcset` list, a Markdown link.
fn link() -> &'static Regex {
    static LINK: OnceLock<Regex> = OnceLock::new();
    LINK.get_or_init(|| {
        Regex::new(r#"(?i)(?:\b(?:src|href|poster|data)\s*=\s*|url\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)'|([^\s"'()<>;]+))|\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')|\]\(<?([^)>\s]+)"#)
            .expect("a valid pattern")
    })
}

/// `decodeURIComponent`; a stray `%` is part of the name.
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let hex = |i: usize| bytes.get(i).and_then(|b| (*b as char).to_digit(16));
        match (bytes[at], hex(at + 1), hex(at + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                at += 3;
            }
            (byte, _, _) => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| text.to_string())
}

/// `.` and `..` resolved on the path as written.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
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

/// The file of the folder a link points at, or `None` for a link that leaves it.
fn linked(found: &str, from: &Path, dir: &Path, topic_id: &str) -> Option<PathBuf> {
    let text = percent_decoded(found.trim()).replace('\\', "/");
    let bare = |t: &str| t.split(['?', '#']).next().unwrap_or_default().to_string();
    let marker = format!("chat-evidence/{topic_id}/");
    if let Some(at) = text.find(&marker) {
        return Some(lexical(&dir.join(bare(&text[at + marker.len()..]))));
    }
    let path = bare(&text);
    // `http:`, `data:`, `mailto:`; a single letter is a Windows drive.
    let scheme = path.split_once(':').is_some_and(|(s, _)| {
        s.len() > 1 && s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    (!path.is_empty() && !scheme).then(|| lexical(&from.parent().unwrap_or(dir).join(path)))
}

/// `kept`, and every file of the folder they show, directly or through another one.
fn with_linked(mut kept: Vec<PathBuf>, files: &[PathBuf], dir: &Path, topic_id: &str) -> std::io::Result<Vec<PathBuf>> {
    let present: HashMap<PathBuf, &PathBuf> = files.iter().map(|f| (lexical(f), f)).collect();
    let mut all: HashSet<PathBuf> = kept.iter().cloned().collect();
    let mut at = 0;
    // The list grows while it is walked: what a linked file links is followed too.
    while at < kept.len() {
        let file = kept[at].clone();
        at += 1;
        if !has_extension(&file, &LINKING) {
            continue;
        }
        let bytes = std::fs::read(&file)?;
        for found in link().captures_iter(&String::from_utf8_lossy(&bytes)) {
            let group = |n: usize| found.get(n).map(|m| m.as_str());
            let refs: Vec<&str> = match group(4).or_else(|| group(5)) {
                Some(list) => list.split(',').filter_map(|entry| entry.split_whitespace().next()).collect(),
                None => [1, 2, 3, 6].into_iter().find_map(group).into_iter().collect(),
            };
            for target in refs.into_iter().filter_map(|r| linked(r, &file, dir, topic_id)) {
                let Some(real) = present.get(&target) else { continue };
                if all.insert((*real).clone()) {
                    kept.push((*real).clone());
                }
            }
        }
    }
    Ok(kept)
}

fn moved(text: &str, moves: &[(String, String)]) -> String {
    moves.iter().fold(text.to_string(), |now, (from, into)| now.replace(from.as_str(), into))
}

/// A kept page that names the folder by its full path follows the files. A file
/// that is not UTF-8 stays as it is.
fn follow(file: &Path, moves: &[(String, String)]) -> std::io::Result<()> {
    let Ok(was) = String::from_utf8(std::fs::read(file)?) else { return Ok(()) };
    let now = moved(&was, moves);
    if now != was {
        std::fs::write(file, now)?;
    }
    Ok(())
}

/// The stored paths follow the files, in one transaction.
fn rewrite(db: &Connection, cells: &[Cell], moves: &[(String, String)]) -> rusqlite::Result<()> {
    let transaction = db.unchecked_transaction()?;
    for cell in cells {
        // Read again: the search held no lock, and the row may have been written since.
        let sql = format!("SELECT {} FROM {} WHERE rowid = ?", cell.column, cell.table);
        let Some(stored) = transaction.query_row(&sql, [cell.rowid], |r| r.get::<_, SqlValue>(0)).optional()? else { continue };
        let Some(was) = unpacked(&stored)? else { continue };
        let now = moved(&was, moves);
        if now == was {
            continue;
        }
        // A packed value stays packed: readers that search the plain text must not start seeing it.
        let value = if matches!(stored, SqlValue::Blob(_)) {
            SqlValue::Blob(zstd::stream::encode_all(now.as_bytes(), 3).map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?)
        } else {
            SqlValue::Text(now)
        };
        transaction.execute(&format!("UPDATE {} SET {} = ? WHERE rowid = ?", cell.table, cell.column), params![value, cell.rowid])?;
    }
    transaction.commit()
}

/// Copies what the chat showed (and its texts and prompts) into `attachments`
/// and rewrites the references. `None` when the folder can leave, else why it
/// stays. `taken` is asked once the search is over: it takes its time.
pub fn keep_shown_evidence(db: &Db, topic_id: &str, dir: &Path, attachments: &Path, taken: &dyn Fn() -> Option<String>) -> Option<String> {
    let failed = |error: String| format!("lettura fallita: {error}");
    let mut files = Vec::new();
    if let Err(error) = files_under(dir, &mut files) {
        return Some(failed(error.to_string()));
    }
    let cells = match if files.is_empty() { Ok(Vec::new()) } else { cells_naming(db, topic_id) } {
        Ok(cells) => cells,
        Err(error) => return Some(failed(error.to_string())),
    };
    if let Some(why) = taken() {
        return Some(why);
    }
    copy_and_rewrite(db, &cells, topic_id, dir, &files, attachments).err().map(failed)
}

fn copy_and_rewrite(db: &Db, cells: &[Cell], topic_id: &str, dir: &Path, files: &[PathBuf], attachments: &Path) -> Result<(), String> {
    let shown: Vec<String> =
        cells.iter().map(|c| if c.column == "blocks" || c.column == "tool_calls" { shown_in_json(&c.value) } else { c.value.clone() }).collect();
    let rel_of = |file: &Path| file.strip_prefix(dir).ok().map(|rel| rel.to_string_lossy().replace('\\', "/"));
    let named = files
        .iter()
        .filter(|file| {
            let Some(rel) = rel_of(file) else { return false };
            let from = spellings("chat-evidence", topic_id, &rel);
            has_extension(file, &KEPT_TEXT) || shown.iter().any(|s| from.iter().any(|n| s.contains(n.as_str())))
        })
        .cloned()
        .collect();

    let mut moves = Vec::new();
    let mut copied = Vec::new();
    for file in with_linked(named, files, dir, topic_id).map_err(|e| e.to_string())? {
        let Some(rel) = rel_of(&file) else { continue };
        let Ok(rel_path) = file.strip_prefix(dir) else { continue };
        let to = attachments.join(rel_path);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::copy(&file, &to).map_err(|e| e.to_string())?;
        copied.push(to);
        moves.extend(spellings("chat-evidence", topic_id, &rel).into_iter().zip(spellings("chat-attachments", topic_id, &rel)));
    }
    // The longest first: `a.js` is also the start of `a.json`.
    moves.sort_by_key(|(from, _)| std::cmp::Reverse(from.len()));
    for file in copied.iter().filter(|f| has_extension(f, &LINKING)) {
        follow(file, &moves).map_err(|e| e.to_string())?;
    }
    db.write_blocking(|c| rewrite(c, cells, &moves)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(db: &Db, id: &str) -> String {
        db.read_blocking(|c| c.query_row("SELECT content FROM messages WHERE id = ?", [id], |r| r.get(0))).unwrap()
    }

    /// Several steps of rows, a row older than the chat, and a write between the
    /// search and the rewrite: the writer is free and what it wrote stays.
    #[test]
    fn a_path_is_known_whichever_separators_it_is_written_with() {
        let from = spellings("chat-evidence", "t", "report/a.png");
        let into = spellings("chat-attachments", "t", "report/a.png");
        assert_eq!(from.len(), into.len());
        for written in [r"chat-evidence/t\report\a.png", r"chat-evidence\t/report/a.png", r"chat-evidence\\t\\report\\a.png"] {
            let at = from.iter().position(|n| n == written).unwrap_or_else(|| panic!("{written}: {from:?}"));
            assert_eq!(into[at], written.replace("chat-evidence", "chat-attachments"));
        }
    }

    #[test]
    fn the_search_holds_no_writer_and_reads_nothing_older_than_the_chat() {
        let at = std::env::temp_dir().join(format!("chat-evidence-steps-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&at);
        let dir = at.join("media/chat-evidence/t");
        std::fs::create_dir_all(&dir).unwrap();
        let shown = dir.join("shown.png");
        std::fs::write(&shown, "shown").unwrap();
        let path = at.join("db");
        let seed = Connection::open(&path).unwrap();
        seed.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, created_at TEXT);
             CREATE TABLE subagents (parent_session_key TEXT, session_key TEXT, adopted_at TEXT);
             CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, content TEXT, timestamp TEXT);
             CREATE INDEX idx_messages_timestamp ON messages(timestamp);
             INSERT INTO topics VALUES ('t', 'topic:t', '2026-03-01T10:00:00.000Z');",
        )
        .unwrap();
        let named = format!("MEDIA:{}", shown.display());
        let insert = |id: &str, content: &str, when: &str| {
            seed.execute("INSERT INTO messages VALUES (?, 'topic:o', ?, ?)", [id, content, when]).unwrap();
        };
        insert("before", &named, "2026-02-01T00:00:00.000Z");
        for i in 0..1200 {
            insert(&format!("m{i}"), "hello", "2026-03-02T00:00:00.000Z");
        }
        insert("after", &named, "2026-03-02T00:00:00.000Z");

        let db = Db::new(Some(path), ["messages".to_string()]);
        let kept = at.join("kept");
        let meanwhile = || {
            db.write_blocking(|c| c.execute("UPDATE messages SET content = content || ' and more' WHERE id = 'after'", [])).unwrap();
            None
        };
        assert_eq!(keep_shown_evidence(&db, "t", &dir, &kept, &meanwhile), None);
        let now = text(&db, "after");
        assert!(now.ends_with("shown.png and more") && now.contains("chat-attachments"), "{now}");
        assert_eq!(text(&db, "before"), named);
        assert!(kept.join("shown.png").exists());
        let _ = std::fs::remove_dir_all(&at);
    }
}
