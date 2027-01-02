//! The folders an agent makes right under `media/`: at the end of a turn the ones
//! it wrote get an owner (`topics_server_core::media_owner`), and when that chat
//! or card is over, what it wrote there goes to the Trash. What it showed, what
//! anybody else cites and what the machine starts on its own stays in place.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::chat_evidence::{evidence_folder_of_chat, sessions_writing_into};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, OptionalExtension};
use topics_server_core::{dirs, js, media_owner};

use super::card_close::CardCloser;
use super::chat_evidence::{files_under, kept_of_loose, unpacked};
use super::disk::inside;
use super::process_cwds::refuses_to_move;

/// An owner that was already over when its turn ended: the host closes it again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClosedOwner {
    Card(String),
    Chat(String),
}

/// What the tool calls of one turn were asked and what they answered.
#[derive(Default)]
struct Turn {
    since_ms: i64,
    asked: String,
    answered: String,
}

fn strings(value: &Value, into: &mut String) {
    match value {
        Value::String(text) => {
            into.push_str(&text.replace("\\ ", " ").replace('\\', "/"));
            into.push('\n');
        }
        Value::Array(items) => items.iter().for_each(|v| strings(v, into)),
        Value::Object(map) => map.values().for_each(|v| strings(v, into)),
        _ => {}
    }
}

/// `media/<name>` as a whole name: `media/shots2` is another folder.
fn mentions(text: &str, name: &str) -> bool {
    let needle = format!("media/{name}");
    let in_name = |c: char| c.is_alphanumeric() || c == '_' || c == '-';
    text.match_indices(&needle).any(|(at, _)| {
        let mut rest = text[at + needle.len()..].chars();
        let next = rest.next();
        !next.is_some_and(in_name) && !(next == Some('.') && rest.next().is_some_and(in_name))
    })
}

/// A file in it arrived since then. The folder's own date says nothing: the
/// record of another owner changes it.
fn changed_since(dir: &Path, since_ms: i64) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| {
        let path = e.path();
        match e.file_type() {
            Ok(kind) if kind.is_dir() => changed_since(&path, since_ms),
            _ => e.file_name() != media_owner::MARKER && media_owner::written_ms(&path) >= since_ms,
        }
    })
}

impl CardCloser {
    /// The turn that started with the last message sent to this session.
    fn last_turn(&self, session_key: &str) -> Result<Option<Turn>, String> {
        let rows = self.db.read_blocking(|c| {
            let start: Option<(i64, Option<i64>)> = c
                .query_row(
                    "SELECT rowid, CAST((julianday(timestamp) - 2440587.5) * 86400000 AS INTEGER) FROM messages
                     WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1",
                    [session_key],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((from, Some(since_ms))) = start else { return Ok(None) };
            let stored = c
                .prepare("SELECT blocks, tool_calls FROM messages WHERE session_key = ? AND rowid >= ?")?
                .query_map(params![session_key, from], |r| Ok((r.get::<_, SqlValue>(0)?, r.get::<_, SqlValue>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Some((since_ms, stored)))
        })
        .map_err(|e| e.to_string())?;
        let Some((since_ms, stored)) = rows else { return Ok(None) };
        let mut turn = Turn { since_ms, ..Turn::default() };
        for value in stored.iter().flat_map(|(blocks, calls)| [blocks, calls]) {
            let Some(text) = unpacked(value).map_err(|e| e.to_string())? else { continue };
            let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else { continue };
            for item in items {
                let call = item.get("toolCall").unwrap_or(&item);
                if call["name"].is_string() {
                    strings(&call["args"], &mut turn.asked);
                    strings(&call["result"], &mut turn.answered);
                }
            }
        }
        Ok(Some(turn))
    }

    /// The turn of `session_key` ended: the loose folders it wrote are registered
    /// to its chat, or to the card that chat works for. Blocks.
    pub fn claim_written(self: &Arc<Self>, session_key: &str) -> Option<ClosedOwner> {
        let topic: Option<String> = self
            .db
            .read_blocking(|c| c.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional())
            .ok()
            .flatten();
        let topic = topic?;
        let turn = match self.last_turn(session_key) {
            Ok(turn) => turn?,
            Err(error) => {
                eprintln!("[loose-folders] turn of {session_key} not read: {error}");
                return None;
            }
        };
        let evidence = self.db.read_blocking(|c| Ok(evidence_folder_of_chat(c, &self.data_dir, &topic, session_key))).ok()?;
        let key = media_owner::owner_key(&evidence)?;
        let mut claimed = false;
        for root in self.roots() {
            for folder in media_owner::loose_folders(&root.join("media")) {
                let name = folder.file_name().unwrap_or_default().to_string_lossy().into_owned();
                // Naming is not writing: something in it must be newer than the turn, or the
                // turn made the folder. Only then does an answer that names it count.
                let born = std::fs::metadata(&folder).and_then(|m| m.created()).ok().is_some_and(|at| {
                    at.duration_since(std::time::UNIX_EPOCH).is_ok_and(|d| d.as_millis() >= u128::try_from(turn.since_ms).unwrap_or(0))
                });
                let asked = mentions(&turn.asked, &name);
                let wrote = (asked || (born && mentions(&turn.answered, &name))) && (born || changed_since(&folder, turn.since_ms));
                if !wrote && !asked {
                    continue;
                }
                match media_owner::register(&folder, &key, if wrote { turn.since_ms } else { media_owner::READ_ONLY }) {
                    Ok(()) => claimed = true,
                    Err(error) => eprintln!("[loose-folders] {} has no owner: {error}", folder.display()),
                }
            }
        }
        match key.split_once('/') {
            Some(("card-evidence", id)) if claimed && self.is_closed(id) => Some(ClosedOwner::Card(id.into())),
            Some(("chat-evidence", id)) if claimed && self.is_archived_chat(id) => Some(ClosedOwner::Chat(id.into())),
            _ => None,
        }
    }

    /// A chat or card that is not there any more is over; one that cannot be read is not.
    fn still_open(&self, owner: &str) -> bool {
        let Some((kind, id)) = owner.split_once('/') else { return true };
        let sql = if kind == "card-evidence" {
            "SELECT status != 'done' AND COALESCE(archived, 0) = 0 FROM tasks WHERE id = ?"
        } else {
            "SELECT COALESCE(archived, 0) = 0 FROM topics WHERE id = ?"
        };
        !matches!(self.db.read_blocking(|c| c.query_row(sql, [id], |r| r.get::<_, bool>(0)).optional()), Ok(Some(false) | None))
    }

    fn writers_of(&self, owner: &str) -> Result<Vec<String>, String> {
        let Some((kind, id)) = owner.split_once('/') else { return Ok(Vec::new()) };
        let sessions = |topic: &str| self.db.read_blocking(|c| sessions_writing_into(c, topic)).map_err(|e| e.to_string());
        if kind != "card-evidence" {
            return sessions(id);
        }
        let mut all = self.chats_of(id)?;
        let topics: Vec<String> = all
            .iter()
            .filter_map(|key| self.db.read_blocking(|c| c.query_row("SELECT id FROM topics WHERE session_key = ?", [key], |r| r.get(0)).optional()).ok().flatten())
            .collect();
        for topic in topics {
            all.extend(sessions(&topic)?);
        }
        all.sort();
        all.dedup();
        Ok(all)
    }

    /// A project or a chat works in it, or the machine or the scheduler starts something from it.
    fn in_use_elsewhere(&self, folder: &Path) -> bool {
        let path = folder.to_string_lossy();
        let paths = self.db.read_blocking(|c| {
            let mut out = Vec::new();
            for (table, column) in [("projects", "path"), ("topics", "project_path"), ("worktrees", "abs_path")] {
                let has: bool = c.query_row(&format!("SELECT COUNT(*) > 0 FROM pragma_table_info('{table}') WHERE name = '{column}'"), [], |r| r.get(0))?;
                if has {
                    let sql = format!("SELECT {column} FROM {table} WHERE {column} IS NOT NULL");
                    out.extend(c.prepare(&sql)?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?);
                }
            }
            Ok(out)
        });
        if !paths.is_ok_and(|all| all.iter().all(|p| !inside(p, &path))) {
            return true;
        }
        let needle = format!("media/{}", folder.file_name().unwrap_or_default().to_string_lossy());
        // A scheduled command is started by the machine too.
        let scheduled = self.db.read_blocking(|c| {
            let has: bool = c.query_row("SELECT COUNT(*) > 0 FROM pragma_table_info('scheduled_jobs') WHERE name = 'action_json'", [], |r| r.get(0))?;
            if !has {
                return Ok(Vec::new());
            }
            let mut statement = c.prepare("SELECT action_json FROM scheduled_jobs WHERE deleted_at IS NULL")?;
            let all = statement.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>();
            all
        });
        let runs_it = |action: &String| {
            serde_json::from_str::<Value>(action).is_ok_and(|job| {
                let mut said = String::new();
                strings(&job, &mut said);
                job["kind"] == "command" && said.contains(&needle)
            })
        };
        if !scheduled.is_ok_and(|all| !all.iter().any(runs_it)) {
            return true;
        }
        let agents = std::fs::read_dir(dirs::home().join("Library/LaunchAgents"));
        agents.into_iter().flatten().flatten().any(|plist| {
            // A binary one writes accented strings in two bytes per letter.
            std::fs::read(plist.path()).is_ok_and(|bytes| String::from_utf8_lossy(&bytes).replace('\0', "").contains(&needle))
        })
    }

    /// The loose folders `owner` wrote under `root`; each one that stays for now, and why.
    pub(super) fn clean_loose(&self, root: &Path, owner: &str, taken_back: &dyn Fn() -> Option<String>) -> Vec<(PathBuf, String)> {
        let mut kept = Vec::new();
        for folder in media_owner::folders_of(&root.join("media"), owner) {
            let owners = media_owner::owners(&folder);
            if owners.iter().any(|(other, _)| other != owner && self.still_open(other)) || self.in_use_elsewhere(&folder) {
                continue;
            }
            if let Some(why) = self.empty_loose(&folder, &owners, taken_back) {
                kept.push((folder, why));
            }
        }
        if !kept.is_empty() {
            self.gate.report(&[], &[]);
        }
        kept
    }

    fn empty_loose(&self, folder: &Path, owners: &[(String, i64)], taken_back: &dyn Fn() -> Option<String>) -> Option<String> {
        let path = folder.to_string_lossy();
        let in_use = || taken_back().or_else(|| self.held(&path)).or_else(|| self.process_inside(&path));
        if let Some(why) = in_use().or_else(|| refuses_to_move(folder)) {
            return Some(why);
        }
        let since = owners.iter().map(|(_, since)| *since).min()?;
        self.gate.remove_plain(folder, &|| {
            let trash = self.trash.as_ref()?;
            let mut files = Vec::new();
            if let Err(error) = files_under(folder, &mut files) {
                return Some(format!("lettura fallita: {error}"));
            }
            files.retain(|f| f.file_name().is_none_or(|n| n != media_owner::MARKER));
            let mut writers = Vec::new();
            for (owner, _) in owners {
                match self.writers_of(owner) {
                    Ok(keys) => writers.extend(keys),
                    Err(error) => return Some(format!("lettura fallita: {error}")),
                }
            }
            let shown = match kept_of_loose(&self.db, folder, &files, &writers) {
                Ok(shown) => shown,
                Err(error) => return Some(format!("lettura fallita: {error}")),
            };
            // What was there before its first owner wrote stays.
            let doomed: Vec<&PathBuf> = files.iter().filter(|f| !shown.contains(*f) && media_owner::written_ms(f) >= since).collect();
            // Asked again: the search took its time.
            if let Some(why) = in_use() {
                return Some(why);
            }
            if doomed.len() == files.len() && since != media_owner::READ_ONLY {
                return match trash(folder) {
                    Err(error) => Some(format!("Cestino: {error}")),
                    Ok(()) => None,
                };
            }
            if !doomed.is_empty() {
                // Gathered aside, so the Trash gets one folder that says where they were.
                let aside = PathBuf::from(format!("{path}.closed-{}", js::now_ms()));
                for file in doomed {
                    let Ok(rel) = file.strip_prefix(folder) else { continue };
                    let to = aside.join(rel);
                    let moved = to.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::rename(file, &to));
                    if let Err(error) = moved {
                        return Some(format!("Cestino: {error}"));
                    }
                }
                if let Err(error) = trash(&aside) {
                    return Some(format!("Cestino: {error}, i file sono in {}", aside.display()));
                }
            }
            // What is left is nobody's to remove.
            std::fs::remove_file(folder.join(media_owner::MARKER)).err().map(|error| format!("registro del proprietario: {error}"))
        })
    }
}
