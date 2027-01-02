//! [`Host`] of the node routes, with the services of the other areas. What no
//! area has installed yet, or keeps private, answers `not wired`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, Db};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::machine::store::MachineStore;
use topics_server_fleet::ports::machine::CpuGate;
use topics_server_fleet::primary::order::PRIMARY_PROOF_HEADER;
use topics_server_fleet::primary::role::{PrimaryRole, PRIMARY_EPOCH_HEADER, PRIMARY_MACHINE_HEADER};
use topics_server_nodes::ports::{BoardReply, CardError, Headers, Host, NewCard, NotWired, SettingError};
use topics_server_nodes::Env;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_shared::services::app_settings::update_app_settings;
use topics_server_system_around::processes::ports::ProcessTreePort;
use topics_server_system_around::processes::run_leftovers;
use topics_server_system_around::security::services::Secrets;
use topics_server_tasks::api::{AddCommentArgs, CreateTaskInput};
use topics_server_tasks::pure::task_coding_models::{self as models, ProvidersSnapshot};
use topics_server_tasks::{TaskError, TaskService};
use topics_server_tasks_api::{Identity, Request, TasksApi};
use topics_server_worktrees::cleanup::{to_plan_payload, GcRunner, PlanPayload, SummarySource};

use crate::wire::tasks::Board;
use crate::App;

const BOARD: &str = "tasks::Board";
const PLAN: &str = "server-worktrees::GcRunner";

/// The tree kill the sweep asks of the system area (`lib/process-tree.ts`).
struct KillTree(Handle);

impl ProcessTreePort for KillTree {
    fn kill_process_tree(&self, pid: i64) {
        if let Ok(pid) = u32::try_from(pid) {
            self.0.spawn(topics_server_fleet::processes::tree::kill_process_tree(pid, Duration::from_secs(5), false));
        }
    }
    /// Not asked by the sweep, which reads the table itself.
    fn read_proc_table_text(&self, _argv: &[&str], _timeout_ms: u64) -> Option<String> {
        None
    }
}

fn card_input<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, CardError> {
    serde_json::from_value(value).map_err(|e| CardError::Task { code: "database".into(), message: e.to_string() })
}

fn card_error(error: TaskError) -> CardError {
    CardError::Task { code: error.code, message: error.message }
}

pub struct NodeHost {
    /// Weak: the app holds the registry, the registry holds this.
    app: Weak<App>,
    db: Db,
    env: Env,
    root: PathBuf,
}

/// Only its id is read here: the CPU gate of the store feeds the machine list.
struct KeepGate;

impl CpuGate for KeepGate {
    fn closed(&self, _busy_percent: f64, was_closed: bool) -> bool {
        was_closed
    }
}

impl NodeHost {
    pub fn new(app: &Arc<App>) -> Self {
        Self {
            app: Arc::downgrade(app),
            db: app.ctx.db.clone(),
            env: Env::from_process(dirs::state_dir(&app.root)),
            root: app.root.clone(),
        }
    }

    fn service<T: std::any::Any + Send + Sync>(&self, missing: &'static str) -> Result<Arc<T>, NotWired> {
        self.app.upgrade().and_then(|app| app.services.find::<T>()).ok_or(NotWired(missing))
    }

    /// What a pass would do now, with the names of the projects.
    fn gc_plan(&self) -> Result<Option<PlanPayload>, NotWired> {
        let Some(plan) = self.service::<GcRunner>(PLAN)?.plan_worktree_gc(true) else { return Ok(None) };
        let names: std::collections::HashMap<String, String> = self
            .db
            .read_blocking(|db| {
                let mut query = db.prepare("SELECT id, name FROM projects")?;
                let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
                rows.collect()
            })
            .map_err(|_| NotWired("projects::names"))?;
        Ok(Some(to_plan_payload(&plan, |id| names.get(id).cloned())))
    }

    fn e2e() -> bool {
        std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")
    }

    /// The providers snapshot as the model rules read it.
    fn snapshot(&self) -> Result<ProvidersSnapshot, NotWired> {
        const MISSING: &str = "providers::SnapshotManager";
        let manager = self.service::<SnapshotManager>(MISSING)?;
        serde_json::from_value(manager.snapshot()).map_err(|_| NotWired(MISSING))
    }
}

struct Named(Vec<(String, String)>);

impl topics_server_fleet::primary::role::RequestHeaders for Named {
    fn header(&self, name: &str) -> Option<String> {
        self.0.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone())
    }
}

impl NodeHost {
    /// One request through the board's own routes, with the jobs it leaves for after its answer.
    fn board_route(&self, request: Request) -> Result<Option<BoardReply>, NotWired> {
        let api = self.service::<TasksApi>("tasks_api::TasksApi")?;
        let Some(outcome) = api.handle(&request) else { return Ok(None) };
        if !outcome.after.is_empty() {
            std::thread::spawn(move || outcome.after.into_iter().for_each(|job| job()));
        }
        let body = serde_json::from_slice(&outcome.reply.body).unwrap_or(Value::Null);
        Ok(Some(BoardReply { status: outcome.reply.status, body }))
    }
}

impl Host for NodeHost {
    fn is_verified_person(&self, call: &topics_server_nodes::Call) -> Result<bool, NotWired> {
        let app = self.app.upgrade().ok_or(NotWired("people::person"))?;
        let mut headers = axum::http::HeaderMap::new();
        for (name, value) in &call.headers {
            if let (Ok(name), Ok(value)) = (name.parse::<axum::http::HeaderName>(), value.parse()) {
                headers.append(name, value);
            }
        }
        let target = call.query.as_deref().map_or_else(|| call.pathname.clone(), |q| format!("{}?{q}", call.pathname));
        let person = crate::wire::chat_around::person::Person::new(&app, &app.ctx);
        Ok(tokio::task::block_in_place(|| person.verified(&call.method, &target, &headers, &call.body)))
    }

    fn person_only_body(&self, what: &str) -> Result<serde_json::Value, NotWired> {
        Ok(crate::wire::chat_around::person::Person::only_body(what))
    }

    fn db(&self) -> &Db {
        &self.db
    }

    fn env(&self) -> &Env {
        &self.env
    }

    fn root(&self) -> &Path {
        &self.root
    }

    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn guard_nodes_call(&self, headers: Headers, device: Option<&str>) -> Result<Option<(u16, Vec<(&'static str, &'static str)>, String)>, NotWired> {
        let role = self.service::<PrimaryRole>("fleet::PrimaryRole::guard_nodes_call")?;
        let named = [PRIMARY_EPOCH_HEADER, PRIMARY_MACHINE_HEADER, PRIMARY_PROOF_HEADER]
            .into_iter()
            .filter_map(|name| Some((name.to_string(), headers(name)?)))
            .collect();
        Ok(role.guard_nodes_call(&Named(named), device).map(|refusal| (refusal.status, refusal.headers, refusal.body)))
    }

    fn board_ready(&self) -> Result<(), NotWired> {
        self.service::<Board>(BOARD).map(drop)
    }

    // The two writes use the caller's connection: the one writer is already held.
    // Neither reaches a port of the board that writes on its own.
    fn create_card(&self, db: &Connection, card: &NewCard) -> Result<Value, CardError> {
        let board = self.service::<Board>(BOARD)?;
        // `machineId: null`: a mirror never goes out again to the board's machine.
        let input: CreateTaskInput = card_input(json!({
            "projectId": card.project_id, "machineId": null, "text": card.text, "description": card.description,
            "status": "todo", "model": card.model, "idempotencyKey": card.idempotency_key, "baseBranch": card.base_branch,
        }))?;
        let task = TaskService::new(db, &*board).create(&input).map_err(card_error)?;
        serde_json::to_value(task).map_err(|e| CardError::Task { code: "database".into(), message: e.to_string() })
    }

    fn add_service_comment(&self, db: &Connection, task_id: &str, project_id: &str, content: &str) -> Result<(), CardError> {
        let board = self.service::<Board>(BOARD)?;
        let note: AddCommentArgs =
            card_input(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content, "projectId": project_id }))?;
        TaskService::new(db, &*board).add_comment(&note).map(drop).map_err(card_error)
    }

    fn run_doing(&self, task_id: &str) -> Result<Option<Value>, NotWired> {
        // The board's own peek of the card: one road, one set of cuts.
        let reply = self.board_route(Request {
            method: "GET".into(),
            path: format!("/api/all-boards/tasks/{task_id}/peek"),
            query: Vec::new(),
            headers: Vec::new(),
            body: Vec::new(),
            identity: Some(Identity { role: "owner".into(), device_id: None }),
        })?;
        let peek = reply.filter(|r| r.status == 200).map(|mut r| r.body["peek"].take());
        Ok(peek.filter(Value::is_object).map(|p| json!({ "tool": p["tool"], "lines": p["lines"], "since": p["since"] })))
    }

    fn delete_card(&self, project_id: &str, task_id: &str) -> Result<Option<BoardReply>, NotWired> {
        self.board_route(Request {
            method: "DELETE".into(),
            path: format!("/api/boards/{project_id}/tasks/{task_id}"),
            query: vec![("keepRemote".into(), "1".into())],
            headers: vec![("x-topics-stop-cause".into(), "superseded".into())],
            body: Vec::new(),
            identity: Some(Identity { role: "owner".into(), device_id: None }),
        })
    }

    fn answer_card(&self, project_id: &str, task_id: &str, answers: &Value) -> Result<Option<BoardReply>, NotWired> {
        self.board_route(Request {
            method: "POST".into(),
            path: format!("/api/boards/{project_id}/tasks/{task_id}/answers"),
            query: Vec::new(),
            // The person answered on the board that sent the card here.
            headers: vec![("x-topics-action-origin".into(), "interface".into())],
            body: json!({ "answers": answers }).to_string().into_bytes(),
            identity: Some(Identity { role: "owner".into(), device_id: None }),
        })
    }

    fn on_enter_todo(&self, project_id: &str, task_id: &str) -> Result<(), NotWired> {
        // Nothing installs a dispatcher yet: once one does, mirrored runs reach it.
        self.service::<Dispatcher>("server-dispatcher::Engine::spawn (no dispatcher installed)")?.on_enter_todo(project_id, task_id);
        Ok(())
    }

    fn task_models(&self) -> Result<Vec<String>, NotWired> {
        // The one inert catalogue value of the hermetic test server, as Bun gives it.
        if Self::e2e() {
            return Ok(vec!["e2e-coding-model".into()]);
        }
        Ok(models::available_task_models(Some(&self.snapshot()?)))
    }

    fn is_stale_model(&self, model: &str) -> Result<bool, NotWired> {
        if Self::e2e() && model == "e2e-coding-model" {
            return Ok(false);
        }
        // Only a Claude id can be proven retired.
        let Some(selected) = models::task_model_selection(Some(model.trim())).model else { return Ok(false) };
        let bare = selected.trim().to_lowercase();
        let bare = bare.strip_suffix("[1m]").unwrap_or(&bare);
        let id = match bare.len().checked_sub(9).and_then(|at| Some((at, bare.get(at..)?))) {
            Some((at, tail)) if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) => &bare[..at],
            _ => bare,
        };
        if !id.starts_with("claude-") {
            return Ok(false);
        }
        let snapshot = self.snapshot()?;
        let mut listed: Vec<String> = models::task_execution_options(Some(&snapshot)).into_iter().flat_map(|o| o.models).collect();
        listed.extend(snapshot.providers.iter().flat_map(|p| p.models.clone()));
        listed.push(id.to_string());
        Ok(topics_server_claude_code::provider::models::claude_model_generations(&listed).get(id).is_some_and(|g| g["generation"] == "older"))
    }

    fn local_machine_id(&self) -> Result<String, NotWired> {
        const MISSING: NotWired = NotWired("fleet::MachineStore::upsert_local");
        let store = self
            .service::<MachineStore>(MISSING.0)
            .unwrap_or_else(|_| Arc::new(MachineStore::new(self.db.clone(), self.root.clone(), Arc::new(KeepGate))));
        let machine = Handle::current().block_on(store.upsert_local()).map_err(|_| MISSING)?;
        machine.id.as_str().map(str::to_string).ok_or(MISSING)
    }

    /// `presentSecretNames`: names only. A store that cannot be read holds none.
    fn secrets_present(&self, names: &[String]) -> Result<Vec<String>, NotWired> {
        let mut present: Vec<String> = if cfg!(target_os = "macos") {
            // The attribute lookup, without `-w`: no value leaves the keychain.
            let held = |name: &&String| {
                let found = Command::new("security").args(["find-generic-password", "-s", "topics-secrets", "-a", name.as_str()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
                found.is_ok_and(|status| status.success())
            };
            names.iter().filter(held).cloned().collect()
        } else {
            let store = self.service::<Secrets>("system_around::Secrets")?;
            match store.open().unpack() {
                Ok(held) => names.iter().filter(|n| held.iter().any(|(name, _)| name == *n)).cloned().collect(),
                Err(_) => Vec::new(),
            }
        };
        present.sort();
        Ok(present)
    }

    fn notify(&self, notification: Value) -> Result<(), NotWired> {
        let written = Handle::current().block_on(self.db.write(move |db| {
            super::record_notification(db, &notification);
            Ok(())
        }));
        written.map_err(|_| NotWired("attention::record_notification_row"))
    }

    fn sweep_run_leftovers(&self, worktree: &str) -> Result<(), NotWired> {
        let (path, runtime) = (worktree.to_string(), Handle::current());
        // Not waited for, as in Bun.
        std::thread::spawn(move || {
            let mut own = vec![i64::from(std::process::id())];
            #[cfg(unix)]
            own.push(i64::from(std::os::unix::process::parent_id()));
            let kill = KillTree(runtime);
            run_leftovers::sweep_run_leftovers(&path, &[], &own, &mut run_leftovers::SystemSweep(&kill));
        });
        Ok(())
    }

    fn worktree_summary(&self) -> Result<Value, NotWired> {
        const MISSING: &str = "server-worktrees::SummarySource";
        serde_json::to_value(self.service::<SummarySource>(MISSING)?.current()).map_err(|_| NotWired(MISSING))
    }

    // The three below say what a pass does to each folder, which depends on who
    // is inside it (terminals, chats, sub-agents, scripts, outside sessions) and
    // on the cards with a turn in flight. Only the runner of the worktrees area
    // can answer that; a pass that deletes never runs on a guess.
    fn worktree_entries(&self) -> Result<Value, NotWired> {
        serde_json::to_value(self.gc_plan()?.map(|plan| plan.entries)).map_err(|_| NotWired(PLAN))
    }

    fn worktree_plan(&self) -> Result<Option<Value>, NotWired> {
        self.gc_plan()?.map(|plan| serde_json::to_value(plan).map_err(|_| NotWired(PLAN))).transpose()
    }

    fn worktree_gc(&self) -> Result<Result<Value, String>, NotWired> {
        let done = self.service::<GcRunner>(PLAN)?.run_worktree_gc();
        Ok(match done {
            Some(summary) => serde_json::to_value(summary).map_err(|e| e.to_string()),
            None => Err("the sweep failed".into()),
        })
    }

    fn forget_worktree_summary(&self) {
        if let Ok(source) = self.service::<SummarySource>("server-worktrees::SummarySource") {
            source.invalidate();
        }
    }

    fn settings(&self) -> Result<Map<String, Value>, NotWired> {
        self.db.read_blocking(topics_server_prefs::settings::read).map_err(|_| NotWired("prefs::settings::read"))
    }

    fn validate_settings(&self, _body: Map<String, Value>) -> Result<(Map<String, Value>, Vec<SettingError>), NotWired> {
        Err(NotWired("prefs::settings::rules::validate"))
    }

    fn apply_settings(&self, patch: Map<String, Value>) -> Result<(), NotWired> {
        const MISSING: NotWired = NotWired("shared::update_app_settings");
        let written = Handle::current().block_on(self.db.write(move |db| Ok(update_app_settings(db, &patch).map(drop))));
        written.ok().and_then(Result::ok).ok_or(MISSING)
    }
}
