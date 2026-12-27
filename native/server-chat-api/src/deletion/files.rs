//! `server/lib/chat-files.ts`: the files of one chat, and which of them
//! somebody else also names.
//!
//! NAMING A FILE DOES NOT MAKE IT THE CHAT'S. Its own are only: what was attached
//! to its messages, its context folder, its screenshots, and what a write call of
//! its own created. Any of its own that another chat or a card names stays.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, Row};
use serde_json::Value;

/// A stored column as text. The host gives the one of the database crate, which
/// decompresses a column whole: a cut one would hide who names a file.
pub type Decode = fn(ValueRef<'_>) -> Result<Option<String>, String>;

#[derive(Debug, Clone)]
pub struct FileRoots {
    pub uploads: PathBuf,
    pub context: PathBuf,
    pub media: Vec<PathBuf>,
    /// What `~` stands for.
    pub home: PathBuf,
}

pub struct ChatRef<'a> {
    pub topic_id: &'a str,
    pub session_key: &'a str,
    /// The browser context of the chat: agent screenshots carry it in their name.
    pub browser_context: Option<&'a str>,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct ChatFiles {
    /// Only this chat uses them.
    pub own: Vec<PathBuf>,
    /// Another chat or a card uses them too: they stay.
    pub shared: Vec<PathBuf>,
}

/// Rows of one query. Short ones: a statement left open for the whole scan
/// would keep the write-ahead log from being emptied.
const PAGE: i64 = 50;
/// A name shorter than this says nothing: only the full path counts as a mention.
const DISTINCTIVE_NAME: usize = 8;
/// The calls that create a file: Claude, the native runtime and Codex (`add`).
const WRITE_TOOLS: [&str; 3] = ["Write", "write", "write_file"];

#[allow(clippy::unwrap_used)] // Constant patterns, compiled by the tests.
fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap()
}
static ATTACHED: LazyLock<Regex> = LazyLock::new(|| pattern(r"\[(?:Attached file|Voice message):\s*([^\]\n]+)\]"));
static UNSAFE_NAME: LazyLock<Regex> = LazyLock::new(|| pattern("[^a-zA-Z0-9_-]+"));
static SCREENSHOT: LazyLock<Regex> = LazyLock::new(|| pattern(r#"screenshot_path\\*"\s*:\s*\\*"([^"\\]+)"#));

/// `path.resolve` of an absolute path: lexical, a link is not followed.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn inside(path: &Path, dir: &Path) -> bool {
    path.strip_prefix(dir).is_ok_and(|rest| !rest.as_os_str().is_empty())
}

/// The absolute path a message or a call gives, or `None` for a relative one (it cannot be told apart).
fn absolute_path(value: &str, roots: &FileRoots) -> Option<PathBuf> {
    let path = value.trim();
    if let Some(rest) = path.strip_prefix("/uploads/") {
        return Some(lexical(&roots.uploads.join(rest.trim_start_matches('/'))));
    }
    if let Some(rest) = path.strip_prefix("~/") {
        return Some(lexical(&roots.home.join(rest.trim_start_matches('/'))));
    }
    Path::new(path).is_absolute().then(|| lexical(Path::new(path)))
}

/// Every tool call inside a stored `tool_calls` or `blocks` column.
fn tool_calls(json: &str) -> Vec<Value> {
    let Ok(Value::Array(items)) = serde_json::from_str(json) else { return Vec::new() };
    let call = |item: Value| match item {
        Value::Object(mut map) => map.shift_remove("toolCall").unwrap_or(Value::Object(map)),
        other => other,
    };
    items.into_iter().map(call).filter(|c| c["name"].is_string()).collect()
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// In the order they were found, each once.
#[derive(Default)]
struct Found {
    list: Vec<PathBuf>,
    seen: HashSet<PathBuf>,
}

impl Found {
    fn add(&mut self, path: PathBuf) {
        if self.seen.insert(path.clone()) {
            self.list.push(path);
        }
    }
}

struct Message {
    role: String,
    content: String,
    media: String,
    blocks: String,
    tool_calls: String,
}

/// The files this row makes the chat's own.
fn owned_by_row(row: &Message, roots: &FileRoots, into: &mut Found) {
    if row.role == "user" {
        // Attachments and voice notes: only what was uploaded, never a path quoted from elsewhere.
        for text in [&row.content, &row.media] {
            for found in ATTACHED.captures_iter(text) {
                if let Some(path) = absolute_path(&found[1], roots).filter(|p| inside(p, &lexical(&roots.uploads))) {
                    into.add(path);
                }
            }
        }
    }
    for call in tool_calls(&row.tool_calls).into_iter().chain(tool_calls(&row.blocks)) {
        if call["status"] == "error" || truthy(&call["error"]) {
            continue;
        }
        let name = call["name"].as_str().unwrap_or_default();
        if WRITE_TOOLS.contains(&name) {
            let args = &call["args"];
            let path = if args["file_path"].is_null() { &args["path"] } else { &args["file_path"] };
            if let Some(path) = path.as_str().and_then(|p| absolute_path(p, roots)) {
                into.add(path);
            }
        } else if name.contains("browser") {
            // A screenshot of its own browser calls, when the browser is shared and the name says nothing.
            for found in SCREENSHOT.captures_iter(call["result"].as_str().unwrap_or_default()) {
                let shot = absolute_path(&found[1], roots);
                if let Some(path) = shot.filter(|p| roots.media.iter().any(|dir| inside(p, &lexical(&dir.join("agent-screenshots"))))) {
                    into.add(path);
                }
            }
        }
    }
}

/// An absent folder is empty; any other failure is an error.
fn files_under(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", dir.display())),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            out.extend(files_under(&entry.path())?);
        } else {
            out.push(entry.path());
        }
    }
    Ok(out)
}

/// A regular file (or link) really inside an owned folder: a symlinked folder must not lead out of it.
fn removable(path: &Path, owned: &[PathBuf]) -> bool {
    if !owned.iter().any(|root| inside(path, root)) {
        return false;
    }
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() || m.is_symlink()) {
        return false;
    }
    let Some(parent) = path.parent().and_then(|p| p.canonicalize().ok()) else { return false };
    owned.iter().filter_map(|root| root.canonicalize().ok()).any(|root| parent.starts_with(root))
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// The ways somebody can name a file: its name, or every path form of a name too short to mean anything.
fn mentions_of(path: &Path, roots: &FileRoots) -> Vec<String> {
    let name = name_of(path);
    if name.encode_utf16().count() >= DISTINCTIVE_NAME {
        return vec![name];
    }
    let mut forms = vec![path.to_string_lossy().into_owned()];
    for (root, prefix) in [(lexical(&roots.home), "~/"), (lexical(&roots.uploads), "/uploads/")] {
        if let Ok(rest) = path.strip_prefix(&root) {
            forms.push(format!("{prefix}{}", rest.to_string_lossy()));
        }
    }
    forms
}

/// Where, besides the messages, a chat or a card can name a file. `?1` is the
/// chat's session key, `?2` its topic id, `?3` the row to go on from.
const ELSEWHERE: [&str; 8] = [
    "SELECT rowid AS _row, content, media, blocks, tool_calls FROM messages WHERE session_key != ?1 AND rowid > ?3",
    // The long output of a tool is not in its message (`tool-output-store.ts`).
    "SELECT rowid AS _row, body FROM message_tool_outputs AS o WHERE rowid > ?3
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = o.message_id AND m.session_key = ?1)",
    "SELECT rowid AS _row, * FROM tasks WHERE rowid > ?3",
    "SELECT rowid AS _row, * FROM task_comments WHERE rowid > ?3",
    "SELECT rowid AS _row, * FROM task_attempts WHERE topic_id IS NOT ?2 AND rowid > ?3",
    "SELECT rowid AS _row, * FROM topic_context_files WHERE topic_id != ?2 AND rowid > ?3",
    "SELECT rowid AS _row, * FROM scheduled_jobs WHERE rowid > ?3",
    "SELECT rowid AS _row, * FROM board_memory WHERE rowid > ?3",
];

/// Drops from `left` what this row names, into `shared`.
fn claim(row: &Row<'_>, columns: usize, decode: Decode, left: &mut Vec<(PathBuf, Vec<String>)>, shared: &mut HashSet<PathBuf>) -> Result<(), String> {
    // Column 0 is the row number.
    for column in 1..columns {
        let value = row.get_ref(column).map_err(|e| e.to_string())?;
        if !matches!(value, ValueRef::Text(_) | ValueRef::Blob(_)) {
            continue;
        }
        let Some(text) = decode(value)? else { continue };
        left.retain(|(path, forms)| {
            let named = forms.iter().any(|form| text.contains(form.as_str()));
            if named {
                shared.insert(path.clone());
            }
            !named
        });
    }
    Ok(())
}

pub fn collect(db: &Connection, decode: Decode, roots: &FileRoots, chat: &ChatRef<'_>) -> Result<ChatFiles, String> {
    let told = |e: rusqlite::Error| e.to_string();
    let mut found = Found::default();

    let mut mine = db
        .prepare("SELECT rowid, role, content, media, blocks, tool_calls FROM messages WHERE session_key = ? AND rowid > ? ORDER BY rowid LIMIT ?")
        .map_err(told)?;
    let mut after = 0i64;
    loop {
        let mut rows = mine.query(params![chat.session_key, after, PAGE]).map_err(told)?;
        let mut read = 0;
        while let Some(row) = rows.next().map_err(told)? {
            read += 1;
            after = row.get(0).map_err(told)?;
            let text = |i: usize| -> Result<String, String> { Ok(decode(row.get_ref(i).map_err(told)?)?.unwrap_or_default()) };
            let message = Message { role: text(1)?, content: text(2)?, media: text(3)?, blocks: text(4)?, tool_calls: text(5)? };
            owned_by_row(&message, roots, &mut found);
        }
        if read < PAGE {
            break;
        }
    }

    for file in files_under(&lexical(&roots.context.join(chat.topic_id)))? {
        found.add(file);
    }
    // `topic-preview.ts`: the last thumbnail of the chat.
    let preview = format!("chat-{}.png", chat.topic_id.chars().filter(char::is_ascii_alphanumeric).take(12).collect::<String>());
    let shot = chat.browser_context.map(|context| {
        // `writeAgentScreenshot`: <ms>-<context>-<random>.<ext>
        let name: String = UNSAFE_NAME.replace_all(context, "_").chars().take(40).collect();
        pattern(&format!(r"^\d+-{}-[a-z0-9]{{1,6}}\.(jpg|png)$", regex::escape(&name)))
    });
    for dir in &roots.media {
        let thumbnail = lexical(&dir.join(&preview));
        if thumbnail.exists() {
            found.add(thumbnail);
        }
        let Some(shot) = &shot else { continue };
        for file in files_under(&lexical(&dir.join("agent-screenshots")))? {
            if shot.is_match(&name_of(&file)) {
                found.add(file);
            }
        }
    }

    let owned: Vec<PathBuf> = [&roots.uploads, &roots.context].into_iter().chain(&roots.media).map(|r| lexical(r)).collect();
    let candidates: Vec<PathBuf> = found.list.into_iter().filter(|p| removable(p, &owned)).collect();

    // Who else names them: their tool results count, a file another chat made is often named nowhere else.
    let mut left: Vec<(PathBuf, Vec<String>)> = candidates.iter().map(|p| (p.clone(), mentions_of(p, roots))).collect();
    let mut shared = HashSet::new();
    for sql in ELSEWHERE {
        if left.is_empty() {
            break;
        }
        let mut page = db.prepare(&format!("{sql} ORDER BY rowid LIMIT {PAGE}")).map_err(told)?;
        let columns = page.column_count();
        let mut after = 0i64;
        while !left.is_empty() {
            let mut rows = page.query(params![chat.session_key, chat.topic_id, after]).map_err(told)?;
            let mut read = 0;
            while let Some(row) = rows.next().map_err(told)? {
                read += 1;
                after = row.get(0).map_err(told)?;
                claim(row, columns, decode, &mut left, &mut shared)?;
            }
            if read < PAGE {
                break;
            }
        }
    }
    let (shared, own) = candidates.into_iter().partition(|p| shared.contains(p));
    Ok(ChatFiles { own, shared })
}
