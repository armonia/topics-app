//! `server/lib/ripresa-boot.ts`: the server resumes the turns it cut itself.
//! Who deserves it is [`resume_verdict`]; the pass is
//! [`resume_interrupted_turns`]. Writes `messages` (the trace of a resend and
//! the notices) and, through the host, `resend_counts`; `task_comments` gets a
//! line when the cap is hit.

use std::collections::HashMap;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_shared::server::cancelled_notice::is_rate_limit_notice;
use topics_server_shared::server::wake_adoption::chat_takes_turns;
use topics_server_core::rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension, Result};

use super::boot_partial_sweep::{insert_restart_notification, restart_notification_frame, thread_changed_frame};
use super::resume_gate::ResumeGate;
use super::resume_notices::{cap_last_cut, cap_notice, unanswered_notice};
use super::{js_round, js_trim, now_iso, parse_time, text_of, uuid};
use crate::api::ResumeVerdict;
use crate::ports::{BackgroundCommand, Blobs, Notices, RecordedEnd, ResendChain, ResumeHost, RouteHead, TopicRef};

pub const RESUME_WINDOW_MS: f64 = (24 * 60 * 60 * 1000) as f64;
pub const MAX_RESUME_ATTEMPTS: i64 = 4;
pub const MAX_FREE_PROBES: i64 = 8;
pub const USER_TAIL_GRACE_MS: f64 = (2 * 60_000) as f64;
pub const MAX_RESTART_CONTINUATIONS: i64 = 10;
pub const RESPONSE_CEILING: Duration = Duration::from_secs(60);
pub const STREAM_CEILING: Duration = Duration::from_secs(15 * 60);
pub const RECENT_MESSAGES_WINDOW_MS: i64 = 25 * 60 * 60 * 1000;
const CONTINUATION_OPENING: &str = "[Topics] The server restarted in the middle of your previous turn.";
const ERROR_CONTINUATION_OPENING: &str = "[Topics] Your previous turn was cut by an error before it finished.";

fn blocks_of(value: Option<String>) -> std::result::Result<Option<Vec<Value>>, ()> {
    match value {
        None => Ok(None),
        Some(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Array(blocks)) => Ok(Some(blocks)),
            Ok(_) => Ok(None),
            Err(_) => Err(()),
        },
    }
}

/// The ambient pieces every rule reads.
pub struct Sweep<'a> {
    pub db: &'a Connection,
    pub host: &'a dyn ResumeHost,
    pub blobs: &'a dyn Blobs,
    pub notices: &'a dyn Notices,
}

fn is_interruption_verdict(notices: &dyn Notices, b: &Value) -> bool {
    b["kind"] == "error" && (notices.is_interruption_text(b["text"].as_str().unwrap_or("")) || notices.is_resumable_cause(b.get("cause")))
}

fn last_interruption_index(notices: &dyn Notices, blocks: &[Value]) -> Option<usize> {
    blocks.iter().rposition(|b| is_interruption_verdict(notices, b))
}

fn last_cut_is_outage(notices: &dyn Notices, blocks: &[Value]) -> bool {
    last_interruption_index(notices, blocks).is_some_and(|cut| notices.is_outage(blocks[cut].get("cause")))
}

/// Prose with words in it, or a tool call.
fn is_produced_content(b: &Value) -> bool {
    b["kind"] == "tool" || (b["kind"] == "text" && b["text"].as_str().is_some_and(|t| !js_trim(t).is_empty()))
}

/// The row's last cut is an outage's and nothing was produced after it.
pub fn outage_cut_unanswered(notices: &dyn Notices, blocks: Option<&[Value]>) -> bool {
    let Some(blocks) = blocks else { return false };
    last_cut_is_outage(notices, blocks)
        && last_interruption_index(notices, blocks).is_some_and(|cut| !blocks[cut + 1..].iter().any(is_produced_content))
}

/// What the rule judges about a chat's last row.
#[derive(Debug, Clone, Default)]
pub struct RowToJudge {
    pub session_key: String,
    pub role: String,
    pub blocks: Option<Vec<Value>>,
    /// NaN when unreadable.
    pub timestamp_ms: f64,
    pub attempts: i64,
    pub streaming: bool,
    pub provider_busy: bool,
    pub last_turn_end: Option<RecordedEnd>,
    pub bound_to_card: bool,
    pub card_landed: bool,
    pub card_in_progress: bool,
    pub answers_message: bool,
    pub compacted: bool,
    pub open_question: bool,
}

/// The person pressed Stop on this message's turn, or on a later one.
fn stopped_by_person(r: &RowToJudge) -> bool {
    r.last_turn_end.as_ref().is_some_and(|e| e.info["end"] == "cancelled" && e.info["cause"] == "user" && e.at_ms >= r.timestamp_ms)
}

fn ended_normally_after(r: &RowToJudge) -> bool {
    r.compacted || r.last_turn_end.as_ref().is_some_and(|e| e.info["end"] == "end_turn" && e.at_ms >= r.timestamp_ms)
}

/// Must this chat be resumed now? Pure.
pub fn resume_verdict(notices: &dyn Notices, r: &RowToJudge, now: f64) -> ResumeVerdict {
    use ResumeVerdict::{Capped, No, Resend, Unanswered};
    if r.open_question {
        return No;
    }
    let age = now - r.timestamp_ms;
    if r.role == "user" {
        if r.streaming || r.provider_busy || r.bound_to_card || stopped_by_person(r) || ended_normally_after(r) {
            return No;
        }
        if age < USER_TAIL_GRACE_MS || age > RESUME_WINDOW_MS {
            return No;
        }
        return if r.attempts >= MAX_RESUME_ATTEMPTS { Capped } else { Unanswered };
    }
    if r.role != "assistant" || r.streaming || r.provider_busy || r.card_landed {
        return No;
    }
    let Some(blocks) = r.blocks.as_deref().filter(|b| !b.is_empty()) else { return No };
    if age > RESUME_WINDOW_MS {
        return No;
    }
    let Some(cut) = last_interruption_index(notices, blocks) else { return No };
    let cause = blocks[cut].get("cause");
    if notices.outage_cut_not_resent(cause, blocks, &|| r.answers_message) {
        return No;
    }
    if r.card_in_progress && notices.is_outside_cause(cause) {
        return No;
    }
    if blocks[cut + 1..].iter().any(is_produced_content) {
        return No;
    }
    if r.attempts >= MAX_RESUME_ATTEMPTS { Capped } else { Resend }
}

/// The resend number on the chat route's body; `true` still means one.
pub fn resume_attempt_of(body: &Value) -> f64 {
    match &body["ripresa"] {
        Value::Number(n) => n.as_f64().filter(|n| *n > 0.0).unwrap_or(0.0),
        Value::Bool(true) => 1.0,
        _ => 0.0,
    }
}

/// At least one tool of the cut turn reached an outcome.
pub fn cut_turn_progressed(orphan_texts: &[String], rows: &[Option<Vec<Value>>]) -> bool {
    rows.iter().flatten().any(|blocks| {
        blocks.iter().filter(|b| b["kind"] == "tool").any(|b| {
            let call = &b["toolCall"];
            call["status"] == "success"
                // A call the boot closed as orphan was cut, not done.
                || (call["status"] == "error" && !call["error"].as_str().is_some_and(|e| orphan_texts.iter().any(|o| o == e)))
        })
    })
}

/// What is sent instead of the question when the cut turn had done work.
pub fn restart_continuation_note(commands: &[BackgroundCommand], cut_by_error: bool) -> String {
    let running = if commands.is_empty() {
        "No background command of this chat is still running.".to_string()
    } else {
        let list: Vec<String> = commands.iter().map(|c| format!("{} ({})", c.description, c.process_id)).collect();
        format!("Background commands still running: {}.", list.join("; "))
    };
    [
        format!("{} Your history is intact:", if cut_by_error { ERROR_CONTINUATION_OPENING } else { CONTINUATION_OPENING }),
        format!("the tool calls you made before {} are above with their results; a call with no recorded result was cut and must be checked or run again.", if cut_by_error { "the cut" } else { "the restart" }),
        running,
        if cut_by_error { "Commands that ended meanwhile report as usual." } else { "Commands that ended while the server was down report as usual." }.to_string(),
        "Continue the task from where you stopped, without redoing work already done.".to_string(),
    ]
    .join(" ")
}

/// Whether a board card owns the topic, landed, or is in progress.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CardHold {
    pub bound: bool,
    pub landed: bool,
    pub in_progress: bool,
}

pub fn card_hold(db: &Connection, topic_id: &str) -> CardHold {
    let cards = (|| -> Result<Vec<(Option<String>, bool)>> {
        db.prepare(
            "SELECT status, archived FROM tasks WHERE assigned_topic_id = ?
          AND (status IN ('todo','in_progress','review','done') OR archived = 1)",
        )?
        .query_map([topic_id], |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0)))?
        .collect()
    })();
    let Ok(cards) = cards else { return CardHold::default() };
    let on_board = cards.iter().any(|(status, archived)| !archived && status.as_deref() != Some("done"));
    CardHold {
        bound: !cards.is_empty(),
        landed: !cards.is_empty() && !on_board,
        in_progress: cards.iter().any(|(status, archived)| !archived && status.as_deref() == Some("in_progress")),
    }
}

/// The newest durable trace of a person's Stop at or after `since`.
pub fn durable_stop_since(db: &Connection, notices: &dyn Notices, session_key: &str, since: &str) -> Option<RecordedEnd> {
    let (abort, pressed) = notices.stop_log_titles();
    let at: Option<String> = db
        .query_row(
            "SELECT timestamp FROM activity_log
        WHERE session_key = ? AND category = 'stream' AND title IN (?, ?) AND timestamp >= ?
        ORDER BY timestamp DESC LIMIT 1",
            params![session_key, abort, pressed, since],
            |r| r.get(0),
        )
        .optional()
        .ok()?;
    let at_ms = parse_time(&at?);
    at_ms.is_finite().then(|| RecordedEnd { info: json!({ "end": "cancelled", "cause": "user", "detail": "activity_log" }), at_ms })
}

fn latest_end(a: Option<RecordedEnd>, b: Option<RecordedEnd>) -> Option<RecordedEnd> {
    match (a, b) {
        (Some(a), Some(b)) => Some(if b.at_ms > a.at_ms { b } else { a }),
        (a, b) => a.or(b),
    }
}

/// A chat's last row.
#[derive(Debug, Clone)]
pub struct LastRow {
    pub session_key: String,
    pub id: String,
    pub role: String,
    pub blocks: SqlValue,
    pub timestamp: String,
}

fn last_row_of(r: &topics_server_core::rusqlite::Row) -> Result<LastRow> {
    Ok(LastRow {
        session_key: r.get(0)?,
        id: r.get(1)?,
        role: r.get(2)?,
        blocks: r.get(3)?,
        timestamp: text_of(&r.get::<_, SqlValue>(4)?).unwrap_or_default(),
    })
}

struct Assessed {
    row_read: LastRow,
    last_user_id: String,
    blocks: Option<Vec<Value>>,
    topic: TopicRef,
    last_user_content: SqlValue,
    chain: ResendChain,
    continuation: bool,
    continuation_by_error: bool,
    row: RowToJudge,
    verdict: ResumeVerdict,
}

struct Candidate {
    session_key: String,
    message: String,
    row_id: String,
    blocks: Vec<Value>,
    chain: ResendChain,
    /// The person's row, when the resend sends the same words: it is reused.
    resume_row: Option<String>,
    /// The notice this pass just wrote: topic and text.
    fresh: Option<(String, String)>,
}

/// Said once per episode, across passes.
#[derive(Default)]
struct Said {
    stops: HashMap<String, f64>,
    held: HashMap<String, String>,
    busy: HashMap<String, String>,
}

/// The state the sweep keeps across passes.
#[derive(Default)]
pub struct ResumeSweeper {
    pub gate: ResumeGate,
    said: Mutex<Said>,
}

#[derive(Debug, Clone, Copy)]
pub struct Ceilings {
    pub response: Duration,
    pub stream: Duration,
}

impl Default for Ceilings {
    fn default() -> Self {
        Self { response: RESPONSE_CEILING, stream: STREAM_CEILING }
    }
}

impl<'a> Sweep<'a> {
    fn decode(&self, value: &SqlValue) -> Option<String> {
        self.blobs.decode_col(value)
    }

    /// The row before a run of background notices.
    pub fn previous_conversation_row(&self, row: &LastRow) -> Result<Option<LastRow>> {
        let below: Option<i64> = self.db.query_row("SELECT rowid FROM messages WHERE id = ?", [&row.id], |r| r.get(0)).optional()?;
        let Some(below) = below else { return Ok(None) };
        Ok(self.host.last_conversation_row(self.db, &row.session_key, Some(below))?.map(|r| LastRow {
            session_key: row.session_key.clone(),
            id: r.id,
            role: r.role,
            blocks: r.blocks,
            timestamp: r.timestamp,
        }))
    }

    /// The row carries the machine's mark: its words are not a person's.
    fn machine_row(&self, row_id: &str) -> Result<bool> {
        let sql = format!("SELECT {} FROM messages WHERE id = ?", self.host.machine_row_sql());
        let machine: Option<Option<i64>> = self.db.query_row(&sql, [row_id], |r| r.get(0)).optional()?;
        Ok(machine.flatten().unwrap_or(0) != 0)
    }

    /// The row answers the person's message: it stands under it, or under the
    /// cut answers the sweep already sent that message again for.
    pub fn answers_persons_message(&self, session_key: &str, row_id: &str) -> Result<bool> {
        let machine = self.host.machine_row_sql().replace("blocks", "p.blocks");
        let sql = format!("SELECT p.id AS id, p.role AS role, {machine} AS machine, p.blocks AS blocks FROM messages m JOIN messages p ON p.id = m.parent_id WHERE m.id = ? AND m.session_key = ?");
        let mut below = row_id.to_string();
        // A resend spends an attempt or a probe: no honest chain is longer.
        for _ in 0..=MAX_RESUME_ATTEMPTS + MAX_FREE_PROBES + MAX_RESTART_CONTINUATIONS {
            let parent: Option<(String, String, Option<i64>, SqlValue)> = self.db.query_row(&sql, [below.as_str(), session_key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
            let Some((id, role, machine, blocks)) = parent else { break };
            if role == "user" {
                return Ok(machine.unwrap_or(0) == 0 && !self.compaction_carried_out(session_key, &id)?);
            }
            // A cut answer the sweep already sent the same message again for, or a notice under one.
            let resent = blocks_of(self.decode(&blocks))
                .unwrap_or(None)
                .is_some_and(|b| b.iter().any(|b| b["kind"] == "ripreso") || (!b.is_empty() && b.iter().all(|b| b["kind"] == "background-notice")));
            if !resent {
                break;
            }
            below = id;
        }
        Ok(false)
    }

    /// The person's message is a /compact the CLI carried out.
    pub fn compaction_carried_out(&self, session_key: &str, message_id: &str) -> Result<bool> {
        self.db
            .query_row(
                "SELECT 1 FROM compaction_markers WHERE session_key = ? AND after_message_id = ? AND trigger = 'manual' LIMIT 1",
                [session_key, message_id],
                |_| Ok(()),
            )
            .optional()
            .map(|found| found.is_some())
    }

    pub fn is_chats_last_word(&self, session_key: &str, row_id: &str) -> Result<bool> {
        Ok(self.host.last_conversation_row(self.db, session_key, None)?.is_some_and(|r| r.id == row_id))
    }

    pub fn direct_answer_now(&self, session_key: &str, row_id: &str) -> Result<bool> {
        Ok(self.answers_persons_message(session_key, row_id)? && self.is_chats_last_word(session_key, row_id)?)
    }

    fn dispatcher_resumes_topic(&self, topic_id: &str) -> bool {
        if !card_hold(self.db, topic_id).in_progress {
            return false;
        }
        self.db
            .query_row("SELECT 1 FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE t.assigned_topic_id = ? LIMIT 1", [topic_id], |_| Ok(()))
            .optional()
            .map_or(true, |fan_out| fan_out.is_none())
    }

    /// An outage's cut on this row is picked up without the person.
    pub fn outage_cut_picked_up(&self, session_key: &str, row_id: &str, topic_id: Option<&str>) -> Result<bool> {
        if topic_id.filter(|t| !t.is_empty()).is_some_and(|t| self.dispatcher_resumes_topic(t)) {
            return Ok(true);
        }
        self.direct_answer_now(session_key, row_id)
    }

    /// The chat owes the person's message the resend its notice promised.
    pub fn outage_resend_owed(&self, session_key: &str, topic_id: &str, archived: bool, now: f64) -> Result<bool> {
        // The sweep's own reading of an archived chat: one still written in takes
        // its turns, and is owed its resend like an open one.
        if !chat_takes_turns(self.db, Some(topic_id), archived, session_key) {
            return Ok(false);
        }
        let Some(r) = self.host.last_conversation_row(self.db, session_key, None)? else { return Ok(false) };
        let blocks = blocks_of(self.decode(&r.blocks)).unwrap_or(None);
        if r.role != "assistant" || !outage_cut_unanswered(self.notices, blocks.as_deref()) {
            return Ok(false);
        }
        let card = card_hold(self.db, topic_id);
        let row = RowToJudge {
            session_key: session_key.to_string(),
            timestamp_ms: parse_time(&r.timestamp),
            bound_to_card: card.bound,
            card_landed: card.landed,
            card_in_progress: card.in_progress,
            answers_message: self.answers_persons_message(session_key, &r.id)?,
            role: r.role,
            blocks,
            ..RowToJudge::default()
        };
        Ok(resume_verdict(self.notices, &row, now) == ResumeVerdict::Resend)
    }

    fn uncounted_chain(&self, session_key: &str, row_id: &str, blocks: Option<&[Value]>, message_id: &str) -> Result<ResendChain> {
        let chain = |attempts, free_probes| ResendChain { message_id: message_id.to_string(), attempts, free_probes };
        if self.host.chat_has_counts(self.db, session_key)? {
            return Ok(chain(self.host.attempts_on_row(blocks.unwrap_or_default()), 0));
        }
        let attempts = self.host.attempts_in_chain(self.db, session_key, row_id)?;
        Ok(chain(attempts, if attempts > 0 { MAX_FREE_PROBES } else { 0 }))
    }

    /// A resend that met the API still down spends no attempt.
    fn probed_api_still_down(&self, blocks: Option<&[Value]>, row_start_ms: f64) -> bool {
        let Some(blocks) = blocks else { return false };
        let Some(cut) = last_interruption_index(self.notices, blocks) else { return false };
        if blocks[cut]["cause"] != "api-unavailable" {
            return false;
        }
        let marked = |part: &[Value]| part.iter().any(|b| b["kind"] == "ripreso");
        marked(&blocks[..cut]) && !marked(&blocks[cut + 1..]) && self.host.last_api_answer_ms() < row_start_ms
    }

    fn next_resend(&self, mut chain: ResendChain, blocks: Option<&[Value]>, row_start_ms: f64) -> ResendChain {
        if chain.free_probes < MAX_FREE_PROBES && self.probed_api_still_down(blocks, row_start_ms) {
            chain.free_probes += 1;
        } else {
            chain.attempts += 1;
        }
        chain
    }

    /// The count a copy of a command's wake goes out with; `None` once spent.
    pub fn outage_resend_attempt(&self, session_key: &str, row_id: &str, wake_id: &str, blocks: Option<&[Value]>, timestamp_ms: f64) -> Result<Option<ResendChain>> {
        let chain = match self.host.resend_chain_of(self.db, session_key, wake_id)? {
            Some(chain) => chain,
            None => self.uncounted_chain(session_key, row_id, blocks, wake_id)?,
        };
        if chain.attempts >= MAX_RESUME_ATTEMPTS {
            return Ok(None);
        }
        let next = self.next_resend(chain, blocks, timestamp_ms);
        self.host.record_resend(self.db, session_key, &next)?;
        Ok(Some(next))
    }

    fn continuations_in_a_row(&self, session_key: &str) -> Result<i64> {
        let sql = format!("SELECT content FROM messages WHERE session_key = ? AND role = 'user' AND {} ORDER BY rowid DESC LIMIT ?", self.host.not_steered_row());
        let rows: Vec<SqlValue> = self
            .db
            .prepare(&sql)?
            .query_map(params![session_key, MAX_RESTART_CONTINUATIONS + 1], |r| r.get(0))?
            .collect::<Result<_>>()?;
        Ok(rows
            .iter()
            .map(|c| self.decode(c).unwrap_or_default())
            .take_while(|t| t.starts_with(CONTINUATION_OPENING) || t.starts_with(ERROR_CONTINUATION_OPENING))
            .count() as i64)
    }

    fn turn_rows_after(&self, session_key: &str, last_user_id: &str) -> Result<Vec<Option<Vec<Value>>>> {
        let rows: Vec<SqlValue> = self
            .db
            .prepare(
                "SELECT blocks FROM messages
      WHERE session_key = ?1 AND role = 'assistant'
        AND rowid > (SELECT rowid FROM messages WHERE id = ?2 AND session_key = ?1)",
            )?
            .query_map([session_key, last_user_id], |r| r.get(0))?
            .collect::<Result<_>>()?;
        Ok(rows.iter().map(|b| blocks_of(self.decode(b)).unwrap_or(None)).collect())
    }

    fn last_interruption(&self, blocks: Option<&[Value]>) -> Option<(Option<Value>, Option<String>)> {
        let blocks = blocks?;
        let b = &blocks[last_interruption_index(self.notices, blocks)?];
        Some((b.get("cause").cloned(), b["text"].as_str().map(str::to_string)))
    }

    fn session_has_open_question(&self, session_key: &str) -> bool {
        let rows = (|| -> Result<Vec<(SqlValue, SqlValue)>> {
            self.db
                .prepare("SELECT tool_calls, blocks FROM messages WHERE session_key = ? ORDER BY rowid DESC LIMIT 6")?
                .query_map([session_key], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect()
        })();
        rows.is_ok_and(|rows| rows.iter().any(|(calls, blocks)| self.host.has_waiting_ask(self.decode(calls).as_deref(), self.decode(blocks).as_deref())))
    }

    /// The sweep's reading of one chat's last row. `None`: out of the resume for good.
    fn assess_last_row(&self, found: &LastRow, now: f64) -> Result<Option<Assessed>> {
        let Ok(mut blocks) = blocks_of(self.decode(&found.blocks)) else { return Ok(None) };
        let notice_only = blocks.as_ref().is_some_and(|b| !b.is_empty() && b.iter().all(|b| b["kind"] == "background-notice"));
        let r = if notice_only {
            match self.previous_conversation_row(found)? {
                Some(previous) => {
                    let Ok(previous_blocks) = blocks_of(self.decode(&previous.blocks)) else { return Ok(None) };
                    blocks = previous_blocks;
                    previous
                }
                None => return Ok(None),
            }
        } else {
            found.clone()
        };
        let session = r.session_key.as_str();
        let takes = |t: &TopicRef| chat_takes_turns(self.db, t.id.as_deref(), t.archived, session);
        let Some(topic) = self.host.topic_by_session_key(session).filter(takes) else { return Ok(None) };
        let sql = format!("SELECT id, content FROM messages WHERE session_key = ? AND role = 'user' AND {} ORDER BY rowid DESC LIMIT 1", self.host.not_steered_row());
        let last_user: Option<(String, SqlValue)> = self.db.query_row(&sql, [session], |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
        let Some((last_user_id, last_user_content)) = last_user else { return Ok(None) };
        if self.host.subagent_cut_not_owed(self.db, session) {
            return Ok(None);
        }
        let mut chain = match self.host.resend_chain_of(self.db, session, &last_user_id)? {
            Some(chain) => chain,
            None => self.uncounted_chain(session, &r.id, blocks.as_deref(), &last_user_id)?,
        };
        // A restart that cut a turn at work spends no attempt.
        let cut = if r.role == "assistant" { self.last_interruption(blocks.as_deref()) } else { None };
        let by_restart = cut.as_ref().is_some_and(|(cause, text)| {
            self.notices.is_restart_notice(text.as_deref()) || cause.as_ref().is_some_and(|c| c == "server-shutdown")
        });
        let by_error = cut.is_some() && !by_restart;
        let continuation = (by_restart || by_error)
            && cut_turn_progressed(&self.host.orphan_error_texts(), &self.turn_rows_after(session, &last_user_id)?)
            && self.continuations_in_a_row(session)? < if by_restart { MAX_RESTART_CONTINUATIONS } else { MAX_RESUME_ATTEMPTS };
        if continuation && by_restart {
            chain = ResendChain { message_id: last_user_id.clone(), attempts: 0, free_probes: 0 };
        }
        let card = topic.id.as_deref().filter(|t| !t.is_empty()).map(|t| card_hold(self.db, t)).unwrap_or_default();
        let timestamp_ms = parse_time(&r.timestamp);
        let answers_message = r.role == "assistant"
            && blocks.as_deref().is_some_and(|b| last_cut_is_outage(self.notices, b))
            && self.answers_persons_message(session, &r.id)?;
        let row = RowToJudge {
            session_key: session.to_string(),
            role: r.role.clone(),
            blocks: blocks.clone(),
            timestamp_ms,
            attempts: chain.attempts,
            streaming: self.host.is_streaming(session) || self.host.turn_open(session),
            provider_busy: self.host.provider_busy(session),
            last_turn_end: latest_end(
                self.host.last_turn_end(session),
                if r.role == "user" { durable_stop_since(self.db, self.notices, session, &r.timestamp) } else { None },
            ),
            bound_to_card: card.bound,
            card_landed: card.landed,
            card_in_progress: card.in_progress,
            answers_message,
            compacted: r.role == "user" && self.compaction_carried_out(session, &r.id)?,
            open_question: self.session_has_open_question(session),
        };
        let verdict = resume_verdict(self.notices, &row, now);
        Ok(Some(Assessed {
            row_read: r,
            last_user_id,
            blocks,
            topic,
            last_user_content,
            chain,
            continuation,
            continuation_by_error: continuation && !by_restart,
            row,
            verdict,
        }))
    }

    /// A "no" a later pass can turn around.
    fn still_pending(&self, row: &RowToJudge, now: f64) -> bool {
        row.streaming
            || (row.provider_busy && resume_verdict(self.notices, &RowToJudge { provider_busy: false, ..row.clone() }, now) != ResumeVerdict::No)
    }

    /// Is this chat's cut turn still one the sweep can resend?
    pub fn cut_turn_resumable(&self, session_key: &str, now: f64) -> Result<bool> {
        let sql = format!(
            "SELECT session_key AS sk, id, role AS ruolo, blocks, timestamp AS ts FROM messages
      WHERE session_key = ? AND timestamp >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours') AND {}
      ORDER BY rowid DESC LIMIT 1",
            self.host.not_steered_row()
        );
        let found = self.db.query_row(&sql, [session_key], last_row_of).optional()?;
        let Some(found) = found else { return Ok(false) };
        let Some(assessed) = self.assess_last_row(&found, now)? else { return Ok(false) };
        Ok(match assessed.verdict {
            ResumeVerdict::No => self.still_pending(&assessed.row, now),
            ResumeVerdict::Capped => false,
            _ => true,
        })
    }

    /// The last row of every chat written in the window that ends at `now_ms`.
    pub fn last_recent_messages(&self, now_ms: f64) -> Result<Vec<LastRow>> {
        let cutoff = js::iso_time(now_ms as i64 - RECENT_MESSAGES_WINDOW_MS);
        let sql = format!(
            "SELECT m.session_key AS sk, m.id AS id, m.role AS ruolo, m.blocks AS blocks, m.timestamp AS ts
  FROM messages m
 WHERE m.timestamp >= ?
   AND m.rowid = (SELECT MAX(rowid) FROM messages WHERE session_key = m.session_key
                    AND {})",
            self.host.not_steered_row()
        );
        let rows = self.db.prepare(&sql)?.query_map([cutoff], last_row_of)?.collect();
        rows
    }

    fn note_card_thread(&self, topic_id: Option<&str>, text: &str) {
        let Some(topic) = topic_id.filter(|t| !t.is_empty()) else { return };
        // No task tables: nothing to write.
        let card: Option<String> = self.db.query_row("SELECT id FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], |r| r.get(0)).optional().ok().flatten();
        let Some(card) = card else { return };
        let _ = self.db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, 'system', ?, ?, 'service')",
            params![uuid(), card, format!("Resume not possible: {text}"), now_iso()],
        );
    }
}

fn lock(said: &Mutex<Said>) -> MutexGuard<'_, Said> {
    said.lock().unwrap_or_else(PoisonError::into_inner)
}

fn cut_by_rate_limit(sweep: &Sweep, blocks: Option<&[Value]>, role: &str, last_end: Option<&RecordedEnd>, row_ms: f64) -> bool {
    if role != "user" {
        // A turn that failed with the limit's own error writes the notice without a cause beside it.
        return sweep.last_interruption(blocks).is_some_and(|(cause, text)| cause.map_or_else(|| is_rate_limit_notice(text.as_deref()), |c| c == "rate-limit"));
    }
    last_end.is_some_and(|e| e.at_ms >= row_ms && e.info["cause"] == "rate-limit")
}

/// One pass: finds the turns the server cut, writes their trace and resends the
/// message through the chat route. `only` limits it to one session (a released
/// pause). Blocks until every resend has answered or passed its ceiling.
pub fn resume_interrupted_turns(sweeper: &ResumeSweeper, sweep: &Sweep, ceilings: Ceilings, only: Option<&str>) {
    let host = sweep.host;
    if sweeper.gate.sweep_refused(host.may_resume()) {
        return;
    }
    let candidates = match find_candidates(sweeper, sweep, only) {
        Ok(candidates) => candidates,
        Err(error) => {
            eprintln!("[ripresa] non riesco a cercare i turni interrotti: {error}");
            host.decided(&[]);
            return;
        }
    };
    host.decided(&candidates.iter().map(|c| c.session_key.clone()).collect::<Vec<_>>());
    if candidates.is_empty() {
        return;
    }
    eprintln!("[ripresa] {} turno/i interrotto/i da riprendere", candidates.len());
    resend_all(sweep, ceilings, &candidates);
}

fn find_candidates(sweeper: &ResumeSweeper, sweep: &Sweep, only: Option<&str>) -> Result<Vec<Candidate>> {
    let host = sweep.host;
    let now = js::now_ms() as f64;
    let rows: Vec<LastRow> = sweep.last_recent_messages(now)?.into_iter().filter(|f| only.is_none_or(|only| f.session_key == only)).collect();
    let booted = host.booted_at_ms();
    let mut candidates = Vec::new();
    for found in rows {
        let Some(assessed) = sweep.assess_last_row(&found, now)? else {
            host.abandon_cut(&found.session_key, None);
            continue;
        };
        let Assessed { row_read: r, last_user_id, blocks, topic, last_user_content, chain, continuation, continuation_by_error, row, mut verdict } = assessed;
        let session = r.session_key.clone();
        let topic_id = topic.id.clone().filter(|t| !t.is_empty());
        if !row.provider_busy {
            lock(&sweeper.said).busy.remove(&session);
        }
        if verdict == ResumeVerdict::No {
            if !sweep.still_pending(&row, now) {
                host.abandon_cut(&session, None);
            }
            let mut said = lock(&sweeper.said);
            let without = |row: RowToJudge| resume_verdict(sweep.notices, &row, now) != ResumeVerdict::No;
            if row.provider_busy && without(RowToJudge { provider_busy: false, ..row.clone() }) {
                if said.busy.get(&session) != Some(&r.id) {
                    said.busy.insert(session.clone(), r.id.clone());
                    eprintln!("[ripresa] {session}: un invio per questa chat è ancora in coda sul provider, non lo rimando");
                }
            } else if let Some(end) = &row.last_turn_end {
                if stopped_by_person(&row) && said.stops.get(&session) != Some(&end.at_ms) && without(RowToJudge { last_turn_end: None, ..row.clone() }) {
                    said.stops.insert(session.clone(), end.at_ms);
                    eprintln!("[ripresa] {session}: il turno l'ha fermato l'utente, il messaggio resta senza risposta e non lo rimando");
                }
            }
            continue;
        }
        // A hold defers the chats it walls, in every pass.
        let provider = topic.provider.clone().filter(|p| !p.is_empty()).or_else(|| host.default_provider().filter(|p| !p.is_empty())).unwrap_or_else(|| "claude-code".into());
        let hold_key = host.provider_hold_key(&provider).filter(|k| !k.is_empty());
        if let Some(hold) = hold_key.as_deref().and_then(|key| host.provider_hold(now, key)) {
            let mark = format!("{}:{}", r.id, hold.window);
            if lock(&sweeper.said).held.insert(session.clone(), mark.clone()) != Some(mark) {
                eprintln!("[ripresa] {session}: rinviato, {}", hold.reason);
            }
            continue;
        }
        // A 429 from the request limit: wait, without copying the message into a wall.
        if verdict != ResumeVerdict::Capped
            && hold_key.as_deref() == Some("claude")
            && cut_by_rate_limit(sweep, blocks.as_deref(), &r.role, row.last_turn_end.as_ref(), row.timestamp_ms)
            && host.rate_limit_free() == Some(false)
        {
            let mark = format!("{}:rate-limit", r.id);
            if lock(&sweeper.said).held.insert(session.clone(), mark.clone()) != Some(mark) {
                eprintln!("[ripresa] {session}: limite di richieste ancora saturo, aspetto senza rimandare");
            }
            continue;
        }
        // A paused project: the chat is left as the cut left it.
        if verdict != ResumeVerdict::Capped && host.hold_if_paused(sweep.db, topic_id.as_deref(), &session) {
            eprintln!("[ripresa] {session}: il progetto è in pausa, la ripresa aspetta Continua");
            continue;
        }
        let ended_since_boot = row.last_turn_end.as_ref().is_some_and(|e| e.at_ms >= booted.max(row.timestamp_ms));
        let restart_left_unanswered = row.timestamp_ms < booted && !ended_since_boot;
        let own_end = row.last_turn_end.as_ref().filter(|e| e.at_ms >= row.timestamp_ms).map(|e| e.info.clone());
        let own_cause = own_end.as_ref().and_then(|e| e.get("cause"));
        let mut row_id = r.id.clone();
        let mut row_blocks = blocks.clone().unwrap_or_default();
        let mut fresh = None;
        if verdict == ResumeVerdict::Unanswered {
            // The explanation goes in the thread first, and the resend is traced on it.
            let text = unanswered_notice(sweep.notices, restart_left_unanswered, own_end.as_ref());
            if let Err(error) = insert_restart_notification(sweep.db, &session, Some(&text)) {
                eprintln!("[ripresa] {session}: messaggio senza risposta, ma non riesco a scrivere il cartello, lo salto: {error}");
                continue;
            }
            let notice: Option<(String, SqlValue)> = sweep
                .db
                .query_row("SELECT id, blocks FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1", [&session], |x| Ok((x.get(0)?, x.get(1)?)))
                .optional()?;
            let Some((notice_id, notice_blocks)) = notice.filter(|(id, _)| *id != r.id) else { continue };
            row_blocks = blocks_of(sweep.decode(&notice_blocks).or_else(|| Some("[]".into()))).unwrap_or(None).unwrap_or_default();
            row_id = notice_id;
            fresh = topic_id.clone().map(|t| (t, text));
            eprintln!(
                "[ripresa] {session}: messaggio dell'utente senza risposta da {} min, cartello scritto, lo rimando",
                js_round((now - row.timestamp_ms) / 60_000.0)
            );
            verdict = ResumeVerdict::Resend;
        }
        // The cap is said, not suffered: a notice the next pass reads as "no".
        if verdict == ResumeVerdict::Capped {
            let text = if r.role == "user" {
                cap_notice(MAX_RESUME_ATTEMPTS, cap_last_cut(restart_left_unanswered, own_cause))
            } else {
                let cut = sweep.last_interruption(blocks.as_deref());
                let restarted = sweep.notices.is_restart_notice(cut.as_ref().and_then(|c| c.1.as_deref()));
                cap_notice(MAX_RESUME_ATTEMPTS, cap_last_cut(restarted, cut.as_ref().and_then(|c| c.0.as_ref())))
            };
            match insert_restart_notification(sweep.db, &session, Some(&text)) {
                Ok(id) => {
                    if let Some(topic) = &topic_id {
                        host.broadcast(restart_notification_frame(topic, &session, &id, &text, None));
                    }
                    sweep.note_card_thread(topic_id.as_deref(), &text);
                    eprintln!("[ripresa] {session}: ripreso gia' {} volte su questo messaggio, mi fermo e lo scrivo in chat", chain.attempts);
                }
                Err(error) => eprintln!("[ripresa] {session}: tetto raggiunto ma non riesco a scriverlo in chat: {error}"),
            }
            host.abandon_cut(&session, None);
            continue;
        }
        let message = if continuation {
            restart_continuation_note(&host.background_commands(&session), continuation_by_error)
        } else {
            js_trim(&sweep.decode(&last_user_content).unwrap_or_default()).to_string()
        };
        if message.is_empty() {
            continue;
        }
        if continuation {
            let who = if continuation_by_error { "un errore" } else { "il riavvio" };
            eprintln!("[ripresa] {session}: {who} ha tagliato un turno che aveva già lavorato, lo continuo con la nota invece di rimandare la domanda");
        }
        let chain = sweep.next_resend(chain, blocks.as_deref(), row.timestamp_ms);
        // A machine's row (a wake, a nudge) is still copied: its readers look for the answer right under it.
        let resume_row = (!continuation && !sweep.machine_row(&last_user_id)?).then_some(last_user_id);
        candidates.push(Candidate { session_key: session, message, row_id, blocks: row_blocks, chain, resume_row, fresh });
    }
    Ok(candidates)
}

/// The trace of one resend, in one transaction with its count.
fn trace(sweep: &Sweep, c: &Candidate) -> Result<Vec<Value>> {
    let mut traced = c.blocks.clone();
    let mut marker = Map::new();
    marker.insert("kind".into(), "ripreso".into());
    marker.insert("attempt".into(), c.chain.attempts.into());
    traced.push(Value::Object(marker));
    let transaction = sweep.db.unchecked_transaction()?;
    let encoded = sweep.blobs.encode_col(&js::stringify(&Value::Array(traced.clone())));
    transaction.execute("UPDATE messages SET blocks = ? WHERE id = ?", params![encoded, c.row_id])?;
    sweep.host.record_resend(&transaction, &c.session_key, &c.chain)?;
    transaction.commit()?;
    Ok(traced)
}

enum Event {
    Head(RouteHead),
    NoHead,
    Drained(std::result::Result<(), String>),
    StreamCeiling,
}

/// Every resend goes out at once: none waits for the turn of the one before.
fn resend_all(sweep: &Sweep, ceilings: Ceilings, candidates: &[Candidate]) {
    let host = sweep.host;
    let (events, inbox) = mpsc::channel::<(usize, Event)>();
    // When each resend left and the status it got.
    let mut sent: Vec<(String, u16)> = vec![(String::new(), 0); candidates.len()];
    for (i, c) in candidates.iter().enumerate() {
        // Before the trace, or a restart while in line would count an attempt that never left.
        if !host.take_place(&c.session_key) {
            continue;
        }
        // The trace before the work: a resend that dies halfway is not made twice.
        let traced = match trace(sweep, c) {
            Ok(traced) => traced,
            Err(error) => {
                eprintln!("[ripresa] {}: non riesco a segnare il turno, lo salto: {error}", c.session_key);
                continue;
            }
        };
        if let Some((topic, text)) = &c.fresh {
            host.broadcast(restart_notification_frame(topic, &c.session_key, &c.row_id, text, Some(Value::Array(traced))));
        }
        sent[i].0 = now_iso();
        eprintln!("[ripresa] {}: rimando il messaggio alla route della chat (attempt {} di {MAX_RESUME_ATTEMPTS})", c.session_key, c.chain.attempts);
        let mut body = json!({
            "sessionKey": c.session_key,
            "messages": [{ "role": "user", "content": c.message }],
            "ripresa": c.chain.attempts,
            "resendOf": c.chain.message_id,
        });
        // The same words are the same message: no second row for them.
        if let Some(row) = &c.resume_row {
            body["resumeRow"] = row.as_str().into();
        }
        let body = js::stringify(&body);
        let head = host.send(&c.session_key, body);
        let events = events.clone();
        let deadline = Instant::now() + ceilings.response;
        let stream = ceilings.stream;
        std::thread::spawn(move || {
            let head = match head.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(head) => head,
                Err(RecvTimeoutError::Timeout) => return drop(events.send((i, Event::NoHead))),
                Err(RecvTimeoutError::Disconnected) => RouteHead::Failed("the route stopped without answering".into()),
            };
            let drained = match head {
                RouteHead::Accepted { status, drained } => {
                    let _ = events.send((i, Event::Head(RouteHead::Accepted { status, drained: None })));
                    drained
                }
                other => return drop(events.send((i, Event::Head(other)))),
            };
            let end = match drained {
                None => Event::Drained(Ok(())),
                Some(drained) => match drained.recv_timeout(stream) {
                    Ok(end) => Event::Drained(end),
                    Err(RecvTimeoutError::Timeout) => Event::StreamCeiling,
                    Err(RecvTimeoutError::Disconnected) => Event::Drained(Err("the stream broke".into())),
                },
            };
            let _ = events.send((i, end));
        });
    }
    drop(events);

    let finish = |c: &Candidate, resumed: bool| {
        host.resend_started(&c.session_key);
        // A resend with no answer has no end to reload the traced row.
        if !resumed && c.fresh.is_none() {
            let topic = host.topic_by_session_key(&c.session_key).filter(|t| t.id.as_deref().is_some_and(|id| !id.is_empty()));
            if let Some(topic) = topic {
                host.broadcast(thread_changed_frame(&topic.json, &c.session_key));
            }
        }
    };
    for (i, event) in inbox {
        let c = &candidates[i];
        let session = &c.session_key;
        match event {
            Event::NoHead => {
                host.resend_started(session);
                eprintln!("[ripresa] {session}: la route non ha risposto entro {} ms, smetto di aspettarla: il turno NON è ripreso", ceilings.response.as_millis());
                finish(c, false);
            }
            Event::Head(head) => {
                // A handler that threw never answered: only the closing call follows.
                if !matches!(head, RouteHead::Failed(_)) {
                    host.resend_started(session);
                }
                match head {
                    RouteHead::Accepted { status, .. } => sent[i].1 = status,
                    RouteHead::Failed(error) => {
                        eprintln!("[ripresa] {session}: la ripresa non è riuscita: {error}");
                        finish(c, false);
                    }
                    RouteHead::None => {
                        eprintln!("[ripresa] {session}: la route ha rifiutato il rimando (HTTP nessuna risposta), il turno NON è ripreso");
                        finish(c, false);
                    }
                    RouteHead::Refused { status, error, code } => {
                        eprintln!("[ripresa] {session}: la route ha rifiutato il rimando (HTTP {status}), il turno NON è ripreso");
                        if code.as_deref() != Some("stream_in_flight") {
                            let reason = error.unwrap_or_else(|| format!("HTTP {status}"));
                            host.abandon_cut(session, Some(&format!("the resume was refused: {reason}")));
                        }
                        finish(c, false);
                    }
                }
            }
            Event::StreamCeiling => {
                eprintln!("[ripresa] {session}: lo stream non è finito entro {} ms, smetto di guardarlo: il turno può essere vivo, ma non lo dichiaro ripreso", ceilings.stream.as_millis());
                finish(c, false);
            }
            Event::Drained(Err(error)) => {
                eprintln!("[ripresa] {session}: la ripresa non è riuscita: {error}");
                finish(c, false);
            }
            Event::Drained(Ok(())) => {
                // A 200 is not enough: did the chat gain a message?
                let gained: Result<i64> = sweep.db.query_row(
                    "SELECT COUNT(*) AS n FROM messages WHERE session_key = ? AND timestamp > ?",
                    [session.as_str(), sent[i].0.as_str()],
                    |r| r.get(0),
                );
                let resumed = matches!(gained, Ok(n) if n > 0);
                if resumed {
                    eprintln!("[ripresa] {session}: turno ripreso");
                } else {
                    eprintln!("[ripresa] {session}: la route ha risposto {} ma la sessione non ha guadagnato nessun messaggio: il turno NON è ripreso", sent[i].1);
                }
                finish(c, resumed);
            }
        }
    }
}
