//! [`Host`] of the node routes, with the services of the other areas. What no
//! area has installed yet, or keeps private, answers `not wired`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use serde_json::{Map, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, Db};
use topics_server_fleet::machine::store::MachineStore;
use topics_server_fleet::ports::machine::CpuGate;
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_nodes::ports::{BoardReply, CardError, Headers, Host, NewCard, NotWired, SettingError};
use topics_server_nodes::Env;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_tasks::pure::task_coding_models::{self as models, ProvidersSnapshot};
use topics_server_tasks_api::{Identity, Request, TasksApi};

use crate::App;

const BOARD_CREATE: NotWired = NotWired("tasks::TaskService::create");
const BOARD_COMMENT: NotWired = NotWired("tasks::TaskService::add_comment");
const PLAN: NotWired = NotWired("worktrees::plan_worktree_gc");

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

impl Host for NodeHost {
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
        let named = ["x-topics-primary-epoch", "x-topics-primary-machine"]
            .into_iter()
            .filter_map(|name| Some((name.to_string(), headers(name)?)))
            .collect();
        Ok(role.guard_nodes_call(&Named(named), device).map(|refusal| (refusal.status, refusal.headers, refusal.body)))
    }

    fn board_ready(&self) -> Result<(), NotWired> {
        Err(BOARD_CREATE)
    }

    fn create_card(&self, _db: &Connection, _card: &NewCard) -> Result<Value, CardError> {
        Err(BOARD_CREATE.into())
    }

    fn add_service_comment(&self, _db: &Connection, _task_id: &str, _project_id: &str, _content: &str) -> Result<(), CardError> {
        Err(BOARD_COMMENT.into())
    }

    fn delete_card(&self, project_id: &str, task_id: &str) -> Result<Option<BoardReply>, NotWired> {
        let api = self.service::<TasksApi>("tasks_api::TasksApi")?;
        let request = Request {
            method: "DELETE".into(),
            path: format!("/api/boards/{project_id}/tasks/{task_id}"),
            query: vec![("keepRemote".into(), "1".into())],
            headers: vec![("x-topics-stop-cause".into(), "superseded".into())],
            body: Vec::new(),
            identity: Some(Identity { role: "owner".into(), device_id: None }),
        };
        let Some(outcome) = api.handle(&request) else { return Ok(None) };
        if !outcome.after.is_empty() {
            std::thread::spawn(move || outcome.after.into_iter().for_each(|job| job()));
        }
        let body = serde_json::from_slice(&outcome.reply.body).unwrap_or(Value::Null);
        Ok(Some(BoardReply { status: outcome.reply.status, body }))
    }

    fn on_enter_todo(&self, _project_id: &str, _task_id: &str) -> Result<(), NotWired> {
        Err(NotWired("dispatcher::on_enter_todo"))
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

    fn secrets_present(&self, _names: &[String]) -> Result<Vec<String>, NotWired> {
        Err(NotWired("system_around::SecretStore::list"))
    }

    fn notify(&self, _notification: Value) -> Result<(), NotWired> {
        Err(NotWired("attention::record_notification_row"))
    }

    fn sweep_run_leftovers(&self, _worktree: &str) -> Result<(), NotWired> {
        Err(NotWired("system_around::sweep_run_leftovers"))
    }

    fn worktrees_ready(&self) -> Result<(), NotWired> {
        Err(PLAN)
    }

    fn worktree_plan(&self, _weigh: bool) -> Result<Option<Value>, NotWired> {
        Err(PLAN)
    }

    fn worktree_gc(&self) -> Result<Result<Value, String>, NotWired> {
        Err(NotWired("worktrees::run_worktree_gc"))
    }

    fn worktree_root(&self) -> Result<(String, Option<f64>), NotWired> {
        Err(NotWired("worktrees::worktrees_dir"))
    }

    fn settings(&self) -> Result<Map<String, Value>, NotWired> {
        self.db.read_blocking(topics_server_prefs::settings::read).map_err(|_| NotWired("prefs::settings::read"))
    }

    fn validate_settings(&self, _body: Map<String, Value>) -> Result<(Map<String, Value>, Vec<SettingError>), NotWired> {
        Err(NotWired("prefs::validate_settings_patch"))
    }

    fn apply_settings(&self, _patch: Map<String, Value>) -> Result<(), NotWired> {
        Err(NotWired("prefs::update_app_settings"))
    }
}
