//! `CardPorts` for the board. None of them gets a connection.

use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_tasks::ports::CardPorts;
use topics_server_tasks::side::cards::pull_request::Ran;
use topics_server_tasks::side::runs::attempts;

use super::Board;

/// `SPAWN_TIMEOUT.query`.
const COMMAND_DEADLINE: Duration = Duration::from_secs(30);

fn refused(what: &str) -> String {
    let line = format!("not wired: {what}");
    eprintln!("[tasks] {line}");
    line
}

impl CardPorts for Board {
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn record_activity(&self, entry: Value) {
        use topics_server_db::activity_log::{log_activity, Entry, Level};
        let text = |key: &str| entry[key].as_str().map(str::to_string);
        let row = Entry {
            category: text("category").unwrap_or_default(),
            level: Some(match entry["level"].as_str() {
                Some("warn") => Level::Warn,
                Some("error") => Level::Error,
                _ => Level::Info,
            }),
            title: text("title").unwrap_or_default(),
            detail: text("detail"),
            entity_type: text("entityType"),
            entity_id: text("entityId"),
            actor: text("actor"),
            session_key: text("sessionKey"),
            metadata: entry["metadata"].as_object().cloned(),
        };
        self.later("activity log", move |db| log_activity(db, &topics_server_db::SystemEnv, &row));
    }

    fn insert_chat_message(&self, _row: Value) -> Result<(), String> {
        Err(refused("server_chat messages insert"))
    }

    fn local_machine_id(&self) -> Result<Option<String>, String> {
        Err(refused("server_fleet::machine::store upsert_local"))
    }

    fn machine_base_url(&self, machine_id: &str) -> Result<Option<String>, String> {
        self.side(|c| c.query_row("SELECT base_url FROM machines WHERE id = ?", [machine_id], |r| r.get::<_, Option<String>>(0)).optional())
            .map(Option::flatten)
            .ok_or_else(|| "database".into())
    }

    fn machine_seats(&self, _machine: &Value, _running: i64) -> i64 {
        // No seat: nothing is placed on a machine nobody measured.
        refused("server_capacity::overflow::machines effective_slots");
        0
    }

    fn model_skip_ms(&self) -> i64 {
        topics_server_capacity::overflow::machines::MODEL_SKIP_MS as i64
    }

    fn delegated_delete(&self, _path: &str) -> Value {
        json!({ "status": 501, "error": refused("server_tasks_api delegated delete (stop cause superseded)") })
    }

    fn attempts_of(&self, task_id: &str) -> Result<Vec<Value>, String> {
        let rows = self.side(|c| Ok(attempts::list(c, task_id))).ok_or("database")?.map_err(|e| e.to_string())?;
        Ok(rows.into_iter().map(|a| json!({ "error": a.error, "summary": a.summary })).collect())
    }

    fn is_chat_busy(&self, _session_key: &str) -> bool {
        refused("server_chat turn state");
        false
    }

    fn session_key_of_topic(&self, topic_id: &str) -> Option<String> {
        self.side(|c| c.query_row("SELECT session_key FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, Option<String>>(0)).optional())??
    }

    fn can_wake(&self, _session_key: &str, _task_id: &str) -> String {
        // "row": the news is written in the thread and no turn is started.
        refused("server_chat canWakeLaunchingChat");
        "row".into()
    }

    fn paused_project(&self, _session_key: &str) -> Option<String> {
        refused("server_shared::services::project_pause pausedProjectOf");
        None
    }

    fn hold_until_resumed(&self, _project_id: &str, _session_key: &str) {
        refused("server_shared::services::project_pause holdUntilResumed");
    }

    fn post_chat(&self, _body: Value) -> Option<u16> {
        refused("POST /api/chat from the card wake");
        None
    }

    fn github_repo(&self, _cwd: &str) -> Result<String, String> {
        Err(refused("server_landing githubRepo"))
    }

    fn run_command(&self, argv: &[String], cwd: &str) -> Ran {
        let Some((program, args)) = argv.split_first() else { return Ran { code: 1, out: String::new(), err: "empty command".into() } };
        let mut command = Command::new(program);
        command.args(args).current_dir(cwd).stdin(Stdio::null());
        match super::runs::run_captured(&mut command, None, COMMAND_DEADLINE) {
            Ok((code, out, err)) => Ran { code: i64::from(code), out, err },
            Err(error) => Ran { code: 1, out: String::new(), err: error },
        }
    }

    fn queue_ejection(&self, _request: Value) -> Value {
        refused("server_landing decideEjection");
        Value::Null
    }

    fn enqueue_pull_request(&self, _number: i64, _head: &str) -> Result<String, String> {
        Err(refused("server_landing enqueuePullRequest"))
    }

    fn delivery_ref(&self, _task_id: &str) -> Option<(String, String)> {
        refused("server_landing delivery ref");
        None
    }

    fn publish_mode_of(&self, _repo_path: &str) -> Option<String> {
        refused("server_landing publishModeOf");
        None
    }

    fn published_by_origin(&self, _card: &Value) -> bool {
        refused("server_landing publishedByOrigin");
        false
    }

    fn publish_delivery_branch(&self, _request: Value) -> Value {
        json!({ "refusal": refused("server_landing publishDeliveryBranch"), "prUrl": null })
    }

    fn transcript_file(&self, _session_key: &str, _claude_session_id: &str) -> Option<String> {
        refused("server_chat_around resolveTopicCwd (transcript file)");
        None
    }
}
