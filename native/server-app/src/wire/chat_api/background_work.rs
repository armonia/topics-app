//! The live side of `providers/background_probes.rs`: the Claude engine as the
//! provider probe and the command registry as `CommandWork`.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_claude_code::api::{AbortReason as EngineStop, ClaudeCode};
use topics_server_claude_code::engine::ClaudeCodeProvider;
use topics_server_providers::api::AbortReason;
use topics_server_providers::openai::background_probes::{self as probes, TurnStatusRow};
use topics_server_providers::openai::ports::{BackgroundProbe, BackgroundWorkDetail, CommandWork, ProbeFailed};

use crate::wire::claude_code::ClaudeCodeEngine;
use crate::App;

/// Only claude-code leaves work running after its turn.
struct EngineProbe(ClaudeCodeProvider);

#[async_trait::async_trait]
impl BackgroundProbe for EngineProbe {
    fn has_background_work(&self, session_key: &str) -> Result<bool, ProbeFailed> {
        Ok(ClaudeCode::has_background_work(&self.0, session_key))
    }

    fn has_task_work(&self, session_key: &str) -> Result<bool, ProbeFailed> {
        Ok(self.0.has_task_work(session_key))
    }

    fn background_work_detail(&self, session_key: &str) -> Result<Option<BackgroundWorkDetail>, ProbeFailed> {
        ClaudeCode::background_work_detail(&self.0, session_key).map(serde_json::from_value).transpose().map_err(|error| {
            eprintln!("[background] unreadable work of {session_key}: {error}");
            ProbeFailed
        })
    }

    fn background_session_keys(&self) -> Result<Vec<String>, ProbeFailed> {
        Ok(self.0.background_session_keys())
    }

    fn can_abort(&self) -> bool {
        true
    }

    async fn abort(&self, session_key: &str, reason: AbortReason) -> Result<(), ProbeFailed> {
        let reason = match reason {
            AbortReason::User => EngineStop::User,
            AbortReason::Watchdog => EngineStop::Watchdog,
            AbortReason::ServerShutdown => EngineStop::ServerShutdown,
            AbortReason::Stall => EngineStop::Stall,
            AbortReason::Superseded => EngineStop::Superseded,
            AbortReason::WallClock => EngineStop::WallClock,
        };
        ClaudeCode::abort(&self.0, session_key, reason).await;
        Ok(())
    }
}

fn registered(app: &App) -> Vec<Arc<dyn BackgroundProbe>> {
    let engine = app.services.find::<ClaudeCodeEngine>().and_then(|e| e.get());
    engine.map(|e| Arc::new(EngineProbe(e)) as Arc<dyn BackgroundProbe>).into_iter().collect()
}

/// `lastSignalAt` is a float in the engine's type and a whole number on the wire.
fn whole_signal(row: &mut Value) {
    if let Some(at) = row.get("lastSignalAt").and_then(Value::as_f64).filter(|at| at.fract() == 0.0) {
        row["lastSignalAt"] = json!(at as i64);
    }
}

/// `withBackgroundWork` over the turn rows of `/api/topics/streaming`. The turn
/// rows keep the values they came with and only gain `background`.
pub(super) fn with_background_work(
    app: &App,
    mut sessions: Vec<Value>,
    topic_of: &probes::TopicOf<'_>,
    commands: Option<&dyn CommandWork>,
) -> Vec<Value> {
    let turns: Vec<TurnStatusRow> = sessions.iter().filter_map(|row| serde_json::from_value(row.clone()).ok()).collect();
    for row in probes::with_background_work(&registered(app), &turns, topic_of, commands) {
        let row = serde_json::to_value(row).unwrap_or_else(|_| Value::Object(Map::new()));
        if row["state"] == "background" {
            let mut row = row;
            whole_signal(&mut row);
            sessions.push(row);
        } else if let Some(mut detail) = row.get("background").cloned() {
            whole_signal(&mut detail);
            if let Some(turn) = sessions.iter_mut().find(|t| t["sessionKey"] == row["sessionKey"]) {
                turn["background"] = detail;
            }
        }
    }
    sessions
}

/// The Stop of a chat with no turn open: the work its last turn left running.
pub(super) fn stop_background_only(app: &App, session_key: &str, cause: &str, on_stopped: impl FnOnce()) -> Option<Value> {
    // Only these two causes are for background work; `stopBackgroundWork` refuses the rest.
    let reason = match cause {
        "user" => AbortReason::User,
        "superseded" => AbortReason::Superseded,
        _ => return None,
    };
    let probes_now = registered(app);
    // The abort runs on a blocking thread of the runtime.
    let stopped = tokio::runtime::Handle::current().block_on(probes::stop_background_only(&probes_now, session_key, reason, on_stopped));
    stopped.and_then(|answer| serde_json::to_value(answer).ok())
}
