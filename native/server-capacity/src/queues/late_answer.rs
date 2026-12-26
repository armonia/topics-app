//! A late answer is kept on its turn's row, under the cut (`server/lib/late-answer-lane.ts`).
//!
//! It starts from the row as its closer left it, grows it through the turn's
//! write throttle, and whatever ends it saves it. An end with nothing late
//! before it is the turn ending twice: logged and left, unless it carries a
//! final text the row lacks.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::js::{iso_time, stringify};

use crate::capacity::num::trim;
use crate::js_compat::{fixed, SPACE};
use crate::ports::{LateTurn, PortError, TurnEnd, TurnEndRules};

static WARNING_SIGN: LazyLock<Regex> = LazyLock::new(|| fixed(&format!("^\u{26a0}\u{fe0f}[{SPACE}]*")));

const END_EVENTS: [&str; 3] = ["onDone", "onError", "onAborted"];

pub struct LateAnswerLane<T, R> {
    pub turn: T,
    rules: R,
    adopted: bool,
    open: bool,
    ended: bool,
    late_text: String,
    deltas: u64,
    dropped: u64,
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `message.turnEnd`, when there is one.
fn turn_end(message: Option<&Value>) -> Option<TurnEnd> {
    let info = message?.get("turnEnd").filter(|info| info.is_object())?;
    let text = |key: &str| info.get(key).and_then(Value::as_str).map(str::to_string);
    Some(TurnEnd { end: text("end").unwrap_or_default(), cause: text("cause"), detail: text("detail") })
}

impl<T: LateTurn, R: TurnEndRules> LateAnswerLane<T, R> {
    pub fn new(turn: T, rules: R) -> Self {
        Self { turn, rules, adopted: false, open: false, ended: false, late_text: String::new(), deltas: 0, dropped: 0 }
    }

    /// Only from the provider's callbacks after the close: the route's own
    /// finalize must keep its live body.
    fn adopt(&mut self) {
        if self.adopted || !self.turn.is_closed() {
            return;
        }
        self.adopted = true;
        match self.turn.read_row() {
            Ok(None) => {}
            Ok(Some(row)) => {
                let blocks = row.blocks.unwrap_or_default();
                let bytes = utf16_len(&stringify(&Value::from(blocks.clone())));
                self.turn.set_blocks(blocks);
                self.turn.set_blocks_bytes(bytes);
                self.turn.set_content(row.content.unwrap_or_default());
                self.turn.set_thinking(row.thinking.unwrap_or_default());
            }
            Err(error) => {
                let line = format!(
                    "[StreamWS] {}: closed row {} not re-read, the late answer starts from memory:",
                    self.turn.session_key(),
                    self.turn.row_id()
                );
                self.turn.warn(&line, Some(&error));
            }
        }
    }

    /// The first late text opens a paragraph and a block of its own, and its
    /// frame says so.
    fn append_text(&mut self, text: &str) {
        let first = self.late_text.is_empty();
        if first {
            let above = self.turn.content();
            self.turn.set_content(if trim(&above).is_empty() { String::new() } else { format!("{above}\n\n") });
            self.turn.push_block(json!({ "kind": "text", "text": "" }));
        }
        self.late_text.push_str(text);
        let content = self.turn.content() + text;
        self.turn.set_content(content);
        self.turn.append_text_block(text);
        self.broadcast_chunk("stream:content_chunk", text, first);
    }

    fn broadcast_chunk(&mut self, kind: &str, content: &str, late_start: bool) {
        let mut frame = json!({ "type": kind, "sessionKey": self.turn.session_key() });
        if let Some(topic) = self.turn.topic_id() {
            frame["topicId"] = json!(topic);
        }
        frame["content"] = json!(content);
        frame["messageId"] = json!(self.turn.row_id());
        frame["late"] = json!(true);
        if late_start {
            frame["lateStart"] = json!(true);
        }
        self.turn.broadcast(frame);
    }

    fn missing(&self, final_text: &str) -> String {
        self.rules.missing_final_text(&self.turn.content(), &self.turn.blocks(), final_text)
    }

    /// What the deltas did not bring is the tail of the final text. With no late
    /// text at all, only what the closed row lacks.
    fn take_tail(&mut self, message: Option<&Value>) {
        let Some(final_text) = message.and_then(|m| self.turn.final_text(m)).filter(|t| !t.is_empty()) else { return };
        let extra = if self.late_text.is_empty() {
            self.missing(&final_text)
        } else {
            final_text.strip_prefix(self.late_text.as_str()).unwrap_or_default().to_string()
        };
        if !extra.is_empty() {
            self.append_text(&extra);
        }
    }

    /// The final answer of a turn closed from outside reaches the route only here.
    fn rescue_final_text(&mut self, message: Option<&Value>) -> bool {
        if self.open || self.ended {
            return false;
        }
        let Some(final_text) = message.and_then(|m| self.turn.final_text(m)).filter(|t| !trim(t).is_empty()) else { return false };
        self.adopt();
        if !self.adopted {
            return false;
        }
        let extra = self.missing(&final_text);
        if extra.is_empty() {
            return false;
        }
        self.open = true;
        self.turn.on_open();
        self.append_text(&extra);
        true
    }

    fn trailing(&mut self, how: &str, message: Option<&Value>) -> bool {
        if self.open || self.rescue_final_text(message) {
            return false;
        }
        let line = format!(
            "[StreamWS] {}: {how} after the close of {} with nothing late before it, the turn's own end: left alone",
            self.turn.session_key(),
            self.turn.row_id()
        );
        self.turn.warn(&line, None);
        true
    }

    /// An `error` end's cause goes on the block: the resume and the banner read it.
    fn end(&mut self, how: &str, notice: Option<&str>, info: Option<&TurnEnd>) {
        if let Some(notice) = notice.filter(|n| !n.is_empty()) {
            let mut block = json!({ "kind": "error", "text": WARNING_SIGN.replace(notice, "") });
            if let Some(cause) = info.filter(|i| i.end == "error").and_then(|i| i.cause.as_deref()).filter(|c| !c.is_empty()) {
                block["cause"] = json!(cause);
                block["at"] = json!(iso_time(self.turn.now_ms()));
            }
            self.turn.push_block(block);
        }
        self.ended = true;
        if let Err(error) = self.turn.save(true) {
            let line = format!("[StreamWS] {}: late answer not saved on {}:", self.turn.session_key(), self.turn.row_id());
            self.turn.warn(&line, Some(&error));
        }
        if self.open {
            self.open = false;
            self.turn.on_close();
        }
        let line = format!(
            "[StreamWS] {}: late answer of the closed turn {} {how}, saved on its own row ({} chars)",
            self.turn.session_key(),
            self.turn.row_id(),
            utf16_len(&self.late_text)
        );
        self.turn.warn(&line, None);
    }

    fn resumes(&self, info: &TurnEnd) -> bool {
        self.rules.resumes_by_itself(info.cause.as_deref(), &self.turn.blocks(), &|| self.turn.direct_answer())
    }

    /// `Err` = the periodic save failed: in Bun the callback throws.
    pub fn on_text_delta(&mut self, text: &str) -> Result<(), PortError> {
        if text.is_empty() {
            return Ok(());
        }
        self.append_text(text);
        self.deltas += 1;
        let every = self.turn.save_every();
        if every > 0 && self.deltas.is_multiple_of(every) {
            return self.turn.save(false);
        }
        Ok(())
    }

    pub fn on_thinking_delta(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let thinking = self.turn.thinking() + text;
        self.turn.set_thinking(thinking);
        self.turn.append_thinking_block(text);
        self.broadcast_chunk("stream:thinking_chunk", text, false);
    }

    /// A CLI that gave up on the API ends here too, and gets the notice a live turn gets.
    pub fn on_done(&mut self, message: Option<&Value>) {
        if self.trailing("onDone", message) {
            return;
        }
        self.take_tail(message);
        let info = turn_end(message);
        let failed = info.as_ref().filter(|i| i.end == "error");
        let notice = failed.and_then(|i| self.rules.notice(i, self.resumes(i)));
        let how = match (&notice, failed) {
            (Some(text), Some(i)) if !text.is_empty() => format!("failed ({})", i.cause.as_deref().unwrap_or("undefined")),
            _ => "ended".to_string(),
        };
        self.end(&how, notice.as_deref(), info.as_ref());
    }

    pub fn on_error(&mut self, error: &str) {
        if self.trailing(&format!("onError ({error})"), None) {
            return;
        }
        let info = self.rules.classify(error);
        let resumes = !self.rules.outage_cut_not_resent(info.cause.as_deref(), &self.turn.blocks(), &|| self.turn.direct_answer());
        let notice = self.rules.notice(&info, resumes);
        self.end(&format!("failed ({error})"), Some(notice.as_deref().unwrap_or(error)), None);
    }

    /// A notice only for a cause the provider named, and not for the echo of a
    /// stop somebody asked for.
    pub fn on_aborted(&mut self, message: Option<&Value>) {
        if self.trailing("onAborted", None) {
            return;
        }
        self.take_tail(message);
        let info = turn_end(message);
        let unexplained = info.as_ref().filter(|i| !self.rules.is_wanted_stop(i.cause.as_deref()));
        let notice = unexplained.and_then(|i| self.rules.notice(i, self.resumes(i)));
        self.end("aborted", notice.as_deref(), info.as_ref());
    }

    /// A callback reached the closed turn and is kept.
    pub fn on_heard(&mut self, event: &str) {
        if END_EVENTS.contains(&event) {
            return;
        }
        self.adopt();
        if !self.open && !self.ended {
            self.open = true;
            self.turn.on_open();
        }
    }

    /// A callback reached the closed turn and went nowhere: said once.
    pub fn on_dropped(&mut self, event: &str) {
        self.dropped += 1;
        if self.dropped == 1 {
            let line = format!(
                "[StreamWS] {}: {event} reached the closed turn {} and was dropped (only its text, tools and end are kept)",
                self.turn.session_key(),
                self.turn.row_id()
            );
            self.turn.warn(&line, None);
        }
    }

    /// A late answer is running: its end will write the row.
    pub fn is_open(&self) -> bool {
        self.open
    }
}
