//! `GET /api/system/agents-health` (`server/system/health.ts`,
//! `registry-health.ts` and `readHealth` of `routes/system-health.ts`): every
//! problem of the agents' system in one list, read again from the sources.
//!
//! [`read_db`] takes the rows, [`read`] the files; the MCP fleet's status comes
//! from the host. An input that cannot be read fails the whole answer: a list
//! without it would look complete.

mod consistency;
mod problems;
mod soul;

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_prompt::agents::{claude_projects_home, discover_stores, read_agents, read_memory_stores_config, read_roles_config};

use crate::engine_log::{channels_db_path, read_channel_titles, registry_home};
use crate::Env;
pub use consistency::{Consistency, Project};
pub use problems::{collect, types, Agent, Chat, Contradiction, Input, Job, Tool};

/// The base soul of the checkout this binary was built from, for a bundle without one.
const SHIPPED_BASE_SOUL: &str = include_str!("../../../../runtime/agents/base/SOUL.md");
/// The agent the channel engine gives a scheduled job that names none.
const ENGINE_JOB_AGENT: &str = "main";

/// `?fresh=1`: the reader just fixed something and does not want the kept list.
pub fn wants_fresh(query: &str) -> bool {
    form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "fresh").is_some_and(|(_, v)| v == "1")
}

/// What the database says.
pub struct Rows {
    jobs: Vec<Job>,
    consistency: Consistency,
}

/// The jobs among `(id, name, action_json)` that name the agent to run them.
fn agent_job(id: String, name: String, action: &str) -> Result<Option<Job>, String> {
    let Ok(action) = serde_json::from_str::<Value>(action) else { return Ok(None) };
    if action.is_null() {
        return Err("null is not an object (evaluating 'action.kind')".into());
    }
    if action.get("kind").and_then(Value::as_str) != Some("agent") {
        return Ok(None);
    }
    let agent = action.get("agentId").filter(|v| !v.is_null()).or_else(|| action.get("agent"));
    // One that names no agent is not missing any: it opens a chat of its own and runs.
    let agent_id = agent.and_then(Value::as_str).filter(|a| !a.is_empty()).map(str::to_string);
    Ok(agent_id.map(|agent| Job { id, name, agent_id: Some(agent) }))
}

pub fn read_db(db: &Connection) -> Result<Rows, String> {
    let fail = |e: rusqlite::Error| e.to_string();
    let mut statement = db.prepare("SELECT id, name, action_json FROM scheduled_jobs WHERE deleted_at IS NULL AND shadow = 0").map_err(fail)?;
    let rows = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(fail)?;
    let mut jobs = Vec::new();
    for row in rows {
        let (id, name, action) = row.map_err(fail)?;
        jobs.extend(agent_job(id, name, &action)?);
    }
    Ok(Rows { jobs, consistency: consistency::read(db, crate::pressure::now_ms()).map_err(fail)? })
}

/// `registryHealthInput`: the registry's issues and chats, sorted into the health inputs.
fn registry_input(registry: &Value, titles: &HashMap<String, String>) -> (Vec<Contradiction>, Vec<Job>, Vec<Chat>) {
    let text = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
    let (mut contradictions, mut jobs, mut chats) = (Vec::new(), Vec::new(), Vec::new());
    for issue in registry["issues"].as_array().into_iter().flatten() {
        match (issue["type"].as_str(), issue["sources"].as_array()) {
            (Some("source-contradiction"), Some(sources)) => {
                let about = text(&issue["text"]);
                let id = issue.get("ref").map_or_else(|| about.clone(), text);
                let source = |at: usize| sources.get(at).map(text).unwrap_or_default();
                contradictions.push(Contradiction { id, sources: [source(0), source(1)], about });
            }
            (Some("job-without-agent"), _) => {
                // A job with no agent written runs as the engine's default one: nobody
                // runs it only where that agent does not exist.
                for job in issue["jobs"].as_array().into_iter().flatten() {
                    jobs.push(Job { id: format!("engine:{}", text(&job["id"])), name: text(&job["name"]), agent_id: Some(ENGINE_JOB_AGENT.into()) });
                }
            }
            _ => {}
        }
    }
    // Only the chats the agents answer in. With no title at all the bridge's database is
    // absent, and every chat would look unnamed.
    if titles.is_empty() {
        return (contradictions, jobs, chats);
    }
    let mut seen = HashSet::new();
    for agent in registry["agents"].as_array().into_iter().flatten() {
        for chat in agent["chats"].as_array().into_iter().flatten() {
            let id = chat.get("chat").cloned();
            if id.as_ref().and_then(Value::as_str) == Some("*") || !seen.insert(id.as_ref().map(Value::to_string)) {
                continue;
            }
            let name = titles.get(&id.as_ref().map_or_else(|| "undefined".into(), text)).cloned();
            chats.push(Chat { id, name, agent_id: agent["id"].as_str().map(str::to_string) });
        }
    }
    (contradictions, jobs, chats)
}

fn persona_gaps(workspace: &Path) -> Vec<&'static str> {
    let mut missing = Vec::new();
    if !workspace.join("IDENTITY.md").exists() {
        missing.push("IDENTITY.md");
    }
    if !workspace.join("SOUL.md").exists() && !workspace.join("AGENTS.md").exists() {
        missing.push("SOUL.md");
    }
    missing
}

fn soul_holds_rules(workspace: &Path, base: &str) -> Result<bool, String> {
    let file = workspace.join("SOUL.md");
    if !file.exists() {
        return Ok(false);
    }
    let text = std::fs::read(file).map_err(|e| e.to_string())?;
    Ok(soul::holds_rules(&String::from_utf8_lossy(&text), base))
}

/// `{ problems, count, types }`. `root` is the checkout or bundle the server
/// runs from, `fleet` the MCP fleet's status (`mcpFleetStatus()`).
pub fn read(env: &Env, root: &Path, rows: Rows, fleet: &Value) -> Result<Value, String> {
    let home = registry_home(env);
    let user_home = env.user_home.to_string_lossy().into_owned();
    let expand = |path: &str| match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{user_home}{rest}"),
        _ => path.to_string(),
    };
    let records = read_agents(&home, expand)?;
    let base = std::fs::read(root.join("runtime").join("agents").join("base").join("SOUL.md"))
        .map_or_else(|_| SHIPPED_BASE_SOUL.to_string(), |b| String::from_utf8_lossy(&b).into_owned());
    let mut agents = Vec::new();
    for record in &records {
        let workspace = Path::new(&record.workspace);
        agents.push(Agent {
            id: record.id.clone(),
            name: record.name.clone(),
            missing_persona_files: persona_gaps(workspace),
            has_own_rules: soul_holds_rules(workspace, &base)?,
        });
    }
    let projects = claude_projects_home(&user_home, env.get("CLAUDE_CONFIG_DIR"));
    let stores = discover_stores(&records, &projects, &read_memory_stores_config(&home)?);
    let (mut contradictions, mut engine_jobs, mut chats) = Default::default();
    if home.join("config.json").exists() {
        let mut around = topics_server_agents::Env::from_process(root.to_path_buf());
        around.home.clone_from(&env.user_home);
        around.channels_home.clone_from(&home);
        let registry = topics_server_agents::registry::read(&around).ok_or("the channel engine's registry cannot be read")?;
        (contradictions, engine_jobs, chats) = registry_input(&registry, &read_channel_titles(&channels_db_path(env)));
    }
    let servers = fleet["servers"].as_array().ok_or("the MCP fleet's status has no server list")?;
    let tools = servers
        .iter()
        .map(|s| Tool {
            name: s["name"].as_str().unwrap_or_default().to_string(),
            ok: matches!(s["state"].as_str(), Some("ready" | "excluded")),
            reason: s["reason"].as_str().filter(|r| !r.is_empty()).map(str::to_string),
        })
        .collect();
    let mut jobs = rows.jobs;
    jobs.append(&mut engine_jobs);
    let problems = collect(&Input {
        agents,
        stores,
        outside: read_roles_config(&home)?,
        jobs,
        chats,
        contradictions,
        tools,
        shared_rules_present: home.join("RULES.md").exists(),
        consistency: rows.consistency,
    });
    Ok(json!({ "count": problems.len(), "problems": problems, "types": types() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_fresh_of_the_query_counts() {
        assert!(wants_fresh("a=2&fresh=1"));
        assert!(!wants_fresh("fresh=0&fresh=1"));
        assert!(!wants_fresh(""));
    }

    #[test]
    fn only_agent_jobs_and_a_null_action_throws() {
        let job = |action: &str| agent_job("j".into(), "n".into(), action).map(|j| j.map(|j| j.agent_id));
        assert_eq!(job(r#"{"kind":"agent","agentId":null,"agent":"a"}"#), Ok(Some(Some("a".into()))));
        assert_eq!(job(r#"{"kind":"agent","agent":""}"#), Ok(None));
        assert_eq!(job(r#"{"kind":"command"}"#), Ok(None));
        assert_eq!(job("not json"), Ok(None));
        assert!(job("null").is_err());
    }

    #[test]
    fn registry_issues_and_chats_are_sorted_into_inputs() {
        let registry = json!({
            "issues": [
                { "type": "source-contradiction", "text": "t", "ref": "r", "sources": ["a", "b"] },
                { "type": "job-without-agent", "jobs": [{ "id": "7", "name": "daily" }] },
                { "text": "untyped" },
            ],
            "agents": [{ "id": "main", "chats": [{ "chat": "*" }, { "chat": "1" }, { "chat": "2" }] }, { "id": "b", "chats": [{ "chat": "1" }] }],
        });
        let titles = HashMap::from([("1".to_string(), "#one".to_string())]);
        let (contradictions, jobs, chats) = registry_input(&registry, &titles);
        assert_eq!((contradictions.len(), contradictions[0].id.as_str()), (1, "r"));
        assert_eq!(jobs[0].id, "engine:7");
        assert_eq!(chats.iter().map(|c| c.name.as_deref()).collect::<Vec<_>>(), [Some("#one"), None]);
        assert!(registry_input(&registry, &HashMap::new()).2.is_empty());
    }

    #[test]
    fn an_empty_installation_has_no_problem_and_no_fleet_status_is_an_error() {
        let dir = std::env::temp_dir().join(format!("topics-health-{}", std::process::id()));
        let env = Env {
            vars: HashMap::from([
                ("JARVIS_CHANNELS_HOME".to_string(), dir.join("engine").to_string_lossy().into_owned()),
                ("CLAUDE_CONFIG_DIR".to_string(), dir.join("claude").to_string_lossy().into_owned()),
            ]),
            user_home: dir.clone(),
        };
        let rows = || Rows { jobs: Vec::new(), consistency: Consistency::default() };
        let answer = read(&env, &dir, rows(), &json!({ "servers": [] })).expect("readable");
        assert_eq!((answer["count"].clone(), answer["types"].as_array().map(Vec::len)), (json!(0), Some(17)));
        assert!(read(&env, &dir, rows(), &json!({})).is_err());
    }
}
