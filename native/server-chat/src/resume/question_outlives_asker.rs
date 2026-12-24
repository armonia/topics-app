//! `server/lib/question-outlives-asker.ts`: a question lives on its row, not in
//! the process that asked it.

use std::collections::HashSet;

use serde_json::{Map, Value};

use super::js_trim;

/// The two columns of a row a tool lookup reads, already decoded, with its id.
#[derive(Debug, Clone, Default)]
pub struct AskRow {
    pub id: String,
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
}

fn parse_array(text: Option<&str>) -> Vec<Value> {
    match text.map(serde_json::from_str::<Value>) {
        Some(Ok(Value::Array(items))) => items,
        _ => Vec::new(),
    }
}

fn block_calls(row: &AskRow) -> Vec<Value> {
    parse_array(row.blocks.as_deref())
        .into_iter()
        .filter(|b| b["kind"] == "tool")
        .filter_map(|mut b| b.get_mut("toolCall").map(Value::take))
        .filter(|c| super::permission_paint::truthy(c))
        .collect()
}

fn plain_calls(row: &AskRow) -> Vec<Value> {
    parse_array(row.tool_calls.as_deref())
}

/// The calls of a row: the timeline, or `tool_calls` when it carries none.
fn row_calls(row: &AskRow) -> Vec<Value> {
    let calls = block_calls(row);
    if calls.is_empty() { plain_calls(row) } else { calls }
}

/// The tool call with this id, newest row first.
pub fn stored_tool_call(rows: &[AskRow], tool_call_id: &str) -> Option<Value> {
    rows.iter().find_map(|row| block_calls(row).into_iter().chain(plain_calls(row)).find(|c| c["id"] == tool_call_id))
}

/// May the asker still take the answer as its tool result?
pub fn asker_still_there(pending_ask: bool, call: Option<&Value>) -> bool {
    pending_ask || call.is_none_or(|c| c["askerGone"] != true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerRoute {
    Asker,
    Message,
    NotCurrent,
}

/// The open ask of a session.
#[derive(Debug, Clone, Default)]
pub struct OpenAsk {
    pub tool_call_id: Option<String>,
    pub questions: Option<Vec<String>>,
}

/// Where an answer goes, decided for the panel that was clicked.
pub fn route_answer(tool_call_id: &str, clicked: Option<&Value>, open: Option<&OpenAsk>, leg_call_id: Option<&str>) -> AnswerRoute {
    let waiting = clicked.is_none_or(|c| c["status"] == "waiting_for_input");
    let orphaned = clicked.is_some_and(|c| c["askerGone"] == true);
    let elsewhere = if orphaned && waiting { AnswerRoute::Message } else { AnswerRoute::NotCurrent };
    if let Some(open) = open {
        if let Some(leg) = open.tool_call_id.as_deref().or(leg_call_id).filter(|l| !l.is_empty()) {
            return if leg == tool_call_id { AnswerRoute::Asker } else { elsewhere };
        }
        if let (Some(questions), Some(clicked)) = (&open.questions, clicked) {
            let same = same_texts(questions, &question_texts(Some(clicked)));
            return if same && !orphaned { AnswerRoute::Asker } else { elsewhere };
        }
        return if orphaned { elsewhere } else { AnswerRoute::Asker };
    }
    if !waiting {
        AnswerRoute::NotCurrent
    } else if orphaned {
        AnswerRoute::Message
    } else {
        AnswerRoute::Asker
    }
}

/// The newest question still waiting whose texts are those the leg asked.
pub fn live_question_call_id(rows: &[AskRow], leg_questions: Option<&[String]>) -> Option<String> {
    let asked = leg_questions.filter(|q| !q.is_empty())?;
    for row in rows {
        for call in question_calls(row).iter().rev() {
            let Some(id) = call["id"].as_str() else { continue };
            if call["status"] == "waiting_for_input" && same_texts(asked, &question_texts(Some(call))) {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn same_texts(a: &[String], b: &[String]) -> bool {
    !a.is_empty() && a.len() == b.len() && a.iter().zip(b).all(|(x, y)| js_trim(x) == js_trim(y))
}

fn is_question_tool(name: &Value) -> bool {
    name.as_str().is_some_and(|n| n == "ask_user_question" || n.ends_with("__ask_user_question"))
}

fn question_calls(row: &AskRow) -> Vec<Value> {
    row_calls(row).into_iter().filter(|c| is_question_tool(&c["name"])).collect()
}

/// The question texts of a stored call: the painted schema, else the arguments.
pub fn question_texts(call: Option<&Value>) -> Vec<String> {
    let Some(call) = call else { return Vec::new() };
    let from_list = |list: &Value| -> Vec<String> {
        list.as_array()
            .map(|l| l.iter().filter_map(|q| q["question"].as_str()).map(js_trim).filter(|t| !t.is_empty()).map(str::to_string).collect())
            .unwrap_or_default()
    };
    let schema = &call["userInputSchema"];
    let painted = if schema["kind"] == "questions" { from_list(&schema["questions"]) } else { Vec::new() };
    if painted.is_empty() { from_list(&call["args"]["questions"]) } else { painted }
}

/// An answer as the chat shows it inside a line (`String(value)`).
fn said(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => topics_server_core::js::stringify(other),
    }
}

/// The user message that carries the answer when its asker is gone.
pub fn answer_as_next_message(questions: &[String], answers: &Map<String, Value>) -> String {
    let mut lines = vec!["Answer to the question you asked earlier (the turn that asked it had stopped, so it arrives as a message):".to_string()];
    let mut seen = HashSet::new();
    let mut pair = |question: &str, answer: &Value| {
        lines.extend([String::new(), format!("> {}", question.replace('\n', "\n> ")), said(answer)]);
    };
    for q in questions {
        let Some(answer) = answers.get(q) else { continue };
        seen.insert(q.as_str());
        pair(q, answer);
    }
    // An answer keyed by a question the schema did not carry is still delivered.
    for (q, a) in answers {
        if !seen.contains(q.as_str()) {
            pair(q, a);
        }
    }
    lines.join("\n")
}

/// The answers of a stored response, when it answers questions.
pub fn answers_of(response: &Value) -> Option<&Map<String, Value>> {
    if response["kind"] != "questions" {
        return None;
    }
    response["answers"].as_object()
}

/// An answer recorded on the row of the newest question, still `running`, that
/// its asker never collected. Only for the same questions as the leg.
pub fn answer_recorded_on_row(rows: &[AskRow], leg_questions: &Value) -> Option<Map<String, Value>> {
    let newest = rows.iter().find_map(|row| row_calls(row).into_iter().rev().find(|c| is_question_tool(&c["name"])))?;
    if newest["status"] != "running" {
        return None;
    }
    let answers = answers_of(&newest["userResponse"])?.clone();
    let asked = question_texts(Some(&serde_json::json!({ "args": { "questions": leg_questions } })));
    let stored = question_texts(Some(&newest));
    (!asked.is_empty() && asked == stored).then_some(answers)
}

/// Every question still waiting on these rows, with the row that carries it.
pub fn open_questions_on_rows(rows: &[AskRow]) -> Vec<(String, Value)> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        for call in block_calls(row).into_iter().chain(plain_calls(row)) {
            let Some(id) = call["id"].as_str().map(str::to_string) else { continue };
            if seen.contains(&id) || !is_question_tool(&call["name"]) || call["status"] != "waiting_for_input" {
                continue;
            }
            seen.insert(id);
            out.push((row.id.clone(), call));
        }
    }
    out
}

/// Is this tool call still waiting on its person?
pub fn tool_call_waiting_on_rows(rows: &[AskRow], tool_call_id: &str) -> bool {
    stored_tool_call_status(rows, tool_call_id).is_some_and(|s| s == "waiting_for_input")
}

fn stored_tool_call_status(rows: &[AskRow], id: &str) -> Option<Value> {
    stored_tool_call(rows, id).map(|c| c["status"].clone())
}

/// `sessionHasOpenQuestion` over `recentActiveRows` (`lib/ask-answer-routing.ts`).
pub fn session_has_open_question(rows: &[AskRow]) -> bool {
    !open_questions_on_rows(rows).is_empty()
}
