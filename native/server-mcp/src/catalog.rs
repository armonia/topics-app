//! The tool list every profile is filtered from. `catalog.json` is written from
//! Bun's own `TOOLS` by `gen-catalog.ts`, so the bytes are Bun's.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use serde_json::{json, Value};

pub struct Catalog {
    pub tools: Vec<Value>,
    pub run_command_board: Value,
    pub run_script_no_shell: Value,
    /// Endpoint slug to tool name.
    pub bridged: HashMap<String, String>,
    pub read_only_endpoints: HashSet<String>,
}

pub fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        // Built into the binary and checked by the tests: it always parses.
        let mut raw: Value = serde_json::from_str(include_str!("catalog.json")).unwrap_or_default();
        add_blocker_list(&mut raw["tools"]);
        let strings = |v: Value| v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
        Catalog {
            tools: raw["tools"].take().as_array().cloned().unwrap_or_default(),
            run_command_board: raw["runCommandBoardDescription"].take(),
            run_script_no_shell: raw["runScriptNoShellDescription"].take(),
            bridged: raw["bridgedBrowserEndpoints"]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                .collect(),
            read_only_endpoints: strings(raw["readOnlyBrowserEndpoints"].take()),
        }
    })
}

/// The one argument the Rust board has and Bun's list does not: several blockers.
fn add_blocker_list(tools: &mut Value) {
    for tool in tools.as_array_mut().into_iter().flatten() {
        if matches!(tool["name"].as_str(), Some("create_task" | "update_task")) {
            tool["inputSchema"]["properties"]["blockedByTaskIds"] = json!({
                "type": "array",
                "items": { "type": "string" },
                "description": "Every card this one waits for: it starts only when all are done. Replaces blocked_by_task_id; [] clears.",
            });
        }
    }
}

/// Never offered to a dispatched board agent.
const DISPATCH_EXCLUDED: &[&str] = &[
    "get_goal", "close_goal", "set_goal", "update_goal_steps",
    "list_agents", "send_chat_message", "new_topic", "switch_topic", "import_chrome", "move_session_to_project",
    "move_chat", "create_project", "open_project", "review_task", "declare_close_state",
];

const GLOBAL_ORCHESTRATOR: &[&str] =
    &["list_global_tasks", "get_global_task", "create_global_task", "update_global_task", "comment_global_task"];

fn excluded(profile: Option<&str>, name: &str) -> bool {
    match profile {
        Some("dispatch") => DISPATCH_EXCLUDED.contains(&name),
        // A Codex task session cannot own the terminal that `spawn_agent` needs.
        Some("codex-dispatch") => name == "spawn_agent" || DISPATCH_EXCLUDED.contains(&name),
        _ => false,
    }
}

pub fn is_board_profile(profile: Option<&str>) -> bool {
    matches!(profile, Some("dispatch" | "codex-dispatch"))
}

pub fn is_tool_allowed_for_profile(profile: Option<&str>, name: &str) -> bool {
    if profile == Some("global-orchestrator") {
        return GLOBAL_ORCHESTRATOR.contains(&name);
    }
    // The CLI calls the permission bridge even where the model is not shown it.
    if name == "approval_prompt" {
        return true;
    }
    !GLOBAL_ORCHESTRATOR.contains(&name) && !excluded(profile, name)
}

fn name_of(tool: &Value) -> &str {
    tool.get("name").and_then(Value::as_str).unwrap_or("")
}

/// Tools that choose among several panes: a chat on its own key has one.
const MANY_PANES: &[&str] = &["browser_list_tabs", "browser_focus_tab"];

/// The browser tools of a provider on a key of its own, run by the route on the pane of
/// its chat (BROWSER-CHAT-04): the catalog's without the pane to choose, and the three
/// the bridge has under another name.
pub fn own_key_browser_tools() -> Vec<Value> {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({ "name": name, "description": description, "input_schema": { "type": "object", "properties": properties, "required": required } })
    };
    let shared = catalog().tools.iter().filter(|t| name_of(t).starts_with("browser_") && !MANY_PANES.contains(&name_of(t))).map(|t| {
        let mut schema = t["inputSchema"].clone();
        if let Some(properties) = schema["properties"].as_object_mut() {
            properties.remove("contextId");
        }
        json!({ "name": t["name"], "description": t["description"], "input_schema": schema })
    });
    let open = tool(
        "browser_open",
        "Navigate the browser pane to a URL (opens/reuses the topic's pane). Returns the compact ref-based snapshot after load. Entry point for any browser interaction.",
        json!({ "url": { "type": "string", "description": "Absolute URL including protocol (e.g. https://example.com)." } }),
        &["url"],
    );
    let point = tool(
        "browser_point",
        "Vision fallback: locate an element by natural-language description (Moondream) and click it. Use ONLY when browser_observe returned too few elements (canvas, captcha, cross-origin iframe).",
        json!({ "description": { "type": "string", "description": "Natural-language description of the target (e.g. 'the blue Submit button')." } }),
        &["description"],
    );
    let import = tool(
        "browser_import_chrome",
        "Sign the pane into sites the user is ALREADY logged into in their real Chrome, by importing those cookies (macOS) \u{2014} no per-site sign-in. Reads ONLY cookies, never saved passwords; the one-time Keychain prompt is consent. Open the pane first; call dry_run:true to list importable hosts, then pass domains.",
        json!({
            "domains": { "type": "array", "items": { "type": "string" }, "description": "Hostnames to import, e.g. [\"youtube.com\"]. Required unless dry_run." },
            "dry_run": { "type": "boolean", "description": "Only list importable hosts + counts (no Keychain prompt, no values)." },
            "profile": { "type": "string", "description": "Chrome profile directory name (default 'Default')." },
            "browser": {
                "type": "string",
                "enum": ["chrome", "dia", "arc", "chromium", "helium", "brave", "edge", "vivaldi", "opera", "all"],
                "description": "Which Chromium-family browser to read cookies from (default 'chrome'). 'all' scans every installed one and uses the store with the most live auth cookies for the domains (with dry_run, lists the candidates).",
            },
        }),
        &[],
    );
    std::iter::once(open).chain(shared).chain([point, import]).collect()
}

/// `tools/list` of a profile. `agent_type_description` is read only when
/// `spawn_agent` is listed.
pub fn tools_for_profile(profile: Option<&str>, platform: &str, agent_type_description: impl FnOnce() -> String) -> Vec<Value> {
    let catalog = catalog();
    if profile == Some("global-orchestrator") {
        return catalog.tools.iter().filter(|t| GLOBAL_ORCHESTRATOR.contains(&name_of(t))).cloned().collect();
    }
    let shell = platform != "win32";
    let board = is_board_profile(profile);
    let mut tools: Vec<Value> = catalog
        .tools
        .iter()
        .filter(|t| {
            let name = name_of(t);
            !GLOBAL_ORCHESTRATOR.contains(&name) && !excluded(profile, name) && (shell || name != "run_command")
        })
        .cloned()
        .collect();
    let mut describe = Some(agent_type_description);
    for tool in &mut tools {
        let name = name_of(tool).to_string();
        if board && name == "run_command" {
            tool["description"] = catalog.run_command_board.clone();
        }
        if !shell && name == "run_script" {
            tool["description"] = catalog.run_script_no_shell.clone();
        }
        if name == "spawn_agent" {
            if let Some(describe) = describe.take() {
                tool["inputSchema"]["properties"]["agent_type"] = serde_json::json!({ "type": "string", "description": describe() });
            }
        }
    }
    tools
}
