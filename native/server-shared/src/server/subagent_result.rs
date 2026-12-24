//! `server/lib/subagent-result.ts`: how each turn of a `spawn_agent` child
//! ended, read from its transcript. Pure: lines in, verdicts out.

use std::borrow::Cow;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::shared::provider_hold::{js_date_parse, js_trim, truthy};

/// One JSONL record: a JSON object or array.
pub type TranscriptEvent = Value;

/// Bun reads an unpaired surrogate escape that `serde_json` refuses: it becomes
/// U+FFFD here.
fn without_lone_surrogates(line: &str) -> Cow<'_, str> {
    if !line.contains("\\u") {
        return Cow::Borrowed(line);
    }
    let unit = |at: usize| -> Option<u32> {
        let part = line.get(at..at + 6)?;
        part.starts_with("\\u").then(|| u32::from_str_radix(&part[2..], 16).ok()).flatten()
    };
    let bytes = line.as_bytes();
    let mut out: Option<String> = None;
    let (mut at, mut copied) = (0, 0);
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        let Some(u) = unit(at) else {
            at += 2;
            continue;
        };
        if (0xd800..0xdc00).contains(&u) && unit(at + 6).is_some_and(|low| (0xdc00..0xe000).contains(&low)) {
            at += 12;
            continue;
        }
        if (0xd800..0xe000).contains(&u) {
            let out = out.get_or_insert_with(String::new);
            out.push_str(&line[copied..at]);
            out.push_str("\\ufffd");
            copied = at + 6;
        }
        at += 6;
    }
    match out {
        Some(mut out) => {
            out.push_str(&line[copied..]);
            Cow::Owned(out)
        }
        None => Cow::Borrowed(line),
    }
}

pub fn parse_event(line: &str) -> Option<TranscriptEvent> {
    serde_json::from_str::<Value>(&without_lone_surrogates(line)).ok().filter(|v| v.is_object() || v.is_array())
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn is_type(v: &Value, kind: &str) -> bool {
    str_of(v, "type") == Some(kind)
}

/// The text blocks of a message's content, joined; a string content as is.
pub fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().filter(|c| is_type(c, "text")).filter_map(|c| str_of(c, "text")).collect(),
        _ => String::new(),
    }
}

fn message_content(ev: &Value) -> Option<&Value> {
    ev.get("message")?.get("content")
}

fn origin_is_notification(v: &Value) -> bool {
    v.get("origin").and_then(|o| str_of(o, "kind")) == Some("task-notification")
}

fn is_task_notification(ev: &Value) -> bool {
    is_type(ev, "user") && origin_is_notification(ev)
}

/// The text of a background report, in any of the forms the CLI writes it.
fn notification_text(ev: &Value) -> Option<String> {
    if is_task_notification(ev) {
        return Some(content_text(message_content(ev)));
    }
    if is_type(ev, "queue-operation") && str_of(ev, "operation") == Some("enqueue") {
        if let Some(content) = str_of(ev, "content").filter(|c| c.contains("<task-notification>")) {
            return Some(content.to_string());
        }
    }
    let a = ev.get("attachment")?;
    if is_type(ev, "attachment")
        && is_type(a, "queued_command")
        && (origin_is_notification(a) || str_of(a, "commandMode") == Some("task-notification"))
    {
        return str_of(a, "prompt").map(str::to_string);
    }
    None
}

/// The text of a record that is a prompt, else `None`.
pub fn prompt_text(ev: Option<&TranscriptEvent>) -> Option<String> {
    let ev = ev?;
    if !is_type(ev, "user") || truthy(ev.get("isMeta")) || truthy(ev.get("isCompactSummary")) || is_task_notification(ev) {
        return None;
    }
    let content = message_content(ev);
    if content.and_then(Value::as_array).is_some_and(|c| c.iter().any(|c| is_type(c, "tool_result"))) {
        return None;
    }
    let text = content_text(content);
    (!js_trim(&text).is_empty() && !text.starts_with("[Request interrupted by user")).then_some(text)
}

/// "exited", "stopped", "closed", "swept", "lost" or "reloaded".
pub type SubAgentEnding = String;
/// "completed", "failed", "stopped", "undelivered" or "lost".
pub type SubAgentStatus = &'static str;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum SubAgentReason {
    ApiError { detail: String },
    NoPrompt,
    NoTranscript,
    ExitCode {
        #[serde(rename = "exitCode")]
        exit_code: serde_json::Number,
    },
    ExitedMidTurn,
    StoppedByParent,
    TabClosed,
    Reloaded,
    Swept,
    MachineCut { detail: String },
    TerminalLost,
    WaitExpired { detail: String },
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct SubAgentOutcome {
    pub status: SubAgentStatus,
    /// The turn was cut and `text` is the last line seen.
    pub partial: bool,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<SubAgentReason>,
}

/// The result of one turn of one child, as it is delivered and stored.
pub type SubAgentResult = Value;

pub const UNDELIVERED_AFTER_MS: f64 = 60_000.0;
pub const STALE_BACKGROUND_MS: f64 = 3_600_000.0;

fn outcome(status: SubAgentStatus, partial: bool, text: &str, reason: Option<SubAgentReason>) -> SubAgentOutcome {
    SubAgentOutcome { status, partial, text: text.to_string(), reason }
}

fn cut_outcome(text: &str, ending: &str, exit_code: Option<&serde_json::Number>) -> SubAgentOutcome {
    let (status, reason) = match ending {
        "lost" => ("lost", SubAgentReason::TerminalLost),
        "stopped" => ("stopped", SubAgentReason::StoppedByParent),
        "closed" => ("stopped", SubAgentReason::TabClosed),
        "reloaded" => ("stopped", SubAgentReason::Reloaded),
        "swept" => ("stopped", SubAgentReason::Swept),
        _ => (
            "failed",
            match exit_code.filter(|c| c.as_f64() != Some(0.0)) {
                Some(code) => SubAgentReason::ExitCode { exit_code: code.clone() },
                None => SubAgentReason::ExitedMidTurn,
            },
        ),
    };
    outcome(status, !text.is_empty(), text, Some(reason))
}

/// A set in insertion order, as the JavaScript `Set` of pending tool calls.
fn add(into: &mut Vec<String>, id: &str) {
    if !into.iter().any(|i| i == id) {
        into.push(id.to_string());
    }
}

fn note_background(into: &mut Vec<String>, content: Option<&Value>) {
    let Some(items) = content.and_then(Value::as_array) else { return };
    for c in items.iter().filter(|c| is_type(c, "tool_use")) {
        let Some(id) = str_of(c, "id") else { continue };
        let asked = c.get("input").and_then(|i| i.get("run_in_background")) == Some(&Value::Bool(true));
        if str_of(c, "name") == Some("Monitor") || asked {
            add(into, id);
        }
    }
}

fn moved_to_background(text: &str) -> bool {
    Regex::new(r"(?i-u)\b(?:moved to the background|running in background)\b").is_ok_and(|re| re.is_match(text))
}

fn note_background_from_result(into: &mut Vec<String>, ev: &Value) {
    let Some(items) = message_content(ev).and_then(Value::as_array) else { return };
    let has_id = ev.get("toolUseResult").and_then(|r| str_of(r, "backgroundTaskId")).is_some();
    for c in items.iter().filter(|c| is_type(c, "tool_result")) {
        let Some(id) = str_of(c, "tool_use_id") else { continue };
        if has_id || moved_to_background(&content_text(c.get("content"))) {
            add(into, id);
        }
    }
}

fn settle_background(pending: &mut Vec<String>, text: &str) {
    let named = Regex::new("<tool-use-id>([^<]+)</tool-use-id>")
        .ok()
        .and_then(|re| re.captures(text).and_then(|c| c.get(1)).map(|m| m.as_str().to_string()));
    match named {
        Some(id) => pending.retain(|p| *p != id),
        None if !pending.is_empty() => {
            pending.remove(0);
        }
        None => {}
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum FoldState {
    Waiting,
    Working,
    Done,
    ApiError,
}

/// What the records of one turn add up to.
#[derive(Clone, Debug)]
struct TurnFold {
    state: FoldState,
    turn_text: String,
    error_text: String,
    background: Vec<String>,
    start_at: f64,
    end_at: f64,
    closed: bool,
}

fn timestamp_of(ev: &Value) -> f64 {
    str_of(ev, "timestamp").map_or(f64::NAN, js_date_parse)
}

fn open_turn(prompt: &Value) -> TurnFold {
    let at = timestamp_of(prompt);
    TurnFold {
        state: FoldState::Waiting,
        turn_text: String::new(),
        error_text: String::new(),
        background: Vec::new(),
        start_at: at,
        end_at: at,
        closed: false,
    }
}

fn fold_record(f: &mut TurnFold, ev: &Value) {
    let at = timestamp_of(ev);
    if at.is_finite() {
        f.end_at = at;
    }
    if let Some(note) = notification_text(ev) {
        settle_background(&mut f.background, &note);
    }
    if is_type(ev, "system") && matches!(str_of(ev, "subtype"), Some("turn_duration" | "stop_hook_summary")) {
        if f.state == FoldState::Done {
            f.closed = true;
        }
        return;
    }
    if is_type(ev, "user") {
        note_background_from_result(&mut f.background, ev);
        f.state = FoldState::Working;
        f.closed = false;
        return;
    }
    if !is_type(ev, "assistant") {
        return;
    }
    note_background(&mut f.background, message_content(ev));
    let text = js_trim(&content_text(message_content(ev))).to_string();
    if truthy(ev.get("isApiErrorMessage")) {
        f.state = FoldState::ApiError;
        f.error_text = text;
        return;
    }
    let message = ev.get("message");
    if message.and_then(|m| str_of(m, "model")) == Some("<synthetic>") {
        return;
    }
    if !text.is_empty() {
        f.turn_text = text;
    }
    let ended = message.and_then(|m| str_of(m, "stop_reason")) == Some("end_turn");
    f.state = if ended { FoldState::Done } else { FoldState::Working };
    f.closed = false;
}

fn turn_verdict(f: &TurnFold, ending: Option<&str>, exit_code: Option<&serde_json::Number>, now: Option<f64>) -> Option<SubAgentOutcome> {
    let stale = now.is_some_and(|now| f.closed && f.end_at.is_finite() && now - f.end_at >= STALE_BACKGROUND_MS);
    if f.state == FoldState::Done && (f.background.is_empty() || stale) {
        return Some(outcome("completed", false, &f.turn_text, None));
    }
    if f.state == FoldState::ApiError {
        let reason = SubAgentReason::ApiError { detail: f.error_text.clone() };
        return Some(outcome("failed", false, &f.turn_text, Some(reason)));
    }
    ending.filter(|e| !e.is_empty()).map(|ending| cut_outcome(&f.turn_text, ending, exit_code))
}

fn model_of(ev: &Value) -> Option<String> {
    if !is_type(ev, "assistant") || truthy(ev.get("isApiErrorMessage")) {
        return None;
    }
    let model = str_of(ev.get("message")?, "model")?;
    (!model.is_empty() && model != "<synthetic>").then(|| model.to_string())
}

/// A child's transcript read so far, folded.
#[derive(Clone, Debug, Default)]
pub struct TranscriptTally {
    pub prompts: i64,
    pub model: Option<String>,
    /// The folds of the last `open.len()` turns, the newest last.
    open: Vec<TurnFold>,
}

pub fn empty_tally() -> TranscriptTally {
    TranscriptTally::default()
}

pub fn tally_lines<S: AsRef<str>>(t: &mut TranscriptTally, lines: &[S]) {
    for line in lines {
        let Some(ev) = parse_event(line.as_ref()) else { continue };
        if t.model.is_none() {
            t.model = model_of(&ev);
        }
        if prompt_text(Some(&ev)).is_some() {
            t.prompts += 1;
            t.open.push(open_turn(&ev));
        } else if let Some(fold) = t.open.last_mut() {
            fold_record(fold, &ev);
        }
    }
}

pub fn tally_awaits_background(t: &TranscriptTally) -> bool {
    t.open.iter().any(|f| f.state == FoldState::Done && f.closed && !f.background.is_empty())
}

/// Drop the folds of the turns up to `turn`.
pub fn forget_turns(t: &mut TranscriptTally, turn: i64) {
    let len = t.open.len() as i64;
    let drop = len.min((turn - (t.prompts - len)).max(0));
    if drop > 0 {
        t.open.drain(..drop as usize);
    }
}

fn fold_of(t: &TranscriptTally, turn: i64) -> Option<&TurnFold> {
    if turn < 1 {
        return None;
    }
    let at = turn - 1 - (t.prompts - t.open.len() as i64);
    usize::try_from(at).ok().and_then(|at| t.open.get(at))
}

fn tally_of<S: AsRef<str>>(lines: &[S]) -> TranscriptTally {
    let mut t = empty_tally();
    tally_lines(&mut t, lines);
    t
}

pub fn prompt_count<S: AsRef<str>>(lines: &[S]) -> i64 {
    tally_of(lines).prompts
}

/// One turn's verdict; `None` while the turn is open and nothing ended it.
pub fn classify_child_turn<S: AsRef<str>>(
    lines: Option<&[S]>,
    turn: i64,
    ending: Option<&str>,
    exit_code: Option<&serde_json::Number>,
) -> Option<SubAgentOutcome> {
    let ending = ending.filter(|e| !e.is_empty());
    let Some(lines) = lines else {
        return ending.map(|e| SubAgentOutcome { reason: Some(SubAgentReason::NoTranscript), ..cut_outcome("", e, exit_code) });
    };
    let tally = tally_of(lines);
    match fold_of(&tally, turn) {
        Some(fold) => turn_verdict(fold, ending, exit_code, None),
        None => (ending.is_some() && turn == 1).then(|| outcome("undelivered", false, "", Some(SubAgentReason::NoPrompt))),
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingState {
    pub turns_reported: i64,
    pub seeded_at: Option<f64>,
    pub now: f64,
    pub undelivered_reported: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct TurnOutcome {
    pub turn: i64,
    pub outcome: SubAgentOutcome,
}

pub fn pending_tally_turns(t: &TranscriptTally, s: PendingState) -> Vec<TurnOutcome> {
    if t.prompts == 0 {
        return match s.seeded_at {
            Some(seeded) if !s.undelivered_reported && s.now - seeded >= UNDELIVERED_AFTER_MS => {
                vec![TurnOutcome { turn: 1, outcome: outcome("undelivered", false, "", Some(SubAgentReason::NoPrompt)) }]
            }
            _ => Vec::new(),
        };
    }
    (s.turns_reported.saturating_add(1)..=t.prompts)
        .filter_map(|turn| {
            let outcome = turn_verdict(fold_of(t, turn)?, None, None, Some(s.now))?;
            Some(TurnOutcome { turn, outcome })
        })
        .collect()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndingState {
    pub turns_reported: i64,
    pub undelivered_reported: bool,
    pub ending: SubAgentEnding,
    #[serde(default)]
    pub exit_code: Option<serde_json::Number>,
}

/// The verdict when the child's process ends, or `None` with nothing to report.
pub fn ending_child_turn<S: AsRef<str>>(lines: Option<&[S]>, s: &EndingState) -> Option<TurnOutcome> {
    let count = lines.map_or(0, prompt_count);
    if (count > 0 && count <= s.turns_reported)
        || (count == 0 && s.ending == "reloaded")
        || (count == 0 && lines.is_some() && s.undelivered_reported)
    {
        return None;
    }
    let turn = count.max(1);
    let outcome = classify_child_turn(lines, turn, Some(&s.ending), s.exit_code.as_ref())?;
    Some(TurnOutcome { turn, outcome })
}

/// The model the child really ran.
pub fn child_model<S: AsRef<str>>(lines: &[S]) -> Option<String> {
    tally_of(lines).model
}

pub fn turn_duration_ms<S: AsRef<str>>(lines: &[S], turn: i64) -> Option<f64> {
    tally_turn_duration_ms(&tally_of(lines), turn)
}

pub fn tally_turn_duration_ms(t: &TranscriptTally, turn: i64) -> Option<f64> {
    let f = fold_of(t, turn)?;
    (f.start_at.is_finite() && f.end_at.is_finite() && f.end_at >= f.start_at).then_some(f.end_at - f.start_at)
}

/// The dedup key of a delivery: per agent and turn.
pub fn result_key(agent_id: &str, turn: i64, status: &str) -> String {
    let suffix = if status == "undelivered" { ":undelivered" } else { "" };
    format!("{agent_id}:{turn}{suffix}")
}
