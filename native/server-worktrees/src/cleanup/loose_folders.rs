//! The folders an agent makes right under `media/`: at the end of a turn the ones
//! it wrote get an owner (`topics_server_core::media_owner`), and when that chat
//! or card is over, what it wrote there goes to the Trash. In doubt a file stays:
//! only a write the command itself shows makes an owner (`shell_writes.rs`), and
//! what it showed or spoke of, what anybody else cites, what a person put there and
//! what the machine starts on its own are left in place.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::chat_evidence::{evidence_folder_of_chat, sessions_writing_into};
use topics_server_core::media_owner::{self, Owner};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, OptionalExtension};
use topics_server_core::{dirs, js};
use topics_server_files::paths;

use super::card_close::CardCloser;
use super::chat_evidence::{files_under, kept_of_loose, unpacked};
use super::disk::inside;
use super::process_cwds::refuses_to_move;
use super::shell_writes::{at_home, written_by};

/// An owner that was already over when its turn ended: the host closes it again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClosedOwner {
    Card(String),
    Chat(String),
}

/// The tools that write the file they name; whatever has a `command` is a shell.
const FILE_TOOLS: [&str; 6] = ["write_file", "edit_file", "Write", "Edit", "MultiEdit", "NotebookEdit"];

/// What one turn did, as its stored rows say.
#[derive(Default)]
struct Turn {
    /// From its first call to the end of its last one, in ms.
    span: Option<(i64, i64)>,
    /// What its calls wrote, as far as their own words say.
    wrote: Vec<PathBuf>,
    /// What its calls were asked.
    asked: String,
    /// What the person and the agent told each other.
    said: String,
}

impl Turn {
    fn add(&mut self, call: &Value, home: &str) {
        let Some(name) = call["name"].as_str() else { return };
        let args = &call["args"];
        strings(args, &mut self.asked);
        let one_of = |keys: &[&str]| keys.iter().find_map(|key| args[*key].as_str());
        let wrote = match one_of(&["command", "cmd"]) {
            Some(command) => written_by(command, one_of(&["cwd", "workdir"]), home),
            None if FILE_TOOLS.contains(&name) && call["status"] != "error" => one_of(&["path", "file_path", "notebook_path"]).map(|path| at_home(path, home)).into_iter().collect(),
            None => Vec::new(),
        };
        // The file may be gone again: the folders above it still say where it was.
        self.wrote.extend(wrote.into_iter().map(PathBuf::from).map(|path| paths::real_for_new_entry(&path).unwrap_or(path)));
        // One cut by a restart has no start, and its end is when somebody noticed.
        if let (Some(from), Some(to)) = (call["startedAt"].as_i64(), call["endedAt"].as_i64()) {
            let (first, last) = self.span.unwrap_or((from, to));
            self.span = Some((first.min(from), last.max(to)));
        }
    }

    fn wrote_in(&self, folder: &Path) -> bool {
        let real = paths::real_or_same(folder);
        self.wrote.iter().any(|path| paths::is_inside(path, &real))
    }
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

fn name_of(folder: &Path) -> String {
    folder.file_name().unwrap_or_default().to_string_lossy().into_owned()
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

impl CardCloser {
    /// The turn of the last answer in this session, over or not. It began with the message
    /// before that answer: one sent while it runs has a newer row and begins nothing.
    fn last_turn(&self, session_key: &str) -> Result<Option<Turn>, String> {
        let stored = self.db.read_blocking(|c| {
            let start = "SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE session_key = ?1 AND role = 'user' AND rowid <
                 (SELECT COALESCE(MAX(rowid), 0x7fffffffffffffff) FROM messages WHERE session_key = ?1 AND role = 'assistant')";
            let from: i64 = c.query_row(start, [session_key], |r| r.get(0))?;
            let rows = c
                .prepare("SELECT content, blocks, tool_calls FROM messages WHERE session_key = ? AND rowid >= ?")?
                .query_map(params![session_key, from], |r| Ok([r.get::<_, SqlValue>(0)?, r.get(1)?, r.get(2)?]))?
                .collect::<rusqlite::Result<Vec<_>>>();
            rows
        });
        let rows = stored.map_err(|e| e.to_string())?;
        if rows.is_empty() {
            return Ok(None);
        }
        let home = dirs::home().to_string_lossy().into_owned();
        let mut turn = Turn::default();
        for [content, blocks, calls] in &rows {
            turn.said += &unpacked(content).map_err(|e| e.to_string())?.unwrap_or_default();
            turn.said.push('\n');
            for value in [blocks, calls] {
                let Some(text) = unpacked(value).map_err(|e| e.to_string())? else { continue };
                let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else { continue };
                items.iter().for_each(|item| turn.add(item.get("toolCall").unwrap_or(item), &home));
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
                // Who reads, and who runs something nobody here can read, only uses it: it
                // holds the folder while it is open, and nothing in there is its own.
                let wrote = turn.wrote_in(&folder);
                if !wrote && !mentions(&turn.asked, &name_of(&folder)) {
                    continue;
                }
                match media_owner::register(&folder, &key, turn.span.filter(|_| wrote)) {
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

    /// A chat gets its line when its turn ends: until then only what that turn says tells
    /// that somebody is in there.
    fn named_by_a_turn(&self, folder: &Path) -> Option<String> {
        let unread = |error: String| Some(format!("lettura fallita: {error}"));
        let sessions = self.db.read_blocking(|c| {
            c.prepare("SELECT session_key FROM topics WHERE session_key IS NOT NULL")?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
        });
        let sessions = match sessions {
            Ok(sessions) => sessions,
            Err(error) => return unread(error.to_string()),
        };
        let name = name_of(folder);
        sessions.iter().filter(|key| self.host.turn_running(key)).find_map(|key| match self.last_turn(key) {
            Err(error) => unread(error),
            Ok(turn) => turn
                .is_none_or(|turn| mentions(&turn.asked, &name) || mentions(&turn.said, &name) || turn.wrote_in(folder))
                .then(|| "un turno in corso la nomina".to_owned()),
        })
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
            let Some(owners) = media_owner::owners(&folder) else { continue };
            if owners.iter().any(|other| other.key != owner && self.still_open(&other.key)) || self.in_use_elsewhere(&folder) {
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

    fn empty_loose(&self, folder: &Path, owners: &[Owner], taken_back: &dyn Fn() -> Option<String>) -> Option<String> {
        let path = folder.to_string_lossy();
        let in_use = || taken_back().or_else(|| self.held(&path)).or_else(|| self.process_inside(&path)).or_else(|| self.named_by_a_turn(folder));
        if let Some(why) = in_use().or_else(|| refuses_to_move(folder)) {
            return Some(why);
        }
        if owners.iter().all(|owner| owner.turns.is_empty()) {
            return forget(folder, owners);
        }
        self.gate.remove_plain(folder, &|| {
            let trash = self.trash.as_ref()?;
            let mut files = Vec::new();
            if let Err(error) = files_under(folder, &mut files) {
                return Some(format!("lettura fallita: {error}"));
            }
            files.retain(|f| f.file_name().is_none_or(|n| n != media_owner::MARKER));
            let mut writers = Vec::new();
            for owner in owners {
                match self.writers_of(&owner.key) {
                    Ok(keys) => writers.extend(keys),
                    Err(error) => return Some(format!("lettura fallita: {error}")),
                }
            }
            let shown = match kept_of_loose(&self.db, folder, &files, &writers) {
                Ok(shown) => shown,
                Err(error) => return Some(format!("lettura fallita: {error}")),
            };
            let doomed: Vec<&PathBuf> = files.iter().filter(|f| !shown.contains(*f) && media_owner::wrote(owners, f)).collect();
            // Asked again: the search took its time.
            if let Some(why) = in_use() {
                return Some(why);
            }
            if media_owner::owners(folder).as_deref() != Some(owners) {
                return Some("un altro turno ci ha scritto nel frattempo".into());
            }
            if doomed.len() == files.len() {
                // It leaves without its record: whoever takes it out of the Trash again keeps it.
                let record = folder.join(media_owner::MARKER);
                let signed = std::fs::read(&record).unwrap_or_default();
                let error = std::fs::remove_file(&record).map_err(|e| e.to_string()).and_then(|()| trash(folder)).err()?;
                let _ = std::fs::OpenOptions::new().create(true).append(true).open(&record).and_then(|mut file| file.write_all(&signed));
                return Some(format!("Cestino: {error}"));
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
            forget(folder, owners)
        })
    }
}

/// What is left is nobody's to remove, unless somebody else signed in meanwhile.
fn forget(folder: &Path, owners: &[Owner]) -> Option<String> {
    if media_owner::owners(folder).as_deref() != Some(owners) {
        return None;
    }
    std::fs::remove_file(folder.join(media_owner::MARKER)).err().map(|error| format!("registro del proprietario: {error}"))
}
