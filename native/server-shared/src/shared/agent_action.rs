//! `shared/agent-action.ts`: what an agent is doing right now, as one word.

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::Value;

use crate::shared::types::{is_js_space, js_trim, wire_enum};

wire_enum! {
    AgentAction {
        Think = "think",
        Write = "write",
        Read = "read",
        Edit = "edit",
        Run = "run",
        Web = "web",
        Browse = "browse",
        Delegate = "delegate",
        Tool = "tool",
        Wait = "wait",
        Error = "error",
    }
}

pub const AGENT_ACTIONS: &[AgentAction] = AgentAction::ALL;

/// Narrow an untrusted value to an action.
pub fn is_agent_action(v: &Value) -> bool {
    v.as_str().and_then(AgentAction::parse).is_some()
}

/// Lower case, without `_`, `-`, `.` or white space.
fn fold(s: &str) -> String {
    s.to_lowercase().chars().filter(|&c| !(is_js_space(c) || matches!(c, '_' | '.' | '-'))).collect()
}

// Every table holds folded names.
const READ: &[&str] = &[
    "read", "grep", "glob", "ls", "notebookread", "readfile", "readfiles", "readmultiplefiles", "listdir", "listdirectory",
    "listfiles", "searchfiles", "filesearch", "grepsearch", "codebasesearch", "findfiles", "directorytree", "getfileinfo",
    "viewfile", "view", "lsp",
];
const EDIT: &[&str] = &[
    "edit", "write", "multiedit", "notebookedit", "filechange", "applypatch", "writefile", "editfile", "createfile",
    "deletefile", "movefile", "strreplaceeditor", "strreplace", "strreplacebasededittool", "applydiff", "patch",
];
const RUN: &[&str] = &[
    "bash", "bashoutput", "killshell", "killbash", "shell", "exec", "execcommand", "commandexecution", "localshell",
    "localshellcall", "runcommand", "runscript", "runterminalcmd", "terminal", "writestdin", "readprocessoutput",
    "waitforprocess", "stopprocess", "monitor", "powershell",
];
const WEB: &[&str] = &[
    "websearch", "webfetch", "websearchcall", "fetch", "fetchurl", "websearchexa", "websearchadvancedexa", "querydocs",
    "resolvelibraryid", "getlibrarydocs",
];
const BROWSE: &[&str] = &["openbrowserpane", "requestlogin", "closebrowserpane", "importchrome", "computer", "computeruse"];
const DELEGATE: &[&str] = &[
    "task", "agent", "spawnagent", "subagent", "sendtoagent", "readagent", "stopagent", "listagents", "delegate",
    "sendchatmessage",
];
const WAIT: &[&str] = &["askuserquestion", "askuser", "requestuserinput", "exitplanmode"];
const THINK: &[&str] = &["think", "sequentialthinking", "reasoning"];
/// The tools that wait on something that is not the person.
const TOOL_WAITS: &[&str] = &["waitforprocess", "waitforagent", "waitforcondition"];

static WEB_SERVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("exa|wigolo|context7|fetch|tavily|brave|perplexity|firecrawl|websearch").expect("a constant pattern"));
static BROWSE_SERVER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("browser|playwright|puppeteer|chrome|chromium|webkit").expect("a constant pattern"));

/// `(name ?? '').trim().replace(/^tool[.:]/i, '')`.
fn bare_tool(name: Option<&str>) -> &str {
    let raw = js_trim(name.unwrap_or(""));
    match raw.as_bytes() {
        [t, o1, o2, l, b'.' | b':', ..] if [*t, *o1, *o2, *l].eq_ignore_ascii_case(b"tool") => &raw[5..],
        _ => raw,
    }
}

fn parts(raw: &str) -> Vec<&str> {
    raw.split("__").filter(|p| !p.is_empty()).collect()
}

/// Does this tool call wait on work that is not the person's? By name only.
pub fn is_tool_wait_name(name: Option<&str>) -> bool {
    let raw = bare_tool(name);
    !raw.is_empty() && TOOL_WAITS.contains(&fold(parts(raw).last().copied().unwrap_or(raw)).as_str())
}

/// The action a tool call stands for; any string maps to one. `command` is the
/// caller saying the name is a command line.
pub fn classify_tool_action(name: &str, command: bool) -> AgentAction {
    if command {
        return AgentAction::Run;
    }
    let raw = bare_tool(Some(name));
    if raw.is_empty() {
        return AgentAction::Tool;
    }
    let parts = parts(raw);
    let is_mcp = parts.len() >= 2 && parts[0].to_lowercase() == "mcp";
    if !is_mcp && raw.chars().any(is_js_space) {
        return AgentAction::Run;
    }
    let tool = fold(parts.last().copied().unwrap_or(raw));
    if let Some(action) = classify_bare(&tool) {
        return action;
    }
    if !is_mcp {
        return if tool == "search" { AgentAction::Web } else { AgentAction::Tool };
    }
    for server in parts[1..parts.len() - 1].iter().map(|s| fold(s)) {
        if BROWSE_SERVER.is_match(&server) {
            return AgentAction::Browse;
        }
        if WEB_SERVER.is_match(&server) {
            return AgentAction::Web;
        }
    }
    AgentAction::Tool
}

/// Is this tool call a shell command, named after itself?
pub fn is_command_call(name: Option<&str>, args: &Value) -> bool {
    let Some(name) = name.filter(|n| !n.is_empty()) else { return false };
    args.get("command").and_then(Value::as_str).is_some_and(|c| !js_trim(c).is_empty() && js_trim(c) == js_trim(name))
}

fn classify_bare(tool: &str) -> Option<AgentAction> {
    if tool.starts_with("browser") || BROWSE.contains(&tool) {
        return Some(AgentAction::Browse);
    }
    [
        (DELEGATE, AgentAction::Delegate),
        (WAIT, AgentAction::Wait),
        (EDIT, AgentAction::Edit),
        (READ, AgentAction::Read),
        (RUN, AgentAction::Run),
        (WEB, AgentAction::Web),
        (THINK, AgentAction::Think),
    ]
    .into_iter()
    .find_map(|(table, action)| table.contains(&tool).then_some(action))
}

/// The fields of a stream frame `stream_frame_action` reads.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct StreamFrameLite {
    #[serde(rename = "type")]
    pub r#type: String,
    #[serde(default)]
    pub late: Option<bool>,
    #[serde(default, rename = "toolCall")]
    pub tool_call: Option<StreamFrameTool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct StreamFrameTool {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub args: Value,
}

/// `AgentAction | 'clear'`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameAction {
    Action(AgentAction),
    Clear,
}

impl FrameAction {
    pub fn as_str(self) -> &'static str {
        match self {
            FrameAction::Action(a) => a.as_str(),
            FrameAction::Clear => "clear",
        }
    }
}

/// What a chat stream frame says the agent is doing; `None` when nothing.
pub fn stream_frame_action(frame: &StreamFrameLite, last_tool: Option<AgentAction>) -> Option<FrameAction> {
    if frame.late == Some(true) {
        return None;
    }
    let action = match frame.r#type.as_str() {
        "stream:thinking_start" | "stream:thinking_chunk" | "stream:tool_result" => AgentAction::Think,
        "stream:content_chunk" => AgentAction::Write,
        "stream:tool_call" => {
            let call = frame.tool_call.as_ref();
            let name = call.and_then(|c| c.name.as_deref()).unwrap_or("");
            let command = call.is_some_and(|c| is_command_call(Some(name), &c.args));
            classify_tool_action(name, command)
        }
        "stream:tool_permission_required" | "stream:tool_user_input_required" => AgentAction::Wait,
        "stream:tool_permission_resolved" => last_tool.unwrap_or(AgentAction::Think),
        "stream:error" => AgentAction::Error,
        "stream:end" => return Some(FrameAction::Clear),
        _ => return None,
    };
    Some(FrameAction::Action(action))
}
