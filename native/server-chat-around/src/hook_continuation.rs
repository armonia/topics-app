//! The turn a `turn-end` hook asks for (`server/services/hook-continuation.ts`).
//! Reads `messages`, writes nothing: the row is written by the chat route.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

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
    /// Which hook asked, for the mark on the row.
    pub asked_by: Option<Value>,
}

/// Said before a request that arrives late, so the agent does not read it as about its last turn.
pub const CARRIED_NUDGE_PREFIX: &str = "Asked at the end of an earlier turn of this chat and not sent then (skip what no longer applies):\n";

/// A request that could not be sent at its own turn end.
#[derive(Debug, Clone, PartialEq)]
pub struct OwedNudge {
    pub text: String,
    pub asked_by: Option<Value>,
}

/// What each chat is still owed. In memory: a restart forgets it.
#[derive(Default)]
pub struct OwedNudges(Mutex<HashMap<String, OwedNudge>>);

impl OwedNudges {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, OwedNudge>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn get(&self, session_key: &str) -> Option<OwedNudge> {
        self.lock().get(session_key).cloned()
    }

    fn set(&self, session_key: &str, nudge: OwedNudge) {
        self.lock().insert(session_key.to_string(), nudge);
    }

    fn forget(&self, session_key: &str) {
        self.lock().remove(session_key);
    }

    /// A nudge the machine ceiling dropped comes back: it is older than what is owed by now.
    pub fn owe_dropped(&self, session_key: &str, text: &str, asked_by: Option<Value>) {
        let dropped = OwedNudge { text: text.replace(CARRIED_NUDGE_PREFIX, ""), asked_by };
        let mut owed = self.lock();
        let nudge = match owed.remove(session_key) {
            Some(newer) => joined(Some(dropped), newer, |_| {}),
            None => dropped,
        };
        owed.insert(session_key.to_string(), nudge);
    }
}

/// What the chat is owed once a new request (possibly empty) joins it.
fn joined(earlier: Option<OwedNudge>, now: OwedNudge, log: impl Fn(&str)) -> OwedNudge {
    let Some(earlier) = earlier else { return now };
    if now.text.is_empty() {
        return earlier;
    }
    let hook = |nudge: &OwedNudge| nudge.asked_by.as_ref().and_then(|a| a["hook"].as_str().map(str::to_string));
    if let Some(asker) = hook(&now) {
        if hook(&earlier).as_deref() == Some(asker.as_str()) {
            log(&format!("the earlier request is not needed: {asker} asked again"));
            return now;
        }
    }
    let asked_by = now.asked_by.or(earlier.asked_by);
    if now.text.contains(&earlier.text) {
        log("the earlier request is not needed: the new one says it");
        return OwedNudge { text: now.text, asked_by };
    }
    OwedNudge { text: format!("{}\n\n{}", earlier.text, now.text), asked_by }
}

/// Sends the continuation under the brakes; the answer is Bun's result string.
pub async fn continue_after_turn_end_hook(input: &HookContinuationInput, db: &topics_server_core::Db, codec: std::sync::Arc<dyn RowCodec>, host: &dyn HookResend, owed: &OwedNudges) -> &'static str {
    let key = input.session_key.as_str();
    // Every clean turn end comes here: with no request and nothing owed there is nothing to say.
    if input.text.is_empty() && owed.get(key).is_none() {
        return "nothing";
    }
    let what = if input.text.is_empty() { "an earlier turn-end request is owed" } else { "turn-end hook asked to continue" };
    let tag = format!("[lifecycle-hooks] {key}: {what}");
    let all = || {
        let now = OwedNudge { text: input.text.clone(), asked_by: input.asked_by.clone() };
        joined(owed.get(key), now, |why| host.log(&format!("{tag}: {why}")))
    };
    let refuse = |why: &str, result: &'static str| {
        host.log(&format!("{tag}{why}"));
        result
    };
    let keep = |why: &str, result: &'static str, nudge: OwedNudge| {
        owed.set(key, nudge);
        host.log(&format!("{tag}{why}, kept for the next turn end"));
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
        return keep(", but the goal loop already bought a turn for this turn end: not sent", "goal-owns", all());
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
        return keep(", but the chat moved on since that turn ended: not sent", "stale", all());
    }
    let before = owed.get(key);
    let nudge = all();
    // Late when something of an earlier turn is still in it.
    let text = if before.is_some() && nudge.text != input.text { format!("{CARRIED_NUDGE_PREFIX}{}", nudge.text) } else { nudge.text.clone() };
    // Out before the send: the turn it opens comes back here when it ends.
    owed.forget(key);
    match host.resend(key, &text, input.chain_length + 1, "hook-nudge", nudge.asked_by.clone()).await {
        Ok(()) => "sent",
        Err(error) => keep(&format!(": not sent ({error})"), "failed", nudge),
    }
}
