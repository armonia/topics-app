//! `tasks/ask-options.ts`: the answers offered beside `human_ask`, kept with the
//! question they belong to, so a rewritten `human_ask` drops them by itself.

use serde_json::Value;

use crate::pure::js_text;

pub(crate) fn encode_ask_options(ask: Option<&str>, options: Option<&[String]>) -> Option<String> {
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
