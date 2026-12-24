//! The `content` of the stream-json user message written to the CLI's stdin
//! (`providers/claude/user-turn.ts`).

use serde_json::{json, Value};

/// A string, or two text blocks when the message is a bare skill invocation
/// (`slash_context` is `Some`): the CLI reads the last block as the input.
pub fn build_user_turn_content(message: &str, prologue: Option<&str>, slash_context: Option<&str>) -> Value {
    let prologue = prologue.filter(|p| !p.is_empty());
    let Some(context) = slash_context else {
        return match prologue {
            Some(p) => Value::from(format!("{p}\n{message}")),
            None => Value::from(message),
        };
    };
    let preceding: Vec<&str> = prologue.into_iter().chain(Some(context).filter(|c| !c.is_empty())).collect();
    if preceding.is_empty() {
        return Value::from(message);
    }
    json!([{ "type": "text", "text": preceding.join("\n\n") }, { "type": "text", "text": message }])
}
