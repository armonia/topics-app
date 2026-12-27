//! `GET /api/topics`: the live chats (or the archived ones) as a list.

use std::collections::HashSet;

use serde_json::{json, Map, Value};
use topics_server_core::js::write_into;

use super::{js, projects, Answer, Body, Request};
use crate::ports::TopicsPorts;

/// The topics as a list carries them: without the system prompt and browser
/// state, and without the side questions.
pub fn list_shape(topics: Value, is_side_question: impl Fn(&str) -> bool) -> Value {
    let Value::Object(topics) = topics else { return Value::Object(Map::new()) };
    let mut out = Map::new();
    for (id, mut topic) in topics {
        if is_side_question(&id) {
            continue;
        }
        let has_prompt = js::truthy(&topic["systemPrompt"]);
        js::set(&mut topic, "systemPrompt", None);
        js::set(&mut topic, "browserState", None);
        if has_prompt {
            js::set(&mut topic, "hasSystemPrompt", Some(Value::Bool(true)));
        }
        out.insert(id, topic);
    }
    Value::Object(out)
}

pub(super) fn archived_wanted(req: &Request) -> bool {
    matches!(req.param("archived"), Some("1" | "true"))
}

fn topics_of(all: &Value) -> impl Iterator<Item = &Value> {
    all.as_object().into_iter().flat_map(Map::values)
}

pub fn get_topics(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let side = |id: &str| ports.is_side_question_topic(id);
    let archived = archived_wanted(req);
    let written = ports.written_topics(archived);
    if archived {
        return match written {
            Some(written) => list_answer(&written.json, &[]),
            None => {
                let mut body = Map::new();
                body.insert("topics".into(), list_shape(ports.load_topics(true), side));
                Answer::ok(Value::Object(body))
            }
        };
    }
    let (written, live, paths) = match written {
        Some(written) => (Some(written.json), Value::Null, written.project_paths),
        None => {
            let live = ports.load_topics(false);
            let paths = topics_of(&live).filter_map(|t| t["projectPath"].as_str()).filter(|p| !p.is_empty()).map(str::to_string).collect();
            (None, live, paths)
        }
    };
    let workspace = projects::workspace_projects(&projects::workspace_dir(ports));
    let mut known: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    // A registered project claims its worktrees even with no live chat of its own.
    let registered = ports.registered_projects();
    for path in workspace.iter().chain(registered.iter().map(|p| &p.0)).chain(&paths) {
        if seen.insert(path.clone()) {
            known.push(path.clone());
        }
    }
    let mut roots = ports.worktree_roots_for(&paths, &known);
    if let Some(roots) = roots.as_object_mut() {
        for (path, _) in registered.iter().filter(|p| p.1) {
            roots.remove(path);
        }
    }
    let workspace = json!(workspace);
    match written {
        Some(topics) => list_answer(&topics, &[("workspaceProjects", &workspace), ("worktreeRoots", &roots)]),
        None => {
            let mut body = Map::new();
            body.insert("topics".into(), list_shape(live, side));
            body.insert("workspaceProjects".into(), workspace);
            body.insert("worktreeRoots".into(), roots);
            Answer::ok(Value::Object(body))
        }
    }
}

/// `ctx.json` of a list already written: `{"topics": .., ..rest}`.
fn list_answer(topics: &[u8], rest: &[(&str, &Value)]) -> Answer {
    let mut bytes = Vec::with_capacity(topics.len() + 1024);
    bytes.extend_from_slice(b"{\"topics\":");
    bytes.extend_from_slice(topics);
    for (key, value) in rest {
        bytes.extend_from_slice(format!(",\"{key}\":").as_bytes());
        write_into(value, &mut bytes);
    }
    bytes.push(b'}');
    let headers = [("content-type", "application/json"), ("cache-control", "no-store")];
    Answer { status: 200, body: Body::Raw { headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), bytes } }
}
