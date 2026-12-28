//! An archived chat's evidence folder goes (`closeChat` of
//! `server/services/card-close-cleanup.ts`): the same questions a closed card's
//! folder passes, then what the chat showed is kept and the rest goes to the Trash.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use topics_server_chat::api::keep_shown_evidence;
use topics_server_core::chat_evidence::{chat_attachments_dir, chat_evidence_dir, sessions_writing_into};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_prompt::StreamRegistry;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_worktrees::api as wt;

use super::worktrees::gate::{cleanup_mode_now, trash_door};
use crate::App;

/// Waits before each attempt. Their sum stays under a minute.
const DELAYS: [u64; 3] = [1, 10, 35];

static PENDING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Where a removed folder goes, and whether this round may only list. A test
/// registers its own; the server asks the machine.
pub(super) struct Doors {
    pub trash: Option<wt::TrashDoor>,
    pub list_only: bool,
    pub read_processes: fn() -> Result<Vec<wt::ProcessCwd>, String>,
}

fn doors(app: &App) -> Arc<Doors> {
    app.services.find::<Doors>().unwrap_or_else(|| Arc::new(Doors { trash: trash_door(), list_only: cleanup_mode_now(&app.ctx.db).mode == wt::GcMode::List, read_processes: wt::read_open_paths }))
}

fn claim(topic_id: &str) -> bool {
    PENDING.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashSet::new).insert(topic_id.to_string())
}

fn release(topic_id: &str) {
    if let Some(pending) = PENDING.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
        pending.remove(topic_id);
    }
}

fn archived(db: &Connection, topic_id: &str) -> bool {
    db.query_row("SELECT archived FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, Option<i64>>(0))
        .optional()
        .ok()
        .flatten()
        .flatten()
        .is_some_and(|a| a != 0)
}

/// Never fails the archive. Call on a thread of the runtime, or one that entered it.
pub(crate) fn schedule(app: &Arc<App>, topic_id: &str) {
    if topic_id.is_empty() || !chat_evidence_dir(&app.ctx.data_dir, topic_id).exists() {
        return;
    }
    // A quiet copy shares the folders with the real server: it removes none.
    if quiet_skip("evidence of an archived chat", &topics_server_shared::api::process_env()) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    if !claim(topic_id) {
        return;
    }
    let (app, id) = (app.clone(), topic_id.to_string());
    runtime.spawn(async move {
        let mut why = None;
        for delay in DELAYS {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            let (app, id) = (app.clone(), id.clone());
            why = match tokio::task::spawn_blocking(move || clean(&app, &id)).await {
                Ok(Ok(())) => None,
                Ok(Err(why)) => Some(why),
                Err(error) => Some(error.to_string()),
            };
            if why.is_none() {
                break;
            }
        }
        if let Some(why) = why {
            eprintln!("[chat-archive] evidence of {id} stays: {why}");
        }
        release(&id);
    });
}

/// `Ok`: the folder is gone, or the chat is open again and it is its own.
fn clean(app: &Arc<App>, topic_id: &str) -> Result<(), String> {
    let dir = chat_evidence_dir(&app.ctx.data_dir, topic_id);
    let (open, sessions) = app
        .ctx
        .db
        .read_blocking(|db| Ok((!archived(db, topic_id), sessions_writing_into(db, topic_id)?)))
        .map_err(|e| e.to_string())?;
    if open || !dir.exists() {
        return Ok(());
    }
    if let Some(streams) = app.services.find::<Mutex<StreamRegistry>>() {
        let streams = streams.lock().unwrap_or_else(PoisonError::into_inner);
        if sessions.iter().any(|key| streams.is_streaming(key).is_some()) {
            return Err("a turn is still running".into());
        }
    }
    let doors = doors(app);
    if doors.list_only {
        return Err("cleanup is set to list only".into());
    }
    let trash = doors.trash.clone().ok_or("this system has no Trash")?;
    if let Some(process) = (doors.read_processes)()?.into_iter().find(|p| Path::new(&p.cwd).starts_with(&dir)) {
        return Err(format!("a process is inside the folder: {}", process.command));
    }
    let attachments = chat_attachments_dir(&app.ctx.data_dir, topic_id);
    let (id, from) = (topic_id.to_string(), dir.clone());
    let runtime = tokio::runtime::Handle::current();
    runtime
        .block_on(app.ctx.db.write(move |db| Ok(keep_shown_evidence(db, &id, &from, &attachments))))
        .map_err(|e| e.to_string())??;
    trash(&dir).map_err(|e| e.to_string())?;
    if dir.exists() { Err("the folder is still there".into()) } else { Ok(()) }
}

/// The folders whose chat is archived already: the closer leaves every other one.
pub(crate) fn leftovers(app: &Arc<App>) {
    let root = chat_evidence_dir(&app.ctx.data_dir, "");
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for id in entries.flatten().filter_map(|e| e.file_name().into_string().ok()) {
        if app.ctx.db.read_blocking(|db| Ok(archived(db, &id))).unwrap_or(false) {
            schedule(app, &id);
        }
    }
}
