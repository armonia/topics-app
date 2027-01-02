//! `cutLiveTurn` of `server/routes/tasks-land.ts`: stops the agent of a card and
//! closes its running attempts, without touching the status.

use serde_json::{json, Value};
use topics_server_chat::ports::HeadlessHost;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_fleet::ports::processes::{AgentSessions, BoxFuture};
use topics_server_fleet::processes::misc::kill_agent_process_tree;
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_tasks::pure::board_base::is_agent_working;
use topics_server_tasks::side::runs::attempts::{self, FinishAttemptPatch};
use topics_server_tasks::TaskError;
use topics_server_tasks_api::{Answer, PortError};

use super::{not_wired, Env};
use crate::wire::chat::Headless;

/// The CLI of a session, and the freezer that may be holding its commands.
struct Sessions(std::sync::Arc<crate::App>);

impl AgentSessions for Sessions {
    fn cli_pid(&self, session_key: &str) -> Option<u32> {
        topics_server_providers::core::procs::session_cli_pid(session_key)
    }
    fn release_swap_freeze<'a>(&'a self, session_key: &'a str) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            if let Some(hold) = self.0.services.find::<SwapFreezeHold>() {
                hold.release_swap_freeze(session_key);
            }
        })
    }
}

/// The processes of a session's CLI, stopped. The land of a card asks it too.
pub(in crate::wire) async fn kill_tree(app: std::sync::Arc<crate::App>, session_key: &str) {
    kill_agent_process_tree(&Sessions(app), session_key).await;
}

fn session_key(topic_id: &str) -> String {
    format!("topic:{}", topic_id.chars().take(8).collect::<String>())
}

/// `false`: there was nothing to cut. The caller has already written what must
/// stay true, or the end of the turn resumes the agent.
pub(super) fn cut_live_turn(env: &Env, task: &Value, reason: &str, cause: &str) -> Answer {
    let id = task["id"].as_str().unwrap_or("").to_string();
    let streaming = |key: &str| -> Result<bool, PortError> { Ok(!super::super::call(env, "stream_of", vec![json!(key)])?.is_null()) };
    let assigned = task["assignedTopicId"].as_str().filter(|t| !t.is_empty());
    let running: Vec<attempts::TaskAttempt> = env
        .board()
        .read(|svc| attempts::list(svc.db, &id))
        .map_err(|e: TaskError| PortError::new(e.message))?
        .into_iter()
        .filter(|a| a.state == "running")
        .collect();
    let mut keys: Vec<String> = Vec::new();
    for topic in assigned.into_iter().chain(running.iter().filter_map(|a| a.topic_id.as_deref()).filter(|t| !t.is_empty())) {
        let key = session_key(topic);
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    let mut live = is_agent_working(task["dispatchState"].as_str());
    for key in &keys {
        live = live || streaming(key)?;
    }
    if !live {
        return Ok(json!(false));
    }
    if let Some(dispatcher) = env.app.services.find::<Handle>() {
        // A grace timer still pending on a queued card.
        dispatcher.on_leave_todo(&id);
    }
    for attempt in running {
        let (id, patch) = (attempt.id, FinishAttemptPatch { state: "failed".into(), error: Some(reason.into()), ..Default::default() });
        // Cutting the turn counts more than the row.
        if let Err(error) = env.board().write(move |svc| attempts::finish(svc.db, svc.ports, &id, &patch).map(drop)) {
            eprintln!("[tasks] attempt not closed: {}", error.message);
        }
    }
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
    let headless = env.app.services.find::<Headless>();
    if headless.is_none() && !keys.is_empty() {
        not_wired("server-app::wire::chat::Headless");
    }
    // Started, not waited for: the answer to the click does not depend on how long an agent takes to die.
    let (app, cause) = (env.app.clone(), cause.to_string());
    runtime.spawn(async move {
        let sessions = Sessions(app);
        let aborts = keys.clone();
        let kill = async {
            for key in &keys {
                kill_agent_process_tree(&sessions, key).await;
            }
        };
        let abort = async {
            let Some(headless) = headless else { return };
            let work = tokio::task::spawn_blocking(move || {
                for key in &aborts {
                    if let Err(error) = headless.abort(key, &cause) {
                        eprintln!("[tasks] turn of {key} not aborted: {error}");
                    }
                }
            });
            let _ = work.await;
        };
        // Tree first, turn second: the pid is read before the abort forgets it,
        // and the abort does not wait for a tree that is slow to die.
        tokio::join!(biased; kill, abort);
    });
    Ok(json!(true))
}
