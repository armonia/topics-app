//! The operations of the parity driver.

use std::future::Future;
use std::path::Path;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::*;
use crate::ports::{CeilingPorts, IndexBudget, NativeCompact};

/// `server/memory/index-budget.ts`, played for the driver.
struct Budget;

impl IndexBudget for Budget {
    fn index_near_limit(&self, chars: usize, lines: usize) -> bool {
        chars as f64 > MEMORY_INDEX_MAX_CHARS as f64 * 0.6 || lines as f64 > MEMORY_INDEX_MAX_LINES as f64 * 0.6
    }
    fn index_usage_percent(&self, chars: usize, lines: usize) -> f64 {
        crate::jsx::round((chars as f64 / MEMORY_INDEX_MAX_CHARS as f64).max(lines as f64 / MEMORY_INDEX_MAX_LINES as f64) * 100.0)
    }
}

struct Ceiling<'a>(&'a Value);

impl CeilingPorts for Ceiling<'_> {
    fn used_tokens(&self, _: &str) -> Result<Option<f64>, String> {
        Ok(self.0["used"].as_f64())
    }
    fn insert_compaction_marker(&self, _: &str, _: Option<&str>, _: f64, _: Option<f64>) -> Result<(), String> {
        Ok(())
    }
    fn provider_name(&self) -> String {
        self.0["provider"].as_str().unwrap_or_default().into()
    }
    fn compact_now(&self, _: &str) -> Option<Result<NativeCompact, String>> {
        None
    }
    fn compact_cli(&self, _: &str, _: u64) -> impl Future<Output = bool> + Send {
        std::future::ready(self.0["cli"].as_bool().unwrap_or(false))
    }
}

/// The ports used here are ready at once.
fn now<T>(future: impl Future<Output = T>) -> Option<T> {
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    match std::pin::pin!(future).poll(&mut context) {
        std::task::Poll::Ready(value) => Some(value),
        std::task::Poll::Pending => None,
    }
}

fn open(args: &Value) -> Result<Connection, String> {
    Connection::open(args["db"].as_str().unwrap_or_default()).map_err(|e| e.to_string())
}

fn value(data: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(data).map_err(|e| e.to_string())
}

/// One operation of the parity driver (`src/bin/driver.rs`).
pub fn drive(op: &str, args: &Value) -> Result<Value, String> {
    let text = |key: &str| args[key].as_str();
    let s = |key: &str| args[key].as_str().unwrap_or_default();
    let now_ms = args["now"].as_i64().unwrap_or(0);
    match op {
        "window" => value(context_window(text("model"), args["declared"].as_u64())),
        "windowModel" => value(window_model_for(text("perCall"), text("requested"))),
        "covering" => {
            let window = ContextWindow { tokens: args["tokens"].as_u64().unwrap_or(0), known: args["known"] == true };
            value(window_covering_measure(window, text("model"), args["used"].as_f64().unwrap_or(0.0)))
        }
        "strip" => value(strip_long_window_marker(s("model"))),
        "level" => value(context_level(args["percent"].as_f64().unwrap_or(0.0), args["used"].as_f64())),
        "taskTab" => {
            let id = task_tab_context_id(s("taskId"), s("topicId"), text("name"));
            Ok(json!([slug_tab_name(s("name")), id, workspace_twin_context_id(&id), task_tab_context_id_of(s("context"))]))
        }
        "board" => value(global_board_snapshot(&open(args)?)),
        "card" => value(card_id_for_session(&open(args)?, s("session"))),
        "cardTopic" => value(is_card_topic(&open(args)?, text("topic"))),
        "ceilingTokens" => value(crate::jsx::number(context_ceiling_tokens(text("raw")))),
        "nudge" => value(delegation_nudge(args["used"].as_f64().unwrap_or(0.0))),
        "enforce" => {
            let card = is_card_topic(&open(args)?, text("topic"));
            let ceiling = args["ceiling"].as_f64().unwrap_or(0.0);
            let outcome = now(enforce_context_ceiling(&Ceiling(args), card, "s", text("topic"), ceiling, 10)).ok_or("pending")??;
            Ok(match outcome {
                CeilingOutcome::None => json!({ "action": "none" }),
                CeilingOutcome::Compacted { before, after } => json!({ "action": "compacted", "before": before, "after": after }),
                CeilingOutcome::Nudge { used } => json!({ "action": "nudge", "used": used }),
            })
        }
        "agents" => value(read_agents(Path::new(s("home")), str::to_string)?),
        "accounts" => {
            let owners = account_to_agent(Path::new(s("home")))?;
            value(args["accounts"].as_array().into_iter().flatten().map(|a| owners.agent(a.as_str().unwrap_or_default()).to_string()).collect::<Vec<_>>())
        }
        "slug" => value(slugify_agent_id(s("name"))?),
        "create" => {
            let input: NewAgent = serde_json::from_value(args["input"].clone()).map_err(|e| e.to_string())?;
            value(create_agent(Path::new(s("home")), Path::new(s("root")), &input, now_ms)?)
        }
        "parseFilter" => value(parse_agent_tool_filter(&args["body"])?),
        "turnTools" => {
            let agents: Vec<AgentRecord> = serde_json::from_value(args["agents"].clone()).map_err(|e| e.to_string())?;
            let filters: AgentFilters = serde_json::from_value(args["filters"].clone()).map_err(|e| e.to_string())?;
            let fleet: Vec<FleetServer> = serde_json::from_value(args["fleet"].clone()).map_err(|e| e.to_string())?;
            let specs: Vec<String> = serde_json::from_value(args["specs"].clone()).map_err(|e| e.to_string())?;
            value(turn_tool_specs_for(text("workspace"), &agents, &filters, &fleet, specs, |s| s.as_str()))
        }
        "roles" => {
            let config = read_roles_config(Path::new(s("home")))?;
            let roles: Vec<StoreRole> = ["agent:a", "other"].iter().map(|id| role_of(id, &config)).collect();
            Ok(json!({ "injecting": value(injecting_non_sources(&config))?, "config": value(&config)?, "of": value(roles)? }))
        }
        "stores" => {
            let agents: Vec<AgentRecord> = serde_json::from_value(args["agents"].clone()).map_err(|e| e.to_string())?;
            let config = read_memory_stores_config(Path::new(s("home")))?;
            let stores = discover_stores(&agents, Path::new(s("projects")), &config);
            let problems: Vec<_> = stores.iter().flat_map(|st| store_problems(st, &Budget)).collect();
            let turn: Vec<&str> = stores_for_turn("a", &stores).iter().map(|st| st.id.as_str()).collect();
            let labels: Vec<_> = stores.iter().map(|st| store_label(&st.id, st.kind, st.owner_agent_id.as_deref())).collect();
            Ok(json!({ "search": value(search_stores(&stores, s("query")))?, "problems": value(problems)?, "turn": turn, "labels": labels, "stores": value(&stores)? }))
        }
        "claudeHome" => value(claude_projects_home(s("home"), text("dir")).to_string_lossy()),
        "readCard" => value(read_card(s("store"), s("file"))?),
        "writeCard" => Ok(json!({ "backup": write_card(s("store"), s("file"), s("content"))? })),
        "archiveCard" => value(archive_card(s("store"), s("file"))?),
        _ => Err(format!("unknown op {op}")),
    }
}
