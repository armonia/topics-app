//! Schemas that travel deferred and load when the model asks for them: port of
//! `tool-deferral.ts` as `runAgentTurn` uses it. Deferrable are the MCP tools
//! and the Topics tools a chat rarely uses (`is_deferrable`). Each round offers
//! the other tools, then the deferrable ones the history called and no longer
//! references, then `tool_search`, then every other deferrable one with
//! `defer_loading: true`, then a stub for each referenced tool the fleet no
//! longer lists. `TOPICS_TOOL_SEARCH=off` in the host's environment sends
//! every schema loaded, as the server reads it in its own process.
//!
//! The list is a sequence of slots: a tool of the spec (`tools`, `mcpTools`)
//! or one made for this round. The prompt-cache mark goes in place on a spec
//! tool, as the server's loop marks its shared objects, and on a made one only in
//! the body, since the server's loop makes those again every round.

use serde_json::{json, Value};
use std::collections::HashSet;

pub const TOOL_SEARCH_NAME: &str = "tool_search";
const DEFAULT_RESULTS: f64 = 5.0;
const MAX_RESULTS: f64 = 20.0;
const LISTS: [&str; 2] = ["tools", "mcpTools"];

/// A tool of one round: a spec tool by its place, or one made for the round.
pub enum Slot {
    Spec(usize, usize),
    Made(Value),
}

pub fn enabled() -> bool {
    std::env::var("TOPICS_TOOL_SEARCH").ok().as_deref() != Some("off")
}

/// `referencedTools`: names a `tool_reference` inside a `tool_result` loads, first seen first.
pub fn referenced(history: &[Value]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for m in history {
        for b in m["content"].as_array().into_iter().flatten() {
            if b["type"] != "tool_result" {
                continue;
            }
            for inner in b["content"].as_array().into_iter().flatten() {
                if let Some(n) = inner["tool_name"].as_str().filter(|n| inner["type"] == "tool_reference" && !n.is_empty()) {
                    if !names.iter().any(|x| x == n) {
                        names.push(n.to_string());
                    }
                }
            }
        }
    }
    names
}

/// `ESSENTIAL_TOPICS_TOOLS`: the Topics tools that stay loaded in every request.
/// The contract compares the whole table's split with the server's, so a name
/// added on one side alone is a red test.
const ESSENTIAL_TOPICS_TOOLS: &[&str] = &[
    "spawn_agent", "send_to_agent", "read_agent", "stop_agent", "list_agents",
    "ask_user_question", "run_command", "run_script", "read_process_output", "wait_for_process",
    "list_tasks", "get_task", "comment_task", "create_task", "update_task", "wait_for_condition",
    "ask_open_question", "open_browser_pane", "request_login", "browser_read_screen", "browser_save_state", "list_processes",
    "list_global_tasks", "get_global_task", "create_global_task", "update_global_task", "comment_global_task",
];

/// `isDeferrableTool`: any MCP tool, and a Topics tool outside the essential set.
pub fn is_deferrable(spec: &Value, name: &str) -> bool {
    crate::mcp::is_mcp(name) || (crate::mcp::in_topics_table(spec, name) && !ESSENTIAL_TOPICS_TOOLS.contains(&name))
}

/// `calledMcpTools`: deferrable tools the history has called.
fn called(spec: &Value, history: &[Value]) -> HashSet<String> {
    history
        .iter()
        .filter(|m| m["role"] == "assistant")
        .flat_map(|m| m["content"].as_array().into_iter().flatten())
        .filter(|b| b["type"] == "tool_use")
        .filter_map(|b| b["name"].as_str().filter(|n| is_deferrable(spec, n)))
        .map(str::to_string)
        .collect()
}

pub fn value<'a>(spec: &'a Value, slot: &'a Slot) -> &'a Value {
    match slot {
        Slot::Spec(k, i) => &spec[LISTS[*k]][*i],
        Slot::Made(v) => v,
    }
}

/// The spec tool a slot names, to mark in place; none for a made one.
pub fn spec_tool_mut<'a>(spec: &'a mut Value, slot: &Slot) -> Option<&'a mut Value> {
    match slot {
        Slot::Spec(k, i) => Some(&mut spec[LISTS[*k]][*i]),
        Slot::Made(_) => None,
    }
}

fn name_of<'a>(spec: &'a Value, slot: &'a Slot) -> &'a str {
    value(spec, slot)["name"].as_str().unwrap_or("")
}

/// `withDeferredMcp` over the tools the profile lets the spec offer.
pub fn slots(spec: &Value, history: &[Value]) -> Vec<Slot> {
    let offered: Vec<Slot> = LISTS
        .iter()
        .enumerate()
        .flat_map(|(k, key)| (0..spec[key].as_array().map_or(0, Vec::len)).map(move |i| Slot::Spec(k, i)))
        .filter(|s| value(spec, s)["name"].as_str().is_none_or(|n| crate::mcp::tool_allowed(spec, n)))
        .collect();
    let referenced = referenced(history);
    let mut out = defer(spec, offered, history, &referenced);
    let gone: Vec<&String> = referenced.iter().filter(|n| !out.iter().any(|s| name_of(spec, s) == n.as_str())).collect();
    for name in gone {
        out.push(Slot::Made(gone_tool_spec(name)));
    }
    out
}

fn defer(spec: &Value, tools: Vec<Slot>, history: &[Value], referenced: &[String]) -> Vec<Slot> {
    if !enabled() {
        return tools;
    }
    let deferrable = |s: &Slot| is_deferrable(spec, name_of(spec, s));
    if !tools.iter().any(deferrable) {
        return tools;
    }
    let called = called(spec, history);
    let pinned = |s: &Slot| called.contains(name_of(spec, s)) && !referenced.iter().any(|r| r == name_of(spec, s));
    if tools.iter().filter(|s| deferrable(s)).all(pinned) {
        return tools;
    }
    let deferred: Vec<&Slot> = tools.iter().filter(|s| deferrable(s) && !pinned(s)).collect();
    let names: Vec<&str> = deferred.iter().map(|s| name_of(spec, s)).collect();
    let mut out: Vec<Slot> = Vec::new();
    out.extend(tools.iter().filter(|s| !deferrable(s)).map(copy_slot));
    out.extend(tools.iter().filter(|s| deferrable(s) && pinned(s)).map(copy_slot));
    out.push(Slot::Made(tool_search_spec(&names)));
    for s in deferred {
        // `{ ...t, defer_loading: true }`: the tool's keys in their order, the flag last.
        let mut t = value(spec, s).clone();
        if t.is_object() {
            t["defer_loading"] = json!(true);
        }
        out.push(Slot::Made(t));
    }
    out
}

fn copy_slot(s: &Slot) -> Slot {
    match s {
        Slot::Spec(k, i) => Slot::Spec(*k, *i),
        Slot::Made(v) => Slot::Made(v.clone()),
    }
}

/// The request's tool list, in slot order.
pub fn materialize(spec: &Value, slots: &[Slot]) -> Vec<Value> {
    slots.iter().map(|s| value(spec, s).clone()).collect()
}

/// `offeredTools` after the deferral: what one request of this history sends.
pub fn offer(spec: &Value, history: &[Value]) -> Vec<Value> {
    materialize(spec, &slots(spec, history))
}

/// `goneToolSpec`: a referenced tool the fleet no longer offers.
fn gone_tool_spec(name: &str) -> Value {
    json!({
        "name": name,
        "description": "No longer available: the MCP server that offered this tool does not list it any more. Do not call it.",
        "input_schema": {"type":"object","properties":{}},
        "defer_loading": true,
    })
}

/// `toolSearchSpec`: its description names every deferred tool.
pub fn tool_search_spec(deferred: &[&str]) -> Value {
    let description = format!(
        "Load the schemas of deferred tools so you can call them. The tools below are available but their \
         parameters are not loaded: call this first, then call the tool. Query with `select:<name>[,<name>...]` \
         for exact names, or with keywords (prefix a word with + to require it).\n\nDeferred tools:\n{}",
        deferred.join("\n")
    );
    json!({
        "name": TOOL_SEARCH_NAME,
        "description": description,
        "input_schema": {
            "type": "object",
            "properties": {
                "query": {"type":"string","description":"`select:name1,name2` or keywords"},
                "max_results": {"type":"number","description":"How many tools to load (default 5, at most 20)"},
            },
            "required": ["query"],
        },
    })
}

/// `String(x)` for the values a model writes.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// `Number(x) || DEFAULT_RESULTS`, clamped to 1..=20, as `slice` truncates it.
fn result_limit(v: &Value) -> usize {
    let n = match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        _ => f64::NAN,
    };
    let n = if n == 0.0 || n.is_nan() { DEFAULT_RESULTS } else { n };
    MAX_RESULTS.min(n.max(1.0)) as usize
}

/// What a search answers: the text the journal shows and the tools it loads.
pub struct Found {
    pub content: String,
    pub references: Vec<String>,
}

/// A `tool_search` call: the catalog is the deferrable tools this round offers, the profile already applied.
pub fn search(spec: &Value, input: &Value) -> crate::tools::ToolOut {
    let catalog: Vec<Value> = crate::mcp::offered_tools(spec).into_iter().filter(|t| t["name"].as_str().is_some_and(|n| is_deferrable(spec, n))).collect();
    let found = run(input, &catalog);
    crate::tools::ToolOut { references: found.references, ..crate::tools::ToolOut::new(found.content, false) }
}

/// The content of a result that loads tools: references only, since the API
/// refuses a `tool_reference` next to a text block.
pub fn reference_blocks(names: &[String]) -> Value {
    names.iter().map(|n| json!({"type":"tool_reference","tool_name":n})).collect()
}

/// `runToolSearch` over `catalog`, the deferrable tools this round offers.
pub fn run(input: &Value, catalog: &[Value]) -> Found {
    let query = js_string(&input["query"]).trim().to_string();
    let limit = result_limit(&input["max_results"]);
    let name = |t: &Value| t["name"].as_str().unwrap_or("").to_string();
    let select = query.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("select:"));
    let found: Vec<String> = if select {
        // Every name asked for, whatever `max_results` says. A bare tool name
        // loads it from every server that has one.
        query[7..]
            .split(',')
            .map(str::trim)
            .filter(|w| !w.is_empty())
            .flat_map(|w| match catalog.iter().find(|t| name(t) == w) {
                Some(t) => vec![name(t)],
                None => catalog.iter().map(name).filter(|n| n.ends_with(&format!("__{w}"))).collect(),
            })
            .collect()
    } else {
        let lower = query.to_lowercase();
        let words: Vec<&str> = lower.split_whitespace().collect();
        let required: Vec<&str> = words.iter().filter_map(|w| w.strip_prefix('+')).filter(|w| !w.is_empty()).collect();
        let terms: Vec<&str> = words
            .iter()
            .map(|w| w.strip_prefix('+').unwrap_or(w))
            .flat_map(|w| w.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit())))
            .filter(|w| !w.is_empty())
            .collect();
        let mut scored: Vec<(usize, String)> = catalog
            .iter()
            .map(|t| {
                let n = name(t).to_lowercase();
                let desc = t["description"].as_str().unwrap_or("").to_lowercase();
                let text = format!("{n} {desc}");
                if required.iter().any(|r| !text.contains(r)) {
                    return (0, name(t));
                }
                let score = terms.iter().map(|w| (if n.contains(w) { 3 } else { 0 }) + usize::from(desc.contains(w))).sum();
                (score, name(t))
            })
            .filter(|(s, _)| *s > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        scored.into_iter().map(|(_, n)| n).collect()
    };
    let mut unique: Vec<String> = Vec::new();
    for n in found {
        if !unique.contains(&n) {
            unique.push(n);
        }
    }
    if !select {
        unique.truncate(limit);
    }
    if unique.is_empty() {
        let names: Vec<String> = catalog.iter().map(name).collect();
        return Found { content: format!("No deferred tool matches \"{query}\". Deferred tools:\n{}", names.join("\n")), references: Vec::new() };
    }
    Found { content: format!("Loaded {} tool(s): {}", unique.len(), unique.join(", ")), references: unique }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, description: &str) -> Value {
        json!({"name":name,"description":description,"input_schema":{"type":"object","properties":{"q":{"type":"string"}}}})
    }

    fn spec() -> Value {
        json!({
            "tools":[tool("read_file","Read a file")],
            "mcpTools":[tool("mcp__demo__weather","Weather forecast for a city"),tool("mcp__demo__stocks","Stock price for a ticker"),tool("mcp__exa__web_search_exa","Search the web with Exa")],
        })
    }

    fn names(tools: &[Value]) -> Vec<(String, bool)> {
        tools.iter().map(|t| (t["name"].as_str().unwrap().to_string(), t["defer_loading"] == true)).collect()
    }

    /// @covers MCPSRV-05
    #[test]
    fn mcp_schemas_go_deferred_behind_tool_search() {
        let out = offer(&spec(), &[]);
        let want: Vec<(String, bool)> = [("read_file", false), ("tool_search", false), ("mcp__demo__weather", true), ("mcp__demo__stocks", true), ("mcp__exa__web_search_exa", true)]
            .iter()
            .map(|(n, d)| (n.to_string(), *d))
            .collect();
        assert_eq!(names(&out), want);
        assert!(out[1]["description"].as_str().unwrap().ends_with("Deferred tools:\nmcp__demo__weather\nmcp__demo__stocks\nmcp__exa__web_search_exa"));
        // The flag is the last key of the copy.
        assert_eq!(out[2].as_object().unwrap().keys().last().unwrap(), "defer_loading");
    }

    #[test]
    fn a_called_tool_no_longer_referenced_is_sent_loaded_and_a_gone_one_as_a_stub() {
        let history = vec![
            json!({"role":"assistant","content":[{"type":"tool_use","id":"a","name":"mcp__demo__weather","input":{}}]}),
            json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":[{"type":"tool_reference","tool_name":"mcp__old__gone"}]}]}),
        ];
        let out = offer(&spec(), &history);
        let got: Vec<String> = names(&out).into_iter().map(|(n, d)| format!("{n}{}", if d { "*" } else { "" })).collect();
        assert_eq!(got, ["read_file", "mcp__demo__weather", "tool_search", "mcp__demo__stocks*", "mcp__exa__web_search_exa*", "mcp__old__gone*"]);
    }

    #[test]
    fn select_loads_exact_and_bare_names_keywords_score_and_require() {
        let catalog = spec()["mcpTools"].as_array().unwrap().clone();
        let f = run(&json!({"query":"select:weather, mcp__demo__stocks"}), &catalog);
        assert_eq!(f.references, ["mcp__demo__weather", "mcp__demo__stocks"]);
        assert_eq!(f.content, "Loaded 2 tool(s): mcp__demo__weather, mcp__demo__stocks");
        let f = run(&json!({"query":"web search +exa","max_results":"1"}), &catalog);
        assert_eq!(f.references, ["mcp__exa__web_search_exa"]);
        let f = run(&json!({"query":"+nothing"}), &catalog);
        assert!(f.references.is_empty());
        assert!(f.content.starts_with("No deferred tool matches \"+nothing\". Deferred tools:\nmcp__demo__weather"));
    }

    #[test]
    fn the_limit_reads_the_input_as_number_would() {
        assert_eq!(result_limit(&Value::Null), 5);
        assert_eq!(result_limit(&json!(0)), 5);
        assert_eq!(result_limit(&json!(-3)), 1);
        assert_eq!(result_limit(&json!(2.5)), 2);
        assert_eq!(result_limit(&json!(99)), 20);
        assert_eq!(result_limit(&json!("x")), 5);
    }
}
