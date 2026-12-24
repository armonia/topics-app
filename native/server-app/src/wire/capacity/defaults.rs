//! `DispatchDefaultsStore`: the `'*'` row of `board_settings`, through the card
//! service (`server/routes/dispatch-defaults.ts`). The routes that use it are
//! `/api/all-boards/settings` of the tasks API.

use std::sync::Arc;

use serde_json::Value;
use topics_server_capacity::api::{DispatchDefaults, DispatchDefaultsPatch};
use topics_server_capacity::ports::{DispatchDefaultsStore, PortError};

use super::super::tasks::Board;
use crate::App;

/// Blocks, as `Board::read` and `Board::write` do: call it off the async threads.
pub(crate) struct BoardDispatchDefaults {
    app: Arc<App>,
}

const GLOBAL: &str = "*";

impl BoardDispatchDefaults {
    pub(super) fn new(app: Arc<App>) -> Self {
        Self { app }
    }

    fn board(&self) -> Result<Arc<Board>, PortError> {
        self.app.services.find::<Board>().ok_or_else(|| "not wired: server-tasks::TaskService".to_string())
    }
}

fn fields(settings: &Value) -> Result<DispatchDefaults, PortError> {
    let model = settings["dispatchModel"].as_str().ok_or("board settings without dispatchModel")?;
    let order = settings["dispatchFallbackOrder"].as_array();
    Ok(DispatchDefaults {
        dispatch_model: model.to_string(),
        dispatch_fallback_order: order.map(|order| order.iter().filter_map(Value::as_str).map(str::to_string).collect()),
    })
}

impl DispatchDefaultsStore for BoardDispatchDefaults {
    fn defaults(&self) -> Result<DispatchDefaults, PortError> {
        let settings = self.board()?.read(|service| service.get_board_settings(GLOBAL)).map_err(|e| e.to_string())?;
        fields(&settings)
    }

    fn update(&self, patch: DispatchDefaultsPatch) -> Result<(), PortError> {
        let patch = serde_json::to_value(patch).map_err(|e| e.to_string())?;
        self.board()?.write(move |service| service.update_board_settings(GLOBAL, &patch).map(drop)).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn the_two_fields_come_from_the_settings_of_the_global_row() {
        let read = fields(&json!({ "dispatchModel": "auto", "dispatchFallbackOrder": ["codex"], "other": 1 })).expect("fields");
        assert_eq!(read, DispatchDefaults { dispatch_model: "auto".into(), dispatch_fallback_order: Some(vec!["codex".into()]) });
        assert_eq!(fields(&json!({ "dispatchModel": "", "dispatchFallbackOrder": null })).expect("fields").dispatch_fallback_order, None);
        assert!(fields(&json!({})).is_err());
    }
}
