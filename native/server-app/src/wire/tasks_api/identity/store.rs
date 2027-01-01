//! `ctx` of the task routes: topics, streams, machines, worktrees, paths, images.

use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_chat_around::ports::TopicPorts;
use topics_server_chat_around::utils::{paths, topics, Roots};
use topics_server_core::dirs;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_fleet::machine::store::MachineStore;
use topics_server_native_agent::tools::shape;
use topics_server_prompt::StreamRegistry;
use topics_server_tasks_api::{Answer, PortError};

use crate::wire::capacity::peaks::app_data_dir;
use crate::wire::tasks_api::{not_wired, Env};
use crate::wire::worktrees::trash_door;
use crate::App;
use topics_server_prompt::service::PromptService;
use topics_server_worktrees::lifecycle::WorktreeManager;

struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(topics_server_chat::checks::global_orchestrator_session::list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(topics_server_chat::external::chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        topics_server_chat::external::chat_tools::read_chat_tools(Some(db), session_key)
    }
}

fn database(error: impl std::fmt::Display) -> PortError {
    PortError::new(error.to_string())
}

pub(super) fn read<T>(env: &Env, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, PortError> {
    env.app.ctx.db.read_blocking(query).map_err(database)
}

/// On the one writer. Blocks: the ports run on a blocking thread of the runtime.
pub(super) fn write<T: Send + 'static>(env: &Env, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, PortError> {
    let runtime = tokio::runtime::Handle::try_current().map_err(database)?;
    runtime.block_on(env.app.ctx.db.write(change)).map_err(database)
}

pub(super) fn topic_by_id(env: &Env, id: &str) -> Answer {
    read(env, |db| topics::topic_by_id(db, &Topics, id)).map(|t| t.unwrap_or(Value::Null))
}

pub(super) fn topic_by_session_key(env: &Env, session_key: &str) -> Answer {
    read(env, |db| topics::topic_by_session_key(db, &Topics, session_key)).map(|t| t.unwrap_or(Value::Null))
}

/// `archiveTopicFully` for a discarded attempt, with its turn checkpoints.
pub(super) fn archive_topic_fully(env: &Env, id: &str) -> Answer {
    let topic = topic_by_id(env, id)?;
    crate::wire::chat_api::archive_for_system(&env.app, id, "attempt-reap").map_err(PortError::new)?;
    let text = |key: &str| topic[key].as_str().unwrap_or_default().to_string();
    let (project, session) = (text("projectPath"), text("sessionKey"));
    if !project.is_empty() {
        // Not awaited, as the other roads do.
        std::thread::spawn(move || topics_server_projects::drop_turn_checkpoints(&project, &session));
    }
    Ok(Value::Null)
}

/// The turn in flight is memory of the chat area: its registry, if it put it here.
pub(super) fn stream(env: &Env, session_key: &str) -> Answer {
    let Some(streams) = env.app.services.find::<Mutex<StreamRegistry>>() else {
        // The chat area has registered no streams, so no turn can be running in this process.
        return Ok(Value::Null);
    };
    let streams = streams.lock().unwrap_or_else(|p| p.into_inner());
    Ok(streams.is_streaming(session_key).map_or(Value::Null, |s| {
        json!({
            "sessionKey": s.session_key, "startedAt": s.started_at, "isThinking": s.is_thinking,
            "lastActivity": s.last_activity, "content": s.content, "thinking": s.thinking, "messageId": s.message_id,
        })
    }))
}

pub(super) fn message_by_id(env: &Env, id: &str) -> Answer {
    let prompt = env.app.services.find::<PromptService>().ok_or_else(|| not_wired("server-prompt::PromptService"))?;
    let found = env.app.ctx.db.read_blocking(|db| Ok(prompt.thread(db).get_message_by_id(id).map_err(|e| e.to_string()))).map_err(database)?;
    Ok(found.map_err(PortError::new)?.map_or(Value::Null, Value::Object))
}

/// Git, setup and ports of a losing attempt's checkout go with the row: the manager's work.
pub(super) fn worktree_delete(env: &Env, id: &str) -> Answer {
    let manager = env.app.services.find::<WorktreeManager>().ok_or_else(|| not_wired("server-worktrees::WorktreeManager::delete_to_trash"))?;
    manager.delete_to_trash(id, Some(trash_door(&env.app.ctx.db))).map(|done| json!(done)).map_err(|e| PortError::new(e.to_string()))
}

fn machines(env: &Env, what: &str) -> Result<(std::sync::Arc<MachineStore>, tokio::runtime::Handle), PortError> {
    let store = env.app.services.find::<MachineStore>().ok_or_else(|| not_wired(what))?;
    Ok((store, tokio::runtime::Handle::try_current().map_err(database)?))
}

pub(super) fn machine_get(env: &Env, id: &str) -> Answer {
    let (store, runtime) = machines(env, "server-fleet::MachineStore::get")?;
    let found = runtime.block_on(store.get(id)).map_err(|e| PortError::new(format!("{e:?}")))?;
    serde_json::to_value(found).map_err(database)
}

/// `machineStore.upsertLocal().id`.
pub(in crate::wire::tasks_api) fn local_machine_id(env: &Env) -> Result<String, PortError> {
    let (store, runtime) = machines(env, "server-fleet::MachineStore::upsert_local")?;
    let local = runtime.block_on(store.upsert_local()).map_err(|e| PortError::new(format!("{e:?}")))?;
    local.id.as_str().map(str::to_string).ok_or_else(|| PortError::new("the local machine has no id"))
}

/// `isNodeCard`: the card's agent lives on a paired computer. A store failure reads as no, as in Bun.
pub(super) fn is_node_card(env: &Env, task: &Value) -> Answer {
    let Some(machine) = task["machineId"].as_str().filter(|m| !m.is_empty()) else { return Ok(json!(false)) };
    machines(env, "server-fleet::MachineStore::upsert_local")?;
    let Ok(local) = local_machine_id(env) else { return Ok(json!(false)) };
    if machine == local {
        return Ok(json!(false));
    }
    let found = machine_get(env, machine).unwrap_or(Value::Null);
    Ok(json!(found["baseUrl"].as_str().is_some_and(|url| !url.is_empty())))
}

/// `worktreeStore.get`, the fields of `Worktree` of `shared/types.ts`.
pub(super) fn worktree_get(env: &Env, id: &str) -> Answer {
    read(env, |db| {
        db.query_row("SELECT id, project_id, name, branch_name, base_ref, mode, abs_path, status FROM worktrees WHERE id = ?", [id], |r| {
            let text = |i: usize| r.get::<_, Option<String>>(i);
            Ok(json!({
                "id": text(0)?, "projectId": text(1)?, "name": text(2)?, "branchName": text(3)?,
                "baseRef": text(4)?, "mode": text(5)?, "absPath": text(6)?, "status": text(7)?,
            }))
        })
        .optional()
    })
    .map(|w| w.unwrap_or(Value::Null))
}

pub(super) fn project_store_path(env: &Env, id: &str) -> Answer {
    read(env, |db| db.query_row("SELECT path FROM projects WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional())
        .map(|path| json!(path.flatten()))
}

/// `getTerminalSessionById(id)?.cwd`: Bun asks its live roster, whose rows are the `active` ones.
pub(super) fn terminal_session_cwd(env: &Env, session_key: &str) -> Answer {
    read(env, |db| {
        db.query_row("SELECT cwd FROM terminal_sessions WHERE id = ? AND status = 'active'", [session_key], |r| r.get::<_, Option<String>>(0))
            .optional()
    })
    .map(|cwd| json!(cwd.flatten()))
}

/// The folders `createAppContext` allows media from.
fn roots(env: &Env) -> Roots {
    app_roots(&env.app)
}

fn app_roots(app: &App) -> Roots {
    let state = dirs::state_dir(&app.root);
    let context = state.join("context-files");
    Roots::new(&state, context, app_data_dir(app), dirs::topics_home(), dirs::home(), None)
}

/// The allowlist of attachments, for a route outside the tasks router.
pub(crate) fn media_allowed(app: &App, path: &str) -> bool {
    !path.is_empty() && paths::is_path_allowed(path, &app_roots(app))
}

pub(super) fn is_path_allowed(env: &Env, path: &str) -> bool {
    !path.is_empty() && paths::is_path_allowed(path, &roots(env))
}

pub(super) fn file_size(path: &str) -> Value {
    json!(std::fs::metadata(path).ok().map(|m| m.len()))
}

pub(super) fn image_shape_of(path: &str) -> Value {
    json!(shape::shape_of_file(Path::new(path)))
}

/// `isBlankLikeImage`: a raster below 0.01 bytes per pixel shows nothing.
pub(super) fn is_blank_like(image: &Value) -> bool {
    let number = |k: &str| image[k].as_f64().unwrap_or(0.0);
    let (bytes, pixels) = (number("bytes"), number("width") * number("height"));
    pixels > 0.0 && bytes > 0.0 && image["vector"] != json!(true) && bytes / pixels < 0.01
}

/// `isPreviewablePath` of `shared/media-kind.ts`: an image or a video, before `?`, `#` or the end.
pub(super) fn is_previewable(path: &str) -> bool {
    const KINDS: [&str; 11] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "webm", "mp4", "mov", "m4v"];
    path.match_indices('.').any(|(at, _)| {
        let tail = &path[at + 1..];
        let end = tail.find(['?', '#']).unwrap_or(tail.len());
        KINDS.iter().any(|k| tail[..end].eq_ignore_ascii_case(k))
    })
}

#[cfg(test)]
mod tests {
    use crate::App;
use super::*;

    #[test]
    fn previewable_and_blank_as_in_bun() {
        for yes in ["/a/b.PNG", "/a/b.webm?x=1", "/a/b.svg#f", "/a.png?v.txt"] {
            assert!(is_previewable(yes), "{yes}");
        }
        for no in ["/a/b.pdf", "/a/b.png.exe", "png", ""] {
            assert!(!is_previewable(no), "{no}");
        }
        assert!(is_blank_like(&json!({ "bytes": 46, "width": 100, "height": 100, "vector": false })));
        assert!(!is_blank_like(&json!({ "bytes": 46, "width": 100, "height": 100, "vector": true })));
    }
}
