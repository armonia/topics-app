//! Where a native child lives and which runtime a `spawn_agent` call gets
//! (`native-subagents.ts`, the functions that only read).

use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::spend::js_trim;
use super::types::{Outcome, Reason, Topic};
use crate::api::{StopCause, TurnEnd, TurnEndInfo};

/// `path.resolve` of an absolute path, or of `tail` against `base`.
fn resolve(base: &Path, tail: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in base.join(tail).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// The repository's shared `.git` of a checkout, read from the files git
/// writes: a process here would block the server on every `spawn_agent`.
pub fn read_git_common_dir(dir: &str) -> Option<String> {
    let mut cur = PathBuf::from(dir);
    loop {
        let dot_git = cur.join(".git");
        if dot_git.exists() {
            let text = |p: &Path| std::fs::read(p).ok().map(|b| String::from_utf8_lossy(&b).into_owned());
            if std::fs::metadata(&dot_git).ok()?.is_dir() {
                return Some(dot_git.to_string_lossy().into_owned());
            }
            // `/^gitdir:\s*(.+)$/m`
            let content = text(&dot_git)?;
            let named = content.match_indices("gitdir:").find_map(|(at, tag)| {
                if at > 0 && !content[..at].ends_with(['\n', '\r']) {
                    return None;
                }
                let rest = content.get(at + tag.len()..)?.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
                rest.split(['\n', '\r']).next().filter(|line| !line.is_empty())
            })?;
            let git_dir = resolve(&cur, js_trim(named));
            let common = git_dir.join("commondir");
            let shared = if common.exists() { resolve(&git_dir, js_trim(&text(&common)?)) } else { git_dir };
            return Some(shared.to_string_lossy().into_owned());
        }
        if !cur.pop() {
            return None;
        }
    }
}

/// A folder a native child may call home: a known project, a folder inside one,
/// or a git worktree checked out from one.
pub fn placeable_under_known_project(dir: &str, is_project: &dyn Fn(&str) -> bool, git_common_dir: &dyn Fn(&str) -> Option<String>) -> bool {
    if !Path::new(dir).is_absolute() {
        return false;
    }
    let abs = resolve(Path::new(dir), "");
    if abs.ancestors().any(|p| is_project(&p.to_string_lossy())) {
        return true;
    }
    let Some(common) = git_common_dir(&abs.to_string_lossy()) else { return false };
    let common = Path::new(&common);
    common.file_name().is_some_and(|n| n == ".git") && common.parent().is_some_and(|p| is_project(&p.to_string_lossy()))
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub project_path: Option<String>,
    pub worktree_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outside_cwd: Option<String>,
}

pub(crate) fn text(topic: &Topic, key: &str) -> Option<String> {
    topic.get(key).and_then(Value::as_str).map(str::to_string)
}

pub(crate) fn flag(topic: &Topic, key: &str) -> bool {
    match topic.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Null) | None => false,
        Some(_) => true,
    }
}

pub fn native_child_place(explicit_cwd: Option<&str>, parent_topic: Option<&Topic>, parent_cwd: Option<&str>, known_project: &dyn Fn(&str) -> bool) -> Place {
    let present = |s: Option<&str>| s.filter(|s| !s.is_empty()).map(str::to_string);
    let explicit = present(explicit_cwd);
    let parent_cwd = present(parent_cwd);
    let parent_place = match parent_topic {
        Some(t) => Place { project_path: text(t, "projectPath"), worktree_id: text(t, "worktreeId"), outside_cwd: None },
        None => Place { project_path: parent_cwd.clone().filter(|c| known_project(c)), ..Place::default() },
    };
    if let Some(explicit) = explicit {
        if parent_topic.and_then(|t| text(t, "projectPath")).as_deref() == Some(explicit.as_str()) || known_project(&explicit) {
            return Place { project_path: Some(explicit), ..Place::default() };
        }
        return Place { outside_cwd: Some(explicit), ..parent_place };
    }
    match parent_cwd {
        Some(cwd) if parent_topic.is_none() && !known_project(&cwd) => Place { outside_cwd: Some(cwd), ..parent_place },
        _ => parent_place,
    }
}

/// The line a child placed outside its folder reads before its task.
pub fn outside_cwd_preamble(cwd: &str) -> String {
    format!("Your parent asked you to work in {cwd}. That folder is not a Topics project, so it is not your workspace: reach it with absolute paths, and `cd {cwd}` at the start of each bash command.\n\n")
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChildRuntime {
    Engine(Place),
    Cli,
    Refused { status: u16, error: String },
}

/// `${value}` of a JSON value.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// The runtime of a `spawn_agent` call: the engine, and the CLI only when asked.
/// `asked`: `None` when the call names no runtime.
pub fn child_runtime_for(asked: Option<&Value>, available: bool, place: impl FnOnce() -> Place) -> ChildRuntime {
    let asked_text = asked.and_then(Value::as_str);
    if let Some(asked) = asked {
        if !matches!(asked_text, Some("topics" | "claude-code")) {
            return ChildRuntime::Refused { status: 400, error: format!("unknown runtime \"{}\": use \"topics\" or \"claude-code\"", js_string(asked)) };
        }
    }
    if asked_text == Some("claude-code") {
        return ChildRuntime::Cli;
    }
    if !available {
        return ChildRuntime::Refused { status: 503, error: "cannot start a sub-agent: the Topics engine is not available right now (pass runtime:\"claude-code\" to start a CLI instead)".into() };
    }
    let place = place();
    if let (Some(outside), None) = (&place.outside_cwd, place.project_path.as_deref().filter(|p| !p.is_empty())) {
        return ChildRuntime::Refused { status: 400, error: format!("cwd {outside} is not a project Topics knows, and the parent has no project to stand in: pass the cwd of a known project, or runtime:\"claude-code\" to start a CLI there") };
    }
    ChildRuntime::Engine(place)
}

/// The aliases `spawn_agent` accepts, mapped to the model the engine runs.
/// `newest`: the newest served id of a family.
pub fn engine_model_of(model: Option<&str>, newest: &dyn Fn(&str) -> String) -> Option<String> {
    let model = model.filter(|m| !m.is_empty())?;
    let lower = js_trim(model).to_lowercase();
    let (family, long) = match lower.strip_suffix("[1m]") {
        Some(family) => (family, true),
        None => (lower.as_str(), false),
    };
    let id = match family {
        "opus" | "sonnet" | "fable" => newest(family),
        // Haiku stays on 4.5 on purpose.
        "haiku" => "claude-haiku-4-5-20251001".to_string(),
        _ => return Some(model.to_string()),
    };
    // Only Opus and Sonnet run the long window on the engine today.
    Some(if long && matches!(family, "opus" | "sonnet") { format!("{id}[1m]") } else { id })
}

/// How a turn of a child chat ended: from the cause of its end, never from
/// whether it left words behind.
pub fn native_turn_outcome(end: Option<&TurnEndInfo>, text: &str, route_error: Option<&str>, stopped: bool) -> Outcome {
    let text = js_trim(text).to_string();
    let outcome = |status: &str, partial: bool, reason: Option<Reason>| Outcome { status: status.into(), partial, text: text.clone(), reason };
    if let Some(error) = route_error.filter(|e| !e.is_empty()) {
        return outcome("failed", false, Some(Reason::with("api-error", error)));
    }
    if stopped {
        return outcome("stopped", true, Some(Reason::code("stopped-by-parent")));
    }
    let Some(end) = end else { return outcome("failed", true, Some(Reason::code("exited-mid-turn"))) };
    match end.end {
        TurnEnd::Cancelled => {
            // Stops the machine decided are said with their reason.
            let cut = end.cause.filter(|c| matches!(c, StopCause::Watchdog | StopCause::Stall | StopCause::WallClock | StopCause::Superseded));
            outcome("stopped", true, cut.map(|c| Reason::with("machine-cut", wire(&c))))
        }
        TurnEnd::EndTurn => outcome("completed", false, None),
        other => {
            let name = wire(&other);
            let detail = match end.detail.as_deref().filter(|d| !d.is_empty()) {
                Some(detail) => format!("{name}: {detail}"),
                None => name,
            };
            outcome("failed", true, Some(Reason::with("api-error", detail)))
        }
    }
}

/// The wire name of an enum of the API.
fn wire(value: &impl Serialize) -> String {
    serde_json::to_value(value).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}
