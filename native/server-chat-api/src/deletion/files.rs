//! `server/lib/chat-files.ts`: the files of one chat, and which of them
//! somebody else also names.
//!
//! NAMING A FILE DOES NOT MAKE IT THE CHAT'S. Its own are only: what was attached
//! to its messages, its context and evidence folders, what it wrote in a loose folder it owns, its screenshots, and what a write call of
//! its own CREATED, as the call's result proves: rewriting a file that was there
//! makes nothing its own. Any of its own that somebody else names, itself or its
//! folder (`mentions.rs`), stays. So does one under a project's or another
//! chat's folder, and one the machine starts on its own. In doubt the file stays.

#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension, Row, Statement};
use serde_json::Value;
use topics_server_core::media_owner;

use super::mentions::Claims;
use super::startup::{channel_job_texts, startup_texts};
use super::tables::{surviving_tables, Surviving};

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
    /// The person's LaunchAgents.
    pub startup: PathBuf,
    /// The home of the channel engine, where its scheduled jobs are.
    pub channels: PathBuf,
}

impl FileRoots {
    /// Folders of `media/` with one folder per chat: its evidence, and where that
    /// goes when the chat is archived (`topics_server_core::chat_evidence`).
    fn evidence(&self) -> Vec<PathBuf> {
        self.media.iter().flat_map(|dir| ["chat-evidence", "chat-attachments"].map(|name| lexical(&dir.join(name)))).collect()
    }

    /// The folders that are the chat's alone: every file in them is its own.
    pub(super) fn of_chat(&self, topic_id: &str) -> Vec<PathBuf> {
        std::iter::once(lexical(&self.context)).chain(self.evidence()).map(|dir| dir.join(topic_id)).collect()
    }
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
    /// The machine starts them on its own: they stay.
    pub startup: Vec<PathBuf>,
    /// Links to nowhere: the Trash cannot take them, so they are left.
    pub broken_links: Vec<PathBuf>,
}

/// Rows of one query. Short ones: a statement left open for the whole scan
/// would keep the write-ahead log from being emptied.
const PAGE: i64 = 50;
/// The write calls whose result says the file was not there before, and how it
/// says it. Codex's `add` says nothing of the kind, so what it writes stays.
const CREATED: [(&str, &str); 2] = [("Write", "File created successfully at:"), ("write_file", "creato ")]; // allow-italian: the native runtime's own words

#[allow(clippy::unwrap_used)] // Constant patterns, compiled by the tests.
fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap()
}
static ATTACHED: LazyLock<Regex> = LazyLock::new(|| pattern(r"\[(?:Attached file|Voice message):\s*([^\]\n]+)\]"));
static UNSAFE_NAME: LazyLock<Regex> = LazyLock::new(|| pattern("[^a-zA-Z0-9_-]+"));
static SCREENSHOT: LazyLock<Regex> = LazyLock::new(|| pattern(r#"screenshot_path\\*"\s*:\s*\\*"([^"\\]+)"#));

/// `path.resolve` of an absolute path: lexical, a link is not followed.
pub(super) fn lexical(path: &Path) -> PathBuf {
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
        if let Some((_, proof)) = CREATED.iter().find(|(tool, _)| *tool == name) {
            if !call["result"].as_str().is_some_and(|said| said.starts_with(proof)) {
                continue;
            }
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

/// Binds the values of the chat a query uses, then its own.
fn bind(statement: &mut Statement<'_>, chat: &ChatRef<'_>, more: &[(&str, i64)]) -> rusqlite::Result<()> {
    for (name, value) in [("$key", chat.session_key), ("$id", chat.topic_id)] {
        if let Some(index) = statement.parameter_index(name)? {
            statement.raw_bind_parameter(index, value)?;
        }
    }
    for (name, value) in more {
        if let Some(index) = statement.parameter_index(name)? {
            statement.raw_bind_parameter(index, value)?;
        }
    }
    Ok(())
}

/// A column that holds a working folder, by its name.
fn folder_column(table: &str, column: &str) -> bool {
    column == "cwd" || column == "abs_path" || column.ends_with("project_path") || (table == "projects" && column == "path")
}

/// Reads every value of a row: its column names say which ones are folders.
struct Reader<'a> {
    table: &'a str,
    columns: Vec<String>,
    decode: Decode,
    home: &'a Path,
}

impl<'a> Reader<'a> {
    fn of(table: &'a str, query: &Statement<'_>, decode: Decode, home: &'a Path) -> Self {
        Self { table, columns: query.column_names().into_iter().map(str::to_string).collect(), decode, home }
    }

    fn claim(&self, row: &Row<'_>, claims: &mut Claims) -> Result<(), String> {
        for (index, column) in self.columns.iter().enumerate() {
            let value = row.get_ref(index).map_err(|e| e.to_string())?;
            if !matches!(value, ValueRef::Text(_) | ValueRef::Blob(_)) {
                continue;
            }
            if let Some(text) = (self.decode)(value)? {
                claims.read(&text);
                if folder_column(self.table, column) {
                    claims.under(&text, self.home);
                }
            }
        }
        Ok(())
    }
}

/// What a scan found, and what it needs to look again.
pub struct Scan {
    pub files: ChatFiles,
    claims: Claims,
    tables: Vec<Surviving>,
    candidates: HashSet<PathBuf>,
    home: PathBuf,
    watch: Option<i64>,
    mark: i64,
}

impl Scan {
    /// Reads again the rows written or changed since the watch of the deletion
    /// began (`chat_deletion_touched`) and says which files are now named.
    pub fn recheck(&mut self, db: &Connection, decode: Decode, chat: &ChatRef<'_>) -> Result<&HashSet<PathBuf>, String> {
        let told = |e: rusqlite::Error| e.to_string();
        // Its watch was cleared under it: what was written meanwhile is not known.
        let watched = match self.watch {
            Some(id) => db.prepare("SELECT 1 FROM chat_deletion_watch WHERE id = ?").and_then(|mut q| q.exists([id])).map_err(told)?,
            None => false,
        };
        if !watched {
            return Ok(&self.candidates);
        }
        let last: i64 = db.query_row("SELECT COALESCE(MAX(seq), 0) FROM chat_deletion_touched", [], |r| r.get(0)).map_err(told)?;
        if last > self.mark {
            for Surviving { name, rowid, sql } in &self.tables {
                let changed = if *rowid {
                    format!("{sql} AND t.rowid IN (SELECT row_id FROM chat_deletion_touched WHERE tbl = '{name}' AND seq > $mark)")
                } else {
                    sql.clone()
                };
                let mut query = db.prepare(&changed).map_err(told)?;
                let reader = Reader::of(name, &query, decode, &self.home);
                bind(&mut query, chat, &[("$mark", self.mark)]).map_err(told)?;
                let mut rows = query.raw_query();
                while let Some(row) = rows.next().map_err(told)? {
                    reader.claim(row, &mut self.claims)?;
                }
            }
            self.mark = last;
        }
        Ok(&self.claims.shared)
    }
}

/// Who else names the candidates: every table, then the folders of the other chats.
fn read_elsewhere(db: &Connection, decode: Decode, roots: &FileRoots, chat: &ChatRef<'_>, tables: &[Surviving], claims: &mut Claims) -> Result<(), String> {
    let told = |e: rusqlite::Error| e.to_string();
    for Surviving { name, rowid, sql } in tables {
        if !claims.open() {
            break;
        }
        let paged = if *rowid { format!("{sql} AND t.rowid > $after ORDER BY t.rowid LIMIT {PAGE}") } else { sql.clone() };
        let mut page = db.prepare(&paged).map_err(told)?;
        let reader = Reader::of(name, &page, decode, &roots.home);
        let mut after = 0i64;
        while claims.open() {
            bind(&mut page, chat, &[("$after", after)]).map_err(told)?;
            let mut rows = page.raw_query();
            let mut read = 0;
            while let Some(row) = rows.next().map_err(told)? {
                read += 1;
                if *rowid {
                    after = row.get(0).map_err(told)?;
                }
                reader.claim(row, claims)?;
            }
            if !*rowid || read < PAGE {
                break;
            }
        }
    }
    // Another chat's context folder is its own, named anywhere or not.
    let mut others = db.prepare("SELECT id FROM topics WHERE id != ?").map_err(told)?;
    for id in others.query_map([chat.topic_id], |r| r.get::<_, String>(0)).map_err(told)? {
        claims.under(&roots.context.join(id.map_err(told)?).to_string_lossy(), &roots.home);
    }
    Ok(())
}
pub fn collect(db: &Connection, decode: Decode, roots: &FileRoots, chat: &ChatRef<'_>) -> Result<Scan, String> {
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

    // A link leads to the files of something else.
    for dir in roots.of_chat(chat.topic_id).into_iter().filter(|dir| !dir.is_symlink()) {
        for file in files_under(&dir)? {
            found.add(file);
        }
    }
    // What it wrote in loose folders of `media/` that nobody else writes into.
    let key = format!("chat-evidence/{}", chat.topic_id);
    for dir in &roots.media {
        // A repository is not taken apart file by file.
        for folder in media_owner::folders_of(dir, &key).into_iter().filter(|folder| !folder.join(".git").exists()) {
            if media_owner::owners(&folder).len() != 1 {
                continue;
            }
            let folder = lexical(&folder);
            let written = media_owner::written_here(&folder);
            for file in files_under(&folder)? {
                if written(&file) {
                    found.add(file);
                }
            }
        }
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

    let mut owned: Vec<PathBuf> = [&roots.uploads, &roots.context].into_iter().chain(&roots.media).map(|r| lexical(r)).collect();
    owned.dedup();
    // A link to nowhere is removable, and `exists` follows it.
    let (candidates, broken_links): (Vec<PathBuf>, Vec<PathBuf>) =
        found.list.into_iter().filter(|p| removable(p, &owned)).partition(|p| p.exists());

    // Their tool results count: a file another chat made is often named nowhere else.
    let containers = roots.evidence();
    let mut claims = Claims::new(&candidates, &owned, &containers);
    let tables = surviving_tables(db).map_err(told)?;
    read_elsewhere(db, decode, roots, chat, &tables, &mut claims)?;
    // Without the containers: a job that runs through every chat's folder runs this one's too.
    let mut startup = Claims::new(&candidates, &owned, &[]);
    for said in startup_texts(&roots.startup)?.into_iter().chain(channel_job_texts(&roots.channels)?) {
        startup.read(&said);
    }

    let watch = db.query_row("SELECT MAX(id) FROM chat_deletion_watch", [], |r| r.get::<_, Option<i64>>(0)).optional().map_err(told)?.flatten();
    let kept = |p: &&PathBuf| claims.shared.contains(*p);
    let files = ChatFiles {
        own: candidates.iter().filter(|p| !kept(p) && !startup.shared.contains(*p)).cloned().collect(),
        shared: candidates.iter().filter(kept).cloned().collect(),
        startup: candidates.iter().filter(|p| !kept(p) && startup.shared.contains(*p)).cloned().collect(),
        broken_links,
    };
    Ok(Scan { files, claims, tables, candidates: candidates.into_iter().collect(), home: roots.home.clone(), watch, mark: 0 })
}
