//! `chat-tools.ts`: writing into another chat and reading it.

use std::collections::HashSet;

use serde_json::{json, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

const RESTART_NOTICE_OPENING: &str = "Turno interrotto da un riavvio del server";

#[derive(Default)]
struct Read {
    text: String,
    complete: bool,
    /// The `code` of a message the server took and holds: why it waits.
    held: Option<String>,
    message_id: Option<String>,
    /// The frame that says the turn ended badly: `(end, cause)`.
    end: Option<(String, Option<String>)>,
}

impl Read {
    fn line(&mut self, raw: &[u8], out: &mut String) {
        let line = String::from_utf8_lossy(raw);
        let Some(payload) = js::trim(&line).strip_prefix("data:").map(js::trim) else { return };
        if payload == "[DONE]" {
            self.complete = true;
            return;
        }
        let Ok(frame) = serde_json::from_str::<Value>(payload) else { return };
        if let Some(turn) = frame.get("turn") {
            if self.message_id.is_none() {
                self.message_id = js::string(turn, "messageId").map(String::from);
            }
            if let Some(end) = js::string(turn, "end") {
                let cause = js::field(turn, "cause").filter(|c| js::truthy(Some(c))).map(|c| js::text(Some(c)));
                self.end = Some((end.to_string(), cause));
            }
        }
        let delta = frame.get("choices").and_then(|c| c.get(0)).and_then(|c| c.get("delta")).and_then(|d| d.get("content"));
        if js::truthy(delta) {
            out.push_str(&js::text(delta));
        }
    }
}

fn before_resending(topic: &str) -> String {
    format!("Before sending it again, check read_chat_messages(topic_id=\"{topic}\"): Topics resends some interrupted turns by itself.")
}

fn written(text: &str) -> String {
    format!(" What it had written: {}.", js::stringify(&json!(text)))
}

fn unfinished_turn(end: &str, cause: Option<&str>, text: &str, topic: &str) -> String {
    if end == "error" && cause.is_none() && text.is_empty() {
        return format!("send_chat_message: the turn closed without writing a reply. Before sending again, check read_chat_messages(topic_id=\"{topic}\"): the answer can still land in that row a moment later, and a /clear ends this way too.");
    }
    let how = match (end, cause) {
        ("cancelled", Some("user")) => "was stopped by a person".to_string(),
        ("cancelled", Some(c)) => format!("was stopped ({c})"),
        ("cancelled", None) => "was stopped".into(),
        ("error", Some(c)) => format!("ended in an error ({c})"),
        ("error", None) => "ended in an error".into(),
        _ => format!("ended early ({end})"),
    };
    let said = if text.is_empty() { " It had written nothing.".to_string() } else { written(text) };
    let next = if end == "cancelled" && cause == Some("user") {
        format!(" See read_chat_messages(topic_id=\"{topic}\").")
    } else {
        format!(" {}", before_resending(topic))
    };
    format!("send_chat_message: the turn {how} before finishing its reply.{said}{next}")
}

/// The text of the first error block of a row.
fn verdict_of(row: &Value) -> Option<String> {
    let block = js::array(row, "blocks")?.iter().find(|b| js::string(b, "kind") == Some("error"))?;
    js::some(block, "text").map(|t| js::text(Some(t)))
}

fn rows_cut_by_restart(rows: &[Value]) -> HashSet<usize> {
    let ended = |r: &Value| js::truthy(js::field(r, "endReason"));
    let role = |r: &Value, is: &str| js::string(r, "role") == Some(is);
    let verdict = |r: &Value| verdict_of(r).is_some_and(|v| !v.is_empty());
    let mut cut = HashSet::new();
    for (i, row) in rows.iter().enumerate() {
        if js::string(row, "endReason") == Some("cut-by-restart") {
            cut.insert(i);
        }
        let said = format!("{} {}", js::or(row, "content", ""), verdict_of(row).unwrap_or_default());
        if !role(row, "assistant") || !said.contains(RESTART_NOTICE_OPENING) {
            continue;
        }
        let asked = rows[..i].iter().rposition(|r| role(r, "user"));
        let from = asked.map_or(0, |a| a + 1);
        if rows[from..i].iter().any(ended) {
            continue;
        }
        let Some(asked) = asked else { continue };
        let mut turn = asked + 1;
        while turn < i
            && js::array(&rows[turn], "blocks").is_some_and(|b| b.iter().any(|b| matches!(js::string(b, "kind"), Some("background-notice" | "machine-stop"))))
        {
            turn += 1;
        }
        if turn < i && role(&rows[turn], "assistant") && js::some(&rows[turn], "latencyMs").is_none() && !verdict(&rows[turn]) {
            cut.insert(turn);
        }
    }
    cut
}

/// What a held message waits for, from the `code` of the chat route's 202
/// (`server-chat-api/src/intake/gate.rs`). The first words are read by `bridgeOutcome`
/// (`shared/session-message.ts`), which draws the message.
fn held_words(code: &str, topic: &str) -> Tool {
    let later = format!("Do not send it again. Its reply will not come back to this call: read it later with read_chat_messages(topic_id=\"{topic}\").");
    match code {
        "project_paused" => Ok(format!("send_chat_message: the project of topic {topic} is paused, so the message is held: it shows in that chat, survives a restart, and goes out with the next message a person writes there, or by itself when the project is resumed. {later}")),
        "machine_busy" => Ok(format!("send_chat_message: nothing is paused, the machine is running all the turns it can: the message to topic {topic} waits for a free place, survives a restart, and goes out by itself as soon as there is one. {later}")),
        // This one is not kept anywhere.
        "quiet" => fail("send_chat_message: not sent, this Topics is in quiet mode and starts no turns"),
        other => Ok(format!("send_chat_message: the message to topic {topic} is held by the server ({}). {later}", if other.is_empty() { "no reason given" } else { other })),
    }
}

fn turn_note(row: &Value, cut: bool) -> Option<String> {
    let held = js::array(row, "blocks").is_some_and(|b| b.iter().any(|b| js::string(b, "kind") == Some("held")));
    if held {
        return Some("held, not read yet: the project is paused. It goes out with the next message a person writes there, or when the project is resumed".into());
    }
    if js::string(row, "role") != Some("assistant") {
        return None;
    }
    if let Some(verdict) = verdict_of(row).filter(|v| !v.is_empty()) {
        return (!js::or(row, "content", "").contains(&verdict)).then(|| format!("ended badly: {verdict}"));
    }
    if js::truthy(js::field(row, "partial")) {
        return Some("still being written".into());
    }
    cut.then(|| "cut by a server restart before it finished".into())
}

impl Bridge {
    async fn post_chat(&self, session_key: &str, message: &str, topic: &str) -> Tool<Read> {
        let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
        headers.extend(self.auth_headers());
        let body = js::stringify(&json!({ "sessionKey": session_key, "messages": [{ "role": "user", "content": message }], "fromAgent": true }));
        let mut response = match self.exchange("POST", "/api/chat", &headers, Some(&body), None).await {
            Ok(r) => r,
            Err(detail) => return fail(format!("send_chat_message: chat request lost ({detail}). {}", before_resending(topic))),
        };
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let text = response.text().await.unwrap_or_default();
            if status == 409 && text.contains("stream_in_flight") {
                return fail("send_chat_message: c'è già un turno in volo su questa topic — riprova quando ha finito");
            }
            return fail(format!("send_chat_message: chat request failed (HTTP {status}) {}. {}", js::head(&text, 200), before_resending(topic)));
        }
        if status == 202 {
            let held = response.bytes().await.ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
            if let Some(answer) = held.filter(|a| js::field(a, "held") == Some(&Value::Bool(true))) {
                return Ok(Read { held: Some(js::or(&answer, "code", "")), ..Read::default() });
            }
            // The body of a 202 that is not a hold is spent: nothing left to read.
            return Ok(Read::default());
        }
        let mut read = Read::default();
        let mut out = String::new();
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    pending.extend_from_slice(&chunk);
                    while let Some(nl) = pending.iter().position(|b| *b == b'\n') {
                        let line: Vec<u8> = pending.drain(..=nl).collect();
                        read.line(&line, &mut out);
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    read.complete = false;
                    break;
                }
            }
        }
        read.text = js::trim(&out).to_string();
        Ok(read)
    }

    /// The stream broke: wait for the turn to close and read the row it wrote.
    async fn await_turn_end(&self, topic: &str, session_key: &str, message_id: Option<&str>) -> Tool {
        let see = format!("Use read_chat_messages(topic_id=\"{topic}\")");
        let again = before_resending(topic);
        let Some(message_id) = message_id.filter(|m| !m.is_empty()) else {
            return fail(format!("send_chat_message: stream interrupted before the turn named its reply, so there is nothing to wait on. {again}"));
        };
        let t = &self.timings;
        let deadline = tokio::time::Instant::now() + t.cut_send_max_wait;
        let mut unreachable_since: Option<tokio::time::Instant> = None;
        let path = format!("/api/topics/{}/messages/{}", js::encode(topic), js::encode(message_id));
        loop {
            let mut row: Option<Value> = None;
            let mut live: Option<Value> = None;
            let looked: Tool<()> = async {
                row = js::field(&self.get(&path).await?, "message").filter(|r| js::truthy(Some(r))).cloned();
                if row.as_ref().is_none_or(|r| js::truthy(js::field(r, "partial"))) {
                    let streaming = self.get("/api/topics/streaming").await?;
                    live = js::array(&streaming, "sessions").and_then(|s| s.iter().find(|s| js::string(s, "sessionKey") == Some(session_key))).cloned();
                }
                Ok(())
            }
            .await;
            match looked {
                Ok(()) => unreachable_since = None,
                Err(e) if e.status == Some(404) => {
                    return fail(format!("send_chat_message: stream interrupted, and the turn ended without leaving a reply. {again}"));
                }
                Err(e) => {
                    let since = *unreachable_since.get_or_insert_with(tokio::time::Instant::now);
                    if since.elapsed() >= t.cut_send_unreachable {
                        let secs = (t.cut_send_unreachable.as_millis() as f64 / 1000.0).round();
                        return fail(format!("send_chat_message: stream interrupted, and topics-app stayed unreachable for {secs} s while the turn was awaited ({}). {again}", e.message));
                    }
                }
            }
            if let Some(row) = row.as_ref().filter(|r| !js::truthy(js::field(r, "partial"))) {
                let content = js::or(row, "content", "");
                let text = js::trim(&content);
                let verdict = js::array(row, "blocks").and_then(|b| b.iter().find(|b| js::string(b, "kind") == Some("error")));
                if let Some(verdict) = verdict {
                    let why = js::or(verdict, "text", "error");
                    let why = why.trim_end_matches(|c: char| c == '.' || js::is_space(c));
                    let said = if text.is_empty() { String::new() } else { written(text) };
                    return fail(format!("send_chat_message: stream interrupted, and the turn then ended badly: {why}.{said} {again}"));
                }
                let reason = js::string(row, "endReason");
                if let Some(r @ ("stopped" | "error")) = reason {
                    let end = if r == "stopped" { "cancelled" } else { "error" };
                    return fail(unfinished_turn(end, None, text, topic));
                }
                let closed_outside = match js::field(row, "endReason").filter(|r| js::truthy(Some(r))) {
                    Some(r) => r.as_str() != Some("done"),
                    None => js::some(row, "latencyMs").is_none(),
                };
                if closed_outside {
                    let said = if text.is_empty() { " It had written nothing.".to_string() } else { written(text) };
                    return fail(format!("send_chat_message: stream interrupted, and the turn was closed from outside before it finished (a restart or a watchdog).{said} {again}"));
                }
                return Ok(text.to_string());
            }
            if live.as_ref().is_some_and(|l| js::string(l, "state") == Some("waiting")) {
                return fail(format!("send_chat_message: stream interrupted, and the turn is waiting for a person's answer in that chat. {see} once it is answered; do not send it again."));
            }
            if tokio::time::Instant::now() >= deadline {
                let minutes = (t.cut_send_max_wait.as_millis() as f64 / 60_000.0).round();
                return fail(format!("send_chat_message: stream interrupted, and the turn is still running after {minutes} min. {again}"));
            }
            tokio::time::sleep(t.cut_send_poll).await;
        }
    }

    pub(crate) async fn send_chat_message(&self, args: &Value) -> Tool {
        let Some(topic) = js::filled(args, "topic_id") else { return fail("send_chat_message: 'topic_id' (string) is required") };
        let Some(message) = js::string(args, "message").filter(|m| !js::trim(m).is_empty()) else {
            return fail("send_chat_message: 'message' (non-empty string) is required");
        };
        let target = match self.get(&format!("/api/topics/{}", js::encode(topic))).await {
            Ok(r) => js::field(&r, "topic").cloned().unwrap_or(Value::Null),
            Err(e) if e.status == Some(404) && e.message.starts_with("HTTP 404") => Value::Null,
            Err(e) => return Err(e),
        };
        let Some(session_key) = js::filled(&target, "sessionKey") else { return fail(format!("send_chat_message: topic '{topic}' not found")) };
        if session_key == self.args.session_key {
            return fail("send_chat_message: refusing to message your own session — reply normally instead");
        }
        let read = self.post_chat(session_key, message, topic).await?;
        if let Some(code) = &read.held {
            return held_words(code, topic);
        }
        if let (true, Some((end, cause))) = (read.complete, &read.end) {
            return fail(unfinished_turn(end, cause.as_deref(), &read.text, topic));
        }
        let reply = if read.complete { read.text } else { self.await_turn_end(topic, session_key, read.message_id.as_deref()).await? };
        if reply.is_empty() {
            return Ok(format!("Sent to \"{}\". The turn produced no text reply (it may have only run tools) — use read_chat_messages(topic_id=\"{topic}\") to inspect.", js::or(&target, "name", topic)));
        }
        Ok(reply)
    }

    pub(crate) async fn read_chat_messages(&self, args: &Value) -> Tool {
        let Some(topic) = js::filled(args, "topic_id") else { return fail("read_chat_messages: 'topic_id' (string) is required") };
        let limit = js::num(args, "limit").filter(|l| *l > 0.0).map_or(30.0, |l| l.floor().min(200.0));
        let body = self.get(&format!("/api/topics/{}/messages?limit={}", js::encode(topic), js::number_text(limit))).await?;
        let rows = js::array(&body, "messages").map_or(&[] as &[Value], Vec::as_slice);
        let cut = rows_cut_by_restart(rows);
        let messages: Vec<Value> = rows
            .iter()
            .enumerate()
            .map(|(i, m)| {
                let mut row = json!({
                    "role": js::some(m, "role").cloned().unwrap_or_else(|| json!("?")),
                    "content": js::head(&js::or(m, "content", ""), 4000),
                });
                if let Some(note) = turn_note(m, cut.contains(&i)) {
                    row["note"] = json!(note);
                }
                row
            })
            .collect();
        let mut out = serde_json::Map::new();
        if let Some(name) = js::field(&body, "topicName") {
            out.insert("topic".into(), name.clone());
        }
        out.insert("count".into(), json!(messages.len()));
        out.insert("messages".into(), Value::Array(messages));
        Ok(js::pretty(&Value::Object(out)))
    }
}
