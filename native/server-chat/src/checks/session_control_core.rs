//! `server/lib/session-control-core.ts`: switch and create a chat topic, shared
//! by the HTTP routes and the in-process tools. Topics are the JSON they travel as.

use serde_json::{json, Value};

use super::permission_policy::legacy_autonomy_for_policy;
use super::util::{text, truthy};
use crate::ports::SessionControlHost;

const MAX_CANDIDATES: usize = 10;
/// Autonomy a dispatched agent is born with: never the interactive `ask`.
pub const DETACHED_TOPIC_AUTONOMY: &str = "yolo";

#[derive(Debug, Clone, PartialEq)]
pub enum SwitchTopicResult {
    Ok { to_topic_id: String },
    Err { code: &'static str, message: String },
}

fn normalize_name(s: &str) -> String {
    s.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn name_of(t: &Value) -> &str {
    text(t, "name").unwrap_or_default()
}

fn candidate_line(t: &Value) -> String {
    let project = text(t, "projectPath").filter(|p| !p.is_empty()).map(|p| format!(" (project: {})", p.rsplit('/').next().unwrap_or(p))).unwrap_or_default();
    format!("- {}: {}{project}", text(t, "id").unwrap_or_default(), name_of(t))
}

fn resolve_switch_target(current: &Value, target: &str, host: &dyn SessionControlHost) -> Result<Value, (&'static str, String)> {
    if let Some(topic) = host.topic_by_id(target) {
        return Ok(topic);
    }
    let wanted = normalize_name(target);
    if wanted.is_empty() {
        return Err(("not_found", "target topic not found".into()));
    }
    let live: Vec<Value> = host.live_topics().into_iter().filter(|t| !t.get("archived").is_some_and(truthy) && t.get("id") != current.get("id")).collect();
    let project = text(current, "projectPath").filter(|p| !p.is_empty());
    let pick = |matches: Vec<Value>| -> Vec<Value> {
        let Some(project) = project.filter(|_| matches.len() > 1) else { return matches };
        let same: Vec<Value> = matches.iter().filter(|t| text(t, "projectPath") == Some(project)).cloned().collect();
        if same.len() == 1 {
            same
        } else {
            matches
        }
    };
    let exact = pick(live.iter().filter(|t| normalize_name(name_of(t)) == wanted).cloned().collect());
    let matches = if exact.is_empty() { pick(live.iter().filter(|t| normalize_name(name_of(t)).contains(&wanted)).cloned().collect()) } else { exact };
    match matches.len() {
        1 => matches.into_iter().next().ok_or(("not_found", String::new())),
        0 => Err(("not_found", format!("target topic not found: no live topic has the id or a name matching \"{target}\""))),
        n => {
            let shown = matches.iter().take(MAX_CANDIDATES).map(candidate_line).collect::<Vec<_>>().join("\n");
            let more = if n > MAX_CANDIDATES { format!("\n({} more: use a longer name)", n - MAX_CANDIDATES) } else { String::new() };
            Err(("ambiguous", format!("{n} topics match \"{target}\". Call switch_topic again with one of these ids:\n{shown}{more}")))
        }
    }
}

fn switch_frame(from: &Value, to: &Value) -> Value {
    let mut frame = serde_json::Map::new();
    frame.insert("type".into(), "topic:switch".into());
    for (key, topic, field) in [("fromTopicId", from, "id"), ("fromSessionKey", from, "sessionKey"), ("toTopicId", to, "id"), ("toSessionKey", to, "sessionKey")] {
        if let Some(v) = topic.get(field) {
            frame.insert(key.into(), v.clone());
        }
    }
    Value::Object(frame)
}

/// UI only: broadcasts `topic:switch`, moves no message.
pub fn switch_topic_core(current: &Value, target: &str, host: &dyn SessionControlHost) -> SwitchTopicResult {
    match resolve_switch_target(current, target, host) {
        Err((code, message)) => SwitchTopicResult::Err { code, message },
        Ok(topic) if topic.get("archived").is_some_and(truthy) => SwitchTopicResult::Err { code: "archived", message: "target topic is archived".into() },
        Ok(topic) => {
            host.broadcast(switch_frame(current, &topic));
            SwitchTopicResult::Ok { to_topic_id: text(&topic, "id").unwrap_or_default().to_string() }
        }
    }
}

struct NewTopic<'a> {
    name: &'a str,
    archived: bool,
    system_prompt: &'a str,
}

fn new_topic(spec: NewTopic, host: &dyn SessionControlHost) -> serde_json::Map<String, Value> {
    let id = host.new_id();
    let now = host.now_iso();
    let short: String = id.chars().take(8).collect();
    let Value::Object(map) = json!({
        "id": id,
        "name": spec.name,
        "slug": host.slugify(spec.name),
        "parentId": null,
        "links": [],
        "sessionKey": format!("topic:{short}"),
        "color": "#5865f2",
        "icon": "MessageSquare",
        "createdAt": now,
        "updatedAt": now,
        "archived": spec.archived,
        "systemPrompt": spec.system_prompt,
        "contextFiles": [],
        "pinnedMessages": [],
        "sortOrder": host.count_topics(),
    }) else {
        return Default::default();
    };
    map
}

/// A new chat titled `title`, in `current`'s project, and the view switched to it.
pub fn create_topic_core(current: &Value, title: &str, host: &dyn SessionControlHost) -> Result<Value, String> {
    let mut map = new_topic(NewTopic { name: title, archived: false, system_prompt: "" }, host);
    let project = text(current, "projectPath").filter(|p| !p.is_empty());
    if let Some(path) = project {
        map.insert("projectPath".into(), path.into());
    }
    // A chat made from a chat never outranks it: pinned to the creator's policy when that is tighter than the default.
    if let Some(pin) = host.child_policy_pin(text(current, "permissionPolicy"), project, project) {
        map.insert("permissionPolicy".into(), pin.into());
        map.insert("autonomyLevel".into(), legacy_autonomy_for_policy(pin).into());
    }
    let topic = Value::Object(map);
    host.save_topic(&topic)?;
    host.broadcast(json!({ "type": "topic:created", "topic": topic }));
    host.broadcast(switch_frame(current, &topic));
    Ok(topic)
}

/// The options of a topic created without switching to it (the dispatcher's).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DetachedTopicOptions {
    pub name: String,
    pub project_path: Option<String>,
    pub worktree_id: Option<String>,
    pub system_prompt: Option<String>,
    pub effort: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub topics_routing: Option<bool>,
    pub autonomy_level: Option<String>,
    pub background: bool,
    pub standalone: bool,
    pub mcp_policy: Option<String>,
}

pub fn create_detached_topic(opts: &DetachedTopicOptions, host: &dyn SessionControlHost) -> Result<Value, String> {
    let mut map = new_topic(NewTopic { name: &opts.name, archived: opts.background, system_prompt: opts.system_prompt.as_deref().unwrap_or("") }, host);
    for (key, value) in [
        ("projectPath", &opts.project_path),
        ("worktreeId", &opts.worktree_id),
        ("effort", &opts.effort),
        ("model", &opts.model),
        ("provider", &opts.provider),
    ] {
        if let Some(v) = value.as_ref().filter(|v| !v.is_empty()) {
            map.insert(key.into(), v.as_str().into());
        }
    }
    if let Some(routing) = opts.topics_routing {
        map.insert("topicsRouting".into(), routing.into());
    }
    if opts.standalone {
        map.insert("standalone".into(), true.into());
    }
    if let Some(policy) = opts.mcp_policy.as_ref().filter(|v| !v.is_empty()) {
        map.insert("mcpPolicy".into(), policy.as_str().into());
    }
    map.insert("autonomyLevel".into(), opts.autonomy_level.as_deref().unwrap_or(DETACHED_TOPIC_AUTONOMY).into());
    let topic = Value::Object(map);
    host.save_topic(&topic)?;
    host.broadcast(json!({ "type": "topic:created", "topic": topic }));
    Ok(topic)
}
