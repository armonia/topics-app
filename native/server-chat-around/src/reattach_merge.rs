//! A re-adoption cannot subtract (`server/routes/reattachMerge.ts`): what the
//! reattach produced is kept, and what it did not produce is put back.

use serde_json::{Map, Value};

use crate::tool_output_store::text::{js_trim, parse_js, truthy, utf16_len};

/// The row just before it was emptied for the reattach.
#[derive(Debug, Clone, Default)]
pub struct RowSnapshot {
    pub content: String,
    pub thinking: Option<String>,
    /// The raw `tool_calls` column.
    pub tool_calls_json: Option<String>,
    /// The raw `blocks` column.
    pub blocks_json: Option<String>,
}

/// What the re-adopted turn put together before finalizing.
#[derive(Debug, Clone, Default)]
pub struct ReattachProduced {
    pub content: String,
    pub thinking: Option<String>,
    pub tracked_tools: usize,
    pub blocks: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReattachMerge {
    pub content: String,
    pub thinking: Option<String>,
    /// `None` leaves the column as it is.
    pub tool_calls_json: Option<String>,
    pub blocks: Option<Vec<Value>>,
    /// The reattach added nothing: the row goes back as it was.
    pub nothing_new: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum MergePhase {
    /// A save halfway through the replay.
    Progress,
    /// The verdict of the turn.
    Final,
}

fn kind(block: &Value) -> Option<&str> {
    block.get("kind").and_then(Value::as_str)
}

fn count_tools(json: Option<&str>) -> usize {
    match json.filter(|j| !j.is_empty()).map(parse_js) {
        None => 0,
        Some(Ok(Value::Array(items))) => items.len(),
        Some(Ok(_)) => 0,
        // Unreadable but present: counted as one so that it is kept.
        Some(Err(_)) => 1,
    }
}

fn count_tool_blocks(blocks: &[Value]) -> usize {
    blocks.iter().filter(|b| kind(b) == Some("tool")).count()
}

fn tool_call(block: &Value) -> Option<&Map<String, Value>> {
    (kind(block) == Some("tool")).then(|| block.get("toolCall").and_then(Value::as_object)).flatten()
}

/// The person's side of a question (the form and the answer) is written by
/// routes, never by the provider: a re-emitted tool takes back what it lacks.
fn with_human_side(blocks: Vec<Value>, snapshot: &[Value]) -> Vec<Value> {
    blocks
        .into_iter()
        .map(|mut block| {
            let Some(call) = tool_call(&block) else { return block };
            let id = call.get("id");
            // The last one wins, as in the `Map` built from the row.
            let Some(was) = snapshot.iter().rev().filter_map(tool_call).find(|w| w.get("id") == id) else { return block };
            let missing: Vec<(&str, Value)> = ["userInputSchema", "userResponse"]
                .into_iter()
                .filter(|key| truthy(was.get(*key)) && !truthy(call.get(*key)))
                .filter_map(|key| Some((key, was.get(key)?.clone())))
                .collect();
            if let Some(call) = block.get_mut("toolCall").and_then(Value::as_object_mut) {
                for (key, value) in missing {
                    call.insert(key.to_string(), value);
                }
            }
            block
        })
        .collect()
}

/// The marks a row opens with (`woken`, `ripreso`): a replay never writes them.
fn opening_marks(blocks: &[Value]) -> &[Value] {
    let end = blocks.iter().position(|b| !matches!(kind(b), Some("woken" | "ripreso"))).unwrap_or(blocks.len());
    &blocks[..end]
}

fn blocks_of(json: Option<&str>) -> Option<Vec<Value>> {
    match json.filter(|j| !j.is_empty()).map(parse_js) {
        Some(Ok(Value::Array(items))) => Some(items),
        _ => None,
    }
}

/// What a re-adopted turn shows while its replay runs.
pub fn replayed_view(snapshot: Option<&RowSnapshot>, blocks: &[Value]) -> Vec<Value> {
    let before = blocks_of(snapshot.and_then(|s| s.blocks_json.as_deref())).unwrap_or_default();
    let mut view = opening_marks(&before).to_vec();
    view.extend_from_slice(blocks);
    with_human_side(view, &before)
}

/// What to write on the row of a re-adopted turn.
pub fn merge_reattached_row(snapshot: &RowSnapshot, produced: &ReattachProduced, phase: MergePhase) -> ReattachMerge {
    let produced_text = js_trim(&produced.content);
    let previous_text = js_trim(&snapshot.content);
    let snapshot_tools = count_tools(snapshot.tool_calls_json.as_deref());

    let keep_old_tools = produced.tracked_tools == 0 && snapshot_tools > 0;
    let snapshot_blocks = blocks_of(snapshot.blocks_json.as_deref());
    let kept = snapshot_blocks.as_ref().filter(|old| {
        !old.is_empty() && (produced.blocks.is_empty() || count_tool_blocks(&produced.blocks) < count_tool_blocks(old))
    });

    let blocks = if let Some(old) = kept {
        // The verdict is never old: it is appended to what is kept.
        let verdicts = produced.blocks.iter().filter(|b| kind(b) == Some("error"));
        Some(old.iter().chain(verdicts).cloned().collect())
    } else if produced.blocks.is_empty() {
        None
    } else {
        let old = snapshot_blocks.as_deref().unwrap_or(&[]);
        let mut next = opening_marks(old).to_vec();
        next.extend_from_slice(&produced.blocks);
        Some(with_human_side(next, old))
    };

    let new_text_wins = !produced_text.is_empty()
        && (phase == MergePhase::Final || utf16_len(produced_text) >= utf16_len(previous_text));

    let thinking = [&produced.thinking, &snapshot.thinking].into_iter().flatten().find(|t| !t.is_empty()).cloned();
    ReattachMerge {
        content: if new_text_wins { produced.content.clone() } else { snapshot.content.clone() },
        thinking,
        tool_calls_json: if keep_old_tools { snapshot.tool_calls_json.clone() } else { None },
        blocks,
        nothing_new: produced.tracked_tools == 0 && (produced_text.is_empty() || produced_text == previous_text),
    }
}
