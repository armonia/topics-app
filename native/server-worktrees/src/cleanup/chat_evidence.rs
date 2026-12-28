//! `server/services/chat-evidence.ts`, the end of a chat's evidence folder: what
//! the chat showed moves to its attachments and the stored paths follow it.
//! `CardCloser::close_chat` then takes the folder to the Trash (WORKTREE-23).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;
use topics_server_core::chat_evidence::sessions_writing_into;
use topics_server_core::rusqlite::types::Value as SqlValue;
use topics_server_core::rusqlite::{self, params_from_iter, Connection};

const KEPT_TEXT: [&str; 4] = ["md", "markdown", "txt", "prompt"];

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
    was: String,
    blob: bool,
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

/// The ways a path under `<kind>/<id>/` is written: plain, Windows, inside JSON, and in a URL.
fn spellings(kind: &str, topic_id: &str, rel: &str) -> [String; 5] {
    let path = format!("{kind}/{topic_id}/{rel}");
    let windows = path.replace('/', "\\");
    let quoted = Value::from(windows.clone()).to_string();
    let inside_json = quoted[1..quoted.len() - 1].to_string();
    [path.clone(), windows, inside_json, percent(&path, "-_.!~*'();/?:@&=+$,#"), percent(&path, "-_.!~*'()")]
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

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut statement = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement.query_map([], |r| r.get::<_, String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|n| n == column))
}

fn add(db: &Connection, cells: &mut Vec<Cell>, topic_id: &str, table: &'static str, column: &'static str, filter: &str, args: &[String]) -> Result<(), String> {
    let sql = format!("SELECT rowid, {column} FROM {table} WHERE {filter}");
    let mut statement = db.prepare(&sql).map_err(|e| e.to_string())?;
    let mut rows = statement.query(params_from_iter(args)).map_err(|e| e.to_string())?;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let rowid: i64 = row.get(0).map_err(|e| e.to_string())?;
        let (value, blob) = match row.get::<_, SqlValue>(1).map_err(|e| e.to_string())? {
            SqlValue::Text(text) => (text, false),
            SqlValue::Blob(packed) => (String::from_utf8_lossy(&zstd::stream::decode_all(&packed[..]).map_err(|e| e.to_string())?).into_owned(), true),
            _ => continue,
        };
        if value.contains(topic_id) {
            cells.push(Cell { table, column, rowid, was: value.clone(), value, blob });
        }
    }
    Ok(())
}

fn cells_naming(db: &Connection, topic_id: &str) -> Result<Vec<Cell>, String> {
    let like = format!("%chat-evidence%{topic_id}%");
    let mut cells = Vec::new();
    for (table, column) in PLAIN_COLUMNS {
        if has_column(db, table, column).map_err(|e| e.to_string())? {
            add(db, &mut cells, topic_id, table, column, &format!("{column} LIKE ?"), std::slice::from_ref(&like))?;
        }
    }
    // A packed column cannot be searched by SQL: the writers' own rows are read whole, any other chat by its plain text.
    let keys = sessions_writing_into(db, topic_id).map_err(|e| e.to_string())?;
    let marks = if keys.is_empty() { "NULL".to_string() } else { vec!["?"; keys.len()].join(",") };
    for column in MESSAGE_COLUMNS {
        if !has_column(db, "messages", column).map_err(|e| e.to_string())? {
            continue;
        }
        let mut filter = format!("session_key IN ({marks})");
        let mut args = keys.clone();
        if column == "content" || column == "media" {
            filter.push_str(&format!(" OR {column} LIKE ?"));
            args.push(like.clone());
        }
        add(db, &mut cells, topic_id, "messages", column, &filter, &args)?;
    }
    Ok(cells)
}

/// Copies what the chat showed (and its texts and prompts) into `attachments`
/// and rewrites the references. After an `Ok` the folder can leave.
pub fn keep_shown_evidence(db: &Connection, topic_id: &str, dir: &Path, attachments: &Path) -> Result<(), String> {
    let mut files = Vec::new();
    files_under(dir, &mut files).map_err(|e| e.to_string())?;
    let mut cells = if files.is_empty() { Vec::new() } else { cells_naming(db, topic_id)? };
    let shown: Vec<String> =
        cells.iter().map(|c| if c.column == "blocks" || c.column == "tool_calls" { shown_in_json(&c.value) } else { c.value.clone() }).collect();

    for file in files {
        let Ok(rel_path) = file.strip_prefix(dir) else { continue };
        let rel = rel_path.to_string_lossy().replace('\\', "/");
        let from = spellings("chat-evidence", topic_id, &rel);
        let text = file.extension().is_some_and(|e| KEPT_TEXT.contains(&e.to_string_lossy().to_lowercase().as_str()));
        if !text && !shown.iter().any(|s| from.iter().any(|n| s.contains(n.as_str()))) {
            continue;
        }
        let to = attachments.join(rel_path);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::copy(&file, &to).map_err(|e| e.to_string())?;
        let into = spellings("chat-attachments", topic_id, &rel);
        for cell in &mut cells {
            for (old, new) in from.iter().zip(&into) {
                cell.value = cell.value.replace(old.as_str(), new);
            }
        }
    }
    let transaction = db.unchecked_transaction().map_err(|e| e.to_string())?;
    for cell in cells.into_iter().filter(|c| c.value != c.was) {
        // A packed value stays packed: readers that search the plain text must not start seeing it.
        let stored = if cell.blob {
            SqlValue::Blob(zstd::stream::encode_all(cell.value.as_bytes(), 3).map_err(|e| e.to_string())?)
        } else {
            SqlValue::Text(cell.value)
        };
        transaction
            .execute(&format!("UPDATE {} SET {} = ? WHERE rowid = ?", cell.table, cell.column), topics_server_core::rusqlite::params![stored, cell.rowid])
            .map_err(|e| e.to_string())?;
    }
    transaction.commit().map_err(|e| e.to_string())
}
