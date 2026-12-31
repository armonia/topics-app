//! What the server knows about the things a message cites with `@`, for whoever
//! wrote it: the mirror of `server/lib/mention-facts.ts`, whose two rules are
//! these. A writer is told only about what they may see. A card of another
//! project travels with its content, only in a message a person wrote.

use std::fs::File;
use std::io::Read;
use std::path::PathBuf;

use serde_json::{json, Map, Value};
use topics_gate::{has_grant, project_id_for_path};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use crate::server::principals::resolve_principals;
use crate::shared::mention::{mentions_in, with_mention_note_of, MENTION_MAX};

/// Characters of one cited file a pass with no tools is given.
const CITED_FILE_MAX: usize = 10_000;
/// `UNASSIGNED_PROJECT_ID`: the board of the cards without a project.
pub const UNASSIGNED: &str = "_none";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MentionWriter {
    Person,
    Guest(String),
    /// A channel sender who is not the owner: no grants, so nothing to see.
    Outsider,
    /// The machine composed the message (a card's turn, an agent, a wake).
    Machine,
}

#[derive(Debug, Clone, Default)]
pub struct MentionChat {
    pub topic_id: Option<String>,
    pub project_path: Option<String>,
}

impl MentionChat {
    pub fn of(topic: Option<&Value>) -> Self {
        let text = |name: &str| topic.and_then(|t| t[name].as_str()).filter(|v| !v.is_empty()).map(str::to_string);
        MentionChat { topic_id: text("id"), project_path: text("projectPath") }
    }
}

/// The board `get_task` serves this chat: its bound card's, else its folder's.
fn chat_board(db: &Connection, chat: &MentionChat) -> rusqlite::Result<String> {
    let bound = match &chat.topic_id {
        Some(id) => db
            .query_row("SELECT project_id FROM tasks WHERE assigned_topic_id = ? ORDER BY archived ASC, updated_at DESC LIMIT 1", [id], |r| r.get::<_, Option<String>>(0))
            .optional()?
            .flatten(),
        None => None,
    };
    Ok(bound.unwrap_or_else(|| chat.project_path.as_deref().map_or_else(|| UNASSIGNED.to_string(), project_id_for_path)))
}

fn guest_may_see(db: &Connection, device: &str, kind: &str, id: &str) -> Result<bool, String> {
    let resource = match kind {
        "chat" => "topic",
        "task" => "task",
        _ => return Ok(false),
    };
    has_grant(db, &resolve_principals(db, device)?.list, resource, id).map_err(|e| e.to_string())
}

/// The guests who wrote this reference in a card comment: a turn the machine
/// composes carries those comments, so the guest is its writer.
fn guests_who_wrote(db: &Connection, kind: &str, id: &str) -> rusqlite::Result<Vec<String>> {
    let mut query = db.prepare("SELECT DISTINCT author, content FROM task_comments WHERE author LIKE 'guest:%' AND instr(content, ?) > 0")?;
    let rows = query.query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter(|(_, content)| mentions_in(content).iter().any(|(k, i, _)| k == kind && i == id))
        .filter_map(|(author, _)| author.strip_prefix("guest:").map(str::to_string))
        .collect())
}

fn card_elsewhere(db: &Connection, id: &str, board: &str) -> rusqlite::Result<Option<Value>> {
    let row = db
        .query_row("SELECT text, status, description, project_id, archived FROM tasks WHERE id = ?", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<i64>>(4)?))
        })
        .optional()?;
    Ok(row.filter(|row| row.3.as_deref() != Some(board)).map(|(title, status, description, _, archived)| {
        let status = if archived.unwrap_or(0) != 0 { format!("{status} (archived)") } else { status };
        json!({ "card": { "title": title, "status": status, "description": description.unwrap_or_default() } })
    }))
}

fn facts(db: &Connection, text: &str, writer: &MentionWriter, chat: &MentionChat) -> Result<Value, String> {
    let mut out = Map::new();
    let mut board: Option<String> = None;
    let sql = |e: rusqlite::Error| e.to_string();
    for (kind, id, _) in mentions_in(text) {
        let hidden = match writer {
            MentionWriter::Outsider => true,
            MentionWriter::Guest(device) => !guest_may_see(db, device, &kind, &id)?,
            MentionWriter::Machine => {
                let mut unseen = false;
                for device in guests_who_wrote(db, &kind, &id).map_err(sql)? {
                    unseen |= !guest_may_see(db, &device, &kind, &id)?;
                }
                unseen
            }
            MentionWriter::Person => false,
        };
        let fact = if hidden {
            Some(json!({ "hidden": true }))
        } else if kind == "task" && *writer != MentionWriter::Machine {
            if board.is_none() {
                board = Some(chat_board(db, chat).map_err(sql)?);
            }
            card_elsewhere(db, &id, board.as_deref().unwrap_or(UNASSIGNED)).map_err(sql)?
        } else {
            None
        };
        if let Some(fact) = fact {
            out.insert(format!("{kind}:{id}"), fact);
        }
    }
    Ok(Value::Object(out))
}

/// The text with the note its writer is owed. A database that cannot answer
/// tells the references alone to a person, and nothing to anyone else.
pub fn told_with_mentions(db: &Connection, text: &str, writer: &MentionWriter, chat: &MentionChat) -> String {
    if !text.contains("](/") {
        return text.to_string();
    }
    match facts(db, text, writer, chat) {
        Ok(facts) => with_mention_note_of(text, &facts),
        Err(error) => {
            eprintln!("[mention] note not built: {error}");
            match writer {
                MentionWriter::Person | MentionWriter::Machine => with_mention_note_of(text, &Value::Null),
                _ => text.to_string(),
            }
        }
    }
}

/// The head of a text file; `None` for what cannot be read as text.
fn head_of(path: &std::path::Path) -> Option<String> {
    // Four bytes are the widest character: enough to know the file goes on.
    let mut bytes = Vec::new();
    File::open(path).ok()?.take((CITED_FILE_MAX as u64 + 1) * 4).read_to_end(&mut bytes).ok()?;
    (!bytes.contains(&0)).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// The content of the files the texts cite, for a pass that has no tools to
/// read them. `allowed` is the files route's own rule on what may be read.
/// Empty when nothing is cited.
pub fn cited_files_block(texts: &[&str], allowed: impl Fn(&str) -> Option<PathBuf>) -> String {
    let cited: Vec<(String, String, String)> = mentions_in(&texts.join("\n")).into_iter().filter(|m| m.0 == "file").collect();
    if cited.is_empty() {
        return String::new();
    }
    let parts: Vec<String> = cited[cited.len().saturating_sub(MENTION_MAX)..]
        .iter()
        .map(|(_, id, _)| {
            let content = match allowed(id).and_then(|path| head_of(&path)) {
                None => "(Error reading file)".to_string(),
                Some(text) if text.chars().count() > CITED_FILE_MAX => format!("{}\n...(truncated)", text.chars().take(CITED_FILE_MAX).collect::<String>()),
                Some(text) => text,
            };
            format!("<file path=\"{id}\">\n{content}\n</file>")
        })
        .collect();
    format!("[Context files]\n{}\n[/Context files]\n\n", parts.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE tasks (id TEXT, text TEXT, status TEXT, description TEXT, project_id TEXT, archived INTEGER, assigned_topic_id TEXT, updated_at TEXT);
             CREATE TABLE task_comments (task_id TEXT, author TEXT, content TEXT);",
        )
        .unwrap();
        let add = |id: &str, title: &str, words: &str, path: &str| {
            db.execute("INSERT INTO tasks VALUES (?, ?, 'todo', ?, ?, 0, NULL, '')", [id, title, words, &project_id_for_path(path)]).unwrap();
        };
        add("here", "Card of this project", "local words", "/p/app");
        add("there", "[claude] Porto al verde", "other words", "/p/other");
        db
    }

    #[test]
    fn who_wrote_decides_what_is_told() {
        let db = board();
        let chat = MentionChat { topic_id: Some("c1".into()), project_path: Some("/p/app".into()) };
        let text = "vedi [@(claude) Porto al verde](/tab/task/there) e [@Card of this project](/tab/task/here)";
        let person = told_with_mentions(&db, text, &MentionWriter::Person, &chat);
        assert!(person.contains("- card \"[claude] Porto al verde\" (task_id: there): it is on another project's board"), "{person}");
        assert!(person.contains("    other words") && !person.contains("local words"), "{person}");
        assert!(!told_with_mentions(&db, text, &MentionWriter::Machine, &chat).contains("other words"));
        assert_eq!(told_with_mentions(&db, text, &MentionWriter::Outsider, &chat), text);
    }

    #[test]
    fn a_cited_file_is_cut_and_only_read_where_allowed() {
        let dir = std::env::temp_dir().join(format!("cited-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("long.ts"), "a".repeat(10_001)).unwrap();
        // As a link carries it: slashes, and one of them in front of a drive letter too.
        let shown = dir.to_string_lossy().replace('\\', "/");
        let rooted = shown.trim_start_matches('/');
        let text = format!("[@long.ts](/mention/file/{rooted}/long.ts) [@passwd](/mention/file/etc/passwd)");
        let block = cited_files_block(&[&text], |p| p.starts_with(&*shown).then(|| PathBuf::from(p)));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(block.contains(&format!("{}\n...(truncated)", "a".repeat(10_000))), "{block}");
        assert!(block.contains("<file path=\"/etc/passwd\">\n(Error reading file)"), "{block}");
    }
}
