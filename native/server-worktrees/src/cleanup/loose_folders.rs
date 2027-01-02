//! The folders an agent makes right under `media/`: at the end of a turn the ones
//! it wrote get an owner (`topics_server_core::media_owner`) with the list of the
//! files, and when that chat or card is over, those files go to the Trash. What it showed, what
//! anybody else cites and what the machine starts on its own stays in place.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::chat_evidence::{evidence_folder_of_chat, sessions_writing_into};
use topics_server_core::rusqlite::{self, params, types::Value as SqlValue, OptionalExtension};
use topics_server_core::{dirs, js, media_owner};

use super::card_close::{refuses_to_move, CardCloser};
use super::chat_evidence::{files_under, kept_of_loose, unpacked};
use super::disk::inside;

/// An owner that was already over when its turn ended: the host closes it again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClosedOwner {
    Card(String),
    Chat(String),
}

/// One tool call of a turn: what it was asked and what it answered.
struct Call {
    name: String,
    command: Option<String>,
    asked: String,
    answered: String,
}

struct Turn {
    since_ms: i64,
    calls: Vec<Call>,
}

/// Tools that look at a file or name it to the person: none of them makes one.
const READING_TOOLS: [&str; 9] = ["Read", "Glob", "Grep", "LS", "view_image", "open_browser_pane", "ask_user_question", "comment_task", "update_task"];
/// Programs that only read: what they name was written by somebody else.
const READING: [&str; 30] = [
    "ls", "cat", "head", "tail", "less", "more", "file", "stat", "du", "df", "wc", "grep", "rg", "find", "tree", "open", "ffprobe",
    "identify", "md5", "md5sum", "shasum", "sha256sum", "diff", "cmp", "echo", "printf", "sort", "uniq", "test", "[",
];

#[derive(PartialEq)]
enum Segment {
    Reads,
    /// `cd`, an assignment: it writes only if something else of the command does.
    Points,
    Writes,
}

fn segment_kind(segment: &str, name: &str) -> Segment {
    // A redirection writes; one that goes elsewhere by a full path says nothing of this folder.
    let redirects = segment.split('>').skip(1).any(|after| {
        let target = after.trim_start_matches(['|', ' ']).split_whitespace().next().unwrap_or_default().trim_matches(['"', '\'']);
        !target.is_empty() && !target.starts_with('&') && target != "/dev/null" && (!target.starts_with('/') || mentions(target, name))
    });
    if redirects {
        return Segment::Writes;
    }
    let mut words = segment.split_whitespace().map(|w| w.trim_start_matches(['(', '{'])).filter(|w| !w.is_empty());
    let program = words.find(|w| !matches!(*w, "then" | "do" | "else" | "time" | "nice" | "sudo") && !w.split_once('=').is_some_and(|(k, _)| !k.contains('/')));
    let Some(program) = program else { return Segment::Points };
    let program = program.rsplit('/').next().unwrap_or(program);
    match program {
        "cd" | "pushd" | "popd" | "export" | "fi" | "done" | "true" => Segment::Points,
        "find" if ["-delete", "-exec", "-fprint"].iter().any(|flag| segment.contains(flag)) => Segment::Writes,
        "sed" if !segment.split_whitespace().any(|w| w.starts_with("-i")) => Segment::Reads,
        _ if READING.contains(&program) => Segment::Reads,
        _ => Segment::Writes,
    }
}

impl Call {
    /// Whether this call can have put a file in the folder `name`, or in any.
    fn can_write(&self, name: &str) -> (bool, bool) {
        if READING_TOOLS.iter().any(|tool| self.name == *tool || self.name.ends_with(&format!("__{tool}"))) {
            return (false, false);
        }
        let Some(command) = &self.command else { return (mentions(&self.asked, name), true) };
        let command = command.replace("\\\n", " ").replace("\\ ", " ").replace('\\', "/").replace("2>&1", "").replace(">&2", "").replace("&>", ">");
        // A substitution runs something this does not look into.
        let opaque = command.contains("$(") || command.contains('`');
        let segments: Vec<(Segment, bool)> =
            command.split(['\n', ';', '&', '|']).map(|s| (segment_kind(s, name), mentions(s, name))).collect();
        let any = opaque || segments.iter().any(|(kind, _)| *kind == Segment::Writes);
        let here = segments.iter().any(|(kind, said)| *said && (opaque || *kind == Segment::Writes || (*kind == Segment::Points && any)));
        (here, any)
    }
}

fn command_of(args: &Value) -> Option<String> {
    let command = args.get("command").or_else(|| args.get("cmd"))?;
    match command {
        Value::String(text) => Some(text.clone()),
        // `["bash", "-lc", "..."]`
        Value::Array(words) => {
            let words: Vec<&str> = words.iter().filter_map(Value::as_str).collect();
            match words.as_slice() {
                [_, "-c" | "-lc", script] => Some((*script).into()),
                _ => Some(words.join(" ")),
            }
        }
        _ => None,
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

/// The files of `folder` that arrived since then, with their date.
fn arrived_since(folder: &Path, since_ms: i64) -> Vec<(String, i64)> {
    let mut files = Vec::new();
    if let Err(error) = files_under(folder, &mut files) {
        eprintln!("[loose-folders] {} not read: {error}", folder.display());
    }
    files
        .iter()
        .filter(|file| file.file_name().is_none_or(|n| n != media_owner::MARKER))
        .filter_map(|file| Some((media_owner::name_in(folder, file)?, media_owner::written_ms(file))))
        .filter(|(_, ms)| *ms >= since_ms)
        .collect()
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
        let mut turn = Turn { since_ms, calls: Vec::new() };
        for value in stored.iter().flat_map(|(blocks, calls)| [blocks, calls]) {
            let Some(text) = unpacked(value).map_err(|e| e.to_string())? else { continue };
            let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) else { continue };
            for item in items {
                let call = item.get("toolCall").unwrap_or(&item);
                if let Some(name) = call["name"].as_str() {
                    let mut said = Call { name: name.into(), command: command_of(&call["args"]), asked: String::new(), answered: String::new() };
                    strings(&call["args"], &mut said.asked);
                    strings(&call["result"], &mut said.answered);
                    turn.calls.push(said);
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
                let asked = turn.calls.iter().any(|call| mentions(&call.asked, &name));
                let wrote = turn.calls.iter().any(|call| {
                    let (here, anywhere) = call.can_write(&name);
                    here || (born && anywhere && mentions(&call.answered, &name))
                });
                let files = if wrote { arrived_since(&folder, turn.since_ms) } else { Vec::new() };
                if files.is_empty() && !asked && !(wrote && born) {
                    continue;
                }
                match media_owner::register(&folder, &key, &files) {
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
        // A record that cannot be read whole names no owner: its folder is not touched.
        for folder in media_owner::folders_of(&root.join("media"), owner) {
            let owners = media_owner::owners(&folder);
            if owners.iter().any(|other| other != owner && self.still_open(other)) || self.in_use_elsewhere(&folder) {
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

    fn empty_loose(&self, folder: &Path, owners: &[String], taken_back: &dyn Fn() -> Option<String>) -> Option<String> {
        let path = folder.to_string_lossy();
        let in_use = || taken_back().or_else(|| self.held(&path)).or_else(|| self.process_inside(&path));
        if let Some(why) = in_use().or_else(|| refuses_to_move(folder)) {
            return Some(why);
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
                match self.writers_of(owner) {
                    Ok(keys) => writers.extend(keys),
                    Err(error) => return Some(format!("lettura fallita: {error}")),
                }
            }
            let shown = match kept_of_loose(&self.db, folder, &files, &writers) {
                Ok(shown) => shown,
                Err(error) => return Some(format!("lettura fallita: {error}")),
            };
            // Only what an owner wrote and nobody has touched since: the rest stays.
            let written = media_owner::written_here(folder);
            let doomed: Vec<&PathBuf> = files.iter().filter(|f| !shown.contains(*f) && written(f)).collect();
            // Asked again: the search took its time.
            if let Some(why) = in_use() {
                return Some(why);
            }
            if doomed.len() == files.len() && owners.iter().any(|owner| media_owner::wrote_in(folder, owner)) {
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
