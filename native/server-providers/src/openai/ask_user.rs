//! `ask-user-detector.ts`: is this `tool_use` waiting for a human answer?

use serde_json::{Map, Value};
use topics_server_shared::shared::chat_job_enable::clean_enable_job_ids;

use super::ports::ApproveTaskIds;
use super::text;
use crate::api::UserInputSchema;

/// The most pictures one question carries (`shared/ask-images.ts`).
const MAX_QUESTION_IMAGES: usize = 4;

/// The form the tool asks for; `None` for a tool that needs no answer.
pub fn detect_user_input_request(name: &str, input: &Value, approve: &dyn ApproveTaskIds) -> Option<UserInputSchema> {
    // The bare name is the native runtime's own; a suffix match on it would
    // also swallow somebody else's `my_ask_user_question`.
    if name == "AskUserQuestion" || name == "ask_user_question" || name.ends_with("__ask_user_question") {
        let raw = || Some(UserInputSchema::Raw { raw_input: input.clone() });
        let Some(questions) = input.get("questions").and_then(Value::as_array).filter(|q| !q.is_empty()) else { return raw() };
        let cleaned: Vec<Value> = questions.iter().filter_map(|q| sanitise_question(q, approve)).take(4).collect();
        return if cleaned.is_empty() { raw() } else { Some(UserInputSchema::Questions { questions: cleaned }) };
    }
    if name.starts_with("mcp__") {
        if let Some(schema) = input.get("requestedSchema") {
            return Some(UserInputSchema::Elicitation {
                requested_schema: schema.clone(),
                message: input.get("message").and_then(Value::as_str).map(String::from),
            });
        }
    }
    None
}

fn image_ref(raw: Option<&Value>) -> Option<String> {
    raw.and_then(Value::as_str).map(text::trim).filter(|s| !s.is_empty()).map(String::from)
}

fn sanitise_option(option: &Value, approve: &dyn ApproveTaskIds) -> Option<Value> {
    let label = option.get("label").and_then(Value::as_str).filter(|l| !l.is_empty())?;
    let mut out = Map::new();
    out.insert("label".into(), label.into());
    if let Some(description) = option.get("description").and_then(Value::as_str) {
        out.insert("description".into(), description.into());
    }
    if option.get("recommended") == Some(&Value::Bool(true)) {
        out.insert("recommended".into(), true.into());
    }
    if let Some(image) = image_ref(option.get("image")) {
        out.insert("image".into(), image.into());
    }
    let ids = approve.clean(option.get("approve_task_ids").unwrap_or(&Value::Null));
    if !ids.is_empty() {
        out.insert("approve_task_ids".into(), ids.into());
    }
    let jobs = clean_enable_job_ids(option.get("enable_job_ids").unwrap_or(&Value::Null));
    if !jobs.is_empty() {
        out.insert("enable_job_ids".into(), jobs.into());
    }
    Some(Value::Object(out))
}

/// `None` when there is no question text or fewer than two usable options.
fn sanitise_question(raw: &Value, approve: &dyn ApproveTaskIds) -> Option<Value> {
    let question = raw.get("question").and_then(Value::as_str).map(text::trim).filter(|q| !q.is_empty())?;
    let header = raw.get("header").and_then(Value::as_str).map(|h| text::slice(h, 0, 12)).unwrap_or_default();
    let mut options: Vec<Value> = raw
        .get("options")
        .and_then(Value::as_array)
        .map(|o| o.iter().filter_map(|o| sanitise_option(o, approve)).collect())
        .unwrap_or_default();
    if options.len() < 2 {
        return None;
    }
    options.truncate(4);
    let images: Vec<Value> = raw
        .get("images")
        .and_then(Value::as_array)
        .map(|i| i.iter().filter_map(|i| image_ref(Some(i))).take(MAX_QUESTION_IMAGES).map(Value::from).collect())
        .unwrap_or_default();
    let mut out = Map::new();
    out.insert("question".into(), question.into());
    out.insert("header".into(), header.into());
    if !images.is_empty() {
        out.insert("images".into(), images.into());
    }
    out.insert("options".into(), options.into());
    out.insert("multiSelect".into(), (raw.get("multiSelect") == Some(&Value::Bool(true))).into());
    Some(Value::Object(out))
}
