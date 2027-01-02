//! The model questions of the dispatcher (`automaticDispatchHooks` of
//! `server/services/task-auto-model.ts`).

use serde_json::Value;
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_tasks::pure::task_coding_models as models;
use topics_server_tasks::side::runs::auto_model;

use super::super::DispatcherHost;
use super::chats::provider_error;
use super::{on_main, refused};

impl DispatcherHost {
    /// The classifier asks a model, so it runs as blocking work of the server's
    /// runtime, off the engine thread.
    pub(super) fn auto_model(&self, task: &Value, selection: Option<&str>, options: Value) -> PortFuture<PortResult<Value>> {
        let board = match self.card_board() {
            Ok(board) => board,
            Err(error) => return Box::pin(async move { Err(error) }),
        };
        let (task, selection) = (task.clone(), selection.map(str::to_string));
        on_main(async move {
            let picked = tokio::task::spawn_blocking(move || {
                let text = |key: &str| options[key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
                auto_model::pick_auto_model(
                    &*board,
                    task["text"].as_str().unwrap_or(""),
                    task["description"].as_str(),
                    selection.as_deref(),
                    text("effort").as_deref(),
                    options["topicsRouting"].as_bool().unwrap_or(false),
                    text("avoidProvider").as_deref(),
                )
            })
            .await
            .map_err(|e| refused(e.to_string()))?
            // The code is what keeps a card queued while a catalog loads.
            .map_err(|e| PortError { message: e.message, code: Some(e.code), name: None })?;
            serde_json::to_value(picked).map_err(|e| refused(e.to_string()))
        })
    }

    /// Does the card really need the files of this machine, asked of the small model that also
    /// picks the model of a card. `None`: no board to ask through.
    pub(super) fn local_files(&self, text: &str, description: Option<&str>) -> Option<PortFuture<PortResult<Option<bool>>>> {
        let board = self.card_board().map_err(|e| eprintln!("[dispatcher] {}", e.message)).ok()?;
        let (text, description) = (text.to_string(), description.map(str::to_string));
        Some(on_main(async move {
            let asked = tokio::task::spawn_blocking(move || auto_model::classify_local_files(&*board, &text, description.as_deref()));
            asked.await.map_err(|e| refused(e.to_string()))
        }))
    }

    /// The settings of the board of a card.
    pub(super) fn settings_of(&self, task: &Value) -> Option<Value> {
        let project = task["projectId"].as_str()?;
        self.read_card(|svc| svc.get_board_settings(project)).ok()
    }

    /// The engines a card may move to, in order. jcode is paid by use: a card goes there alone
    /// only where a person put it in the order.
    pub(super) fn reserve_engines(&self, task: &Value) -> Option<Vec<String>> {
        let settings = self.settings_of(task)?;
        let Some(order) = settings["dispatchFallbackOrder"].as_array() else { return Some(["claude", "codex"].map(String::from).to_vec()) };
        Some(order.iter().filter_map(Value::as_str).map(str::to_string).collect())
    }

    pub(super) fn auto_model_available(&self) -> Option<bool> {
        let board = self.card_board().map_err(|e| eprintln!("[dispatcher] {}", e.message)).ok()?;
        Some(auto_model::automatic_model_available(&*board))
    }

    pub(super) fn task_provider(&self, model: Option<&str>, topics_routing: Option<bool>) -> Option<PortResult<String>> {
        let (_, snapshot) = self.snapshot()?;
        Some(models::task_provider_for_model(model, Some(&snapshot), topics_routing.unwrap_or(false)).map_err(provider_error))
    }

    pub(super) fn pinned_missing(&self, provider: &str, model: &str) -> Option<bool> {
        let (raw, _) = self.snapshot()?;
        Some(auto_model::pinned_model_missing(provider, model, &raw))
    }
}
