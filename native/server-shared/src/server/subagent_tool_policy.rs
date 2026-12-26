//! `server/lib/subagent-tool-policy.ts`: which tools a sub-agent's chat sees.
//! Where Bun loads the database lazily, the caller passes `Option<&Connection>`.

use topics_server_core::rusqlite::Connection;

use super::subagent_store::{get_subagent, get_subagent_by_session_key, is_adopted_subagent, subagent_depth, SubagentRow};
use crate::ports::ChatTools;
use crate::shared::provider_hold::js_trim;

pub const MAX_AGENT_DEPTH: u32 = 2;

pub const SUBAGENT_TOOL_NAMES: [&str; 5] = ["spawn_agent", "send_to_agent", "read_agent", "list_agents", "stop_agent"];

const CHILD_FORBIDDEN_TOOL: &str = "ask_user_question";

#[derive(Clone, Debug, PartialEq)]
pub struct SubagentToolPolicy {
    /// The names the profile allows; `None` is all of them.
    pub allowed: Option<Vec<String>>,
    pub no_delegation: bool,
}

/// What every JavaScript object inherits: Bun's table lookup finds these and
/// throws when it iterates them.
const INHERITED: [&str; 12] = [
    "constructor", "toString", "toLocaleString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "__proto__",
    "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
];

fn engine_names(name: &str) -> &'static [&'static str] {
    match name {
        "Read" => &["read_file"],
        "Write" => &["write_file"],
        "Edit" | "MultiEdit" | "NotebookEdit" => &["edit_file"],
        "Bash" => &["bash"],
        "Grep" => &["grep"],
        "Glob" | "LS" => &["glob"],
        "TodoWrite" => &["todo_write"],
        "WebFetch" => &["web_fetch"],
        "Skill" => &["skill"],
        "Agent" | "Task" => &SUBAGENT_TOOL_NAMES,
        _ => &[],
    }
}

/// A profile's `tools:` in the engine's names; `Err` where Bun throws.
pub fn engine_tools_of_profile(tools: Option<&[String]>) -> Result<Option<Vec<String>>, String> {
    let Some(tools) = tools.filter(|t| !t.is_empty()) else { return Ok(None) };
    let mut out: Vec<String> = Vec::new();
    let mut add = |name: &str| {
        if !out.iter().any(|o| o == name) {
            out.push(name.to_string());
        }
    };
    for raw in tools {
        let name = js_trim(raw);
        if name.is_empty() {
            continue;
        }
        if let Some(bare) = name.strip_prefix("mcp__topics__") {
            add(bare);
        } else if name.starts_with("mcp__") {
            add(name);
        } else if INHERITED.contains(&name) {
            return Err(format!("TypeError: CLI_TO_ENGINE[{name}] is not iterable"));
        } else {
            engine_names(name).iter().for_each(|n| add(n));
        }
    }
    Ok(Some(out))
}

/// The policy of this session, if it is a native child's chat or a limited chat.
pub fn native_subagent_tool_policy(db: Option<&Connection>, chats: &dyn ChatTools, session_key: &str) -> Option<SubagentToolPolicy> {
    let db = db?;
    let limit = match chats.read_chat_tools(session_key) {
        Ok(tools) => tools.map(|tools| {
            let mut allowed: Vec<String> = Vec::new();
            for tool in tools {
                if !allowed.contains(&tool) {
                    allowed.push(tool);
                }
            }
            SubagentToolPolicy { allowed: Some(allowed), no_delegation: true }
        }),
        Err(error) => {
            eprintln!("[tool-policy] the tool list of {session_key} cannot be read, the turn gets none: {error}");
            Some(SubagentToolPolicy { allowed: Some(Vec::new()), no_delegation: true })
        }
    };
    match get_subagent_by_session_key(db, session_key) {
        Some(row) if !is_adopted_subagent(db, &row.id) => Some(SubagentToolPolicy {
            allowed: row.tools,
            no_delegation: subagent_depth(db, session_key) >= MAX_AGENT_DEPTH,
        }),
        _ => limit,
    }
}

/// The spawned child whose session this is, on either runtime.
pub fn spawned_child_of(db: &Connection, session_key: &str) -> Option<SubagentRow> {
    let row = get_subagent(db, session_key).or_else(|| get_subagent_by_session_key(db, session_key))?;
    (!is_adopted_subagent(db, &row.id)).then_some(row)
}

pub fn is_spawned_child_session(db: Option<&Connection>, session_key: &str) -> bool {
    db.is_some_and(|db| spawned_child_of(db, session_key).is_some())
}

pub fn tool_allowed_by_policy(policy: Option<&SubagentToolPolicy>, name: &str) -> bool {
    let Some(policy) = policy else { return true };
    if name.strip_prefix("mcp__topics__").unwrap_or(name) == CHILD_FORBIDDEN_TOOL {
        return false;
    }
    if policy.no_delegation && SUBAGENT_TOOL_NAMES.contains(&name) {
        return false;
    }
    policy.allowed.as_ref().is_none_or(|a| a.iter().any(|t| t == name))
}
