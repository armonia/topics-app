//! `shared/tool-detail.ts`: a raw tool name and its arguments as the typed
//! `ToolCallDetail` the renderer branches on. `isSetGoalTool`, `pageHost` and
//! `TODO_TOOL_NAMES` are read by the client alone.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::ports::ToolDetailDeps;
use crate::shared::agent_action::is_command_call;
use crate::shared::plan_file::is_plan_file;
use crate::shared::views::{normalize_view_spec, view_id_from_result};
use crate::shared::views_util::*;

/// The Topics bridge tools, as the native provider names them: bare.
pub const TOPICS_BRIDGE_TOOLS: &[&str] = &[
    "open_browser_pane", "request_login", "close_browser_pane", "browser_list_tabs", "browser_focus_tab", "import_chrome",
    "disk_usage", "run_script", "run_command", "list_processes", "read_process_output", "stop_process",
    "list_tasks", "create_task", "get_task", "get_goal", "close_goal", "set_goal", "update_goal_steps", "ask_open_question", "withdraw_open_question", "declare_close_state",
    "update_task", "wait_for_condition", "wait_for_mail", "wait_for_pr", "wait_for_local", "cancel_local_wait", "cancel_mail_wait", "cancel_pr_wait", "read_mail", "search_mail", "hand_card_to_person", "label_task", "big_card", "comment_task", "review_task",
    "list_global_tasks", "get_global_task", "create_global_task", "update_global_task", "comment_global_task",
    "move_session_to_project", "move_chat", "spawn_agent", "send_to_agent", "read_agent", "list_agents", "stop_agent",
    "switch_topic", "new_topic", "create_project", "open_project", "send_chat_message", "read_chat_messages",
    "resolve_tab", "send_mail", "google_call", "phone_test",
    "create_scheduled_job", "list_scheduled_jobs", "run_scheduled_job", "pause_scheduled_job", "delete_scheduled_job",
];

/// The in-app browser tools, also bare.
pub const TOPICS_BROWSER_TOOLS: &[&str] = &[
    "browser_open", "browser_observe", "browser_act", "browser_extract", "browser_get_text",
    "browser_screenshot", "browser_verify", "browser_read_screen", "browser_console", "browser_network", "browser_eval",
    "browser_save_state", "browser_load_state", "browser_point", "browser_import_chrome",
    "browser_status", "browser_upload",
];

const LINE_END: &str = r"\n\r\x{2028}\x{2029}";

fn regex(pattern: &str) -> Regex {
    // `{S}` is JavaScript's `\s`, `{L}` its line terminators.
    Regex::new(&pattern.replace("{S}", JS_SPACE).replace("{L}", LINE_END)).expect("a fixed pattern")
}

/// The outcome line of `open_browser_pane`, wherever a warning pushed it.
static OPEN_PANE_OUTCOME: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"(?:\A|[{L}])(Opened browser pane|Browser context ready) at ([^{S}]+)(?: \(title: ([^{L}]*?)\))?(?: \x{2014} |[{S}]*\[media:|[{S}]*\[contextId:|[{L}]|\z)")
});
static OPENED_MEDIA: LazyLock<Regex> = LazyLock::new(|| regex(r"\[media: ([^\]]+)\]"));
static OPENED_CONTEXT: LazyLock<Regex> = LazyLock::new(|| regex(r"\[contextId: ([^\]{S}]+)\][{S}]*\z"));
static NAVIGATION_FAILED: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:\A|[{L}])navigation failed: "));
static PHONE_PAGE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?:\A|[{L}])Page: ([^{S}]+)(?:[{L}]|\z)"));
static AGENT_ID: LazyLock<Regex> = LazyLock::new(|| regex(r"agentId=([0-9a-f-]{36})"));
static MODEL_FIELD: LazyLock<Regex> = LazyLock::new(|| regex(r" · model=([^{S}·]+)( \()?"));

/// Lowercase + trim, for alias match.
fn canon(name: &str) -> String {
    js_trim(&name.to_lowercase()).to_string()
}

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    get(v, key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The first of the keys holding a non-empty string.
fn first<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| s(v, k))
}

/// `update_goal_steps`, bare or behind any MCP prefix.
pub fn is_goal_steps_tool(name: &str) -> bool {
    let c = canon(name);
    c == "update_goal_steps" || c.ends_with("__update_goal_steps")
}

/// Goal steps as a todo.
pub fn goal_steps_as_todo(args: Option<&Value>) -> Option<Value> {
    let args = as_record(args);
    let steps = get(&args, "steps")?.as_array()?;
    let mut items = Vec::new();
    for raw in steps {
        let step = if raw.is_string() { json!({ "content": raw }) } else { as_record(Some(raw)) };
        let Some(content) = s(&step, "content") else { continue };
        let status = s(&step, "status").unwrap_or("pending");
        if !["pending", "in_progress", "completed"].contains(&status) {
            return None;
        }
        items.push(json!({ "content": content, "status": status }));
    }
    (!items.is_empty()).then(|| json!({ "type": "todo", "items": items }))
}

/// An object under construction; optional fields are added only when present.
struct Detail(Map<String, Value>);

impl Detail {
    fn new(kind: &str) -> Self {
        Detail(Map::new()).with("type", kind)
    }
    fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.0.insert(key.into(), value.into());
        self
    }
    fn opt<V: Into<Value>>(mut self, key: &str, value: Option<V>) -> Self {
        if let Some(value) = value {
            self.0.insert(key.into(), value.into());
        }
        self
    }
    fn done(self) -> Value {
        Value::Object(self.0)
    }
}

fn browser_open_detail(c: &str, a: &Value, result: Option<&str>) -> Option<Value> {
    let url = s(a, "url")?;
    let name = s(a, "name").map(js_trim).filter(|n| !n.is_empty());
    let base = Detail::new("browser").with("url", url).opt("name", name);
    let Some(result) = result else { return Some(base.done()) };
    if c == "open_browser_pane" || c == "mcp__topics__open_browser_pane" {
        let m = OPEN_PANE_OUTCOME.captures(result)?;
        // The context is ready but the page is not: nothing to point at.
        if NAVIGATION_FAILED.is_match(&result[..m.get(1)?.start()]) {
            return None;
        }
        let context = OPENED_CONTEXT.captures(result).map(|c| c[1].to_string());
        let media = OPENED_MEDIA.captures(result).map(|c| c[1].to_string());
        return Some(
            base.opt("title", m.get(3).map(|t| t.as_str()).filter(|t| !t.is_empty()))
                .opt("contextId", context)
                .opt("media", media)
                .with("visible", &m[1] == "Opened browser pane")
                .with("result", result)
                .done(),
        );
    }
    let body = as_record(Some(&serde_json::from_str::<Value>(result).ok()?));
    if get(&body, "error").is_some() {
        return None;
    }
    // The final URL after a redirect: it is the page the agent is looking at.
    let url = s(&body, "url")?;
    Some(base.with("url", url).opt("title", s(&body, "title")).opt("contextId", s(&body, "contextId")).with("result", result).done())
}

fn phone_test_detail(a: &Value, result: Option<&str>) -> Option<Value> {
    let result = result?;
    let media = OPENED_MEDIA.captures(result).map(|c| c[1].to_string())?;
    let url = s(a, "url").map(str::to_string).or_else(|| PHONE_PAGE.captures(result).map(|c| c[1].to_string()))?;
    Some(Detail::new("browser").with("url", url).with("name", "phone").with("media", media).with("result", result).done())
}

const SHELL_NAMES: &[&str] = &["bash", "shell", "exec_command", "run_command", "terminal", "exec"];
const READ_NAMES: &[&str] = &["read", "read_file", "view_file", "view"];
const EDIT_NAMES: &[&str] = &["edit", "edit_file", "multiedit", "apply_patch", "apply_diff", "str_replace_editor", "str_replace"];
const WRITE_NAMES: &[&str] = &["write", "write_file", "create_file"];
/// `isFileWriteTool`: a tool whose call carries the whole text of a file.
pub fn is_file_write_tool(name: &str) -> bool {
    WRITE_NAMES.contains(&canon(name).as_str())
}
/// `isFileEditTool`: a tool whose call carries a piece of a file, before and after.
pub fn is_file_edit_tool(name: &str) -> bool {
    EDIT_NAMES.contains(&canon(name).as_str())
}
/// How many lines come before the text of a call still being written.
fn lines_above(a: &Value) -> Option<Value> {
    get(a, "lines_above").filter(|v| v.is_number()).cloned()
}
const SEARCH_NAMES: &[&str] = &["search", "websearch", "web_search"];
const FETCH_NAMES: &[&str] = &["webfetch", "web_fetch", "fetch"];
const TODO_LIST_NAMES: &[&str] = &["todowrite", "todo_write"];
const TODO_ITEM_NAMES: &[&str] = &["taskcreate", "task_create", "taskupdate", "task_update"];
const PROGRESS: &[&str] = &["in_progress", "completed", "pending"];

fn null_access(expression: &str) -> String {
    format!("null is not an object (evaluating '{expression}')")
}

fn todo_item(t: &Value) -> Result<Value, String> {
    if t.is_null() {
        return Err(null_access("t.content"));
    }
    Ok(Detail(Map::new())
        .with("content", s(t, "content").unwrap_or_default())
        .with("status", s(t, "status").unwrap_or("pending"))
        .opt("activeForm", s(t, "activeForm"))
        .done())
}

fn option_label(o: &Value) -> String {
    s(o, "label").map_or_else(|| js_string(o), str::to_string)
}

fn question(q: &Value) -> Result<Value, String> {
    if q.is_null() {
        return Err(null_access("q.question"));
    }
    let options = get(q, "options").and_then(Value::as_array).map(|o| o.iter().map(option_label).collect::<Vec<_>>());
    Ok(Detail(Map::new()).with("question", s(q, "question").unwrap_or_default()).opt("header", s(q, "header")).opt("options", options).done())
}

/// Build a `ToolCallDetail`. `result` enriches it on `tool_result` events;
/// `failed` is for a caller that knows the call errored. `Err` is what Bun
/// would have thrown.
pub fn derive_tool_detail(
    deps: &dyn ToolDetailDeps,
    name: &str,
    args: Option<&Value>,
    result: Option<&str>,
    failed: bool,
) -> Result<Value, String> {
    let c = canon(name);
    let c = c.as_str();
    let a = &as_record(args);
    // `args ? { args: a } : {}` and `result ? { .. } : {}`.
    let given = truthy(args).then(|| a.clone());
    let result = result.filter(|r| !r.is_empty());
    let is = |names: &[&str]| names.contains(&c);

    if !failed && is(&["open_browser_pane", "mcp__topics__open_browser_pane", "browser_open", "mcp__topics__browser_open"]) {
        if let Some(opened) = browser_open_detail(c, a, result) {
            return Ok(opened);
        }
    }
    if !failed && is(&["phone_test", "mcp__topics__phone_test"]) {
        if let Some(shot) = phone_test_detail(a, result) {
            return Ok(shot);
        }
    }
    if is_goal_steps_tool(name) {
        if let Some(todo) = goal_steps_as_todo(Some(a)) {
            return Ok(todo);
        }
    }

    // Codex names a command after itself: it is a shell call all the same.
    if is(SHELL_NAMES) || args.is_some_and(|args| is_command_call(Some(name), args)) {
        return Ok(Detail::new("shell")
            .with("command", first(a, &["command", "cmd", "input"]).unwrap_or_default())
            .opt("description", s(a, "description"))
            .opt("cwd", s(a, "cwd"))
            .opt("background", (get(a, "run_in_background") == Some(&Value::Bool(true))).then_some(true))
            .opt("output", result)
            .done());
    }
    if is(READ_NAMES) {
        let number = |key: &str| get(a, key).filter(|v| v.is_number()).cloned();
        return Ok(Detail::new("read")
            .with("filePath", first(a, &["file_path", "filePath", "path"]).unwrap_or_default())
            .opt("content", result)
            .opt("offset", number("offset"))
            .opt("limit", number("limit"))
            .done());
    }
    if is(EDIT_NAMES) {
        if c == "multiedit" {
            if let Some(edits) = get(a, "edits").and_then(Value::as_array) {
                let diff = if edits.is_empty() { None } else { Some(deps.batch_edit_unified_diff(edits)?) };
                return Ok(Detail::new("edit")
                    .with("filePath", first(a, &["file_path", "filePath"]).unwrap_or_default())
                    .opt("unifiedDiff", diff)
                    .done());
            }
        }
        return Ok(Detail::new("edit")
            .with("filePath", first(a, &["file_path", "filePath", "path"]).unwrap_or_default())
            .opt("oldString", first(a, &["old_string", "old"]))
            .opt("newString", first(a, &["new_string", "new"]))
            .opt("unifiedDiff", s(a, "unified_diff"))
            .opt("linesAbove", lines_above(a))
            .done());
    }
    if is(WRITE_NAMES) {
        let path = first(a, &["file_path", "filePath", "path"]).unwrap_or_default();
        let content = s(a, "content");
        // A write into `.claude/plans/` is the plan, once it is whole.
        if let Some(content) = content.filter(|_| lines_above(a).is_none() && is_plan_file(path)) {
            return Ok(Detail::new("plan").with("text", content).done());
        }
        return Ok(Detail::new("write").with("filePath", path).opt("content", content).opt("linesAbove", lines_above(a)).done());
    }
    let search = |query: Option<&str>, tool: &str, mode: Option<&str>| {
        Detail::new("search").with("toolName", tool).with("query", query.unwrap_or_default()).opt("mode", mode).opt("content", result).done()
    };
    if c == "grep" {
        let mode = s(a, "output_mode").filter(|m| ["files_with_matches", "count", "content"].contains(m));
        return Ok(search(first(a, &["pattern", "query"]), "grep", mode));
    }
    if c == "glob" {
        return Ok(search(first(a, &["pattern", "query"]), "glob", None));
    }
    if is(SEARCH_NAMES) {
        return Ok(search(first(a, &["query", "q"]), "web_search", None));
    }
    if is(FETCH_NAMES) {
        return Ok(Detail::new("fetch").with("url", s(a, "url").unwrap_or_default()).opt("prompt", s(a, "prompt")).opt("result", result).done());
    }
    if is(TODO_LIST_NAMES) {
        if let Some(todos) = get(a, "todos").and_then(Value::as_array) {
            let items = todos.iter().map(todo_item).collect::<Result<Vec<_>, _>>()?;
            return Ok(Detail::new("todo").with("items", items).done());
        }
    }
    // One task at a time: with no text to show, or on `deleted`, it falls through.
    if is(TODO_ITEM_NAMES) {
        let status = s(a, "status");
        let known = status.filter(|st| PROGRESS.contains(st));
        if let Some(content) = s(a, "subject").filter(|_| status.is_none() || known.is_some()) {
            let item = Detail(Map::new()).with("content", content).with("status", known.unwrap_or("pending")).opt("activeForm", s(a, "activeForm"));
            return Ok(Detail::new("todo").with("items", vec![item.done()]).done());
        }
    }
    if is(&["exitplanmode", "exit_plan_mode", "enterplanmode", "enter_plan_mode"]) {
        return Ok(Detail::new("plan").with("text", first(a, &["plan", "text"]).unwrap_or_default()).done());
    }

    // Agent-fleet harness tools.
    if is(&["sendmessage", "send_message"]) {
        return Ok(Detail::new("agent_message")
            .with("to", s(a, "to").unwrap_or_default())
            .opt("summary", s(a, "summary"))
            .opt("message", get(a, "message").and_then(Value::as_str))
            .opt("result", result)
            .done());
    }
    // Topics' own, bare (native runtime) or `mcp__topics__`.
    for (via, to, words) in [("send_chat_message", "topic_id", "message"), ("send_to_agent", "agent_id", "input")] {
        if c.ends_with(via) {
            return Ok(Detail::new("agent_message")
                .with("via", via)
                .with("to", s(a, to).unwrap_or_default())
                .opt("message", get(a, words).and_then(Value::as_str))
                .opt("result", result)
                .done());
        }
    }
    let control = |op: &str, target: Option<&str>| Detail::new("agent_control").with("op", op).opt("target", target).opt("result", result).done();
    if is(&["listagents", "list_agents"]) {
        return Ok(control("list", None));
    }
    if is(&["taskoutput", "task_output"]) {
        return Ok(control("output", first(a, &["task_id", "taskId"])));
    }
    if is(&["taskstop", "task_stop"]) {
        return Ok(control("stop", first(a, &["task_id", "taskId", "shell_id"])));
    }
    if c == "artifact" {
        return Ok(Detail::new("artifact")
            .with("action", s(a, "action").unwrap_or("publish"))
            .opt("title", s(a, "title"))
            .opt("url", s(a, "url"))
            .opt("filePath", first(a, &["file_path", "filePath"]))
            .opt("result", result)
            .done());
    }
    // A generative view: arguments that do not normalize fall through.
    if c == "show_view" || c.ends_with("__show_view") {
        if let Ok(spec) = normalize_view_spec(a)? {
            if !failed {
                return Ok(Detail::new("view").with("view", spec).opt("viewId", view_id_from_result(result)).opt("result", result).done());
            }
        }
    }
    if is(&["askuserquestion", "ask_user_question"]) || c.ends_with("__ask_user_question") {
        let questions = get(a, "questions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let questions = questions.iter().map(question).collect::<Result<Vec<_>, _>>()?;
        return Ok(Detail::new("ask_user").with("questions", questions).opt("result", result).done());
    }
    if is(&["toolsearch", "tool_search"]) {
        return Ok(Detail::new("search").with("query", s(a, "query").unwrap_or_default()).with("toolName", "tool_search").opt("content", result).done());
    }
    // Sub-agent: `actions` is filled in by the sidechain tracker.
    if is(&["task", "agent"]) {
        return Ok(Detail::new("sub_agent")
            .opt("subAgentType", s(a, "subagent_type"))
            .opt("description", s(a, "description"))
            .opt("model", s(a, "model"))
            .with("actions", Value::Array(Vec::new()))
            .opt("result", result)
            .done());
    }
    if c == "spawn_agent" || c.ends_with("__spawn_agent") {
        let agent_id = result.and_then(|r| AGENT_ID.captures(r)).map(|c| c[1].to_string());
        // `model=default (why)`: no `--model` went out.
        let field = result.and_then(|r| MODEL_FIELD.captures(r));
        let noted = field.as_ref().is_some_and(|f| f.get(2).is_some());
        let model = field.as_ref().map(|f| f[1].to_string()).or_else(|| s(a, "model").map(str::to_string)).filter(|_| !noted);
        let description = s(a, "prompt").map(|p| if utf16_len(p) > 120 { format!("{}…", utf16_head(p, 119)) } else { p.to_string() });
        return Ok(Detail::new("sub_agent")
            .with("via", "spawn_agent")
            .opt("subAgentType", s(a, "agent_type"))
            .opt("description", description)
            .opt("name", s(a, "name"))
            .opt("model", model)
            .opt("agentId", agent_id)
            .with("actions", Value::Array(Vec::new()))
            .opt("result", result)
            .done());
    }
    if c == "monitor" {
        let ws = as_record(get(a, "ws"));
        return Ok(Detail::new("monitor")
            .with("description", s(a, "description").unwrap_or_default())
            .opt("command", s(a, "command"))
            .opt("wsUrl", s(&ws, "url"))
            .opt("persistent", (get(a, "persistent") == Some(&Value::Bool(true))).then_some(true))
            .opt("result", result)
            .done());
    }
    if is(&["bashoutput", "bash_output"]) {
        return Ok(Detail::new("bash_output")
            .with("shellId", first(a, &["bash_id", "shell_id", "id"]).unwrap_or_default())
            .opt("filter", s(a, "filter"))
            .opt("output", result)
            .done());
    }
    if is(&["killshell", "killbash", "kill_shell", "kill_bash"]) {
        return Ok(Detail::new("kill_shell").with("shellId", first(a, &["shell_id", "bash_id", "id"]).unwrap_or_default()).opt("result", result).done());
    }
    if is(&["notebookedit", "notebook_edit"]) {
        return Ok(Detail::new("notebook_edit")
            .with("notebookPath", first(a, &["notebook_path", "notebookPath", "path"]).unwrap_or_default())
            .opt("cellId", s(a, "cell_id"))
            .opt("editMode", s(a, "edit_mode"))
            .opt("cellType", s(a, "cell_type"))
            .done());
    }
    if c == "skill" {
        return Ok(Detail::new("skill").with("skill", first(a, &["skill", "name"]).unwrap_or_default()).opt("args", s(a, "args")).opt("result", result).done());
    }
    if is(&["slashcommand", "slash_command"]) {
        return Ok(Detail::new("slash_command").with("command", first(a, &["command", "slash"]).unwrap_or_default()).opt("result", result).done());
    }
    if c == "lsp" {
        return Ok(Detail::new("lsp")
            .with("operation", s(a, "operation").unwrap_or_default())
            .opt("filePath", first(a, &["filePath", "file_path"]))
            .opt("symbol", s(a, "query"))
            .opt("result", result)
            .done());
    }
    // The wait on a process carries the id that keeps its card live.
    if c == "wait_for_process" || c.ends_with("__wait_for_process") {
        return Ok(Detail::new("wait")
            .with("processId", first(a, &["process_id", "processId"]).unwrap_or_default())
            .opt("until", s(a, "until"))
            .opt("timeoutMs", get(a, "timeout_ms").filter(|v| v.is_number()).cloned())
            .opt("result", result)
            .done());
    }
    // A call on a card of the board: the transcript draws the card itself.
    if let Some(card) = deps.task_tool_call(name, truthy(args).then_some(a), result) {
        let field = |key: &str| get(&card, key).filter(|v| truthy(Some(v))).cloned();
        return Ok(Detail::new("task_card")
            .opt("tool", get(&card, "tool").cloned())
            .opt("action", get(&card, "action").cloned())
            .opt("taskId", field("taskId"))
            .opt("reason", field("reason"))
            .opt("args", given)
            .opt("result", result)
            .done());
    }
    // The native provider calls the bridge tools under their bare names.
    let browser = TOPICS_BROWSER_TOOLS.contains(&c);
    if browser || TOPICS_BRIDGE_TOOLS.contains(&c) {
        let server = if browser { "browser" } else { "topics" };
        return Ok(Detail::new("mcp").with("server", server).with("tool", name).opt("args", given).opt("result", result).done());
    }
    if c.starts_with("mcp__") {
        let parts: Vec<&str> = name.split("__").collect();
        let tool = parts.get(2..).map(|p| p.join("__")).filter(|t| !t.is_empty()).unwrap_or_else(|| name.to_string());
        return Ok(Detail::new("mcp")
            .with("server", parts.get(1).copied().unwrap_or("mcp"))
            .with("tool", tool)
            .opt("args", given)
            .opt("result", result)
            .done());
    }
    let raw = Detail(Map::new()).opt("args", given).opt("result", result).done();
    Ok(Detail::new("unknown").with("raw", raw).done())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake;

    impl ToolDetailDeps for Fake {
        fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String> {
            Ok(format!("{} edits", edits.len()))
        }
        fn task_tool_call(&self, name: &str, _: Option<&Value>, _: Option<&str>) -> Option<Value> {
            (name == "create_task").then(|| json!({ "tool": name, "action": "created", "taskId": "abc" }))
        }
    }

    #[test]
    fn the_dependencies_decide_plan_diff_and_card() {
        let derive = |name, args: Value| derive_tool_detail(&Fake, name, Some(&args), None, false);
        assert_eq!(derive("Write", json!({ "file_path": "/h/.claude/plans/a.md", "content": "p" })), Ok(json!({ "type": "plan", "text": "p" })));
        // A plan still being written is a file, with the lines above the piece it shows.
        assert_eq!(
            derive("Write", json!({ "file_path": "/h/.claude/plans/a.md", "content": "p", "lines_above": 3 })),
            Ok(json!({ "type": "write", "filePath": "/h/.claude/plans/a.md", "content": "p", "linesAbove": 3 }))
        );
        assert_eq!(
            derive("MultiEdit", json!({ "file_path": "a", "edits": [{}, {}] })),
            Ok(json!({ "type": "edit", "filePath": "a", "unifiedDiff": "2 edits" }))
        );
        assert_eq!(
            derive("create_task", json!({})),
            Ok(json!({ "type": "task_card", "tool": "create_task", "action": "created", "taskId": "abc", "args": {} }))
        );
    }
}
