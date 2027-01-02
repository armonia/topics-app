//! `server/services/delete-chat.ts`: DELETE A CHAT FOREVER, its messages,
//! attachments, screenshots, memory, engine transcripts and search entries.
//!
//! ORDER IS THE CONTRACT. What lives on disk goes first, and the database rows
//! only when every piece of it is gone: a failure leaves a chat that is still
//! listed, says which piece would not go, and can be deleted again.
//!
//! IN DOUBT THE FILE STAYS. What leaves the disk goes to the system's Trash, or to
//! Topics' own where there is none, and each file is checked again against what was written since the
//! scan began, right before it goes.
//!
//! A person's gesture only: no agent tool, no sweep and no scheduled job calls this.

mod cards;
mod disk;
mod files;
mod mentions;
mod rows;
mod startup;
mod tables;
mod transcripts;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::Connection;
use serde_json::{json, Map, Value};

pub use cards::{Card, CardStore};
pub use files::{ChatFiles, Decode, FileRoots};
pub use rows::subagents;
pub use rows::{is_deleted_chat, remove_rows};
pub use tables::{begin_watch, clear_watches, end_watch};
pub use transcripts::TranscriptHomes;

/// The folders a chat leaves something in.
#[derive(Debug, Clone)]
pub struct Folders {
    pub files: FileRoots,
    /// One `<topicId>.md` per chat.
    pub topic_memory: PathBuf,
    /// The legacy gateway transcripts (`sessions.json` plus one `.jsonl` each), still searched.
    pub legacy_sessions: PathBuf,
    /// The legacy per-chat message files.
    pub legacy_messages: PathBuf,
    /// Where the session tokens are.
    pub topics_home: PathBuf,
    pub transcripts: TranscriptHomes,
}

/// The chat being deleted, from its topic.
pub struct Chat<'a> {
    pub id: &'a str,
    pub session_key: &'a str,
    /// `None` when the browser is shared with other chats: a shared context names nobody's screenshots.
    pub browser_context: Option<&'a str>,
}

/// Moves a path to the Trash, whose ever it is.
pub type TrashDoor = Arc<dyn Fn(&Path) -> Result<(), String> + Send + Sync>;

/// What a deletion needs from the rest of the server.
pub trait DeletionHost {
    fn decode(&self) -> Decode;
    /// Never a deletion for good: where this machine has no Trash, the door of Topics' own.
    fn trash(&self) -> TrashDoor;
    /// That door is the one of Topics' own Trash, which only a person empties.
    fn own_trash(&self) -> bool;
    /// From here to `end_watch`, triggers record every row written where a file
    /// can be named. A watch left by a server that died is dropped by the next one.
    fn begin_watch(&self) -> Result<i64, String>;
    fn end_watch(&self, id: i64);
    fn turn_running(&self) -> bool;
    /// Stops the turn, the chat's commands and its engine process.
    fn stop_work(&self) -> Result<(), String>;
    fn memory_stores(&self) -> Result<Vec<CardStore>, String>;
    /// The auto-memory folder of the chat's working directory.
    fn memory_home(&self) -> Option<PathBuf>;
    fn session_token_file(&self) -> PathBuf;
    /// Closes the chat for every window, as archiving does (tabs, unread, asks).
    fn close_chat(&self) -> Result<(), String>;
    /// Drops what only lives in the server's memory (attention, context snapshots, checkpoints).
    fn forget(&self);
    /// [`remove_rows`] on a connection of its own.
    fn remove_rows(&self) -> Result<(), String>;
}

fn told(error: rusqlite::Error) -> String {
    error.to_string()
}

/// Everything the confirmation says at once: nothing here reads the whole database.
pub fn survey(host: &dyn DeletionHost, db: &Connection, chat: &Chat<'_>) -> Result<Map<String, Value>, String> {
    let sessions = rows::engine_sessions(db, chat.session_key).map_err(told)?;
    let ids: HashSet<&str> = sessions.iter().map(|s| s.session_id.as_str()).collect();
    let (cards, without_origin) = cards::cards_of(&host.memory_stores()?, &ids, host.memory_home().as_deref());
    let said = json!({
        "topicId": chat.id,
        "messages": rows::count_messages(db, chat.session_key).map_err(told)?,
        "openCards": rows::open_cards(db, chat.id).map_err(told)?,
        "childChats": rows::child_chats(db, chat.session_key, chat.id).map_err(told)?,
        "turnRunning": host.turn_running(),
        "subagents": rows::subagents(db, chat.session_key).map_err(told)?.0,
        "runningSubagents": rows::subagents(db, chat.session_key).map_err(told)?.1,
        // Still the system's: a page that does not know the other one says nothing false.
        "trash": !host.own_trash(),
        "ownTrash": host.own_trash(),
        "memoryCards": cards,
        "cardsWithoutOrigin": without_origin,
        "unreachableEngines": transcripts::unreachable_engines(&sessions),
    });
    Ok(said.as_object().cloned().unwrap_or_default())
}

/// Its files, apart: finding who else names them reads the whole database.
pub fn survey_files(host: &dyn DeletionHost, db: &Connection, folders: &Folders, chat: &Chat<'_>) -> Result<ChatFiles, String> {
    Ok(files::collect(db, host.decode(), &folders.files, &file_chat(chat))?.files)
}

fn file_chat<'a>(chat: &Chat<'a>) -> files::ChatRef<'a> {
    files::ChatRef { topic_id: chat.id, session_key: chat.session_key, browser_context: chat.browser_context }
}

/// The folder of a file as the confirmation says it: from `~` when it is under home.
pub fn shown_folder(folders: &Folders, path: &Path) -> String {
    let dir = path.parent().unwrap_or(path);
    match dir.strip_prefix(&folders.files.home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.to_string_lossy().replace('\\', "/")),
        Err(_) => dir.to_string_lossy().into_owned(),
    }
}

/// The name the person knows: an upload is stored behind the time it arrived.
pub fn shown_name(folders: &Folders, path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let stamped = path.starts_with(&folders.files.uploads)
        && name.len() > 14
        && name.as_bytes()[..13].iter().all(u8::is_ascii_digit)
        && name.as_bytes()[13] == b'-';
    if stamped { name[14..].to_string() } else { name }
}

/// The search still reads the legacy gateway transcripts: the chat's entry and files go. Says whether there was one.
fn remove_legacy_search_entry(trash: Option<&TrashDoor>, dir: &Path, session_key: &str) -> Result<bool, String> {
    let store = dir.join("sessions.json");
    if !disk::exists(&store) {
        return Ok(false);
    }
    let text = std::fs::read_to_string(&store).map_err(|e| format!("{}: {e}", store.display()))?;
    let mut entries: Map<String, Value> = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", store.display()))?;
    let Some(entry) = entries.shift_remove(session_key) else { return Ok(false) };
    let plain = |id: &&str| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if let Some(id) = entry["sessionId"].as_str().filter(plain) {
        disk::remove_files(trash, &[dir.join(format!("{id}.jsonl")), dir.join(format!("{id}.jsonl.gz"))], |_| Ok(false))?;
    }
    let text = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
    disk::replace_file(&store, text.as_bytes())?;
    Ok(true)
}

fn legacy_messages_file(folders: &Folders, session_key: &str) -> PathBuf {
    let plain = |c: char| if c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-') { c } else { '_' };
    folders.legacy_messages.join(format!("{}.json", session_key.chars().map(plain).collect::<String>()))
}

/// The parts in the order they are removed: the database last.
const ORDER: [&str; 6] = ["memoryCards", "files", "transcript", "memory", "search", "database"];

/// What went, and what would not.
struct Progress {
    topic_id: String,
    failures: Vec<Value>,
    removed: Vec<&'static str>,
}

impl Progress {
    fn fail(&mut self, part: &'static str, why: &str) {
        eprintln!("[delete-chat] {}: {part} would not go: {why}", self.topic_id);
        self.failures.push(json!({ "part": part, "detail": why }));
    }

    /// `done` says whether there was something of this part to remove.
    fn step(&mut self, part: &'static str, done: Result<bool, String>) {
        match done {
            Ok(true) => self.removed.push(part),
            Ok(false) => {}
            Err(why) => self.fail(part, &why),
        }
    }

    fn outcome(self, remaining: &[&str], archived: bool) -> Value {
        json!({ "failures": self.failures, "removed": self.removed, "remaining": remaining, "archived": archived })
    }
}

fn remove_cards(host: &dyn DeletionHost, sessions: &HashSet<&str>, wanted: &[(String, String)]) -> Result<bool, String> {
    if wanted.is_empty() {
        return Ok(false);
    }
    let stores = host.memory_stores()?;
    let mut any = false;
    for card in cards::cards_of(&stores, sessions, None).0 {
        let (id, file) = (card["storeId"].as_str().unwrap_or_default(), card["file"].as_str().unwrap_or_default());
        if !wanted.iter().any(|(store, name)| store == id && name == file) {
            continue;
        }
        any = true;
        if let Some(store) = stores.iter().find(|s| s.id == id) {
            cards::remove_card(store, file, Some(&host.trash()))?;
        }
    }
    Ok(any)
}

/// Removes the chat, or answers what stopped it (`DeletionOutcome`). `cards` are the
/// ones the person ticked, `confirmed` the files the confirmation listed: no other goes.
pub fn delete_forever(
    host: &dyn DeletionHost,
    db: &Connection,
    folders: &Folders,
    chat: &Chat<'_>,
    cards: &[(String, String)],
    confirmed: &HashSet<PathBuf>,
) -> Result<(), Value> {
    let mut progress = Progress { topic_id: chat.id.to_string(), failures: Vec::new(), removed: Vec::new() };
    let stopped = host.stop_work().and_then(|()| {
        // A sub-agent born while the turn was stopping: the route refused those there before.
        match (host.turn_running(), rows::subagents(db, chat.session_key).map_err(told)?.1) {
            (true, _) => Err("the running turn did not stop".into()),
            (false, 0) => Ok(()),
            _ => Err("a sub-agent of this chat is still working".into()),
        }
    });
    // Read before anything goes: the cards and the transcripts are told apart by the sessions.
    let sessions = match stopped.and_then(|()| rows::engine_sessions(db, chat.session_key).map_err(told)) {
        Ok(sessions) => sessions,
        Err(why) => {
            progress.fail("turn", &why);
            return Err(progress.outcome(&ORDER, false));
        }
    };
    let ids: HashSet<&str> = sessions.iter().map(|s| s.session_id.as_str()).collect();
    let trash = host.trash();
    let seen = file_chat(chat);
    let watch = host.begin_watch();
    // Read before anything goes: a scan that cannot tell who else names a file leaves the whole chat as it is.
    let mut scan = match watch.clone().and_then(|_| files::collect(db, host.decode(), &folders.files, &seen)) {
        Ok(scan) => scan,
        Err(why) => {
            if let Ok(id) = watch {
                host.end_watch(id);
            }
            progress.fail("files", &why);
            let untouched: Vec<&str> = ORDER.into_iter().filter(|part| *part != "files").collect();
            return Err(progress.outcome(&untouched, false));
        }
    };
    progress.step("memoryCards", remove_cards(host, &ids, cards));

    let mut going: Vec<PathBuf> = scan.files.own.iter().filter(|p| confirmed.contains(*p)).cloned().collect();
    // Asked right before each file: what was written meanwhile may name it.
    let gone = disk::remove_files(Some(&trash), &going, |path| Ok(scan.recheck(db, host.decode(), &seen)?.contains(path)));
    let gone = gone.and_then(|kept| {
        going.retain(|p| !kept.contains(p));
        folders.files.of_chat(chat.id).iter().try_for_each(|dir| disk::remove_empty_folders(dir))?;
        Ok(!going.is_empty())
    });
    if let Ok(id) = watch {
        host.end_watch(id);
    }
    let stuck = gone.is_err();
    progress.step("files", gone);
    if let (true, false, Some(failure)) = (stuck, going.is_empty(), progress.failures.last_mut()) {
        failure["total"] = going.len().into();
        failure["gone"] = going.iter().filter(|p| !disk::exists(p)).count().into();
    }

    progress.step("transcript", transcripts::remove_transcripts(&folders.transcripts, &sessions, Some(&trash)));

    let remove_all = |door: Option<&TrashDoor>, paths: &[PathBuf]| {
        let had = paths.iter().any(|p| disk::exists(p));
        disk::remove_files(door, paths, |_| Ok(false)).map(|_| had)
    };
    progress.step("memory", remove_all(Some(&trash), &[folders.topic_memory.join(format!("{}.md", chat.id))]));
    progress.step("search", remove_legacy_search_entry(Some(&trash), &folders.legacy_sessions, chat.session_key).and_then(|entry| {
        let messages = remove_all(Some(&trash), &[legacy_messages_file(folders, chat.session_key)])?;
        // A secret, not something to restore: never to the Trash.
        let token = remove_all(None, &[host.session_token_file()])?;
        Ok(messages || token || entry)
    }));
    if !progress.failures.is_empty() {
        return Err(progress.outcome(&["database"], false));
    }

    if let Err(why) = host.close_chat() {
        progress.fail("database", &why);
        return Err(progress.outcome(&[], false));
    }
    host.forget();
    if let Err(why) = host.remove_rows() {
        progress.fail("database", &why);
        return Err(progress.outcome(&[], true));
    }
    Ok(())
}
