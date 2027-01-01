//! The tool-input side of `--include-partial-messages`: a tool announced as the
//! model starts writing its input, the input accumulated delta by delta, and
//! delivered once complete, with the question detection that needs it whole.
//!
//! An optional callback of Bun's handler is always emitted: the sink ignores
//! what it does not implement.

use serde_json::{json, Map, Value};

use super::persistent_process::{PendingInput, PersistentProcess, StreamingToolInput};
use super::sidechain::is_sub_agent_tool_name;
use crate::api::{Sink, StreamEvent};
use crate::ports::turn::{InputHost, PartialToolEvent, StreamEvents};

/// Until something of a call is on screen, its input is looked at this often.
const FIRST_LOOK_MS: i64 = 50;

/// Which session owns a process record (the provider's pool lookup).
pub type SessionKeyOf<'a> = dyn Fn(&PersistentProcess) -> Option<String> + 'a;

/// What both functions ask of the outside.
#[derive(Clone, Copy)]
pub struct InputContext<'a> {
    pub events: &'a dyn StreamEvents,
    pub host: &'a dyn InputHost,
    pub session_key_of: &'a SessionKeyOf<'a>,
    /// `Date.now()`.
    pub now: i64,
}

fn emit(handler: Option<&Sink>, method: &'static str, args: Vec<Value>) {
    if let Some(sink) = handler {
        sink.emit(StreamEvent { method, args });
    }
}

/// One `stream_event`. Sub-agent partials are not decoded.
pub fn handle_partial_stream_event(pp: &mut PersistentProcess, event: &Value, handler: Option<&Sink>, ctx: InputContext<'_>) {
    let Some(partial) = ctx.events.decode_partial_stream_event(event) else { return };
    let live = |pp: &PersistentProcess| handler.filter(|_| !pp.replay_silent);
    match partial {
        PartialToolEvent::TextDelta { text, .. } => {
            // The snapshot that follows adds only what was not streamed.
            if handler.is_none() || pp.replay_silent || pp.command_turn.as_deref().is_some_and(|c| !c.is_empty()) {
                return;
            }
            pp.streamed_text.get_or_insert_with(String::new).push_str(&text);
            pp.full_text.push_str(&text);
            emit(handler, "onTextDelta", vec![text.into(), pp.full_text.clone().into()]);
        }
        PartialToolEvent::ThinkingStart { index } => {
            pp.streaming_thinking.insert(index);
            emit(live(pp), "onThinkingStart", Vec::new());
        }
        PartialToolEvent::ToolStart { index, id, name } => {
            let entry = StreamingToolInput { id: id.clone(), name: name.clone(), ..StreamingToolInput::default() };
            pp.streaming_tool_inputs.insert(index, entry);
            if pp.active_tool_calls.contains(&id) || pp.settled_tool_calls.contains(&id) {
                return;
            }
            pp.active_tool_calls.insert(id.clone());
            // Early, so the child events of a sub-agent find their parent.
            if is_sub_agent_tool_name(&name) {
                pp.sidechain.register_parent(&id, &json!({}));
            }
            emit(handler, "onToolStart", vec![id.into(), name.into(), json!({})]);
        }
        PartialToolEvent::InputDelta { index, chunk } => {
            let replay = pp.replay_silent;
            let Some(entry) = pp.streaming_tool_inputs.get_mut(&index) else { return };
            entry.buf.push_str(&chunk);
            // Throttled: keeps the route's stream timer alive and shows the
            // primary field, or the end of a file, while the rest of the input is still coming.
            if handler.is_none() || replay || pp.settled_tool_calls.contains(&entry.id) || pp.args_finalized.contains(&entry.id) {
                return;
            }
            // `partialArgsEvery`: every look sends the whole piece again, 20 KB/s at most.
            let shown: usize = entry.emitted.iter().flat_map(Map::values).filter_map(Value::as_str).map(str::len).sum();
            let pace = ctx.host.partial_args_emit_ms();
            let every = if entry.emitted.is_none() { pace.min(FIRST_LOOK_MS) } else { pace.max((shown / 20) as i64) };
            if entry.last_emit_at.is_some_and(|at| at != 0 && ctx.now - at < every) {
                return;
            }
            entry.last_emit_at = Some(ctx.now);
            emit(handler, "onToolActivity", vec![entry.id.clone().into()]);
            if let Some(args) = ctx.host.extract_partial_tool_args(&entry.name, &entry.buf) {
                if entry.emitted.as_ref() != Some(&args) {
                    entry.emitted = Some(args.clone());
                    emit(handler, "onToolArgsUpdate", vec![entry.id.clone().into(), args.into(), json!({ "partial": true })]);
                }
            }
        }
        PartialToolEvent::BlockStop { index } => {
            if pp.streaming_thinking.remove(&index) {
                emit(live(pp), "onThinkingEnd", Vec::new());
                return;
            }
            let Some(entry) = pp.streaming_tool_inputs.shift_remove(&index) else { return };
            // Unreadable: the cumulative snapshot finalizes it.
            if let Some(args) = ctx.events.parse_tool_input_buffer(&entry.buf) {
                finalize_tool_args(pp, handler, &entry.id, &entry.name, args, ctx);
            }
        }
    }
}

/// Delivers a tool's complete input, once: from the block stop or from the
/// cumulative snapshot, whichever comes first.
pub fn finalize_tool_args(
    pp: &mut PersistentProcess,
    handler: Option<&Sink>,
    tool_id: &str,
    tool_name: &str,
    args: Map<String, Value>,
    ctx: InputContext<'_>,
) {
    if pp.args_finalized.contains(tool_id) || pp.settled_tool_calls.contains(tool_id) {
        return;
    }
    pp.args_finalized.insert(tool_id.to_owned());
    let args = Value::Object(args);
    if is_sub_agent_tool_name(tool_name) {
        pp.sidechain.update_parent_input(tool_id, &args);
    }
    emit(handler, "onToolArgsUpdate", vec![tool_id.into(), args.clone()]);
    detect_user_input_for_tool(pp, handler, tool_id, tool_name, &args, ctx);
}

/// A tool that asks the person a question, registered as pending.
pub fn detect_user_input_for_tool(
    pp: &mut PersistentProcess,
    handler: Option<&Sink>,
    tool_id: &str,
    tool_name: &str,
    input: &Value,
    ctx: InputContext<'_>,
) {
    let Some(schema) = ctx.host.detect_user_input_request(tool_name, input) else { return };
    let session_key = (ctx.session_key_of)(pp).filter(|k| !k.is_empty());
    if let Some(key) = session_key {
        // A spawned child's chat is hidden: nobody could answer there.
        if ctx.host.is_spawned_child_session(&key) {
            return;
        }
        pp.pending_inputs.insert(tool_id.to_owned(), PendingInput { session_key: key, schema: schema.clone(), awaiting_since: ctx.now });
    }
    if !pp.replay_silent {
        emit(handler, "onUserInputRequired", vec![tool_id.into(), tool_name.into(), schema]);
    }
}
