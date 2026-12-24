//! `server/lib/chat-card-approval.ts`: the person approves cards by answering a
//! question in chat.

use serde::Serialize;
use serde_json::Value;

use super::text;

pub const MAX_APPROVE_TASK_IDS: usize = 20;

#[derive(Debug, Serialize, serde::Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatApproval {
    pub task_id: String,
    pub question: String,
    pub label: String,
}

pub fn clean_approve_task_ids(raw: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in raw.as_array().into_iter().flatten().filter_map(Value::as_str) {
        let id = text::trim(id);
        if !id.is_empty() && !out.iter().any(|o| o == id) {
            out.push(id.into());
        }
    }
    out.truncate(MAX_APPROVE_TASK_IDS);
    out
}

fn picked(answer: &str, label: &str) -> bool {
    answer == label || format!(", {answer}, ").contains(&format!(", {label}, "))
}

pub fn approvals_in_answer(args: &Value, answers: &Value) -> Vec<ChatApproval> {
    let parsed;
    let args = match args.as_str() {
        Some(text) => {
            parsed = serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
            &parsed
        }
        None => args,
    };
    let mut out: Vec<ChatApproval> = Vec::new();
    for q in args["questions"].as_array().into_iter().flatten() {
        let (Some(question), Some(options)) = (q["question"].as_str(), q["options"].as_array()) else { continue };
        let Some(answer) = answers[question].as_str().filter(|a| !a.is_empty()) else { continue };
        for o in options {
            let Some(label) = o["label"].as_str() else { continue };
            if !o["approve_task_ids"].is_array() || !picked(answer, label) {
                continue;
            }
            for id in clean_approve_task_ids(&o["approve_task_ids"]) {
                if !out.iter().any(|a| a.task_id == id) {
                    out.push(ChatApproval { task_id: id, question: question.into(), label: label.into() });
                }
            }
        }
    }
    out
}

pub fn approval_comment(a: &ChatApproval, chat_title: Option<&str>) -> String {
    let place = match chat_title.filter(|t| !t.is_empty()) {
        Some(title) => format!(" nella chat «{}»", text::clip(title, 80)), // allow-italian: line shown on the board
        None => " in chat".into(),
    };
    format!("Ok a vista dato{place}: alla domanda «{}» ha risposto «{}».", text::clip(&a.question, 200), text::clip(&a.label, 120)) // allow-italian: line shown on the board
}
