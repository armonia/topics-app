//! `shared/session-defaults.ts`: the default profile of a chat and its resolution.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionDefaults {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: Option<bool>,
    pub subagent_model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionDefaultsView {
    pub app: SessionDefaults,
    pub project: Option<SessionDefaults>,
    pub defaults: SessionDefaults,
}

/// Per field, the first layer that has it wins; most specific first.
pub fn resolve_session_defaults(layers: &[Option<&SessionDefaults>]) -> SessionDefaults {
    let layers = || layers.iter().copied().flatten();
    SessionDefaults {
        provider: layers().find_map(|l| l.provider.clone()),
        model: layers().find_map(|l| l.model.clone()),
        effort: layers().find_map(|l| l.effort.clone()),
        fast: layers().find_map(|l| l.fast),
        subagent_model: layers().find_map(|l| l.subagent_model.clone()),
    }
}
