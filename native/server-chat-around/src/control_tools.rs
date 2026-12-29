//! The control tools of the SDK providers (`server/control-tools.ts`): their
//! list and the in-process dispatcher.

use serde_json::{json, Value};

use crate::command_routing::js_trim;
use crate::ports::ControlHost;

/// Name, description and schema of each tool, as Bun declares them.
const SPECS: &str = r##"
[
  {
    "name": "switch_topic",
    "description": "Switch the user's view to an EXISTING chat topic (conversation thread), by its name or id: Topics looks the name up, and when several topics match it returns them with their ids so you can call again with one. Use when the user asks to go to / open another existing topic. UI-only: it does not move the current message. Only switch when the user EXPLICITLY asks to change topic; never for tool usage, test messages, debugging, or follow-ups. Never mention the tool to the user.",
    "schema": {
      "type": "object",
      "properties": {
        "topic_id": {
          "type": "string",
          "description": "Target topic name (or part of it) or id."
        }
      },
      "required": [
        "topic_id"
      ]
    }
  },
  {
    "name": "new_topic",
    "description": "Create a NEW chat topic (conversation thread) with the given title and switch the user to it. It inherits the current topic's project binding. Use when the user starts a clearly NEW subject that matches no existing topic. Prefer switch_topic when an existing topic fits. Never create for tool usage, test messages, debugging, or casual mentions. Never mention the tool to the user.",
    "schema": {
      "type": "object",
      "properties": {
        "title": {
          "type": "string",
          "description": "A short, descriptive 2-4 word title for the new topic."
        }
      },
      "required": [
        "title"
      ]
    }
  },
  {
    "name": "create_project",
    "description": "Scaffold a NEW project workspace (a folder + CLAUDE.md under the workspace dir) and nest THIS session inside its project window. Use when the user asks to start a new project. Name is sanitized to [A-Za-z0-9_-]; a name that already exists is rejected (use open_project to open the existing one). Never mention the tool to the user.",
    "schema": {
      "type": "object",
      "properties": {
        "name": {
          "type": "string",
          "description": "Project name (alphanumeric / -_)."
        }
      },
      "required": [
        "name"
      ]
    }
  },
  {
    "name": "open_project",
    "description": "Open an EXISTING project the user already has in Topics (by name, slug, or a path Topics knows) and nest THIS session inside its window. Call whenever the user, in ANY phrasing or language, asks to open, switch to, move into, or nest this session under a project (e.g. 'open project Pix', 'aprimi il progetto Pix'), OR when you begin focused work inside a specific project. Unknown / arbitrary paths are rejected. If the user references 'this project' without naming it and you cannot infer it, ask rather than guess. Never mention the tool to the user.",
    "schema": {
      "type": "object",
      "properties": {
        "ref": {
          "type": "string",
          "description": "Project name, slug, or a known path."
        }
      },
      "required": [
        "ref"
      ]
    }
  },
  {
    "name": "resolve_tab",
    "description": "Resolve a Topics tab permalink (/tab/… , /task/<id>, /topic/<id>) that the user pasted: which tab it is, its real title, whether it is still open, and how to read its content. Read-only — it opens and changes nothing. IMPORTANT: the resolution is rendered directly to the user as this tool's result; you do NOT receive it back in this turn, so never summarize, quote or guess its content — just acknowledge that you resolved the link.",
    "schema": {
      "type": "object",
      "properties": {
        "ref": {
          "type": "string",
          "description": "The pasted link or bare path, e.g. 'https://127.0.0.1:3333/tab/chat/abc123' or '/task/t-42'."
        }
      },
      "required": [
        "ref"
      ]
    }
  }
]
"##;

pub fn control_tool_specs() -> Vec<Value> {
    serde_json::from_str(SPECS).unwrap_or_default()
}

/// The `Tool[]` handed to the SDK.
pub fn control_tools() -> Vec<Value> {
    control_tool_specs().into_iter().map(|s| json!({ "name": s["name"], "description": s["description"], "input_schema": s["schema"] })).collect()
}

/// The browser `Tool[]` of the SDK providers, recorded from `server/browser-tools.ts`.
pub fn browser_tools() -> Vec<Value> {
    serde_json::from_str(include_str!("browser_tools.json")).unwrap_or_default()
}

pub fn is_control_tool(name: &str) -> bool {
    control_tool_specs().iter().any(|s| s["name"] == name)
}

/// What the dispatcher throws. `code` is `None` for a failure of a collaborator.
#[derive(Debug, Clone, PartialEq)]
pub struct ControlToolError {
    pub message: String,
    pub code: Option<String>,
}

fn refuse(message: &str, code: &str) -> ControlToolError {
    ControlToolError { message: message.into(), code: Some(code.into()) }
}

/// Runs a control tool for a chat topic; the answer is the tool-result text.
pub fn dispatch_control_tool_call(name: &str, args: &Value, topic: &Value, host: &impl ControlHost) -> Result<String, ControlToolError> {
    let text = |key: &str| args[key].as_str().unwrap_or_default();
    let trimmed = |key: &str| js_trim(text(key));
    let topic_id = topic["id"].as_str().unwrap_or_default();
    match name {
        "switch_topic" => {
            let target = text("topic_id");
            if target.is_empty() {
                return Err(refuse("switch_topic: 'topic_id' (string) is required", "bad_args"));
            }
            let to = host.switch_topic(topic, target)?;
            Ok(format!("switched to topic {to}"))
        }
        "new_topic" => {
            let title = trimmed("title");
            if title.is_empty() {
                return Err(refuse("new_topic: 'title' (string) is required", "bad_args"));
            }
            let id = host.create_topic(topic, title)?;
            Ok(format!("created + switched to new topic \"{title}\" (id={id})"))
        }
        "open_project" => {
            let reference = text("ref");
            if reference.is_empty() {
                return Err(refuse("open_project: 'ref' (string) is required", "bad_args"));
            }
            // Raw paths are never trusted: a model cannot nest the session under `/etc`.
            let Some(dir) = host.resolve_project_ref(reference) else {
                return Err(refuse("project not found (must be a project Topics already knows)", "not_found"));
            };
            host.bind_topic_to_project(topic_id, &dir)?;
            Ok(format!("opened project at {dir}"))
        }
        "create_project" => {
            let safe: String = trimmed("name").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
            if safe.is_empty() {
                return Err(refuse("create_project: 'name' (alphanumeric) is required", "bad_args"));
            }
            // Create means create: a name that exists is an error, never a silent bind.
            let known = host.list_project_dirs().unwrap_or_default();
            let (dir, exists) = host.scaffold_project(&safe, &known)?;
            if exists {
                return Err(refuse(&format!("project \"{safe}\" already exists (use open_project to open it)"), "project_exists"));
            }
            host.bind_topic_to_project(topic_id, &dir)?;
            // Best effort: the project exists either way.
            let _ = host.project_created(topic, &dir);
            Ok(format!("created + opened project at {dir}"))
        }
        "resolve_tab" => {
            let reference = trimmed("ref");
            if reference.is_empty() {
                return Err(refuse("resolve_tab: 'ref' (string) is required", "bad_args"));
            }
            match host.resolve_tab(reference) {
                None => Err(refuse("resolve_tab: tab resolver not wired in this process", "unavailable")),
                Some(None) => Err(refuse("resolve_tab: ref is not a tab permalink (expected /tab/… , /task/<id> or /topic/<id>)", "not_a_tab_link")),
                Some(Some(resolved)) => Ok(serde_json::to_string_pretty(&resolved).unwrap_or_default()),
            }
        }
        _ => Err(refuse(&format!("unknown control tool: {name}"), "unknown_tool")),
    }
}
