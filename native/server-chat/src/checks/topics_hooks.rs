//! `scripts/lib/topics-hooks.ts`: the Claude Code hooks Topics registers, defined once.

use serde_json::{json, Map, Value};

pub const TOPICS_HOOK_EVENTS: [&str; 7] = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop"];
/// Events once registered; install and uninstall still clean them up.
pub const RETIRED_HOOK_EVENTS: [&str; 2] = ["MonitorArmed", "MonitorClosed"];
pub const TOPICS_HOOK_TIMEOUT_S: u64 = 5;
pub const WORKTREE_HOOK_EVENTS: [&str; 2] = ["WorktreeCreate", "WorktreeRemove"];

/// Every event but `SessionEnd` is async: the CLI does not wait for the script.
pub fn is_async_hook_event(event: &str) -> bool {
    event != "SessionEnd" && TOPICS_HOOK_EVENTS.contains(&event)
}

/// The path is quoted: the CLI runs command hooks through `/bin/sh -c`.
pub fn topics_hook_command(script: &str, event: &str) -> String {
    format!("\"{script}\" {event}")
}

pub fn topics_hook_entry(script: &str, event: &str) -> Value {
    let mut entry = json!({ "type": "command", "command": topics_hook_command(script, event), "timeout": TOPICS_HOOK_TIMEOUT_S });
    if let Some(map) = entry.as_object_mut() {
        if is_async_hook_event(event) {
            map.insert("async".into(), true.into());
        }
        map.insert("topics_app".into(), true.into());
    }
    entry
}

/// The `hooks` block of a `--settings` object.
pub fn topics_hooks_settings(script: &str) -> Value {
    let hooks: Map<String, Value> = TOPICS_HOOK_EVENTS.iter().map(|e| (e.to_string(), json!([{ "hooks": [topics_hook_entry(script, e)] }]))).collect();
    json!({ "hooks": hooks })
}

pub fn topics_worktree_hook_entry(script: &str, event: &str) -> Value {
    let (verb, timeout) = if event == "WorktreeCreate" { ("create", 120) } else { ("remove", 60) };
    json!({ "type": "command", "command": topics_hook_command(script, verb), "timeout": timeout, "topics_app": true })
}

pub fn topics_worktree_hooks_settings(script: &str) -> Value {
    let hooks: Map<String, Value> = WORKTREE_HOOK_EVENTS.iter().map(|e| (e.to_string(), json!([{ "hooks": [topics_worktree_hook_entry(script, e)] }]))).collect();
    json!({ "hooks": hooks })
}

/// Two `hooks` blocks as one, the matchers of each event concatenated (`a` first).
pub fn merge_hooks(a: Option<&Value>, b: Option<&Value>) -> Value {
    let mut out: Map<String, Value> = Map::new();
    for block in [a, b].into_iter().flatten().filter_map(Value::as_object) {
        for (event, matchers) in block {
            let list = out.entry(event.clone()).or_insert_with(|| Value::Array(Vec::new()));
            if let (Some(list), Some(more)) = (list.as_array_mut(), matchers.as_array()) {
                list.extend(more.iter().cloned());
            }
        }
    }
    Value::Object(out)
}
