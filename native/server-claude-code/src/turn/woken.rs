//! The turn the CLI opens by itself (a Monitor's event, a finished background
//! task): telling it apart, holding its lines until the server has a row for
//! it, and the banner on top of the answer.

use serde_json::{json, Map, Value};

use super::persistent_process::{HeldEvent, PersistentProcess};
use super::text::{str_of, trim};
use super::wake_source::WakeEvent;
use crate::api::Error;
pub use crate::ports::turn::StreamLineKind;

/// How many events are held while the server opens the row that takes them.
pub const WOKEN_BUFFER_MAX: usize = 200;

/// What [`is_woken_turn_line`] looks at.
#[derive(Debug, Clone, Copy)]
pub struct WokenLine {
    pub has_handler: bool,
    /// The silent scan of a reattach.
    pub replay_mute: bool,
    /// The silent fold of a reattach.
    pub replay_silent: bool,
    pub kind: StreamLineKind,
    /// The line carries `parent_tool_use_id`.
    pub subagent: bool,
    pub wake_held: bool,
}

/// Does this line open a turn nobody asked for?
pub fn is_woken_turn_line(line: WokenLine) -> bool {
    if line.has_handler || line.replay_mute || line.replay_silent {
        return false;
    }
    // A background agent's line opens nothing, but joins a wake already held.
    if line.subagent && !line.wake_held {
        return false;
    }
    matches!(line.kind, StreamLineKind::Content | StreamLineKind::Partial)
}

/// Folds the held events back in order. The buffer is emptied first: `deliver`
/// re-enters the same line handler. An event it refuses is logged and skipped.
pub fn drain_woken(pp: &mut PersistentProcess, mut deliver: impl FnMut(&mut PersistentProcess, &Value) -> Result<(), Error>) {
    let pending = pp.woken_buffer.take();
    pp.buffered_turn_ended = false;
    let Some(pending) = pending.filter(|p| !p.is_empty()) else { return };
    let reader = pp.line_start_offset;
    for held in pending {
        pp.line_start_offset = held.at;
        if let Err(err) = deliver(pp, &held.event) {
            eprintln!("[claude-code] evento del risveglio non consegnato su {}: {err}", pp.session_key);
        }
    }
    pp.line_start_offset = reader;
}

/// Names one held buffer, so a late `abandon` cannot drop a newer one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WakeTicket(u64);

/// Drops what is held and, while that turn still runs, the rest of it.
pub fn abandon_held_turn(pp: &mut PersistentProcess) {
    let ended = pp.buffered_turn_ended;
    pp.woken_buffer = None;
    pp.buffered_turn_ended = false;
    if !ended && pp.stream_handler.is_none() {
        pp.declined_turn = true;
    }
}

/// The `abandon` handed to a wake observer, called later.
pub fn abandon_wake(pp: &mut PersistentProcess, ticket: WakeTicket) {
    if pp.woken_buffer.is_some() && pp.woken_generation == ticket.0 {
        abandon_held_turn(pp);
    }
}

/// What to do with a line outside replay, before the ordinary processing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineFate {
    /// Content of a declined turn.
    Drop,
    /// The `result` of a turn waiting for its adopter.
    Hold,
    Pass,
}

pub fn unattended_line_fate(pp: &mut PersistentProcess, event: &Value, kind: StreamLineKind) -> LineFate {
    let closes = kind == StreamLineKind::Result && str_of(event, "result") != Some("waiting for message");
    if pp.stream_handler.is_some() {
        if closes {
            pp.declined_turn = false;
        }
        return LineFate::Pass;
    }
    if pp.declined_turn {
        if closes {
            pp.declined_turn = false;
            return LineFate::Pass;
        }
        return if matches!(kind, StreamLineKind::Content | StreamLineKind::Partial) { LineFate::Drop } else { LineFate::Pass };
    }
    let at = pp.line_start_offset;
    match pp.woken_buffer.as_mut() {
        Some(buffer) if closes => {
            buffer.push(HeldEvent { event: event.clone(), at });
            pp.buffered_turn_ended = true;
            LineFate::Hold
        }
        _ => LineFate::Pass,
    }
}

/// The server's answer to a wake. `Ok(Some(false))`: declined. Anything else:
/// an adoption is on its way. It may adopt on the spot, hence the `&mut`.
pub type WakeObserver<'a> =
    dyn FnMut(&mut PersistentProcess, Vec<WakeEvent>, WakeTicket) -> Result<Option<bool>, Error> + 'a;

/// The events of a spontaneous turn, from its first. `true`: held (or dropped),
/// the caller must not process the line. `false`: adopted on the spot.
pub fn buffer_woken(
    pp: &mut PersistentProcess,
    event: &Value,
    observer: Option<&mut WakeObserver<'_>>,
    at: Option<u64>,
    source: impl FnOnce(&mut PersistentProcess) -> Result<Vec<WakeEvent>, Error>,
) -> bool {
    if pp.woken_buffer.is_none() {
        open_buffer(pp);
        let ticket = WakeTicket(pp.woken_generation);
        pp.buffered_turn_ended = false;
        // Before the observer: the adoption marks this offset.
        pp.woken_from = at;
        // A source that cannot be read leaves the wake unnamed, never unadopted.
        let events = source(pp).unwrap_or_else(|err| {
            eprintln!("[claude-code] wake source unreadable on {}: {err}", pp.session_key);
            Vec::new()
        });
        let answer = match observer {
            None => Some(false),
            Some(wake) => wake(pp, events, ticket).unwrap_or_else(|err| {
                eprintln!("[claude-code] la sveglia del turno spontaneo su {} ha rigettato: {err}", pp.session_key);
                Some(false)
            }),
        };
        if answer == Some(false) && pp.woken_buffer.is_some() && pp.woken_generation == ticket.0 {
            abandon_held_turn(pp);
            return true;
        }
    }
    if pp.stream_handler.is_some() {
        return false;
    }
    if pp.woken_buffer.is_none() {
        open_buffer(pp);
    }
    let held = HeldEvent { event: event.clone(), at };
    let session_key = &pp.session_key;
    if let Some(buffer) = pp.woken_buffer.as_mut() {
        if buffer.len() < WOKEN_BUFFER_MAX {
            buffer.push(held);
        } else if buffer.len() == WOKEN_BUFFER_MAX {
            eprintln!("[claude-code] turno spontaneo su {session_key}: nessuno l'ha adottato entro {WOKEN_BUFFER_MAX} eventi, smetto di tenerli");
            buffer.push(held); // over the bound, so the warning is not repeated
        }
    }
    true
}

fn open_buffer(pp: &mut PersistentProcess) {
    pp.woken_buffer = Some(Vec::new());
    pp.woken_generation += 1;
}

fn non_empty_text(v: &Value, key: &str) -> Option<String> {
    str_of(v, key).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// `cartelloRisveglio`: the `woken` blocks on top of an answer born of a wake.
/// `source` is the list of wake events, or the label of an older caller.
pub fn woken_banner(is_woken: bool, source: &Value) -> Vec<Value> {
    if !is_woken {
        return Vec::new();
    }
    if let Value::Array(events) = source {
        let blocks: Vec<Value> = events
            .iter()
            .filter_map(|ev| {
                let from = str_of(ev, "source").filter(|s| *s == "monitor" || *s == "task")?;
                let label = str_of(ev, "label").map(trim).filter(|l| !l.is_empty())?;
                let mut block = Map::new();
                block.insert("kind".into(), "woken".into());
                block.insert("label".into(), label.into());
                block.insert("source".into(), from.into());
                if let Some(end) = non_empty_text(ev, "end").filter(|_| from == "monitor") {
                    block.insert("end".into(), end.into());
                }
                if let Some(text) = non_empty_text(ev, "text") {
                    block.insert("text".into(), text.into());
                }
                Some(Value::Object(block))
            })
            .collect();
        return if blocks.is_empty() { vec![json!({ "kind": "woken" })] } else { blocks };
    }
    let label = source.as_str().map(trim).unwrap_or("");
    if label.is_empty() {
        vec![json!({ "kind": "woken" })]
    } else {
        vec![json!({ "kind": "woken", "label": label })]
    }
}

/// The banner of a `run_command` wake: name, how it ended, last line.
pub fn command_wake_banner(process_exit: &Value) -> Vec<Value> {
    if str_of(process_exit, "processId").is_none_or(str::is_empty) {
        return Vec::new();
    }
    let label = str_of(process_exit, "label").map(trim).unwrap_or("");
    let text = str_of(process_exit, "lastLine").map(trim).unwrap_or("");
    let mut block = Map::new();
    block.insert("kind".into(), "woken".into());
    block.insert("source".into(), "command".into());
    if !label.is_empty() {
        block.insert("label".into(), label.into());
    }
    let exit = process_exit.get("exitCode").filter(|c| c.is_number()).cloned();
    block.insert("exitCode".into(), exit.unwrap_or(Value::Null));
    if !text.is_empty() {
        block.insert("text".into(), text.into());
    }
    vec![Value::Object(block)]
}
