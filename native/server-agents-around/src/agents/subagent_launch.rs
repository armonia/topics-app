//! What a `spawn_agent` child starts with: model, profile and effort
//! (`server/lib/subagent-launch.ts`).

use super::js;
use serde::Serialize;
use serde_json::Value;

pub const SUBAGENT_MODELS: [&str; 5] = ["inherit", "sonnet", "opus", "fable", "haiku"];
pub const SUBAGENT_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
pub const MECHANICAL_AGENT_TYPES: [&str; 7] =
    ["scout", "explore", "explorer", "research", "researcher", "reader", "search"];
pub const MECHANICAL_DEFAULT_MODEL: &str = "sonnet";
pub const DIRECT_WORK_AGENT_TYPES: [&str; 1] = ["delegate"];
const DIRECT_WORK_PREAMBLE: &str = "You ARE the delegate: do this work yourself, directly, with your own tools. Do not call the `delegate` command line tool and do not spawn or hand the work to any other agent: that is a second hop for one job and it times out under load.\n\n";

fn lower_type(agent_type: Option<&str>) -> String {
    js::trim(agent_type.unwrap_or("")).to_lowercase()
}

pub fn is_mechanical_agent_type(agent_type: Option<&str>) -> bool {
    MECHANICAL_AGENT_TYPES.contains(&lower_type(agent_type).as_str())
}

pub fn with_direct_work_preamble(prompt: &str, agent_type: Option<&str>) -> String {
    if !DIRECT_WORK_AGENT_TYPES.contains(&lower_type(agent_type).as_str()) || prompt.starts_with(DIRECT_WORK_PREAMBLE) {
        return prompt.to_string();
    }
    format!("{DIRECT_WORK_PREAMBLE}{prompt}")
}

/// A model the child, always a Claude CLI, can honour.
pub fn is_claude_model(model: Option<&str>) -> bool {
    let m = js::trim(model.unwrap_or("")).to_lowercase();
    let bare = m.strip_suffix("[1m]").unwrap_or(&m);
    match bare.strip_prefix("claude-") {
        Some(rest) => !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-'),
        None => matches!(bare, "sonnet" | "opus" | "haiku" | "fable"),
    }
}

/// The CLI flags, in the order the session appends them.
pub fn launch_args(model: Option<&str>, agent: Option<&str>, effort: Option<&str>) -> Vec<String> {
    let mut args = Vec::new();
    for (flag, value) in [("--model", model), ("--agent", agent), ("--effort", effort)] {
        if let Some(v) = value.filter(|v| !v.is_empty()) {
            args.push(flag.to_string());
            args.push(v.to_string());
        }
    }
    args
}

fn taste_regex() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    // `\b` and `\w` are ASCII in the JavaScript source.
    RE.get_or_init(|| {
        regex::Regex::new(r"(?i)(?-u:\b)(grafic(?-u:\w)*|design(?-u:\w)*|layout|logo|slide|mockup|wireframe|stile|stilistic(?-u:\w)*|tipograf(?-u:\w)*|palette|colori|visual(?-u:\w)*|illustrazion(?-u:\w)*|redesign|restyl(?-u:\w)*|graphics?|typograph(?-u:\w)*|styling|copywriting|landing page|user interface|interfaccia utente|customer[- ]facing|newsletter)(?-u:\b)").ok()
    })
    .as_ref()
}

/// JavaScript's `/i` without the `u` flag never folds a non-ASCII character
/// into an ASCII one, unlike Unicode folding (U+017F, U+212A).
fn ascii_folding(s: &str) -> String {
    s.replace(['\u{17f}', '\u{212a}'], "\u{fffd}")
}

pub fn is_taste_work(prompt: Option<&str>, strict: bool) -> bool {
    let (Some(prompt), Some(re)) = (prompt, taste_regex()) else { return false };
    let prompt = ascii_folding(prompt);
    if !strict {
        return re.is_match(&prompt);
    }
    let hits: std::collections::HashSet<String> = re.find_iter(&prompt).map(|m| m.as_str().to_lowercase()).collect();
    hits.len() >= 2
}

/// The fields of an agent profile this resolution reads (the profile reader is another slice's).
#[derive(Clone, Debug, Default)]
pub struct AgentProfile {
    pub name: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub source: String,
}

#[derive(Default)]
pub struct LaunchInput<'a> {
    pub prompt: Option<&'a str>,
    /// `call.model`, `call.agentType`, `call.effort`, as they arrived.
    pub call_model: Option<&'a Value>,
    pub call_agent_type: Option<&'a Value>,
    pub call_effort: Option<&'a Value>,
    /// Keyed by profile name, as the map of the profile reader.
    pub profiles: Vec<(String, AgentProfile)>,
    pub parent_model: Option<&'a str>,
    pub parent_effort: Option<&'a str>,
    pub belongs_to_task: bool,
    pub task_subagent_model: Option<&'a str>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentLaunch {
    pub model: Option<String>,
    pub model_source: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_note: Option<String>,
    pub agent: Option<String>,
    pub effort: Option<String>,
    pub effort_source: &'static str,
    pub args: Vec<String>,
}

fn text(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).map(js::trim).filter(|s| !s.is_empty())
}

/// `newest_sonnet` is the newest Sonnet id served (the model catalog of another slice).
pub fn resolve_subagent_launch(input: &LaunchInput, newest_sonnet: &str) -> Result<SubagentLaunch, String> {
    let call_model = text(input.call_model);
    if let Some(m) = call_model.filter(|m| !SUBAGENT_MODELS.contains(m)) {
        return Err(format!("unknown model \"{m}\": use one of {}", SUBAGENT_MODELS.join(", ")));
    }
    let call_effort = text(input.call_effort);
    if let Some(e) = call_effort.filter(|e| !SUBAGENT_EFFORTS.contains(e)) {
        return Err(format!("unknown effort \"{e}\": use one of {}", SUBAGENT_EFFORTS.join(", ")));
    }
    let agent_type = text(input.call_agent_type);
    let profile = agent_type.and_then(|t| input.profiles.iter().find(|(k, _)| k == t)).map(|(_, p)| p);
    if let (Some(t), None) = (agent_type, profile) {
        let mut known: Vec<&str> = input.profiles.iter().map(|(k, _)| k.as_str()).collect();
        known.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let hint = if known.is_empty() {
            "no profile is installed in ~/.claude/agents or the project's .claude/agents".to_string()
        } else {
            format!("use one of {}", known.join(", "))
        };
        return Err(format!("unknown agent_type \"{t}\": {hint}"));
    }

    let parent_model = input.parent_model.filter(|m| !m.is_empty());
    let mut model: Option<String> = None;
    let mut model_source = "default";
    let mut model_note = None;
    let worker_outside_workflow =
        profile.is_some_and(|p| p.name == "worker" && p.source == "user") && !input.belongs_to_task;
    let profile_model = profile
        .and_then(|p| p.model.as_deref())
        .filter(|m| !m.is_empty() && *m != "inherit" && !worker_outside_workflow);
    let task_model = input
        .task_subagent_model
        .map(js::trim)
        .filter(|m| !m.is_empty() && *m != "inherit");
    let taste = is_taste_work(input.prompt, !input.belongs_to_task);
    if let Some(m) = call_model.filter(|m| *m != "inherit") {
        model = Some(m.to_string());
        model_source = "call";
    } else if let (None, Some(m)) = (call_model, task_model) {
        model = Some(m.to_string());
        model_source = "task";
    } else if let (None, Some(m)) = (call_model, profile_model) {
        model = Some(m.to_string());
        model_source = "profile";
    } else if agent_type.is_none() && is_claude_model(parent_model) {
        model = Some(newest_sonnet.to_string());
        model_source = "plain";
    } else if is_mechanical_agent_type(agent_type) && is_claude_model(parent_model) {
        model = Some(MECHANICAL_DEFAULT_MODEL.to_string());
        model_source = "role";
    } else if let Some(p) = parent_model.filter(|p| is_claude_model(Some(p))) {
        let lower = p.to_ascii_lowercase();
        let strip = lower.contains("opus") && lower.ends_with("[1m]");
        model = Some(if strip { p[..p.len() - 4].to_string() } else { p.to_string() });
        model_source = "parent";
    } else if parent_model.is_none() {
        model = Some(newest_sonnet.to_string());
        model_source = "plain";
    } else if let Some(p) = parent_model {
        model_note = Some(format!("default (parent model {p} is not a Claude model)"));
    }

    let cheap = model.as_deref().is_none_or(|m| {
        let l = m.to_ascii_lowercase();
        m.is_empty() || l.contains("sonnet") || l.contains("haiku")
    });
    if taste && cheap {
        model = Some("opus".into());
        model_source = "taste";
        model_note = None;
    }

    let profile_effort = profile.and_then(|p| p.effort.as_deref()).filter(|e| SUBAGENT_EFFORTS.contains(e));
    let (effort, effort_source) = match (call_effort, profile_effort) {
        (Some(e), _) => (Some(e.to_string()), "call"),
        (None, Some(e)) => (Some(e.to_string()), "profile"),
        _ => (input.parent_effort.map(str::to_string), "parent"),
    };
    let agent = profile.map(|p| p.name.clone());
    let args = launch_args(model.as_deref(), agent.as_deref(), effort.as_deref());
    Ok(SubagentLaunch { model, model_source, model_note, agent, effort, effort_source, args })
}
