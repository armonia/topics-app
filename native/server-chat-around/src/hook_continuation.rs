//! The turn a `turn-end` hook asks for (`server/services/hook-continuation.ts`).
//! Reads `messages`, writes nothing: the row is written by the chat route.

use serde_json::Value;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::Connection;

use crate::ports::{decode_column, HookResend, RowCodec};

/// Consecutive hook continuations a session may chain before the request is ignored.
pub const HOOK_CONTINUATION_LIMIT: usize = 3;
/// Hook continuations a session may run since the person's last row, whatever
/// rounds opened in between: outside events alone would never close the loop.
pub const HOOK_CONTINUATION_TOTAL_LIMIT: usize = 10;
/// Rows read at a time when looking back.
const CHAIN_SCAN_ROWS: usize = 50;

fn parse(codec: &dyn RowCodec, column: &Sql) -> Option<Vec<Value>> {
    let text = decode_column(codec, column).ok()??;
    match serde_json::from_str(&text) {
        Ok(Value::Array(blocks)) => Some(blocks),
        _ => None,
    }
}

fn machine_mark(codec: &dyn RowCodec, blocks: Option<&[Value]>) -> bool {
    let kinds = codec.machine_row_kinds();
    blocks.into_iter().flatten().any(|b| b["kind"].as_str().is_some_and(|k| kinds.iter().any(|x| x == k)))
}

fn has_kind(blocks: Option<&[Value]>, kind: &str) -> bool {
    blocks.into_iter().flatten().any(|b| b["kind"] == kind)
}

/// A machine row that brings something new from outside the chat: a scheduled
/// job, or words relayed from elsewhere.
fn is_outside_event(block: &Value) -> bool {
    block["kind"] == "scheduled-job" || (block["kind"] == "dispatched-envelope" && (block["route"].is_object() || block["byPerson"] == true))
}

/// A row that opens a round: did the person write it, or did it come from elsewhere?
fn is_person_row(codec: &dyn RowCodec, blocks: Option<&[Value]>) -> bool {
    if blocks.into_iter().flatten().any(|b| b["kind"] == "dispatched-envelope" && b["byPerson"] == true) {
        return true;
    }
    !machine_mark(codec, blocks)
        && !blocks.into_iter().flatten().any(|b| {
            b["kind"] == "agent-message" || b["kind"] == "tool-budget-resume" || (b["kind"] == "steered" && (b["byAgent"] == true || b["route"].is_object()))
        })
}

fn rows(db: &Connection, sql: &str, key: &str) -> topics_server_core::rusqlite::Result<Vec<(Sql, Sql)>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([key], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
    rows
}

fn resumed_row(db: &Connection, codec: &dyn RowCodec, user_row: &Sql) -> topics_server_core::rusqlite::Result<bool> {
    let mut statement = db.prepare("SELECT blocks FROM messages WHERE parent_id = ? AND role = 'assistant'")?;
    let answers = statement.query_map([user_row], |r| r.get::<_, Sql>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(answers.iter().any(|a| has_kind(parse(codec, a).as_deref(), "ripreso")))
}

/// The `hook-nudge` rows of the current round: those since the last row the
/// person typed or the last event from outside. Once those since the PERSON's
/// last row reach the total ceiling, the total is the answer. An unreadable
/// database counts as the ceiling: a brake must not fail open.
pub fn hook_chain_length(db: &Connection, codec: &dyn RowCodec, session_key: &str) -> usize {
    let count = || -> topics_server_core::rusqlite::Result<usize> {
        let (mut round, mut total, mut round_open) = (0, 0, true);
        // Page by page, never a fixed window: events between two continuations
        // must not push the older ones out of the total.
        for offset in (0..).step_by(CHAIN_SCAN_ROWS) {
            let sql = format!("SELECT id, blocks FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC, rowid DESC LIMIT {CHAIN_SCAN_ROWS} OFFSET {offset}");
            let page = rows(db, &sql, session_key)?;
            let last_page = page.len() < CHAIN_SCAN_ROWS;
            for (id, column) in page {
                let blocks = parse(codec, &column);
                if has_kind(blocks.as_deref(), "hook-nudge") {
                    round += usize::from(round_open);
                    total += 1;
                    if total >= HOOK_CONTINUATION_TOTAL_LIMIT {
                        return Ok(total);
                    }
                    continue;
                }
                // `wake` is stripped from every resent copy: it is a new event
                // even if its turn was resumed later.
                if blocks.iter().flatten().any(|b| b["wake"] == true) {
                    round_open = false;
                    continue;
                }
                // Outside events whose copies can keep the mark: a resume is told below.
                let outside = blocks.iter().flatten().any(is_outside_event);
                if (machine_mark(codec, blocks.as_deref()) && !outside) || resumed_row(db, codec, &id)? {
                    continue;
                }
                if is_person_row(codec, blocks.as_deref()) {
                    return Ok(round);
                }
                round_open = false;
            }
            if last_page {
                break;
            }
        }
        Ok(round)
    };
    count().unwrap_or(HOOK_CONTINUATION_LIMIT)
}

/// Did the goal loop's outcome send the chat a turn of its own?
pub fn goal_bought_turn(outcome: &str) -> bool {
    outcome == "continued" || outcome == "tool-budget-resumed"
}

/// The id of the session's newest row that is not a machine notice.
pub fn last_row_id_of(db: &Connection, codec: &dyn RowCodec, session_key: &str) -> Option<String> {
    let sql = format!("SELECT id, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT {CHAIN_SCAN_ROWS}");
    let found = rows(db, &sql, session_key).ok()?.into_iter().find(|(_, column)| !machine_mark(codec, parse(codec, column).as_deref()));
    match found?.0 {
        Sql::Text(id) => Some(id),
        _ => None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct HookContinuationInput {
    pub session_key: String,
    pub subagent_chat: bool,
    pub text: String,
    pub chain_length: usize,
    pub turn_last_row_id: Option<String>,
    pub ended_cleanly: bool,
    pub pending_ask: bool,
    pub goal_owns_turn: bool,
}

/// Sends the continuation under the brakes; the answer is Bun's result string.
pub async fn continue_after_turn_end_hook(input: &HookContinuationInput, db: &topics_server_core::Db, codec: std::sync::Arc<dyn RowCodec>, host: &dyn HookResend) -> &'static str {
    let tag = format!("[lifecycle-hooks] {}: turn-end hook asked to continue", input.session_key);
    let refuse = |why: &str, result: &'static str| {
        host.log(&format!("{tag}{why}"));
        result
    };
    if !input.ended_cleanly {
        return refuse(", but the turn did not end on its own: not sent", "not-clean");
    }
    if input.pending_ask {
        return refuse(", but a question waits on the person: not sent", "waiting-human");
    }
    if input.subagent_chat {
        return refuse(", but this is a sub-agent's chat (its parent drives it): not sent", "subagent");
    }
    if input.goal_owns_turn {
        return refuse(", but the goal loop already bought a turn for this turn end: not sent", "goal-owns");
    }
    if input.chain_length >= HOOK_CONTINUATION_TOTAL_LIMIT {
        return refuse(&format!(", but {} ran since the person last wrote: total ceiling of {HOOK_CONTINUATION_TOTAL_LIMIT} reached, ignored", input.chain_length), "capped");
    }
    if input.chain_length >= HOOK_CONTINUATION_LIMIT {
        return refuse(&format!(" again after {} in a row: ceiling of {HOOK_CONTINUATION_LIMIT} reached, ignored", input.chain_length), "capped");
    }
    let session = input.session_key.clone();
    let now = db.read(move |c| Ok(last_row_id_of(c, codec.as_ref(), &session))).await.ok().flatten();
    let same = input.turn_last_row_id.as_deref().is_some_and(|last| !last.is_empty() && now.as_deref() == Some(last));
    if !same {
        return refuse(", but the chat moved on since that turn ended: not sent", "stale");
    }
    match host.resend(&input.session_key, &input.text, input.chain_length + 1, "hook-nudge").await {
        Ok(()) => "sent",
        Err(error) => refuse(&format!(": not sent ({error})"), "failed"),
    }
}
