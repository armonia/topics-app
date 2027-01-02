//! What a closed turn still hears (`lib/finalized-turn-guard.ts`, `lib/late-answer-lane.ts`).
//!
//! A turn can be closed from outside while its engine goes on: the clock gave it up, or a
//! send still in the engine's queue is answered later. The answer is kept on the turn's own
//! row, under the cut, whoever wrote that row last; it finishes nothing a second time.
//! Dropped, the person read words that were gone at the next reload.

use serde_json::{json, Value};
use topics_server_core::js::iso_time;
use topics_server_shared::server::abort_cause::is_wanted_stop;

use super::js;
use super::{ChatStream, ProviderEvent, SAVE_INTERVAL};

#[derive(Default)]
pub(crate) struct LateAnswer {
    /// The row has been read again: its closer wrote it, not this stream.
    adopted: bool,
    pub(crate) open: bool,
    ended: bool,
    text: String,
    deltas: u64,
    dropped: bool,
}

impl ChatStream {
    /// An event of a turn already closed. Its tools take the live road: every write
    /// there is by row, and a question must reach the person all the same.
    pub(super) fn on_late_event(&mut self, event: ProviderEvent) {
        match event {
            ProviderEvent::ToolStart { .. }
            | ProviderEvent::ToolArgsUpdate { .. }
            | ProviderEvent::ToolExecStart { .. }
            | ProviderEvent::ToolActivity
            | ProviderEvent::ToolUpdate { .. }
            | ProviderEvent::ToolResult { .. }
            | ProviderEvent::ToolUsage { .. }
            | ProviderEvent::UserInputRequired { .. }
            | ProviderEvent::SubAgentUpdate { .. }
            | ProviderEvent::Compaction(_)
            | ProviderEvent::ContextSize { .. } => {
                self.open_late_answer();
                self.on_live_event(event);
            }
            ProviderEvent::TextDelta(text) => {
                self.open_late_answer();
                if !text.is_empty() {
                    self.late_text(&text);
                    self.late.deltas += 1;
                    if self.late.deltas.is_multiple_of(SAVE_INTERVAL) {
                        self.persist(true, false);
                    }
                }
            }
            ProviderEvent::ThinkingDelta(text) => {
                self.open_late_answer();
                if !text.is_empty() {
                    self.thinking.push_str(&text);
                    self.append_text("thinking", &text);
                    self.late_chunk("stream:thinking_chunk", &text, false);
                }
            }
            ProviderEvent::Done(message) => self.late_done(&message),
            ProviderEvent::Error(error) => self.late_error(&error),
            ProviderEvent::Aborted(message) => self.late_aborted(&message),
            other => {
                if !std::mem::replace(&mut self.late.dropped, true) {
                    let what = format!("{other:?}");
                    let what = what.split(['(', ' ']).next().unwrap_or_default();
                    eprintln!("[StreamWS] {}: {what} reached the closed turn {} and was dropped (only its text, tools and end are kept)", self.input.session_key, self.row_id);
                }
            }
        }
    }

    fn adopt_closed_row(&mut self) {
        if std::mem::replace(&mut self.late.adopted, true) {
            return;
        }
        let Some(row) = self.ports.read_row_body(&self.row_id) else { return };
        let text = |key: &str| row[key].as_str().unwrap_or_default().to_string();
        (self.content, self.thinking) = (text("content"), text("thinking"));
        let blocks = text("blocksJson");
        self.blocks_bytes = js::len(&blocks);
        self.blocks = serde_json::from_str(&blocks).unwrap_or_default();
    }

    fn open_late_answer(&mut self) {
        self.adopt_closed_row();
        if !self.late.ended {
            self.mark_late_open();
        }
    }

    /// While a late answer runs its row is flushed on demand, as a live turn's is: a reader
    /// looks up its tools, and a person's answer must reach the timeline the next write takes.
    fn mark_late_open(&mut self) {
        if !std::mem::replace(&mut self.late.open, true) {
            self.ports.register_body_flush(&self.input.session_key);
        }
    }

    fn late_chunk(&self, kind: &str, text: &str, first: bool) {
        let start = if first { json!(true) } else { Value::Null };
        // `frame` drops what is null; the row and `late` tell the windows whose words these are.
        let frame = self.frame(kind, [("content", json!(text)), ("messageId", json!(self.row_id)), ("late", json!(true)), ("lateStart", start)]);
        self.ports.broadcast_topic(self.topic_id().unwrap_or_default(), frame);
    }

    /// The first late words open a paragraph and a block of their own.
    fn late_text(&mut self, text: &str) {
        let first = self.late.text.is_empty();
        if first {
            if js::trim(&self.content).is_empty() {
                self.content.clear();
            } else {
                self.content.push_str("\n\n");
            }
            self.blocks.push(json!({ "kind": "text", "text": "" }));
        }
        self.late.text.push_str(text);
        self.content.push_str(text);
        self.append_text("text", text);
        self.late_chunk("stream:content_chunk", text, first);
    }

    fn final_text_of(&self, message: &Value) -> Option<String> {
        if !js::truthy(message) {
            return None;
        }
        let text = self.ports.extract_final_text(message).or_else(|| self.ports.native_result_text(&self.input.provider_name, message));
        text.filter(|t| !js::trim(t).is_empty())
    }

    /// Is this only the closed turn ending twice? Not when its final text brings words the
    /// row lacks: a turn closed from outside is told them here and nowhere else.
    fn only_its_own_end(&mut self, how: &str, message: Option<&Value>) -> bool {
        if self.late.open {
            return false;
        }
        if let Some(text) = message.filter(|_| !self.late.ended).and_then(|m| self.final_text_of(m)) {
            self.adopt_closed_row();
            let missing = self.ports.missing_final_text(&self.content, &self.blocks, Some(&text));
            if !missing.is_empty() {
                self.mark_late_open();
                self.late_text(&missing);
                return false;
            }
        }
        eprintln!("[StreamWS] {}: {how} after the close of {} with nothing late before it, the turn's own end: left alone", self.input.session_key, self.row_id);
        true
    }

    /// What the deltas did not bring is the tail of the final text.
    fn late_tail(&mut self, message: &Value) {
        let Some(text) = self.final_text_of(message) else { return };
        let tail = match self.late.text.is_empty() {
            true => self.ports.missing_final_text(&self.content, &self.blocks, Some(&text)),
            false => text.strip_prefix(self.late.text.as_str()).unwrap_or_default().to_string(),
        };
        if !tail.is_empty() {
            self.late_text(&tail);
        }
    }

    fn late_done(&mut self, message: &Value) {
        if self.only_its_own_end("done", Some(message)) {
            return;
        }
        self.late_tail(message);
        // An engine that gave up on its service ends here too, and says it as a live turn does.
        let info = &message["turnEnd"];
        let notice = if info["end"] == "error" { self.late_notice(info) } else { None };
        self.end_late_answer("ended", notice, info);
    }

    fn late_error(&mut self, error: &str) {
        if self.only_its_own_end("error", None) {
            return;
        }
        let info = self.ports.classify_turn_error(error);
        let resumes = !self.ports.outage_cut_not_resent(info["cause"].as_str(), &self.blocks, &self.direct_answer());
        let notice = self.ports.cancelled_notice(&info, true, resumes).unwrap_or_else(|| error.to_string());
        self.end_late_answer("failed", Some(notice), &Value::Null);
    }

    fn late_aborted(&mut self, message: &Value) {
        if self.only_its_own_end("aborted", None) {
            return;
        }
        self.late_tail(message);
        // The echo of a stop somebody asked for explains itself.
        let info = &message["turnEnd"];
        let explained = info.is_null() || is_wanted_stop(&info["cause"]);
        let notice = if explained { None } else { self.late_notice(info) };
        self.end_late_answer("aborted", notice, info);
    }

    fn late_notice(&self, info: &Value) -> Option<String> {
        let resumes = self.ports.resumes_by_itself(info["cause"].as_str(), &self.blocks, &self.direct_answer());
        self.ports.cancelled_notice(info, true, resumes)
    }

    fn end_late_answer(&mut self, how: &str, notice: Option<String>, info: &Value) {
        if let Some(notice) = notice.filter(|n| !n.is_empty()) {
            let mut block = json!({ "kind": "error", "text": js::without_warning_sign(&notice) });
            // What the resume and the banner read.
            if let Some(cause) = info["cause"].as_str().filter(|c| info["end"] == "error" && !c.is_empty()) {
                block["cause"] = cause.into();
                block["at"] = iso_time(self.ports.now_ms()).into();
            }
            self.blocks.push(block);
        }
        let was_open = std::mem::replace(&mut self.late.open, false);
        self.late.ended = true;
        self.persist(true, true);
        if was_open {
            self.ports.release_body_flush(&self.input.session_key);
        }
        eprintln!("[StreamWS] {}: late answer of the closed turn {} {how}, saved on its own row ({} chars)", self.input.session_key, self.row_id, js::len(&self.late.text));
    }
}
