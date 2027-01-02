//! `ask-user-detector.ts`: is this `tool_use` waiting for a human answer?

use serde_json::{Map, Value};
use topics_server_shared::server::chat_job_enable::clean_enable_job_ids;
use topics_server_shared::server::command_permit::approved_command;
use topics_server_shared::shared::ask_class::parse_person_ask_class;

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
        // The Topics tool refuses a call with no person class, so no panel (and no notification)
        // for it. The built-in one has no `class` to declare.
        if name != "AskUserQuestion" && questions.iter().any(|q| parse_person_ask_class(&q["class"]).is_none()) {
            return None;
        }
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
    // The jobs picking it switches on: the panel names them under the option.
    let jobs = clean_enable_job_ids(option.get("enable_job_ids").unwrap_or(&Value::Null));
    if !jobs.is_empty() {
        out.insert("enable_job_ids".into(), jobs.into());
    }
    // The command picking it lets run once: what the panel shows is what the server keeps.
    if let Some(approved) = approved_command(option) {
        out.insert("approve_command".into(), approved.command.into());
        if let Some(cwd) = approved.cwd {
            out.insert("approve_command_cwd".into(), cwd.into());
        }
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
    let several = raw.get("multiSelect") == Some(&Value::Bool(true));
    let labels: Vec<Value> = options.iter().map(|o| o["label"].clone()).collect();
    for option in &mut options {
        // No click on these approves a command, so none is shown as approved.
        if several || labels.iter().filter(|l| **l == option["label"]).count() > 1 {
            if let Some(option) = option.as_object_mut() {
                option.shift_remove("approve_command");
                option.shift_remove("approve_command_cwd");
            }
        }
    }
    let images: Vec<Value> = raw
        .get("images")
        .and_then(Value::as_array)
        .map(|i| i.iter().filter_map(|i| image_ref(Some(i))).take(MAX_QUESTION_IMAGES).map(Value::from).collect())
        .unwrap_or_default();
    let mut out = Map::new();
    out.insert("question".into(), question.into());
    out.insert("header".into(), header.into());
    if let Some(class) = parse_person_ask_class(&raw["class"]) {
        out.insert("class".into(), class.into());
    }
    if !images.is_empty() {
        out.insert("images".into(), images.into());
    }
    out.insert("options".into(), options.into());
    out.insert("multiSelect".into(), several.into());
    Some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    struct NoIds;

    impl ApproveTaskIds for NoIds {
        fn clean(&self, _: &Value) -> Vec<String> {
            Vec::new()
        }
    }

    // OPENQ-12
    #[test]
    fn an_unclassed_topics_question_draws_no_panel_and_the_built_in_tool_is_as_it_was() {
        let input = |class: Value| json!({ "questions": [{ "question": "Spend 40?", "class": class, "options": [{ "label": "Yes" }, { "label": "No" }] }] });
        for class in [Value::Null, json!("technical")] {
            assert_eq!(detect_user_input_request("mcp__topics__ask_user_question", &input(class), &NoIds), None);
        }
        let drawn = |name: &str, class: Value| match detect_user_input_request(name, &input(class), &NoIds) {
            Some(UserInputSchema::Questions { questions }) => questions[0].get("class").cloned(),
            other => panic!("no panel: {other:?}"),
        };
        assert_eq!(drawn("mcp__topics__ask_user_question", json!("money")), Some(json!("money")));
        assert_eq!(drawn("AskUserQuestion", Value::Null), None);
    }

    /// SCHED-16: the panel names the jobs an option switches on.
    #[test]
    fn an_option_keeps_the_jobs_it_switches_on() {
        let input = json!({ "questions": [{ "question": "Which?", "class": "decision", "options": [{ "label": "Yes", "enable_job_ids": [" a ", "a", "", 3, "b"] }, { "label": "No", "enable_job_ids": [] }] }] });
        let Some(UserInputSchema::Questions { questions }) = detect_user_input_request("mcp__topics__ask_user_question", &input, &NoIds) else { panic!("no panel") };
        assert_eq!(questions[0]["options"], json!([{ "label": "Yes", "enable_job_ids": ["a", "b"] }, { "label": "No" }]));
    }

    /// @covers AGENT-PERMIT-01
    #[test]
    fn an_option_shows_the_command_it_approves_as_it_is() {
        let panel = |yes: Value| {
            let input = json!({ "questions": [{ "question": "Delete?", "class": "irreversible", "options": [yes, { "label": "No" }] }] });
            match detect_user_input_request("ask_user_question", &input, &NoIds) {
                Some(UserInputSchema::Questions { questions }) => questions[0]["options"][0].clone(),
                other => panic!("no panel: {other:?}"),
            }
        };
        let whole = json!({ "label": "Yes", "approve_command": " rm -rf  /a/b\nls ", "approve_command_cwd": std::env::temp_dir() });
        assert_eq!(panel(whole.clone()), whole);
        assert_eq!(panel(json!({ "label": "Yes", "approve_command": "rm -rf /a\u{202e}b" })), json!({ "label": "Yes" }));
    }
}
