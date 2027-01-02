//! `server/lib/outbound-gate.ts`: the human yes that has to exist before
//! anything leaves this machine. A yes covers one message: no grants, no free
//! mode, no memory, and everything that is not the confirm word is a no.
//!
//! One request at a time holds a card (or a chat session): the hold is taken
//! before anything is written or opened, and lapses with its lease.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};

use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use topics_server_core::Db;

use crate::ports::OutboundGatePort;
use crate::server::ask_user_bridge::{Answers, AskUserBridge, AskUserBridgeOptions, AskWaitError};
use crate::services::agent_census::board_task_for_session;
use crate::shared::relay_http::{js_trim, parse_json};

/// The word that sends.
pub const CONFIRM_LABEL: &str = "Conferma";
/// The word that stops it.
pub const REFUSE_LABEL: &str = "Annulla";
pub const UNATTENDED_REASON: &str = "nobody opened this turn (an automatic wake), so nobody can confirm: nothing was sent. Put what you want to send in your reply and end the turn; the confirmation will come as a new message";
pub const CARD_HELD_REASON: &str = "this card already has a confirmation waiting for an answer: nothing is sent until that one is closed";
pub const CONFIRM_ENDED_LINE: &str = "Questa conferma non aspetta piu' una risposta: non e' stata consegnata e non e' partito niente."; // allow-italian
pub const CONFIRM_ANSWERED_ELSEWHERE_LINE: &str = "A questa conferma e' stato risposto dal pannello della chat: il blocco qui sopra non aspetta piu' una risposta."; // allow-italian

const ROW_WAIT_MS: f64 = 10_000.0;
const ROW_POLL_MS: u64 = 50;
const HOLD_GRACE_MS: f64 = 30_000.0;

/// Random bytes of the system; `None` when it has none to give.
pub(crate) fn random_bytes<const N: usize>() -> Option<[u8; N]> {
    let mut out = [0u8; N];
    getrandom::getrandom(&mut out).ok()?;
    Some(out)
}

/// `timingSafeEqual` of two strings of any length.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// The columns of a persisted row that draw tools.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct ToolRowColumns {
    pub id: Option<String>,
    pub tool_calls: Option<String>,
    pub blocks: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitingToolRow {
    pub tool_call_id: String,
    pub already_waiting: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row_id: Option<String>,
}

fn calls_from_column(raw: Option<&str>) -> Vec<Value> {
    let Some(Value::Array(items)) = raw.filter(|r| !r.is_empty()).and_then(parse_json) else { return Vec::new() };
    items
        .into_iter()
        .map(|mut item| {
            // `blocks` wraps the call; `tool_calls` is the call.
            let wrapped = item["kind"] == "tool" && truthy(&item["toolCall"]);
            if wrapped {
                item["toolCall"].take()
            } else {
                item
            }
        })
        .filter(|c| c.is_object() || c.is_array())
        .collect()
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The same tool under three names: as written, bare, or behind another server.
fn same_tool(name: &Value, tool_name: &str) -> bool {
    let Some(name) = name.as_str().filter(|n| !n.is_empty()) else { return false };
    let bare = tool_name.rsplit_once("__").map_or(tool_name, |(_, bare)| bare);
    name == tool_name || name == bare || name.ends_with(&format!("__{bare}"))
}

/// `isConfirmReply`.
pub fn is_confirm_reply(text: &Value) -> bool {
    text.as_str().is_some_and(|t| js_trim(t).to_lowercase() == CONFIRM_LABEL.to_lowercase())
}

/// `answersConfirm`.
pub fn answers_confirm(answers: &Value) -> bool {
    match answers {
        Value::Object(map) => map.values().any(is_confirm_reply),
        Value::Array(items) => items.iter().any(is_confirm_reply),
        _ => false,
    }
}

/// `isOutboundConfirmationTool`.
pub fn is_outbound_confirmation_tool(name: &Value) -> bool {
    same_tool(name, "mcp__topics__send_mail") || same_tool(name, "mcp__topics__google_call")
}

/// `findWaitingToolRow`: the last call of the tool that is still running.
pub fn find_waiting_tool_row(row: Option<&ToolRowColumns>, tool_name: &str) -> Option<WaitingToolRow> {
    let row = row?;
    let mut calls = calls_from_column(row.blocks.as_deref());
    if calls.is_empty() {
        calls = calls_from_column(row.tool_calls.as_deref());
    }
    calls.iter().rev().find_map(|call| {
        let id = call["id"].as_str().filter(|i| !i.is_empty())?;
        if !same_tool(&call["name"], tool_name) {
            return None;
        }
        let already_waiting = match call["status"].as_str().unwrap_or("") {
            "waiting_for_input" => true,
            "running" | "pending" | "" => false,
            _ => return None,
        };
        let row_id = row.id.clone().filter(|i| !i.is_empty());
        Some(WaitingToolRow { tool_call_id: id.to_string(), already_waiting, row_id })
    })
}

#[derive(Debug, Clone)]
struct CardHold {
    token: String,
    session_key: String,
    ask_id: Option<String>,
    tool_call_id: Option<String>,
    expires_at: f64,
}

static HOLDS: LazyLock<Mutex<HashMap<String, CardHold>>> = LazyLock::new(Mutex::default);

fn holds() -> MutexGuard<'static, HashMap<String, CardHold>> {
    HOLDS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A version 4 UUID; `None` without randomness, and then the card is refused.
fn random_uuid() -> Option<String> {
    let mut b = random_bytes::<16>()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Some(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

fn acquire_hold(key: &str, token: Option<&str>, session_key: &str, lease_ms: f64, now: f64) -> Option<CardHold> {
    let mut holds = holds();
    if let Some(current) = holds.get_mut(key).filter(|h| h.expires_at > now) {
        if token.is_none_or(|t| t.is_empty() || t != current.token) {
            return None;
        }
        current.expires_at = now + lease_ms;
        return Some(current.clone());
    }
    let hold = CardHold {
        token: random_uuid()?,
        session_key: session_key.to_string(),
        ask_id: None,
        tool_call_id: None,
        expires_at: now + lease_ms,
    };
    holds.insert(key.to_string(), hold.clone());
    Some(hold)
}

/// Writes what this request learned back on the hold it still owns.
fn keep(key: &str, hold: &CardHold) {
    if let Some(current) = holds().get_mut(key).filter(|h| h.token == hold.token) {
        current.ask_id = hold.ask_id.clone();
        current.tool_call_id = hold.tool_call_id.clone();
    }
}

fn release_hold(key: &str, token: &str) {
    let mut holds = holds();
    if holds.get(key).is_some_and(|h| h.token == token) {
        holds.remove(key);
    }
}

/// Releases the hold unless the leg ends `pending`: also when the request is
/// dropped half way.
struct Release<'a> {
    key: &'a str,
    token: &'a str,
    armed: bool,
}

impl Drop for Release<'_> {
    fn drop(&mut self) {
        if self.armed {
            release_hold(self.key, self.token);
        }
    }
}

/// Tests only: the holds are process memory.
#[doc(hidden)]
pub fn reset_outbound_holds() {
    holds().clear();
}

/// `outboundHoldOfSession`: is a confirmation of this session waiting? Lapsed
/// entries are collected here.
pub fn outbound_hold_of_session(session_key: &str, now: f64) -> bool {
    let mut holds = holds();
    holds.retain(|_, h| h.expires_at > now);
    holds.values().any(|h| h.session_key == session_key)
}

/// `confirmKey`.
pub fn confirm_key(digest: &str) -> String {
    format!("outbound:{digest}")
}

/// `confirmQuestion`: the digest is in the text.
pub fn confirm_question(summary: &str, digest: &str) -> String {
    format!("{summary}\n\nConfermi? ({digest})")
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmRequest {
    pub session_key: String,
    pub tool_name: String,
    pub header: String,
    pub summary: String,
    pub digest: String,
    pub leg_ms: f64,
    #[serde(default)]
    pub hold: Option<String>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ConfirmOutcome {
    Granted,
    Pending {
        hold: String,
        #[serde(rename = "askId", skip_serializing_if = "Option::is_none")]
        ask_id: Option<String>,
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
    },
    Refused {
        reason: String,
    },
}

enum Held {
    Granted,
    Pending,
    Refused(String),
}

fn refused(reason: impl Into<String>) -> Result<ConfirmOutcome, String> {
    Ok(ConfirmOutcome::Refused { reason: reason.into() })
}

fn schema_for(request: &ConfirmRequest) -> Value {
    json!({
        "kind": "questions",
        "questions": [{
            "question": confirm_question(&request.summary, &request.digest),
            "header": request.header,
            // The panel words its free-text box for a send: what is typed there stops it.
            "confirmation": true,
            "options": [
                { "label": CONFIRM_LABEL, "description": "L'azione parte adesso, una volta sola." }, // allow-italian
                { "label": REFUSE_LABEL, "description": "Non parte niente." }, // allow-italian
            ],
        }],
    })
}

/// `confirmOutbound`: one leg. `pending` asks the caller back with `hold`.
/// `Err` is what Bun would have thrown; nothing was granted. `asks` is the
/// server's rendez-vous (its owner runs the timers), `db` its database.
pub async fn confirm_outbound(
    port: &impl OutboundGatePort,
    asks: &AskUserBridge,
    db: &Db,
    request: &ConfirmRequest,
) -> Result<ConfirmOutcome, String> {
    if port.unattended(&request.session_key) {
        return refused(UNATTENDED_REASON);
    }
    // A board that cannot answer leaves the session, a narrower surface.
    let session = request.session_key.clone();
    let hold_key = match db.read(move |db| board_task_for_session(db, &session)).await {
        Ok(Some(task)) => format!("card:{}", task.task_id),
        _ => format!("session:{}", request.session_key),
    };
    let lease = request.leg_ms + HOLD_GRACE_MS;
    let Some(mut hold) = acquire_hold(&hold_key, request.hold.as_deref(), &request.session_key, lease, port.now()) else {
        return refused(CARD_HELD_REASON);
    };
    let token = hold.token.clone();
    let mut release = Release { key: &hold_key, token: &token, armed: true };
    let outcome = confirm_held(port, asks, request, &hold_key, &mut hold).await?;
    Ok(match outcome {
        Held::Pending => {
            release.armed = false;
            ConfirmOutcome::Pending {
                hold: hold.token.clone(),
                ask_id: hold.ask_id.clone().filter(|i| !i.is_empty()),
                tool_call_id: hold.tool_call_id.clone().filter(|i| !i.is_empty()),
            }
        }
        Held::Granted => ConfirmOutcome::Granted,
        Held::Refused(reason) => ConfirmOutcome::Refused { reason },
    })
}

async fn wait_for_tool_row(port: &impl OutboundGatePort, request: &ConfirmRequest) -> Result<Option<WaitingToolRow>, String> {
    let deadline = port.clock() + ROW_WAIT_MS.min(request.leg_ms);
    loop {
        let row = port.last_tool_row(&request.session_key, &request.tool_name)?;
        let target = find_waiting_tool_row(row.as_ref(), &request.tool_name);
        if target.is_some() || port.clock() >= deadline {
            return Ok(target);
        }
        port.sleep(ROW_POLL_MS).await;
    }
}

fn end_my_question(port: &impl OutboundGatePort, hold_key: &str, hold: &mut CardHold, line: &str) {
    if let Some(ask_id) = hold.ask_id.take().filter(|i| !i.is_empty()) {
        port.close_routed_ask(&ask_id, line);
        keep(hold_key, hold);
    }
}

/// One leg of the rendez-vous, as a future.
async fn wait_for_answer(asks: &AskUserBridge, session_key: &str, timeout_ms: f64, tool_call_id: Option<&str>) -> Result<Answers, AskWaitError> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let options = AskUserBridgeOptions {
        timeout_ms: Some(timeout_ms as i64),
        tool_call_id: tool_call_id.map(str::to_string),
        ..AskUserBridgeOptions::default()
    };
    asks.wait_for_answer(session_key, options, move |answered| {
        let _ = send.send(answered);
    });
    receive.await.unwrap_or_else(|_| Err(AskWaitError { code: "cancelled", message: "ask_user_question: cancelled".to_string() }))
}

async fn confirm_held(
    port: &impl OutboundGatePort,
    asks: &AskUserBridge,
    request: &ConfirmRequest,
    hold_key: &str,
    hold: &mut CardHold,
) -> Result<Held, String> {
    let key = confirm_key(&request.digest);
    let question = confirm_question(&request.summary, &request.digest);

    // The card is asked first, before this request opens a rendez-vous.
    let mut asked = false;
    let mine = hold.ask_id.clone().filter(|i| !i.is_empty());
    let mut busy = false;
    let routed_question = json!({ "key": key, "header": request.header, "question": question, "options": [CONFIRM_LABEL, REFUSE_LABEL] });
    // A thread that refuses a comment leaves the panel as the other road.
    if let Ok(Some(routed)) = port.route_ask_to_task_thread(&request.session_key, &routed_question) {
        busy = routed.busy;
        if routed.shown {
            let id = routed.ask_id.filter(|i| !i.is_empty());
            if routed.created && id.is_some() {
                hold.ask_id = id;
                keep(hold_key, hold);
                asked = true;
            } else if id.is_some() && id == mine {
                asked = true;
            } else {
                // An id this request did not create is not its own.
                busy = true;
            }
        }
    }
    if busy && !asked {
        return Ok(Held::Refused(CARD_HELD_REASON.into()));
    }

    let leg_started = port.clock();
    let target = if asked {
        let row = port.last_tool_row(&request.session_key, &request.tool_name)?;
        find_waiting_tool_row(row.as_ref(), &request.tool_name)
    } else {
        wait_for_tool_row(port, request).await?
    };
    if !asked && target.is_none() {
        if request.hold.as_deref().is_some_and(|h| !h.is_empty()) {
            asks.cancel_ask(&request.session_key, Some("nowhere to ask"));
        }
        return Ok(Held::Refused("there is no card thread and no visible tool row to ask on: nobody could confirm".into()));
    }

    asks.begin_ask(&request.session_key, None, None);
    if let Some(target) = &target {
        hold.tool_call_id = Some(target.tool_call_id.clone());
        keep(hold_key, hold);
        if !target.already_waiting {
            port.paint(&request.session_key, &target.tool_call_id, &schema_for(request), target.row_id.as_deref())?;
        }
    }

    let timeout = (request.leg_ms - (port.clock() - leg_started)).max(1.0);
    let tool_call_id = target.as_ref().map(|t| t.tool_call_id.as_str());
    match wait_for_answer(asks, &request.session_key, timeout, tool_call_id).await {
        Ok(answers) => {
            end_my_question(port, hold_key, hold, CONFIRM_ANSWERED_ELSEWHERE_LINE);
            // The board answers under the key, the chat panel under the text.
            let raw = answers.get(&key).filter(|v| !v.is_null()).or_else(|| answers.get(&question));
            let Some(raw) = raw.and_then(Value::as_str) else {
                return Ok(Held::Refused("the answer that came back was not about this message".into()));
            };
            if js_trim(raw).to_lowercase() != CONFIRM_LABEL.to_lowercase() {
                return Ok(Held::Refused(format!("the person answered \"{}\"", js_trim(raw))));
            }
            Ok(Held::Granted)
        }
        Err(failure) if failure.code == "timeout" => Ok(Held::Pending),
        Err(failure) => {
            end_my_question(port, hold_key, hold, CONFIRM_ENDED_LINE);
            Ok(Held::Refused(failure.message))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers OUTBOUND-06
    #[test]
    fn the_panel_is_told_the_question_confirms_a_send() {
        let request = ConfirmRequest {
            session_key: "s".into(),
            tool_name: "mcp__topics__google_call".into(),
            header: "Google".into(),
            summary: "Create an event.".into(),
            digest: "abcd1234".into(),
            leg_ms: 1.0,
            hold: None,
        };
        assert_eq!(schema_for(&request)["questions"][0]["confirmation"], true);
    }
}
