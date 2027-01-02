//! `CardPorts` for the board. None of them gets a connection.

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::github_token::{self, Auth};
use topics_server_capacity::overflow::machines::OverflowMachine;
use topics_server_capacity::overflow::Overflow;
use topics_server_capacity::ports::{CitedAttachments, MachineCapabilities, ModelSelection, NodeCapabilities, TaskModels};
use topics_server_chat::external::claude_transcript_path::claude_transcript_path;
use topics_server_chat::ports::QuotaBrake;
use topics_server_chat::turn::turn_gate::{project_id_of_topic, turn_gate, GateScope, TurnOrigin};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::write_transaction;
use topics_server_fleet::machine::store::MachineStore;
use topics_server_landing::history::publish_delivery_branch::published_by_origin;
use topics_server_landing::ports::history::NodeMirrors;
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_quota::project_id_of_folder;
use topics_server_prompt::thread::statements::INSERT_MESSAGE;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_review::api::ci::repo_from_remote;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::wake_adoption::{launching_chat_can_wake, CanWakeDeps, WakeLaunch, WakeTopic};
use topics_server_tasks::ports::{CardPorts, RunPorts};
use topics_server_tasks::side::cards::origin_notice::last_row;
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::side::cards::pull_request::Ran;
use topics_server_tasks::side::runs::attempts;

use super::around::not_wired;
use super::Board;
use crate::wire::landing::LandingDesk;
use topics_server_tasks_api::{Request, TasksApi};
use topics_server_worktrees::lifecycle::DISK_FLOOR_GB;

/// `SPAWN_TIMEOUT.query`.
const COMMAND_DEADLINE: Duration = Duration::from_secs(30);

/// The overflow's seat arithmetic asks none of these.
struct SeatsOnly;

impl TaskModels for SeatsOnly {
    fn selection(&self, _value: Option<&str>) -> ModelSelection {
        unreachable!("effective_slots selects no model")
    }
    fn is_claude_provider(&self, _provider: &str) -> bool {
        unreachable!("effective_slots selects no model")
    }
}

impl NodeCapabilities for SeatsOnly {
    fn missing(&self, _capabilities: Option<&MachineCapabilities>, _requires: &[String]) -> Vec<String> {
        unreachable!("effective_slots asks no capability")
    }
    fn os_of_platform(&self, _platform: Option<&str>) -> Option<String> {
        unreachable!("effective_slots asks no capability")
    }
}

impl CitedAttachments for SeatsOnly {
    fn cited_card_attachments(&self, _text: &str) -> Option<String> {
        unreachable!("effective_slots reads no card")
    }
}

/// The chat of a session, as `launching_chat_can_wake` asks for it.
struct Chat<'a>(&'a Board);

impl CanWakeDeps for Chat<'_> {
    fn topic_by_session_key(&self, session_key: &str) -> Option<WakeTopic> {
        self.0.side(|c| {
            c.query_row("SELECT id, archived, provider FROM topics WHERE session_key = ?", [session_key], |r| {
                Ok(WakeTopic { id: r.get(0)?, archived: r.get::<_, Option<i64>>(1)?.map(|a| a != 0), provider: r.get(2)? })
            })
            .optional()
        })?
    }
    fn default_provider(&self) -> Option<String> {
        self.0.find::<Registry>()?.get(None).ok().map(|p| p.name().to_string())
    }
}

/// The turn gate's brake, for an automation that feeds no sub-agent: the gate
/// never puts the hub's weekly budget to it, as in Bun.
struct PauseOnly<'a>(&'a Board);

impl QuotaBrake for PauseOnly<'_> {
    fn project_is_paused(&self, db: &Connection, project_id: &str, now_ms: i64) -> bool {
        topics_server_shared::services::project_pause::project_is_paused(db, Some(project_id), now_ms)
    }
    fn budget_folder_for_launch(&self, _db: &Connection, _session_key: Option<&str>, folder: Option<&str>, _target: Option<&str>) -> Option<String> {
        folder.map(str::to_string)
    }
    fn weekly_budget_overrun(&self, _db: &Connection, _folder: Option<&str>, _now_ms: i64) -> Option<(String, String)> {
        None
    }
    fn take_pass(&self, _db: &Connection, _project_name: &str, _now_ms: i64) -> bool {
        false
    }
    /// `projectIdOfFolder`: the resolver of the metering card folds a subfolder
    /// or a worktree onto its project.
    fn project_id_of_folder(&self, db: &Connection, folder: &str) -> Result<Option<String>, String> {
        let app = &self.0.app;
        let stored: Option<String> = db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        let chosen = std::env::var("TOPICS_WORKTREES_DIR").ok().or(stored).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let root = chosen.map(|v| v.strip_prefix("~/").map_or_else(|| PathBuf::from(&v), |rest| app.ctx.home.join(rest)));
        let worktrees_root = root.filter(|p| p.is_absolute()).unwrap_or_else(|| topics_server_core::dirs::topics_home().join("worktrees"));
        let folders = Folders { board: self.0.detached(), worktrees_root };
        project_id_of_folder(db, Arc::new(folders), &app.ctx.home, folder).map(Some).map_err(|e| e.to_string())
    }
}

/// What the folder resolver asks; the money views' questions are never put.
struct Folders {
    board: Board,
    worktrees_root: PathBuf,
}

impl Workspace for Folders {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
    fn board_project_for_session(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
        Ok(self.board.board_task_for_session(db, session_key).map(|owner| owner.project_id))
    }
    fn channel_only_people(&self, _db: &Connection) -> rusqlite::Result<HashSet<String>> {
        Ok(HashSet::new())
    }
    fn is_channel_icon(&self, icon: &str) -> bool {
        topics_server_shared::shared::channel_origin::channel_kind_of_icon(Some(icon)).is_some()
    }
    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<PathBuf> {
        Some(self.claude_transcript_path(cwd, claude_session_id)).filter(|p| p.exists())
    }
    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> PathBuf {
        claude_transcript_path(&self.board.app.ctx.home, cwd, claude_session_id)
    }
    fn newest_claude_opus(&self) -> String {
        topics_server_shared::shared::claude_model_id::CLAUDE_NEWEST.opus.to_string()
    }
    fn worktrees_root(&self) -> PathBuf {
        self.worktrees_root.clone()
    }
}

/// The row of `insert_chat_message` on `INSERT_MESSAGE`: what it does not name is NULL.
/// Its place is read again here: the row may have waited for its turn to be written.
fn insert_message(db: &Connection, row: &Value) -> rusqlite::Result<()> {
    write_transaction(db, || {
        let (max, parent) = last_row(db, row["session_key"].as_str().unwrap_or_default())?;
        let mut row = row.clone();
        row["sort_order"] = max.saturating_add(1).into();
        row["parent_id"] = parent.into();
        insert_row(db, &row)
    })
}

fn insert_row(db: &Connection, row: &Value) -> rusqlite::Result<()> {
    let mut statement = db.prepare(INSERT_MESSAGE)?;
    for (column, value) in row.as_object().into_iter().flatten() {
        let Some(at) = statement.parameter_index(&format!("${column}"))? else { continue };
        let value = match value {
            Value::Null => Sql::Null,
            Value::Bool(b) => Sql::Integer(i64::from(*b)),
            Value::Number(n) => n.as_i64().map_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0)), Sql::Integer),
            Value::String(text) => Sql::Text(text.clone()),
            other => Sql::Text(other.to_string()),
        };
        statement.raw_bind_parameter(at, value)?;
    }
    statement.raw_execute().map(drop)
}

impl CardPorts for Board {
    fn points_per_usd(&self) -> Option<f64> {
        crate::wire::metering::money::points_per_usd(&self.app)
    }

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

    fn insert_chat_message(&self, row: Value) -> Result<(), String> {
        if Board::writing() {
            self.later("chat message", move |db| {
                if let Err(error) = insert_message(db, &row) {
                    eprintln!("[tasks] chat message: {error}");
                }
            });
            return Ok(());
        }
        let db = self.app.ctx.db.clone();
        self.wait(db.write(move |c| insert_message(c, &row))).ok_or("no runtime to write on")?.map_err(|e| e.to_string())
    }

    fn local_machine_id(&self) -> Result<Option<String>, String> {
        // The store writes the row: inside a write of the board it is only read.
        if Board::writing() {
            let host = crate::wire::review::hostname().ok_or("the hostname cannot be told")?;
            let found = self.side(|c| c.query_row("SELECT id FROM machines WHERE hostname = ?", [&host], |r| r.get::<_, String>(0)).optional());
            return found.flatten().map(Some).ok_or_else(|| "the local machine has no row yet".into());
        }
        let Some(store) = self.find::<MachineStore>() else { return Err(not_wired("server-fleet::machine::MachineStore::upsert_local")) };
        let local = self.wait(store.upsert_local()).ok_or("no runtime for the machine store")?.map_err(|e| format!("{e:?}"))?;
        Ok(local.id.as_str().map(str::to_string))
    }

    fn machine_base_url(&self, machine_id: &str) -> Result<Option<String>, String> {
        self.side(|c| c.query_row("SELECT base_url FROM machines WHERE id = ?", [machine_id], |r| r.get::<_, Option<String>>(0)).optional())
            .map(Option::flatten)
            .ok_or_else(|| "database".into())
    }

    fn machine_seats(&self, machine: &Value, running: i64) -> i64 {
        // No seat on a machine that cannot be read: nothing is placed there.
        let Ok(machine) = serde_json::from_value::<OverflowMachine>(machine.clone()) else { return 0 };
        let rules = Overflow { models: &SeatsOnly, nodes: &SeatsOnly, attachments: &SeatsOnly, disk_floor_gb: DISK_FLOOR_GB.default as f64 };
        rules.effective_slots(&machine, running as f64, topics_server_core::js::now_ms() as f64, None) as i64
    }

    fn model_skip_ms(&self) -> i64 {
        topics_server_capacity::overflow::machines::MODEL_SKIP_MS as i64
    }

    /// The board route's own DELETE, keeping the remote branch.
    fn delegated_delete(&self, path: &str) -> Value {
        if Board::writing() {
            return json!({ "status": 500, "error": "a card cannot be deleted inside a write of the board" });
        }
        let Some(api) = self.find::<TasksApi>() else { return json!({ "status": 501, "error": not_wired("server-tasks-api::TasksApi::handle") }) };
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let outcome = api.handle(&Request {
            method: "DELETE".into(),
            path: path.into(),
            query: query.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.to_string(), v.to_string())).collect(),
            headers: vec![("x-topics-stop-cause".into(), "superseded".into())],
            body: Vec::new(),
            identity: None,
        });
        let Some(outcome) = outcome else { return json!({ "status": 404 }) };
        outcome.after.into_iter().for_each(|job| job());
        let mut answer = json!({ "status": outcome.reply.status });
        if outcome.reply.status >= 400 {
            answer["error"] = json!(String::from_utf8_lossy(&outcome.reply.body));
        }
        answer
    }

    fn attempts_of(&self, task_id: &str) -> Result<Vec<Value>, String> {
        let rows = self.side(|c| Ok(attempts::list(c, task_id))).ok_or("database")?.map_err(|e| e.to_string())?;
        Ok(rows.into_iter().map(|a| json!({ "error": a.error, "summary": a.summary })).collect())
    }

    fn reopen_chat(&self, session_key: &str) {
        crate::wire::shared::reopen_chat(&self.app, session_key);
    }

    fn is_chat_busy(&self, session_key: &str) -> bool {
        let Some(prompt) = self.find::<PromptService>() else {
            not_wired("server-prompt::PromptService::streams");
            return false;
        };
        let streaming = prompt.streams().is_streaming(session_key).is_some();
        streaming
    }

    fn session_key_of_topic(&self, topic_id: &str) -> Option<String> {
        self.side(|c| c.query_row("SELECT session_key FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, Option<String>>(0)).optional())??
    }

    fn can_wake(&self, session_key: &str, task_id: &str) -> String {
        // "row": the news is written in the thread and no turn is started.
        let Some(holds) = self.find::<ProviderHolds>() else {
            not_wired("server-shared::ProviderHolds (canWakeLaunchingChat answers \"row\")");
            return "row".into();
        };
        let launch = WakeLaunch::Task { task_id: task_id.into() };
        self.side(|c| Ok(launching_chat_can_wake(c, &Chat(self), &holds, session_key, Some(&launch)))).unwrap_or("row").into()
    }

    fn paused_project(&self, session_key: &str) -> Option<String> {
        let now = topics_server_core::js::now_ms();
        self.side(|c| {
            let topic = c.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0)).optional()?;
            let brake = PauseOnly(self);
            let project = project_id_of_topic(c, &brake, topic.as_deref());
            let origin = TurnOrigin::Automation("card-outcome-wake".into());
            let gate = turn_gate(c, &brake, &origin, project.as_deref(), now, &GateScope::default());
            Ok(project.filter(|_| !gate.allowed))
        })?
    }

    fn hold_until_resumed(&self, project_id: &str, session_key: &str) {
        crate::wire::chat_around::card_wake::hold_until_resumed(&self.app, project_id, session_key);
    }

    fn post_chat(&self, body: Value, sender: Value) -> Option<u16> {
        if Board::writing() {
            // The turn writes its messages: it cannot be started from inside a write.
            eprintln!("[tasks] post_chat called inside a write: not sent");
            return None;
        }
        let app = self.app.clone();
        let runtime = self.runtime()?;
        let response = self
            .wait(crate::wire::chat::route::post_from(&app, topics_server_core::js::stringify(&body), sender))?
            .map_err(|e| eprintln!("[tasks] card wake: {e}"))
            .ok()?;
        let status = response.status().as_u16();
        // Read to the end: dropping the body would cancel the turn.
        runtime.spawn(async move {
            if let Err(error) = crate::wire::chat::route::drain(response.into_body()).await {
                eprintln!("[tasks] card wake stream: {error}");
            }
        });
        Some(status)
    }

    fn github_repo(&self, cwd: &str) -> Result<String, String> {
        let run = self.run_git(cwd, &["remote", "get-url", "origin"], None);
        if run.code != 0 {
            return Err("no origin remote".into());
        }
        repo_from_remote(run.stdout.trim()).ok_or_else(|| "origin is not a GitHub repository".into())
    }

    fn run_command(&self, argv: &[String], cwd: &str) -> Ran {
        let Some((program, args)) = argv.split_first() else { return Ran { code: 1, out: String::new(), err: "empty command".into() } };
        let once = |auth: &Auth| {
            let mut command = Command::new(program);
            command.args(args).current_dir(cwd).stdin(Stdio::null()).envs(auth.env());
            match super::runs::run_captured(&mut command, None, COMMAND_DEADLINE) {
                Ok((code, out, err)) => Ran { code: i64::from(code), out, err },
                Err(error) => Ran { code: 1, out: String::new(), err: error },
            }
        };
        let auth = github_token::auth_for(argv);
        if matches!(auth, Auth::Locked) {
            return Ran { code: github_token::LOCKED_CODE, out: String::new(), err: github_token::LOCKED_WHY.into() };
        }
        let done = once(&auth);
        match github_token::retry(argv, &auth, done.code, &done.err) {
            Some(next) => once(&next),
            None => done,
        }
    }

    fn queue_ejection(&self, _request: Value) -> Value {
        not_wired("server-landing::decide_ejection");
        Value::Null
    }

    fn enqueue_pull_request(&self, _number: i64, _head: &str) -> Result<String, String> {
        Err(not_wired("server-landing::enqueue_pull_request"))
    }

    fn delivery_ref(&self, task_id: &str) -> Option<(String, String)> {
        let Some(desk) = self.find::<LandingDesk>() else {
            not_wired("server-landing::LandingDesk::delivery_ref");
            return None;
        };
        desk.delivery_ref(task_id).map(|found| (found.repo_path, found.branch))
    }

    fn publish_mode_of(&self, repo_path: &str) -> Option<String> {
        self.side(|c| c.query_row("SELECT publish_mode FROM projects WHERE path = ?", [repo_path], |r| r.get::<_, Option<String>>(0)).optional())??
    }

    fn published_by_origin(&self, card: &Value) -> bool {
        published_by_origin(&Mirrors, card["claudeTaskId"].as_str())
    }

    fn publish_delivery_branch(&self, request: Value) -> Value {
        let Some(desk) = self.find::<LandingDesk>() else {
            return json!({ "refusal": not_wired("server-landing::LandingDesk::publish_delivery"), "prUrl": null });
        };
        let text = |key: &str| request[key].as_str().unwrap_or_default();
        let outcome = desk.publish_delivery(text("repoPath"), text("branch"), text("mode"), request["commit"].as_str(), text("taskId"));
        json!({ "refusal": outcome.refusal, "prUrl": outcome.pull_request_url })
    }

    fn transcript_file(&self, session_key: &str, claude_session_id: &str) -> Option<String> {
        let Some(prompt) = self.find::<PromptService>() else {
            not_wired("server-prompt::PromptService::context_ports (transcript file)");
            return None;
        };
        let context = prompt.context_ports();
        let cwd = context.resolve_topic_cwd(&context.topic_by_session_key(session_key)?)?;
        Some(claude_transcript_path(&self.app.ctx.home, &cwd, claude_session_id).to_string_lossy().into_owned())
    }
}

struct Mirrors;

impl NodeMirrors for Mirrors {
    fn is_node_mirror(&self, claude_task_id: Option<&str>) -> bool {
        topics_server_fleet::nodes::run_rules::is_node_mirror(claude_task_id)
    }
}
