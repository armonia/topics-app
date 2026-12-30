//! `tool-deferral.ts`: MCP and rare Topics schemas travel deferred, and load
//! when the model asks for them with `tool_search`. A tool the history calls and
//! no longer references is sent loaded; a referenced one the fleet lost is still
//! declared, or the API refuses the whole request.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{json, Map, Value};

use super::{js, topics, ToolDeps};
use crate::api::{is_mcp_tool, AgentMessage, ChatRole, Content, ToolResult, ToolSpec};

pub const TOOL_SEARCH_NAME: &str = "tool_search";

/// The Topics tools that stay loaded in every request.
pub const ESSENTIAL_TOPICS_TOOLS: &[&str] = &[
    "spawn_agent", "send_to_agent", "read_agent", "stop_agent", "list_agents",
    "ask_user_question", "run_command", "run_script", "read_process_output", "wait_for_process",
    "list_tasks", "get_task", "comment_task", "create_task", "update_task", "wait_for_condition",
    // Named by the board card's kickoff: a deferred tool the prompt names is a search for nothing.
    "ask_open_question", "open_browser_pane", "request_login", "browser_read_screen", "browser_save_state", "list_processes",
    "list_global_tasks", "get_global_task", "create_global_task", "update_global_task", "comment_global_task",
];

const DEFAULT_RESULTS: f64 = 5.0;
const MAX_RESULTS: f64 = 20.0;

/// A tool as it goes in the request body.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OfferedTool {
    #[serde(flatten)]
    pub spec: ToolSpec,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub defer_loading: bool,
}

fn loaded(spec: ToolSpec) -> OfferedTool {
    OfferedTool { spec, defer_loading: false }
}

/// The names the deferral asks about, read once per call.
struct Table(HashSet<String>);

impl Table {
    fn of(deps: &ToolDeps) -> Table {
        Table(topics::topics_tool_names(deps).into_iter().collect())
    }

    fn deferrable(&self, name: &str) -> bool {
        is_mcp_tool(name) || (self.0.contains(name) && !ESSENTIAL_TOPICS_TOOLS.contains(&name))
    }
}

pub fn is_deferrable_tool(deps: &ToolDeps, name: &str) -> bool {
    Table::of(deps).deferrable(name)
}

pub fn tool_search_enabled() -> bool {
    std::env::var("TOPICS_TOOL_SEARCH").as_deref() != Ok("off")
}

/// Names the history loads through a `tool_reference`, in order of appearance.
pub fn referenced_tools(history: &[AgentMessage]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for message in history {
        let Content::Blocks(blocks) = &message.content else { continue };
        for block in blocks.iter().filter(|b| b.kind == "tool_result") {
            let Some(Value::Array(inner)) = &block.content else { continue };
            for item in inner.iter().filter(|i| i.get("type").and_then(Value::as_str) == Some("tool_reference")) {
                match item.get("tool_name").and_then(Value::as_str) {
                    Some(name) if !name.is_empty() && seen.insert(name) => names.push(name.to_string()),
                    _ => {}
                }
            }
        }
    }
    names
}

/// Deferrable tools the history has called.
pub fn called_mcp_tools(deps: &ToolDeps, history: &[AgentMessage]) -> Vec<String> {
    called(&Table::of(deps), history)
}

fn called(table: &Table, history: &[AgentMessage]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for message in history.iter().filter(|m| m.role == ChatRole::Assistant) {
        let Content::Blocks(blocks) = &message.content else { continue };
        for block in blocks.iter().filter(|b| b.kind == "tool_use") {
            match &block.name {
                Some(name) if !name.is_empty() && table.deferrable(name) && !names.contains(name) => names.push(name.clone()),
                _ => {}
            }
        }
    }
    names
}

/// The tools of one round as the API should see them.
pub fn with_deferred_mcp(deps: &ToolDeps, tools: &[ToolSpec], history: &[AgentMessage]) -> Vec<OfferedTool> {
    let referenced = referenced_tools(history);
    let mut offered = defer(deps, tools, history, &referenced);
    let gone: Vec<OfferedTool> = referenced.iter().filter(|name| !offered.iter().any(|t| &t.spec.name == *name)).map(|name| gone_tool_spec(name)).collect();
    offered.extend(gone);
    offered
}

fn defer(deps: &ToolDeps, tools: &[ToolSpec], history: &[AgentMessage], referenced: &[String]) -> Vec<OfferedTool> {
    let untouched = || tools.iter().cloned().map(loaded).collect();
    if !tool_search_enabled() {
        return untouched();
    }
    let table = Table::of(deps);
    let deferrable: Vec<&ToolSpec> = tools.iter().filter(|t| table.deferrable(&t.name)).collect();
    if deferrable.is_empty() {
        return untouched();
    }
    let called = called(&table, history);
    let (pinned, deferred): (Vec<&ToolSpec>, Vec<&ToolSpec>) =
        deferrable.into_iter().partition(|t| called.contains(&t.name) && !referenced.contains(&t.name));
    if deferred.is_empty() {
        return untouched();
    }
    let mut out: Vec<OfferedTool> = tools.iter().filter(|t| !table.deferrable(&t.name)).cloned().map(loaded).collect();
    out.extend(pinned.into_iter().cloned().map(loaded));
    out.push(loaded(tool_search_spec(&deferred)));
    out.extend(deferred.into_iter().map(|t| OfferedTool { spec: t.clone(), defer_loading: true }));
    out
}

fn gone_tool_spec(name: &str) -> OfferedTool {
    OfferedTool {
        spec: ToolSpec {
            name: name.to_string(),
            description: "No longer available: the MCP server that offered this tool does not list it any more. Do not call it.".into(),
            input_schema: json!({ "type": "object", "properties": {} }),
            eager_input_streaming: false,
        },
        defer_loading: true,
    }
}

/// The search tool; its description names every deferred tool.
pub fn tool_search_spec(deferred: &[&ToolSpec]) -> ToolSpec {
    let names = deferred.iter().map(|t| t.name.as_str()).collect::<Vec<_>>().join("\n");
    ToolSpec {
        name: TOOL_SEARCH_NAME.into(),
        eager_input_streaming: false,
        description: format!(
            "Load the schemas of deferred tools so you can call them. The tools below are available but their \
             parameters are not loaded: call this first, then call the tool. Query with `select:<name>[,<name>...]` \
             for exact names, or with keywords (prefix a word with + to require it).\n\nDeferred tools:\n{names}"
        ),
        input_schema: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "`select:name1,name2` or keywords" },
                "max_results": { "type": "number", "description": "How many tools to load (default 5, at most 20)" },
            },
            "required": ["query"],
        }),
    }
}

/// `runToolSearch` over the tools this round offers.
pub fn run_tool_search(input: &Map<String, Value>, catalog: &[ToolSpec]) -> ToolResult {
    let query = js::string_or_empty(input.get("query"));
    let query = js::trim(&query);
    let asked = js::number(input.get("max_results"));
    let limit = if asked.is_nan() || asked == 0.0 { DEFAULT_RESULTS } else { asked }.clamp(1.0, MAX_RESULTS) as usize;
    let lower = query.to_lowercase();
    let select = lower.starts_with("select:");
    let found: Vec<&ToolSpec> = if select {
        // Every name asked for; a bare tool name loads it from every server that has one.
        query
            .get("select:".len()..)
            .unwrap_or_default()
            .split(',')
            .map(js::trim)
            .filter(|w| !w.is_empty())
            .flat_map(|wanted| match catalog.iter().find(|t| t.name == wanted) {
                Some(exact) => vec![exact],
                None => catalog.iter().filter(|t| t.name.ends_with(&format!("__{wanted}"))).collect(),
            })
            .collect()
    } else {
        let words: Vec<&str> = lower.split(js::is_space).filter(|w| !w.is_empty()).collect();
        let required: Vec<&str> = words.iter().filter_map(|w| w.strip_prefix('+')).filter(|w| !w.is_empty()).collect();
        let terms: Vec<&str> = words
            .iter()
            .map(|w| w.strip_prefix('+').unwrap_or(w))
            .flat_map(|w| w.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())))
            .filter(|w| !w.is_empty())
            .collect();
        let mut scored: Vec<(usize, &ToolSpec)> = catalog
            .iter()
            .map(|tool| {
                let name = tool.name.to_lowercase();
                let description = tool.description.to_lowercase();
                let text = format!("{name} {description}");
                if required.iter().any(|r| !text.contains(r)) {
                    return (0, tool);
                }
                let score = terms.iter().map(|w| 3 * usize::from(name.contains(w)) + usize::from(description.contains(w))).sum();
                (score, tool)
            })
            .filter(|(score, _)| *score > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| js::order(&a.1.name, &b.1.name)));
        scored.into_iter().map(|(_, tool)| tool).collect()
    };
    let mut seen = HashSet::new();
    let mut names: Vec<String> = found.iter().filter(|t| seen.insert(&t.name)).map(|t| t.name.clone()).collect();
    if !select {
        names.truncate(limit);
    }
    if names.is_empty() {
        let all = catalog.iter().map(|t| t.name.as_str()).collect::<Vec<_>>().join("\n");
        return ToolResult::ok(format!("No deferred tool matches \"{query}\". Deferred tools:\n{all}"));
    }
    let content = format!("Loaded {} tool(s): {}", names.len(), names.join(", "));
    ToolResult { content, references: Some(names), ..ToolResult::default() }
}
