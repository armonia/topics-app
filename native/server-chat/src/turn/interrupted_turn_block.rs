//! `lib/interrupted-turn-block.ts`: whoever closes a turn badly writes one
//! `error` block with the cause as a code.

use serde_json::{json, Value};

use super::js_values::{kind, trim};

fn strip_notice_prefix(text: &str) -> &str {
    trim(text.strip_prefix("\u{26a0}\u{fe0f}").unwrap_or(text))
}

/// The block to append, or `None` when a verdict is already there.
pub fn interrupted_turn_block(blocks: Option<&[Value]>, text: &str, cause: &str, at: &str) -> Option<Value> {
    if blocks.is_some_and(|blocks| blocks.iter().any(|b| kind(b) == "error")) {
        return None;
    }
    Some(json!({ "kind": "error", "text": strip_notice_prefix(text), "cause": cause, "at": at }))
}

/// Appends the verdict in place. `false`: the timeline is empty, write nothing
/// (an empty array would blank the column).
pub fn append_interrupted_verdict(blocks: &mut Vec<Value>, text: &str, cause: &str, at: &str) -> bool {
    if let Some(block) = interrupted_turn_block(Some(blocks), text, cause, at) {
        blocks.push(block);
    }
    !blocks.is_empty()
}

/// The sweeper's half: no blocks, no verdict (writing the first block would
/// hide the prose kept in `content`).
pub fn timeline_with_interrupted_verdict(blocks: Option<&[Value]>, text: &str, cause: &str, at: &str) -> Option<Vec<Value>> {
    let blocks = blocks.filter(|b| !b.is_empty())?;
    let block = interrupted_turn_block(Some(blocks), text, cause, at)?;
    let mut out = blocks.to_vec();
    out.push(block);
    Some(out)
}
