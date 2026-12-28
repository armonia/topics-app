//! The "Board services" ports: duplicate gate, card services, review and land
//! gates, scheduled cards, mail, projects and board settings.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_tasks::{TaskError, TaskService};
use topics_server_tasks_api::{Answer, PortError};

use super::{arg, not_wired, Env};
use crate::wire::tasks::Board;

/// A struct of a crate as the value the routes read.
macro_rules! value {
    ($out:expr) => {
        serde_json::to_value($out).map_err(|e| topics_server_tasks_api::PortError::new(e.to_string()))
    };
}

mod autonomy;
mod cards;
mod mail;
mod owners;
mod projects;
pub(super) mod entry_ci;
mod review;
pub(crate) use review::{checks_refusal, queue_gate};
mod settings;

/// `None`: not a port of this group.
pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    cards::call(env, name, args)
        .or_else(|| review::call(env, name, args))
        .or_else(|| mail::call(env, name, args))
        .or_else(|| owners::call(env, name, args))
        .or_else(|| (name == "board_autonomy").then(|| autonomy::board_autonomy(env, first(args))))
        .or_else(|| projects::call(env, name, args))
        .or_else(|| settings::call(env, name, args))
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn filled(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

fn failed(error: impl std::fmt::Display) -> PortError {
    PortError::new(error.to_string())
}

fn task_error(error: TaskError) -> PortError {
    let mut out = PortError::new(error.message);
    out.name = "TaskServiceError".into();
    out.code = Some(error.code);
    out
}

/// An input object of a route without its `null` keys, which is how the structs
/// of the crates spell "not given".
fn given(v: &Value) -> Value {
    let mut object = v.as_object().cloned().unwrap_or_default();
    object.retain(|_, v| !v.is_null());
    Value::Object(object)
}

fn read<T>(env: &Env, f: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Result<T, PortError> {
    env.app.ctx.db.read_blocking(f).map_err(failed)
}

/// On the one writer. The ports are called off the async threads.
fn write<T: Send + 'static>(env: &Env, f: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T> + Send + 'static) -> Result<T, PortError> {
    tokio::runtime::Handle::current().block_on(env.app.ctx.db.write(f)).map_err(failed)
}

/// The card service on the writer's connection, for what takes both. Through
/// [`Board::write`], which marks the thread: a port that would write on its own
/// waits for this one instead of deadlocking on the one writer.
fn with_service<T: Send + 'static>(
    env: &Env,
    f: impl FnOnce(&Connection, &TaskService, &Board) -> Result<T, TaskError> + Send + 'static,
) -> Result<T, PortError> {
    let board: Arc<Board> = env.board();
    let ports = board.clone();
    board.write(move |svc| f(svc.db, svc, &ports)).map_err(task_error)
}

/// One column of the settings row.
fn app_setting(env: &Env, column: &'static str) -> Result<Option<String>, PortError> {
    let row = read(env, move |c| c.query_row(&format!("SELECT {column} FROM app_settings WHERE id = 1"), [], |r| r.get::<_, Option<String>>(0)).optional())?;
    Ok(row.flatten())
}

/// The checkout of a board project (`boardRepoPath`): the registered project,
/// else the known folder with that board id.
fn board_repo_path(env: &Env, board_id: &str) -> Result<Option<String>, PortError> {
    if board_id.is_empty() {
        return Ok(None);
    }
    let id = board_id.to_string();
    let stored = read(env, move |c| {
        let store = projects::identity(c, &id).store_id;
        c.query_row("SELECT path FROM projects WHERE id = ?1", [store], |r| r.get::<_, Option<String>>(0)).optional()
    })?
    .flatten();
    if stored.is_some() {
        return Ok(stored);
    }
    let dirs = super::call(env, "list_project_dirs", Vec::new())?;
    Ok(dirs
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .find(|d| topics_server_tasks::pure::board_base::project_id_for_path(d) == board_id)
        .map(String::from))
}

/// Exit code and stdout of `git -C <repo> <args>`; `None` when it could not run in time.
fn git(repo: &str, args: &[&str], limit_secs: u64) -> Option<(i32, String)> {
    let mut command = tokio::process::Command::new("git");
    command.arg("-C").arg(repo).args(args).env("GIT_TERMINAL_PROMPT", "0").stdin(std::process::Stdio::null()).kill_on_drop(true);
    let run = async move { tokio::time::timeout(std::time::Duration::from_secs(limit_secs), command.output()).await };
    let out = tokio::runtime::Handle::current().block_on(run).ok()?.ok()?;
    Some((out.status.code()?, String::from_utf8_lossy(&out.stdout).into_owned()))
}

fn object(pairs: impl IntoIterator<Item = (&'static str, Value)>) -> Value {
    Value::Object(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect::<Map<_, _>>())
}

/// The card as the routes read it, or `null`.
fn card(env: &Env, task_id: &str, project_id: Option<&str>) -> Result<Value, PortError> {
    let detail = env.board().read(|svc| svc.get(task_id, project_id)).map_err(task_error)?;
    match detail {
        Some(detail) => value!(detail.task),
        None => Ok(Value::Null),
    }
}

fn missing(what: &str) -> Answer {
    Err(not_wired(what))
}

/// `args[0]` as text: most ports take one id.
fn first(args: &[Value]) -> &str {
    text(arg(args, 0))
}

fn empty_object() -> Value {
    json!({})
}
