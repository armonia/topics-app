//! `collectHealth`: the sentence, severity and destination of each problem.

use std::collections::HashMap;

use serde_json::{Map, Value};
use topics_server_prompt::agents::{
    injecting_non_sources, store_label, store_problems, MemoryRolesConfig, MemoryStore, StoreKind, MEMORY_INDEX_MAX_CHARS,
    MEMORY_INDEX_MAX_LINES,
};
use topics_server_prompt::ports::IndexBudget;

use super::consistency::Consistency;
use crate::js;

pub struct Agent {
    pub id: String,
    pub name: String,
    pub missing_persona_files: Vec<&'static str>,
    pub has_own_rules: bool,
}

pub struct Job {
    pub id: String,
    pub name: String,
    pub agent_id: Option<String>,
}

pub struct Chat {
    /// As the rule writes it: not always a string.
    pub id: Option<Value>,
    pub name: Option<String>,
    pub agent_id: Option<String>,
}

pub struct Contradiction {
    pub id: String,
    pub sources: [String; 2],
    pub about: String,
}

pub struct Tool {
    pub name: String,
    pub ok: bool,
    pub reason: Option<String>,
}

pub struct Input {
    pub agents: Vec<Agent>,
    pub stores: Vec<MemoryStore>,
    pub outside: MemoryRolesConfig,
    pub jobs: Vec<Job>,
    pub chats: Vec<Chat>,
    pub contradictions: Vec<Contradiction>,
    pub tools: Vec<Tool>,
    pub shared_rules_present: bool,
    pub consistency: Consistency,
}

/// `(type, severity, section of the destination)`, in the order Bun lists them.
const TYPES: [(&str, &str, &str); 17] = [
    ("job-without-agent", "error", "jobs"),
    ("chat-unnamed", "warning", "chats"),
    ("source-contradiction", "warning", "harness"),
    ("memory-unreceived", "warning", "memory"),
    ("memory-index-missing", "warning", "memory"),
    ("memory-index-over-limit", "warning", "memory"),
    ("memory-index-near-limit", "warning", "memory"),
    ("memory-injects-without-source", "warning", "memory"),
    ("tool-down", "error", "tools"),
    ("persona-file-missing", "warning", "identity"),
    ("rules-single-agent", "warning", "rules"),
    ("project-duplicate", "warning", "projects"),
    ("project-pin-orphan", "warning", "projects"),
    ("project-pin-archived", "warning", "projects"),
    ("notification-ghost-topic", "warning", "notifications"),
    ("notification-stale-review", "warning", "notifications"),
    ("rework-high", "warning", "board"),
];

pub fn types() -> Vec<&'static str> {
    TYPES.iter().map(|t| t.0).collect()
}

/// `memory/index-budget.ts`: near is past 60% of the lines or of the characters.
struct Budget;

impl IndexBudget for Budget {
    fn index_near_limit(&self, chars: usize, lines: usize) -> bool {
        chars as f64 > MEMORY_INDEX_MAX_CHARS as f64 * 0.6 || lines as f64 > MEMORY_INDEX_MAX_LINES as f64 * 0.6
    }
    fn index_usage_percent(&self, chars: usize, lines: usize) -> f64 {
        js::round((chars as f64 / MEMORY_INDEX_MAX_CHARS as f64).max(lines as f64 / MEMORY_INDEX_MAX_LINES as f64) * 100.0)
    }
}

#[derive(Default)]
struct List(Vec<Value>);

impl List {
    /// `agent_id` and `reference` go to the destination when they are truthy.
    fn push(&mut self, kind: &str, key: &str, sentence: String, vars: &[(&str, Value)], agent_id: Option<&str>, reference: Option<&Value>) {
        let Some((kind, severity, section)) = TYPES.iter().find(|t| t.0 == kind) else { return };
        let mut destination = Map::new();
        destination.insert("section".into(), (*section).into());
        if let Some(agent) = agent_id.filter(|a| !a.is_empty()) {
            destination.insert("agentId".into(), agent.into());
        }
        if let Some(reference) = reference.filter(|r| !matches!(r, Value::Null | Value::Bool(false)) && r.as_str() != Some("") && r.as_f64() != Some(0.0)) {
            destination.insert("ref".into(), reference.clone());
        }
        let vars: Map<String, Value> = vars.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
        self.0.push(js::object([
            ("id", format!("{kind}:{key}").into()),
            ("type", (*kind).into()),
            ("severity", (*severity).into()),
            ("sentence", sentence.into()),
            ("vars", Value::Object(vars)),
            ("destination", Value::Object(destination)),
        ]));
    }
}

/// `/^\d+ /`: a count of memories takes "hold".
fn counted(label: &str) -> bool {
    let rest = label.trim_start_matches(|c: char| c.is_ascii_digit());
    rest.len() < label.len() && rest.starts_with(' ')
}

fn unreceived(label: &str) -> String {
    let s = if counted(label) { "" } else { "s" };
    format!("{label} hold{s} notes that no agent receives.")
}

pub fn collect(input: &Input) -> Vec<Value> {
    let mut out = List::default();
    let names: HashMap<&str, &str> = input.agents.iter().map(|a| (a.id.as_str(), a.name.as_str())).collect();
    let text = |v: &str| Value::from(v);

    for job in &input.jobs {
        if job.agent_id.as_deref().is_some_and(|a| names.contains_key(a)) {
            continue;
        }
        let sentence = format!("The scheduled job \"{}\" has no agent to run it, so it never does anything.", job.name);
        out.push("job-without-agent", &job.id, sentence, &[("job", text(&job.name))], None, Some(&text(&job.id)));
    }

    for chat in &input.chats {
        if chat.name.as_deref().is_some_and(|n| !js::trim(n).is_empty()) {
            continue;
        }
        let shown = chat.id.as_ref().map_or_else(|| "undefined".to_string(), |v| v.as_str().map_or_else(|| v.to_string(), str::to_string));
        let vars: Vec<(&str, Value)> = chat.id.iter().map(|id| ("chat", id.clone())).collect();
        let sentence = format!("A chat has no name ({shown}), so you cannot tell what it is about.");
        out.push("chat-unnamed", &shown, sentence, &vars, chat.agent_id.as_deref(), chat.id.as_ref());
    }

    for c in &input.contradictions {
        let [first, second] = &c.sources;
        let sentence = format!("Two sources say different things: {} ({first} against {second}). Choose which one counts.", c.about);
        let vars = [("about", text(&c.about)), ("first", text(first)), ("second", text(second))];
        out.push("source-contradiction", &c.id, sentence, &vars, None, Some(&text(&c.id)));
    }

    // Unreceived project memories are one problem: nobody is meant to receive most of them.
    let mut unreceived_projects: Vec<&str> = Vec::new();
    for store in &input.stores {
        for p in store_problems(store, &Budget) {
            if p.kind == "unreceived" && store.kind == StoreKind::Project {
                unreceived_projects.push(&store.id);
                continue;
            }
            let owner = store.owner_agent_id.as_deref();
            let short = store_label(&store.id, store.kind, owner);
            let who = owner.map(|o| names.get(o).copied().unwrap_or(o));
            let label = match who.filter(|_| owner.is_some_and(|o| !o.is_empty())) {
                Some(who) => format!("The memory of {who}"),
                None => format!("The memory \"{short}\""),
            };
            let percent = p.percent.as_ref().map(Value::to_string);
            let mut vars = vec![match who {
                Some(who) => ("agent", text(who)),
                None => ("store", text(&short)),
            }];
            if let Some(percent) = &percent {
                vars.push(("percent", text(percent)));
            }
            let (kind, sentence) = match p.kind {
                "unreceived" => ("memory-unreceived", unreceived(&label)),
                "index-missing" => ("memory-index-missing", format!("{label} has notes but no index, so the agent cannot find them.")),
                "index-over-limit" => {
                    ("memory-index-over-limit", format!("The index of {label} is too long: the part past the limit is never read."))
                }
                _ => {
                    let detail = percent.as_ref().map(|p| format!(" ({p}%)")).unwrap_or_default();
                    ("memory-index-near-limit", format!("The index of {label} is past 60% of the limit a harness reads before cutting it{detail}."))
                }
            };
            out.push(kind, &store.id, sentence, &vars, owner, Some(&text(&store.id)));
        }
    }
    if let Some(first) = unreceived_projects.first() {
        let count = unreceived_projects.len();
        let sentence = unreceived(&format!("{count} project memories"));
        out.push("memory-unreceived", "projects", sentence, &[("count", text(&count.to_string()))], None, Some(&text(first)));
    }

    for system in injecting_non_sources(&input.outside) {
        let sentence = format!("{} still adds memory to sessions without being a source: two systems answer the same prompt.", system.label);
        let role = serde_json::to_value(system.role).unwrap_or(Value::Null);
        let reference = text(system.store_id.as_deref().unwrap_or(&system.id));
        out.push("memory-injects-without-source", &system.id, sentence, &[("system", text(&system.label)), ("role", role)], None, Some(&reference));
    }

    for tool in input.tools.iter().filter(|t| !t.ok) {
        let detail = tool.reason.as_ref().map(|r| format!(" ({r})")).unwrap_or_default();
        let sentence = format!("The tool server \"{}\" is down{detail}, so agents cannot use it.", tool.name);
        let mut vars = vec![("tool", text(&tool.name))];
        if let Some(reason) = &tool.reason {
            vars.push(("reason", text(reason)));
        }
        out.push("tool-down", &tool.name, sentence, &vars, None, Some(&text(&tool.name)));
    }

    for agent in input.agents.iter().filter(|a| !a.missing_persona_files.is_empty()) {
        let sentence = format!("{} is missing {} that describes who it is.", agent.name, agent.missing_persona_files.join(" and "));
        let vars = [("agent", text(&agent.name)), ("files", text(&agent.missing_persona_files.join(", ")))];
        out.push("persona-file-missing", &agent.id, sentence, &vars, Some(&agent.id), None);
    }

    let with_rules: Vec<&Agent> = input.agents.iter().filter(|a| a.has_own_rules).collect();
    if let [only] = with_rules.as_slice() {
        if !input.shared_rules_present && input.agents.len() > 1 {
            let sentence = format!(
                "Your rules live only in the soul of {}: the other agents never read them. Run the soul migration to move them to the shared rules.",
                only.name
            );
            out.push("rules-single-agent", &only.id, sentence, &[("agent", text(&only.name))], Some(&only.id), None);
        }
    }

    for issue in &input.consistency.project_issues {
        let (label, reference) = (&issue.label, text(&issue.reference));
        match issue.kind {
            "pin-orphan" => {
                let sentence = format!("The sidebar pins a folder that is not a project ({label}).");
                out.push("project-pin-orphan", &issue.reference, sentence, &[("path", text(label))], None, Some(&reference));
            }
            "pin-archived" => {
                let sentence = format!("The sidebar pins the archived project \"{label}\".");
                out.push("project-pin-archived", &issue.reference, sentence, &[("project", text(label))], None, Some(&reference));
            }
            kind => {
                let field = if kind == "duplicate-path" { "path" } else { "name" };
                let sentence = format!("Two projects have the same {field} (\"{label}\"), so the sidebar cannot tell them apart.");
                let key = format!("{field}:{}", issue.reference);
                out.push("project-duplicate", &key, sentence, &[("project", text(label)), ("field", text(field))], None, Some(&reference));
            }
        }
    }

    let notifications = [
        ("notification-ghost-topic", &input.consistency.ghost_topics, "point at a chat that no longer exists, so nobody can clear them."),
        ("notification-stale-review", &input.consistency.stale_reviews, "point at a card that is no longer in review."),
    ];
    for (kind, found, tail) in notifications {
        let Some(first) = found.first() else { continue };
        let count = found.len().to_string();
        let what = if kind == "notification-ghost-topic" { "notification(s)" } else { "\"ready for review\" notification(s)" };
        out.push(kind, "all", format!("{count} unseen {what} {tail}"), &[("count", text(&count))], None, Some(&text(first)));
    }

    if let Some(rework) = &input.consistency.rework {
        let sentence = format!("The server sent work back {} times in the last 24 hours, most of all because of {}.", rework.total, rework.top_label);
        let vars = [("count", text(&rework.total.to_string())), ("threshold", text(&rework.threshold.to_string())), ("cause", text(rework.top_id))];
        out.push("rework-high", "day", sentence, &vars, None, None);
    }

    out.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn input() -> Input {
        Input {
            agents: Vec::new(),
            stores: Vec::new(),
            outside: MemoryRolesConfig::default(),
            jobs: Vec::new(),
            chats: Vec::new(),
            contradictions: Vec::new(),
            tools: Vec::new(),
            shared_rules_present: false,
            consistency: Consistency::default(),
        }
    }

    fn agent(id: &str, rules: bool) -> Agent {
        Agent { id: id.into(), name: id.to_uppercase(), missing_persona_files: Vec::new(), has_own_rules: rules }
    }

    #[test]
    fn a_job_without_a_known_agent_and_a_down_tool() {
        let mut input = input();
        input.agents = vec![agent("a", false)];
        input.jobs = vec![Job { id: "1".into(), name: "ok".into(), agent_id: Some("a".into()) }, Job { id: "2".into(), name: "lost".into(), agent_id: None }];
        input.tools = vec![Tool { name: "t".into(), ok: false, reason: Some("gone".into()) }, Tool { name: "u".into(), ok: true, reason: None }];
        let found = collect(&input);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0]["id"], "job-without-agent:2");
        assert_eq!(found[0]["destination"], json!({ "section": "jobs", "ref": "2" }));
        assert_eq!(found[1]["sentence"], "The tool server \"t\" is down (gone), so agents cannot use it.");
        assert_eq!(found[1]["vars"], json!({ "tool": "t", "reason": "gone" }));
    }

    #[test]
    fn rules_in_one_soul_only_when_others_exist_and_nothing_is_shared() {
        let mut input = input();
        input.agents = vec![agent("a", true), agent("b", false)];
        assert_eq!(collect(&input)[0]["id"], "rules-single-agent:a");
        input.shared_rules_present = true;
        assert!(collect(&input).is_empty());
    }

    #[test]
    fn a_count_of_memories_takes_the_plural_verb() {
        assert_eq!(unreceived("3 project memories"), "3 project memories hold notes that no agent receives.");
        assert!(unreceived("The memory of A").starts_with("The memory of A holds "));
    }
}
