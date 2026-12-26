//! `server/lib/session-defaults.ts`: the default session profile, its two
//! layers, and how a new chat is born from it.

use serde::Serialize;
use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection};

use super::shared_session_defaults::{resolve_session_defaults, SessionDefaults, SessionDefaultsView};
use super::util::{js_head, row, text};
use crate::ports::DefaultsHost;

const PROJECT_COLUMNS: &str = "session_default_provider, session_default_model, session_default_effort, session_default_fast, session_default_subagent_model";

fn row_to_defaults(r: &Value) -> SessionDefaults {
    let get = |k| text(r, k).map(str::to_string);
    SessionDefaults {
        provider: get("session_default_provider"),
        model: get("session_default_model"),
        effort: get("session_default_effort"),
        fast: r.get("session_default_fast").and_then(Value::as_f64).map(|n| n == 1.0),
        subagent_model: get("session_default_subagent_model"),
    }
}

/// `None` when the project does not exist or cannot be read.
pub fn project_session_defaults(db: &Connection, project_id: &str) -> Option<SessionDefaults> {
    let sql = format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE id = ?");
    row(db, &sql, params![project_id]).ok().flatten().map(|r| row_to_defaults(&r))
}

pub fn project_session_defaults_for_path(db: &Connection, path: Option<&str>) -> Option<SessionDefaults> {
    let path = path.filter(|p| !p.is_empty())?;
    let sql = format!("SELECT {PROJECT_COLUMNS} FROM projects WHERE path = ? AND archived = 0");
    row(db, &sql, params![path]).ok().flatten().map(|r| row_to_defaults(&r))
}

pub fn session_defaults_view(project: Option<SessionDefaults>, app: SessionDefaults) -> SessionDefaultsView {
    let defaults = resolve_session_defaults(&[project.as_ref(), Some(&app)]);
    SessionDefaultsView { app, project, defaults }
}

/// The present fields of a project-layer PATCH; `Some(None)` = follow the global layer.
#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultsPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_model: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast: Option<Option<bool>>,
}

pub fn parse_session_defaults_patch(body: &Value, provider_names: &[String], host: &dyn DefaultsHost) -> Result<DefaultsPatch, String> {
    if !(body.is_object() || body.is_array()) {
        return Err("body required".into());
    }
    let mut patch = DefaultsPatch::default();
    let mut errors: Vec<String> = Vec::new();
    let mut field = |key: &str, allow: Option<Vec<String>>| -> Option<Option<String>> {
        match body.get(key) {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(s)) if s.is_empty() => Some(None),
            Some(Value::String(s)) => {
                let val = if key == "model" { js_head(s.trim(), 200).to_string() } else { s.trim().to_lowercase() };
                if val.is_empty() {
                    return Some(None);
                }
                if let Some(allow) = &allow {
                    if !allow.contains(&val) {
                        errors.push(format!("{key} must be one of: {}", allow.join(", ")));
                        return None;
                    }
                }
                Some(Some(val))
            }
            Some(_) => {
                errors.push(format!("{key} must be a string or null"));
                None
            }
        }
    };
    patch.provider = field("provider", Some(provider_names.to_vec()));
    patch.model = field("model", None);
    patch.effort = field("effort", Some(host.effort_tiers()));
    patch.subagent_model = field("subagentModel", Some(host.subagent_models()));
    match body.get("fast") {
        None => {}
        Some(Value::Null) => patch.fast = Some(None),
        Some(Value::Bool(b)) => patch.fast = Some(Some(*b)),
        Some(_) => errors.push("fast must be a boolean or null".into()),
    }
    if errors.is_empty() {
        Ok(patch)
    } else {
        Err(errors.join("; "))
    }
}

/// Writes the present fields on the project row, through its owner. `false` = no such project.
pub fn write_project_session_defaults(db: &Connection, host: &dyn DefaultsHost, project_id: &str, patch: &DefaultsPatch) -> Result<bool, String> {
    let Some(mut next) = project_session_defaults(db, project_id) else { return Ok(false) };
    if let Some(v) = &patch.provider {
        next.provider = v.clone();
    }
    if let Some(v) = &patch.model {
        next.model = v.clone();
    }
    if let Some(v) = &patch.effort {
        next.effort = v.clone();
    }
    if let Some(v) = patch.fast {
        next.fast = v;
    }
    if let Some(v) = &patch.subagent_model {
        next.subagent_model = v.clone();
    }
    host.write_project_defaults(project_id, &next)?;
    Ok(true)
}

/// What a create request named for itself.
#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
#[serde(default)]
pub struct NewTopicChoice {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: Option<bool>,
}

/// A default model and effort belong to the default engine only.
pub fn apply_session_defaults_to_new_topic(req: &NewTopicChoice, defaults: &SessionDefaults, host: &dyn DefaultsHost) -> NewTopicChoice {
    let provider = req.provider.clone().or_else(|| defaults.provider.clone());
    let same = req.provider.is_none() || req.provider == defaults.provider;
    let effort_default = defaults.effort.clone().filter(|e| host.effort_tiers().contains(e));
    NewTopicChoice {
        provider,
        model: req.model.clone().or_else(|| defaults.model.clone().filter(|_| same)),
        effort: req.effort.clone().or_else(|| effort_default.filter(|_| same)),
        fast: req.fast.or(defaults.fast.filter(|_| same)),
    }
}

/// The sub-agent model for a spawn: the project's own, else the global one.
pub fn resolve_subagent_model_for(db: &Connection, host: &dyn DefaultsHost, project_id: Option<&str>) -> Option<String> {
    let project = project_id.filter(|p| !p.is_empty()).and_then(|id| project_session_defaults(db, id));
    let global = SessionDefaults { subagent_model: host.task_subagent_model(), ..Default::default() };
    resolve_session_defaults(&[project.as_ref(), Some(&global)]).subagent_model
}
