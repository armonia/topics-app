//! What a turn reads from the database, the settings and the environment:
//! the queries of `provider.ts`, `agent-workspace.ts`, `app-settings.ts` and
//! `subagent-tool-policy.ts`. A query that cannot answer never widens what a
//! turn may do.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::Value;
use topics_server_core::rusqlite::{types::Value as Sql, Connection, OptionalExtension};
use topics_server_core::Db;

/// Reads off the async threads when already on one of them.
pub(crate) fn read<T>(db: &Db, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Option<T> {
    db.read_blocking(query).map_err(|e| eprintln!("[native] database read failed: {e}")).ok()
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// The columns of `app_settings` a turn reads.
#[derive(Debug, Clone, Default)]
pub struct Settings {
    pub claude_model: Option<String>,
    pub claude_max_tokens: Option<f64>,
    pub claude_effort: Option<String>,
    pub output_language: Option<String>,
    pub deletable_folders: Option<String>,
}

fn setting(db: &Connection, column: &str) -> Option<Sql> {
    db.query_row(&format!("SELECT {column} FROM app_settings WHERE id = 1"), [], |r| r.get::<_, Sql>(0)).ok()
}

fn text(value: Option<Sql>) -> Option<String> {
    match value? {
        Sql::Text(t) => Some(t),
        _ => None,
    }
}

pub fn settings(db: &Db) -> Settings {
    read(db, |c| {
        Ok(Settings {
            claude_model: text(setting(c, "claude_model")),
            claude_max_tokens: match setting(c, "claude_max_tokens") {
                Some(Sql::Integer(n)) => Some(n as f64),
                Some(Sql::Real(n)) => Some(n),
                _ => None,
            },
            claude_effort: text(setting(c, "claude_effort")),
            output_language: text(setting(c, "output_language")),
            deletable_folders: text(setting(c, "agent_deletable_folders")),
        })
    })
    .unwrap_or_default()
}

impl Settings {
    /// `resolveClaudeModel`.
    pub fn model(&self) -> Option<String> {
        self.claude_model.clone().filter(|m| !m.is_empty()).or_else(|| var("CLAUDE_MODEL"))
    }

    /// `clampMaxTokens(resolveClaudeMaxTokens())`.
    pub fn max_tokens(&self) -> u64 {
        let n = self.claude_max_tokens.or_else(|| {
            // `parseInt`: the leading digits.
            let raw = var("CLAUDE_MAX_TOKENS")?;
            raw.trim().chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
        });
        match n {
            Some(n) if n.is_finite() && n > 0.0 => (n.floor() as u64).clamp(1_024, 128_000),
            _ => 64_000,
        }
    }

    /// `resolveClaudeEffort`.
    pub fn effort(&self, topic: Option<&str>) -> Option<String> {
        let tier = |raw: Option<&str>| raw.unwrap_or("").trim().to_lowercase();
        let valid = |t: &str| matches!(t, "low" | "medium" | "high" | "xhigh" | "max");
        if let Some(t) = [tier(topic), tier(self.claude_effort.as_deref())].into_iter().find(|t| valid(t)) {
            return Some(t);
        }
        let over = tier(var("TOPICS_CLAUDE_EFFORT").as_deref());
        if ["off", "none", "default"].contains(&over.as_str()) {
            return None;
        }
        let legacy = if over.is_empty() { tier(var("CLAUDE_EFFORT").as_deref()) } else { String::new() };
        let candidate = [over, legacy, "xhigh".into()].into_iter().find(|s| !s.is_empty())?;
        valid(&candidate).then_some(candidate)
    }

    /// `resolveOutputLanguage`.
    pub fn language(&self) -> &'static str {
        match self.output_language.as_deref().unwrap_or("").trim().to_lowercase().as_str() {
            "it" => "it",
            "en" => "en",
            _ => "auto",
        }
    }
}

/// The topic's columns a turn reads. `None`: no topic behind this key.
#[derive(Debug, Clone, Default)]
pub struct TopicRow {
    pub mcp_policy: Option<String>,
    pub autonomy_level: Option<String>,
    pub effort: Option<String>,
    pub model: Option<String>,
}

pub fn topic_row(db: &Db, session_key: &str) -> Option<TopicRow> {
    let key = session_key.to_string();
    let column = |c: &Connection, name: &str| -> Option<String> {
        c.query_row(&format!("SELECT {name} FROM topics WHERE session_key = ?1 LIMIT 1"), [&key], |r| r.get::<_, Option<String>>(0)).ok().flatten()
    };
    read(db, |c| {
        let exists = c.query_row("SELECT 1 FROM topics WHERE session_key = ?1 LIMIT 1", [&key], |_| Ok(())).optional()?;
        Ok(exists.map(|()| TopicRow { mcp_policy: column(c, "mcp_policy"), autonomy_level: column(c, "autonomy_level"), effort: column(c, "effort"), model: column(c, "model") }))
    })
    .flatten()
}

/// `getTopicWorkspaceForSession`: a ready worktree, else the project; `None` when neither is there.
pub fn topic_workspace(db: &Db, session_key: &str) -> Option<String> {
    let key = session_key.to_string();
    type Row = (Option<String>, Option<String>, Option<String>);
    let (project, worktree, status): Row = read(db, |c| {
        c.query_row(
            "SELECT t.project_path, w.abs_path, w.status FROM topics t LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.session_key = ?1 LIMIT 1",
            [&key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
    })??;
    if let Some(wt) = worktree.filter(|w| !w.is_empty() && status.as_deref() == Some("ready") && Path::new(w).exists()) {
        return Some(wt);
    }
    let mut path = project.filter(|p| !p.is_empty())?;
    if let Some(rest) = path.strip_prefix('~') {
        path = format!("{}{rest}", var("HOME")?);
    }
    Path::new(&path).exists().then_some(path)
}

/// `PRODUCTION_CHECKOUT_ROOT`: the live checkout named by the environment, else
/// the main working tree the server runs from.
pub fn production_root(server_root: &Path) -> Option<String> {
    if let Some(named) = var("TOPICS_LIVE_CHECKOUT") {
        return Some(named);
    }
    let out = std::process::Command::new("git").arg("-C").arg(server_root).args(["rev-parse", "--show-toplevel"]).output().ok()?;
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !top.is_empty()).then_some(top)
}

/// `worktreeRootDir()`.
pub fn worktree_root(db: &Db) -> String {
    let env = crate::Env {
        home: topics_server_core::dirs::home(),
        topics_home: topics_server_core::dirs::topics_home(),
        worktrees_dir: var("TOPICS_WORKTREES_DIR"),
    };
    read(db, |c| Ok(crate::roots::worktree_root(&env, c)))
        .unwrap_or_else(|| env.topics_home.join("worktrees").to_string_lossy().into_owned())
}

/// `SubagentToolPolicy`: what a sub-agent's chat, or a limited one, may run.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolPolicy {
    pub allowed: Option<HashSet<String>>,
    pub no_delegation: bool,
}

const SUBAGENT_TOOLS: [&str; 5] = ["spawn_agent", "send_to_agent", "read_agent", "list_agents", "stop_agent"];
const MAX_AGENT_DEPTH: u32 = 2;

impl ToolPolicy {
    /// `toolAllowedByPolicy`.
    pub fn allows(&self, name: &str) -> bool {
        if name == "ask_user_question" || name == "mcp__topics__ask_user_question" {
            return false;
        }
        if self.no_delegation && SUBAGENT_TOOLS.contains(&name) {
            return false;
        }
        self.allowed.as_ref().is_none_or(|list| list.contains(name))
    }
}

fn names(raw: &str) -> Option<HashSet<String>> {
    let list: Value = serde_json::from_str(raw).ok()?;
    Some(list.as_array()?.iter().filter_map(Value::as_str).map(str::to_string).collect())
}

struct Child {
    id: String,
    parent: Option<String>,
    tools: Option<String>,
    adopted: bool,
}

fn child(c: &Connection, column: &str, key: &str) -> Option<Child> {
    c.query_row(&format!("SELECT id, parent_session_key, tools, adopted_at FROM subagents WHERE {column} = ?1"), [key], |r| {
        Ok(Child { id: r.get(0)?, parent: r.get(1)?, tools: r.get(2)?, adopted: r.get::<_, Option<String>>(3)?.is_some_and(|a| !a.is_empty()) })
    })
    .ok()
}

/// `subagentDepth`: how many spawns sit above this session.
fn depth(c: &Connection, session_key: &str) -> u32 {
    let mut depth = 0;
    let mut seen = HashSet::new();
    let mut key = Some(session_key.to_string());
    while let Some(k) = key.filter(|k| !k.is_empty() && seen.insert(k.clone())) {
        let Some(row) = child(c, "id", &k).or_else(|| child(c, "session_key", &k)).filter(|r| !r.adopted) else { break };
        depth += 1;
        key = row.parent;
    }
    depth
}

fn chat_limit(c: &Connection, session_key: &str) -> Option<ToolPolicy> {
    let row = c.query_row("SELECT tools FROM chat_tool_limits WHERE session_key = ?1", [session_key], |r| r.get::<_, String>(0)).optional();
    match row {
        Ok(None) => None,
        Ok(Some(raw)) => Some(ToolPolicy { allowed: Some(names(&raw).unwrap_or_default()), no_delegation: true }),
        // The table never written: no limit. Anything else: the turn gets none.
        Err(e) if e.to_string().contains("no such table") => None,
        Err(e) => {
            eprintln!("[tool-policy] the tool list of {session_key} cannot be read, the turn gets none: {e}");
            Some(ToolPolicy { allowed: Some(HashSet::new()), no_delegation: true })
        }
    }
}

/// A chat made with a list of tools (CHAT-FORK-06), empty list included. The
/// doubt counts as one: this only leaves things out.
pub fn is_limited_chat(db: &Db, session_key: &str) -> bool {
    read(db, |c| Ok(chat_limit(c, session_key).is_some())).unwrap_or(true)
}

/// `nativeSubagentToolPolicy`. A database that cannot be opened gives no tool
/// at all (Bun answers no limit there, which widens).
pub fn tool_policy(db: &Db, session_key: &str) -> Option<ToolPolicy> {
    let key = session_key.to_string();
    let answer = read(db, |c| {
        let limit = chat_limit(c, &key);
        let Some(row) = child(c, "session_key", &key).filter(|r| !r.adopted) else { return Ok(limit) };
        let _ = &row.id;
        Ok(Some(ToolPolicy { allowed: row.tools.as_deref().and_then(names), no_delegation: depth(c, &key) >= MAX_AGENT_DEPTH }))
    });
    answer.unwrap_or_else(|| Some(ToolPolicy { allowed: Some(HashSet::new()), no_delegation: true }))
}

/// `agent-tools.json`.
#[derive(Debug, Clone, Default)]
pub struct AgentTools {
    pub parked_mcp: Vec<String>,
    pub filters: topics_server_prompt::agents::AgentFilters,
}

fn strings(value: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for v in value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::trim).filter(|v| !v.is_empty()) {
        if !out.iter().any(|o| o == v) {
            out.push(v.to_string());
        }
    }
    out
}

fn json_file(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// `readAgentToolsSettings`.
pub fn agent_tools() -> AgentTools {
    use topics_server_prompt::agents::{AgentToolFilter, FilterMode};
    let Some(raw) = json_file(&topics_server_core::dirs::app_data_dir().join("agent-tools.json")) else { return AgentTools::default() };
    let filters: HashMap<String, AgentToolFilter> = raw["agentFilters"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, f)| {
            let mode = match f["mode"].as_str()? {
                "all" => FilterMode::All,
                "selected" => FilterMode::Selected,
                _ => return None,
            };
            Some((id.clone(), AgentToolFilter { mode, servers: strings(&f["servers"]) }))
        })
        .collect();
    AgentTools { parked_mcp: strings(&raw["parkedMcp"]), filters }
}

/// The compaction ceilings of `agent-engine.json`: `agents.<id>.compactAtTokens`,
/// and `chats.compactAtTokens` for every conversation whose agent declares none.
/// Without the file, or without an entry, only the model's window counts.
#[derive(Debug, Default)]
pub struct CompactionCeilings {
    agents: HashMap<String, f64>,
    chats: Option<f64>,
}

impl CompactionCeilings {
    pub fn read() -> Self {
        json_file(&topics_server_core::dirs::app_data_dir().join("agent-engine.json")).map(|raw| Self::from_value(&raw)).unwrap_or_default()
    }

    fn from_value(raw: &Value) -> Self {
        let cap = |p: &Value| p["compactAtTokens"].as_f64().filter(|c| c.is_finite() && *c >= 1.0).map(f64::floor);
        Self {
            agents: raw["agents"].as_object().into_iter().flatten().filter_map(|(id, p)| Some((id.clone(), cap(p)?))).collect(),
            chats: cap(&raw["chats"]),
        }
    }

    /// Whether an agent has one of its own: only then is it worth finding who owns the chat.
    pub fn by_agent(&self) -> bool {
        !self.agents.is_empty()
    }

    pub fn of(&self, agent_id: Option<&str>) -> Option<f64> {
        agent_id.and_then(|id| self.agents.get(id).copied()).or(self.chats)
    }
}

#[cfg(test)]
mod ceiling_tests {
    use super::CompactionCeilings;
    use serde_json::json;

    #[test]
    fn an_agent_keeps_its_own_ceiling_and_every_other_chat_takes_the_common_one() {
        let c = CompactionCeilings::from_value(&json!({"agents":{"main":{"compactAtTokens":200000.7}},"chats":{"compactAtTokens":300000}}));
        assert_eq!((c.of(Some("main")), c.of(Some("other")), c.of(None)), (Some(200_000.0), Some(300_000.0), Some(300_000.0)));
    }

    #[test]
    fn without_a_valid_common_ceiling_a_chat_has_none() {
        for raw in [json!({}), json!([]), json!({"chats":{}}), json!({"chats":{"compactAtTokens":0}}), json!({"chats":{"compactAtTokens":"300000"}})] {
            let c = CompactionCeilings::from_value(&raw);
            assert_eq!((c.of(None), c.of(Some("main")), c.by_agent()), (None, None, false), "{raw}");
        }
    }
}
