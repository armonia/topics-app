//! `tasks/ask-options.ts`: the answers offered beside `human_ask`, kept with the
//! question they belong to, so a rewritten `human_ask` drops them by itself.
//! And the refusal of an agent's question for a person that comes with nothing to press.

use serde_json::Value;
use topics_server_shared::shared::workflow::ask_needs_person;

use crate::pure::js_text;
use crate::service::thread_text::BoardWords;

const HOW_TO_ANSWER: &str = "2 to 6, one line each, your pick first and ending with \" (recommended)\" (\" (consigliata)\" in Italian)";

fn has_answers(options: &Value) -> bool {
    options.as_array().is_some_and(|list| !list.is_empty())
}

/// `unansweredAskRefusal`: why an agent's `human_ask` cannot be taken without answers.
pub fn unanswered_ask_refusal(ask: &Value, ask_class: &Value, options: &Value, open: &Value) -> Option<String> {
    let ask = ask.as_str()?;
    if open == &Value::Bool(true) || has_answers(options) || !ask_needs_person(&BoardWords, ask, ask_class.as_str()) {
        return None;
    }
    Some(format!("a question for a person comes with its answers. Send human_ask_options=[\"<your pick> (recommended)\", \"<the other answer>\"] ({HOW_TO_ANSWER}). If only free words can answer it, declare it with human_ask_open=true."))
}

/// `unansweredCommentRefusal`: the same for a comment a person must read that ends by asking them.
pub fn unanswered_comment_refusal(content: &Value, for_person: &Value, options: &Value, open: &Value) -> Option<String> {
    let content = content.as_str()?;
    if for_person != &Value::Bool(true) || open == &Value::Bool(true) || has_answers(options) {
        return None;
    }
    // Punctuation and markdown that close the question aside.
    let last = content.trim_end_matches(|c: char| js_text::is_space(c) || "\"'»”)]*_`".contains(c));
    last.ends_with('?').then(|| format!("a question for a person comes with its answers. Send options=[\"<your pick> (recommended)\", \"<the other answer>\"] ({HOW_TO_ANSWER}). If only free words can answer it, declare it with open_question=true."))
}

/// What to write in the column, if anything: only when there is something to write or to drop, so a reduced schema
/// keeps working.
pub(crate) fn write_ask_options(sent: &Option<Option<Vec<String>>>, kept: bool, ask: Option<&str>) -> Option<Option<String>> {
    let options = sent.as_ref().and_then(Option::as_deref).filter(|o| !o.is_empty());
    (options.is_some() || kept).then(|| encode_ask_options(ask, options))
}

fn encode_ask_options(ask: Option<&str>, options: Option<&[String]>) -> Option<String> {
    let ask = ask.filter(|a| !a.is_empty())?;
    let options = options.filter(|o| !o.is_empty())?;
    let trimmed: Vec<&str> = options.iter().map(|o| o.trim_matches(js_text::is_space)).collect();
    // Written by hand: the key order is the one Bun stores.
    Some(format!("{{\"ask\":{},\"options\":{}}}", Value::from(ask), Value::from(trimmed)))
}

/// The options of the question the row asks now; none when they belong to another one.
pub(crate) fn decode_ask_options(raw: Option<String>, ask: Option<String>) -> Option<Vec<String>> {
    let (raw, ask) = (raw?, ask?);
    let mut kept: Value = serde_json::from_str(&raw).ok()?;
    if kept.get("ask").and_then(Value::as_str) != Some(ask.as_str()) {
        return None;
    }
    serde_json::from_value(kept.get_mut("options")?.take()).ok()
}
