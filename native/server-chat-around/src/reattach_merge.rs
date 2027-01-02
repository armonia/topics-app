//! A re-adoption cannot subtract (`server/routes/reattachMerge.ts`): what the
//! reattach produced is kept, and what it did not produce is put back.

use std::collections::HashMap;
use std::sync::Arc;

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

/// The person's side of a question (the form and the answer), by the id of its call. It is
/// written by routes, never by the provider: a re-emitted tool takes back what it lacks.
type HumanSide = HashMap<String, Vec<(&'static str, Value)>>;

fn call_id(call: &Map<String, Value>) -> String {
    call.get("id").map(Value::to_string).unwrap_or_default()
}

fn human_side(blocks: &[Value]) -> HumanSide {
    let mut side = HumanSide::new();
    // The last one wins, as in the `Map` built from the row.
    for call in blocks.iter().filter_map(tool_call) {
        let said = ["userInputSchema", "userResponse"].into_iter().filter(|key| truthy(call.get(*key)));
        side.insert(call_id(call), said.filter_map(|key| Some((key, call.get(key)?.clone()))).collect());
    }
    side.retain(|_, said| !said.is_empty());
    side
}

fn give_back_human_side(blocks: &mut [Value], side: &HumanSide) {
    if side.is_empty() {
        return;
    }
    for block in blocks {
        let Some(said) = tool_call(block).and_then(|call| side.get(&call_id(call))) else { continue };
        let Some(call) = block.get_mut("toolCall").and_then(Value::as_object_mut) else { continue };
        for (key, value) in said {
            if !truthy(call.get(*key)) {
                call.insert((*key).to_string(), value.clone());
            }
        }
    }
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

/// The row of a re-adopted turn, read once. The turn asks at every event until it ends, and
/// a long one holds megabytes: reading the columns again each time cost a whole core for
/// minutes after a restart.
#[derive(Debug, Clone, Default)]
pub struct AdoptedRow {
    content: String,
    thinking: Option<String>,
    tool_calls_json: Option<String>,
    tools: usize,
    blocks: Option<Arc<Vec<Value>>>,
    tool_blocks: usize,
    human: HumanSide,
}

impl AdoptedRow {
    pub fn read(row: RowSnapshot) -> Self {
        let blocks = blocks_of(row.blocks_json.as_deref());
        let of = blocks.as_deref().unwrap_or(&[]);
        let (tool_blocks, human) = (count_tool_blocks(of), human_side(of));
        let tools = count_tools(row.tool_calls_json.as_deref());
        Self { content: row.content, thinking: row.thinking, tool_calls_json: row.tool_calls_json, tools, blocks: blocks.map(Arc::new), tool_blocks, human }
    }

    /// What the turn shows while its replay runs.
    pub fn view(&self, produced: &[Value]) -> Vec<Value> {
        let mut view = opening_marks(self.old()).to_vec();
        view.extend_from_slice(produced);
        give_back_human_side(&mut view, &self.human);
        view
    }

    fn old(&self) -> &[Value] {
        self.blocks.as_deref().map_or(&[], Vec::as_slice)
    }

    /// The timeline the row already had, when what was produced so far is less than it.
    pub fn kept(&self, produced: &[Value]) -> Option<Arc<Vec<Value>>> {
        let old = self.blocks.as_ref().filter(|old| !old.is_empty() && (produced.is_empty() || count_tool_blocks(produced) < self.tool_blocks))?;
        // The verdict is never old: it is appended to what is kept.
        let verdicts: Vec<Value> = produced.iter().filter(|b| kind(b) == Some("error")).cloned().collect();
        if verdicts.is_empty() {
            return Some(old.clone());
        }
        Some(Arc::new(old.iter().cloned().chain(verdicts).collect()))
    }

    /// The text and the reasoning of the row: what was produced never shortens them.
    pub fn text(&self, content: &str, thinking: Option<&str>, phase: MergePhase) -> (String, Option<String>) {
        let (produced, previous) = (js_trim(content), js_trim(&self.content));
        let new_text_wins = !produced.is_empty() && (phase == MergePhase::Final || utf16_len(produced) >= utf16_len(previous));
        let thinking = [thinking, self.thinking.as_deref()].into_iter().flatten().find(|t| !t.is_empty()).map(str::to_string);
        (if new_text_wins { content } else { &self.content }.to_string(), thinking)
    }
}

/// What a re-adopted turn shows while its replay runs.
pub fn replayed_view(snapshot: Option<&RowSnapshot>, blocks: &[Value]) -> Vec<Value> {
    AdoptedRow::read(snapshot.cloned().unwrap_or_default()).view(blocks)
}

/// What to write on the row of a re-adopted turn.
pub fn merge_reattached_row(snapshot: &RowSnapshot, produced: &ReattachProduced, phase: MergePhase) -> ReattachMerge {
    let row = AdoptedRow::read(snapshot.clone());
    let keep_old_tools = produced.tracked_tools == 0 && row.tools > 0;
    let blocks = match row.kept(&produced.blocks) {
        Some(kept) => Some(Arc::unwrap_or_clone(kept)),
        None if produced.blocks.is_empty() => None,
        None => Some(row.view(&produced.blocks)),
    };
    let (content, thinking) = row.text(&produced.content, produced.thinking.as_deref(), phase);
    let produced_text = js_trim(&produced.content);
    ReattachMerge {
        content,
        thinking,
        blocks,
        nothing_new: produced.tracked_tools == 0 && (produced_text.is_empty() || produced_text == js_trim(&row.content)),
        tool_calls_json: row.tool_calls_json.filter(|_| keep_old_tools),
    }
}
