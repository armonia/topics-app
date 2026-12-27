//! `server/digest/service.ts`: items, render, send, state, reply.

use std::path::PathBuf;

use serde::Serialize;
use serde_json::{json, Value};

use super::apply::{apply_reply, ApplyResult, CardCommentResult};
use super::items::{collect_digest_items, CardQuestion, DigestItem};
use super::render::{render_digest, RenderOptions, RenderedDigest};
use super::state::{read_digest_state, write_digest_state, DigestState};
use crate::ports::{BoxFuture, DigestPorts, DigestSendRequest, TasksRoute};
use crate::post::js;

/// A reply counts only this long after the digest went out.
pub const REPLY_WINDOW_MS: i64 = 3 * 60 * 60 * 1000;

#[derive(Debug, Serialize)]
pub struct DigestSendResult {
    /// A delivery state, `not_configured` or `nothing`.
    pub state: String,
    pub text: String,
}

pub struct DigestService<P: DigestPorts> {
    pub ports: P,
    pub state_file: PathBuf,
}

impl<P: DigestPorts> DigestService<P> {
    pub fn items(&self) -> Vec<DigestItem> {
        collect_digest_items(&self.ports.rows(), |id| self.ports.card_of(id), &self.ports.jobs())
    }

    fn render(&self, list: &[DigestItem]) -> RenderedDigest {
        let settings = self.ports.settings();
        let (max_decisions, max_lines) = settings.digest.as_ref().map_or((5, 28), |d| (d.max_decisions, d.max_lines));
        let previous = read_digest_state(&self.state_file);
        let clock = self.ports.local_clock(self.ports.now_ms(), settings.tz().as_deref());
        render_digest(list, &RenderOptions { clock, max_decisions, max_lines, previous: previous.as_ref() })
    }

    /// Sends one digest under `key` and keeps what it numbered.
    async fn send(&self, key: String, list: Vec<DigestItem>) -> Result<DigestSendResult, String> {
        let settings = self.ports.settings();
        if list.is_empty() {
            return Ok(DigestSendResult { state: "nothing".into(), text: String::new() });
        }
        let rendered = self.render(&list);
        let (Some(owner), true) = (settings.owner.as_ref(), settings.has_adapter) else {
            return Ok(DigestSendResult { state: "not_configured".into(), text: rendered.text });
        };
        let mut values = owner.as_object().cloned().unwrap_or_default();
        values.insert("title".into(), json!("Digest"));
        values.insert("jobId".into(), json!(""));
        values.insert("runId".into(), json!(""));
        let state = self.ports.send(DigestSendRequest { key, kind: "digest", text: rendered.text.clone(), values: Value::Object(values) }).await?;
        // `unknown` may have gone out: a reply may already name its numbers.
        if state == "delivered" || state == "unknown" {
            let kept = DigestState { at: js::iso_time(self.ports.now_ms()), day: rendered.day, map: rendered.map, text: rendered.text.clone() };
            write_digest_state(&self.state_file, &kept).map_err(|e| e.to_string())?;
        }
        Ok(DigestSendResult { state, text: rendered.text })
    }

    pub fn preview(&self) -> Value {
        let list = self.items();
        json!({ "text": self.render(&list).text, "items": list })
    }

    pub async fn reply(&self, text: &str) -> ApplyResult {
        let now = self.ports.now_ms();
        // A date that does not parse compares false: not fresh.
        let fresh = read_digest_state(&self.state_file).filter(|s| js::date_parse(&s.at, 0).is_some_and(|at| now - at <= REPLY_WINDOW_MS));
        apply_reply(text, fresh.as_ref(), || self.items(), self.ports.poster()).await
    }

    pub async fn send_now(&self) -> Result<DigestSendResult, String> {
        self.send(format!("digest:manual:{}", js::iso_time(self.ports.now_ms())), self.items()).await
    }

    /// One beat of the boot timer.
    pub async fn tick(&self) -> Result<Option<DigestSendResult>, String> {
        let settings = self.ports.settings();
        let Some(digest) = settings.digest.as_ref() else { return Ok(None) };
        let list = self.items();
        let keys: Vec<(String, String)> = list.iter().map(|i| (i.key.clone(), i.signature.clone())).collect();
        let state = read_digest_state(&self.state_file);
        let due = self.ports.due_now(self.ports.now_ms(), settings.tz().as_deref(), &digest.hours, settings.quiet_hours.as_ref(), state.as_ref(), &keys);
        match due {
            Some(slot) => self.send(format!("digest:{slot}"), list).await.map(Some),
            None => Ok(None),
        }
    }
}

/// A card's open question as the board's buttons see it. `pending` and `parse`
/// are `pendingQuestionComment` and `parseQuestionBlock` of the board.
pub fn card_question_of(ports: &dyn crate::ports::QuestionRules, comments: &[Value]) -> Option<CardQuestion> {
    let row = ports.pending_question_comment(comments)?;
    let (text, options) = ports.parse_question_block(row.get("content").and_then(Value::as_str).unwrap_or(""))?;
    Some(CardQuestion { text, options, ask_id: row.get("id").and_then(Value::as_str).map(str::to_string) })
}

/// `encodeURIComponent`.
fn encode(part: &str) -> String {
    part.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Posts on the board's comment route as the person who answered the digest.
pub fn board_comment_poster<'a>(route: &'a dyn TasksRoute, project_id: &str, task_id: &str, body: Value) -> BoxFuture<'a, Result<CardCommentResult, String>> {
    let path = format!("/api/boards/{}/tasks/{}/comments", encode(project_id), encode(task_id));
    let headers = [("Content-Type", "application/json"), ("X-Topics-Action-Origin", "interface")];
    let call = route.internal_request("POST", path, &headers, topics_server_core::js::stringify(&body));
    Box::pin(async move {
        let Some((status, payload)) = call.await? else {
            return Ok(CardCommentResult { ok: false, status: 404, delivery: None, error: Some("no route".into()) });
        };
        let text = |key: &str| payload.get(key).and_then(Value::as_str).map(str::to_string);
        Ok(CardCommentResult { ok: (200..300).contains(&status), status, delivery: text("delivery"), error: text("error") })
    })
}
