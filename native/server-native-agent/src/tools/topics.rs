//! `topics-tools.ts`: the Topics tools in the native agent's hands. The
//! handlers and their table stay with their owner (`ports::TopicsHandlers`).

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::ToolDeps;
use crate::api::{AbortSignal, ToolImage, ToolResult, ToolSpec};

/// Tools that start a process in the topic's project: a topic without one is refused by their routes.
const PROJECT_BOUND_TOOLS: [&str; 2] = ["run_script", "run_command"];

/// The permission channel a CLI calls by itself. The CLI needs it in the MCP `tools/list`
/// and hides it from its model; this engine has no CLI in between.
const CLI_ONLY_TOOLS: [&str; 1] = ["approval_prompt"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TopicsToolContext {
    pub base_url: String,
    pub session_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topics_home: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
}

/// `ParsedArgs` of the handlers.
#[derive(Clone, Default)]
pub struct TopicsArgs {
    pub context: TopicsToolContext,
    pub turn_signal: Option<AbortSignal>,
}

/// The path a `browser_screenshot` answered with, read back as an image.
pub fn inline_screenshot(text: &str) -> Option<Vec<ToolImage>> {
    let body: Value = serde_json::from_str(text).ok()?;
    let media_type = match body.get("format")?.as_str()? {
        "png" => "image/png",
        "jpeg" => "image/jpeg",
        _ => return None,
    };
    let path = body.get("path")?.as_str()?;
    let data = base64::engine::general_purpose::STANDARD.encode(std::fs::read(path).ok()?);
    Some(vec![ToolImage { media_type: media_type.into(), data, label: path.into() }])
}

/// `topicsToolSpecs`.
pub fn topics_tool_specs(deps: &ToolDeps, profile: Option<&str>, has_project: Option<bool>, cwd: Option<&str>) -> Vec<ToolSpec> {
    deps.topics
        .tools_for_profile(profile, cwd)
        .into_iter()
        .filter(|tool| !CLI_ONLY_TOOLS.contains(&tool.name.as_str()) && (has_project != Some(false) || !PROJECT_BOUND_TOOLS.contains(&tool.name.as_str())))
        .collect()
}

pub fn topics_tool_names(deps: &ToolDeps) -> Vec<String> {
    deps.topics.tool_names()
}

pub fn is_topics_tool(deps: &ToolDeps, name: &str) -> bool {
    deps.topics.tool_names().iter().any(|n| n == name)
}

/// `executeTopicsTool`: what a handler throws becomes an error result.
pub async fn execute_topics_tool(
    deps: &ToolDeps,
    name: &str,
    input: &Map<String, Value>,
    context: &TopicsToolContext,
    signal: Option<AbortSignal>,
) -> ToolResult {
    // The schemas are only a hint to the model: the profile is enforced again here.
    if !deps.topics.is_allowed_for_profile(context.profile.as_deref(), name) {
        return ToolResult::error(format!("tool not available in this session profile: {name}"));
    }
    if !is_topics_tool(deps, name) {
        return ToolResult::error(format!("tool sconosciuto: {name}")); // allow-italian: text the model reads
    }
    let mut context = context.clone();
    if let Some(trimmed) = context.base_url.strip_suffix('/') {
        context.base_url = trimmed.to_string();
    }
    context.call_id = context.call_id.filter(|id| !id.is_empty());
    match deps.topics.call(name, TopicsArgs { context, turn_signal: signal }, input).await {
        Ok(text) => {
            let inline = name == "browser_screenshot" && input.get("inline") == Some(&Value::Bool(true));
            let images = inline.then(|| inline_screenshot(&text)).flatten();
            ToolResult { content: text, images, ..ToolResult::default() }
        }
        Err(message) => ToolResult::error(message),
    }
}
