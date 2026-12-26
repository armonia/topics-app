//! `server/lib/plan-approval.ts`: a finished turn's plan becomes a question.

use serde_json::{json, Value};

use super::js_trim;
use crate::ports::PlanWords;

pub fn plan_approval_schema(words: &PlanWords) -> Value {
    json!({
        "kind": "questions",
        "questions": [{
            "question": words.question,
            "header": "Piano",
            "options": [
                {
                    "label": words.approve_label,
                    "description": "La chat passa ad auto-apply e il piano viene eseguito. L'autonomia resta su auto-apply: la vedi nel selettore e la rimetti su «ask» quando vuoi.",
                    "recommended": true,
                },
                {
                    "label": words.reject_label,
                    "description": "Il piano viene scartato e il modello ne propone un altro, sempre senza toccare niente.",
                },
            ],
        }],
    })
}

/// The last `plan` of the turn's timeline, when it is not empty.
pub fn find_plan_awaiting_approval(blocks: &[Value]) -> Option<(String, String)> {
    let call = blocks.iter().rev().filter(|b| b["kind"] == "tool").map(|b| &b["toolCall"]).find(|c| c["detail"]["type"] == "plan")?;
    let text = call["detail"]["text"].as_str().filter(|t| !js_trim(t).is_empty())?;
    Some((call["id"].as_str().unwrap_or_default().to_string(), text.to_string()))
}

pub fn should_ask_plan_approval(reason: &str, permission_mode: &str, has_plan: bool) -> bool {
    reason == "done" && permission_mode == "plan" && has_plan
}

/// Recognised by the text of the question, which travels with the answer.
pub fn is_plan_approval_answer(words: &PlanWords, response: &Value) -> bool {
    response["kind"] == "questions" && response["answers"].as_object().is_some_and(|a| a.keys().any(|q| js_trim(q) == words.question))
}
