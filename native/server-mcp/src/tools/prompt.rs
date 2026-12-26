//! `human-prompt-tools.ts` and `outbound-tools.ts`: the calls that stay open
//! until a person answers, in short legs.

use std::time::Duration;

use serde_json::{json, Map, Value};

use super::goal::question_texts;
use crate::http::{OutageClock, Tool};
use crate::js;
use crate::server::{fail, Bridge, Progress};

pub const PERMISSION_ECHO_MAX_BYTES: usize = 8 * 1024;

/// How a poll loop judges a transport that keeps failing.
struct Legs {
    failures: usize,
    outage: OutageClock,
}

impl Bridge {
    fn legs(&self) -> Legs {
        Legs { failures: 0, outage: OutageClock::new(self.timings.request + Duration::from_secs(10)) }
    }

    /// One leg. `Ok(None)`: the transport failed and the grace is not spent yet.
    /// `Err`: what to do about it is the caller's.
    async fn leg(&self, legs: &mut Legs, tool: &str, path: &str, payload: &Value) -> Result<Option<Option<Value>>, Lost> {
        match self.http("POST", path, Some(payload), Default::default()).await {
            Ok(body) => {
                legs.failures = 0;
                legs.outage.reset();
                Ok(Some(body))
            }
            Err(e) => {
                if e.status.is_some() && (tool == "send_mail" || tool == "google_call") {
                    return Err(Lost::Refused(format!("{tool}: {}", e.message)));
                }
                legs.failures += 1;
                let down = legs.outage.fail(topics_server_core::js::now_ms());
                if down > self.timings.ask_grace.as_millis() as i64 {
                    return Err(Lost::Gone { seconds: (down as f64 / 1000.0).round(), attempts: legs.failures, why: e.message });
                }
                self.pause(legs.failures).await;
                Ok(None)
            }
        }
    }

    pub(crate) async fn ask_user_question(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let Some(questions) = js::array(args, "questions").filter(|q| !q.is_empty()) else {
            return fail("ask_user_question: 'questions' (non-empty array) is required");
        };
        let all = Value::Array(questions.clone());
        self.images_exist("ask_user_question", &all)?;
        for q in questions.iter().filter(|q| q.is_object() || q.is_array()) {
            let refs = self.ports.question_image_refs(&json!([q]));
            self.pictures_attached("ask_user_question", "images", &question_texts(q), refs.len(), js::field(q, "images"))?;
        }
        let path = self.session_path("/ask-user");
        let payload = json!({ "questions": all, "legMs": self.timings.ask_leg.as_millis() as u64 });
        let mut legs = self.legs();
        for leg in 0..self.timings.ask_max_legs {
            let body = match self.leg(&mut legs, "ask_user_question", &path, &payload).await {
                Ok(Some(body)) => body,
                Ok(None) => continue,
                Err(lost) => return fail(lost.said("ask_user_question")),
            };
            let Some(body) = body.filter(|b| js::truthy(Some(b))) else { return fail("ask_user_question: empty response from topics-app") };
            if js::truthy(js::field(&body, "cancelled")) {
                let why = js::field(&body, "reason").filter(|r| js::truthy(Some(r))).map_or_else(String::new, |r| format!(" ({})", js::text(Some(r))));
                return fail(format!("ask_user_question: cancelled before the human answered{why}"));
            }
            if js::truthy(js::field(&body, "pending")) {
                progress.beat(leg + 1, "in attesa della risposta dell'umano");
                continue;
            }
            let mut out = json!({ "answers": js::some(&body, "answers").cloned().unwrap_or_else(|| json!({})) });
            if let Some(metadata) = js::field(&body, "metadata") {
                out["metadata"] = metadata.clone();
            }
            return Ok(js::stringify(&out));
        }
        fail(format!("ask_user_question: gave up after {} poll legs without an answer", self.timings.ask_max_legs))
    }

    /// The permission channel of the CLI: every way out is an answer it can
    /// read, and every doubt is a "no".
    pub(crate) async fn approval_prompt(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let tool = js::string(args, "tool_name").unwrap_or("");
        let input = js::some(args, "input").cloned().unwrap_or_else(|| json!({}));
        let use_id = js::filled(args, "tool_use_id").map_or_else(|| format!("noid:{tool}"), String::from);
        let deny = |message: String| Ok(js::stringify(&json!({ "behavior": "deny", "message": message })));
        if tool.is_empty() {
            return deny("permesso: richiesta senza nome dello strumento".into());
        }
        let path = self.session_path("/permission");
        let payload = json!({ "toolName": tool, "input": input, "toolUseId": use_id, "legMs": self.timings.ask_leg.as_millis() as u64 });
        let mut legs = self.legs();
        for leg in 0..self.timings.permission_max_legs {
            let body = match self.leg(&mut legs, "approval_prompt", &path, &payload).await {
                Ok(Some(body)) => body,
                Ok(None) => continue,
                Err(Lost::Gone { seconds, .. }) => return deny(format!("permesso: Topics non risponde da {seconds}s, nessuno ha potuto decidere")),
                Err(Lost::Refused(why)) => return deny(why),
            };
            let Some(body) = body.filter(|b| js::truthy(Some(b))) else { return deny("permesso: risposta vuota da Topics".into()) };
            let reason = js::field(&body, "reason").filter(|r| js::truthy(Some(r))).map(|r| js::text(Some(r)));
            if js::truthy(js::field(&body, "cancelled")) {
                return deny(reason.unwrap_or_else(|| "permesso: richiesta annullata".into()));
            }
            if js::truthy(js::field(&body, "pending")) {
                progress.beat(leg + 1, "in attesa del permesso dell'umano");
                continue;
            }
            if matches!(js::string(&body, "decision"), Some("allow" | "allow_always")) {
                let echoed = js::stringify(&json!({ "behavior": "allow", "updatedInput": input }));
                return Ok(if echoed.len() <= PERMISSION_ECHO_MAX_BYTES { echoed } else { r#"{"behavior":"allow"}"#.into() });
            }
            return deny(reason.unwrap_or_else(|| format!("permesso negato per {tool}")));
        }
        deny(format!("permesso: nessuna risposta dopo {} gambe di poll", self.timings.permission_max_legs))
    }

    async fn poll_outbound(&self, tool: &str, path: &str, payload: Map<String, Value>, progress: &Progress<'_>) -> Tool<Value> {
        let mut hold: Option<Value> = None;
        let mut legs = self.legs();
        for leg in 0..self.timings.outbound_max_legs {
            let mut sent = payload.clone();
            sent.insert("legMs".into(), json!(self.timings.ask_leg.as_millis() as u64));
            if let Some(hold) = &hold {
                sent.insert("hold".into(), hold.clone());
            }
            let body = match self.leg(&mut legs, tool, path, &Value::Object(sent)).await {
                Ok(Some(body)) => body,
                Ok(None) => continue,
                Err(lost) => return fail(lost.said(tool)),
            };
            let Some(body) = body.filter(|b| js::truthy(Some(b))) else { return fail(format!("{tool}: empty response from topics-app")) };
            let reason = |fallback: &str| js::field(&body, "reason").filter(|r| js::truthy(Some(r))).map_or_else(|| fallback.to_string(), |r| js::text(Some(r)));
            if js::truthy(js::field(&body, "unknown")) {
                return fail(format!("{tool}: this mail may already have gone out - {}. Do NOT ask again: the server checks the sent folder by itself, sends it again (once) only when the folder proves it did not leave (an Exchange mail is never resent by itself), and writes the outcome on the card.", reason("the server stopped while it was leaving")));
            }
            if js::truthy(js::field(&body, "refused")) {
                return fail(format!("{tool}: nothing was done - {}", reason("the person did not confirm")));
            }
            if js::truthy(js::field(&body, "pending")) {
                if let Some(h) = js::field(&body, "hold").filter(|h| js::truthy(Some(h))) {
                    hold = Some(h.clone());
                }
                progress.beat(leg + 1, "in attesa della conferma dell'umano");
                continue;
            }
            return Ok(body);
        }
        fail(format!("{tool}: nothing was sent - no confirmation after {} poll legs", self.timings.outbound_max_legs))
    }

    pub(crate) async fn send_mail(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let to = js::string(args, "to").map_or("", js::trim);
        let subject = js::string(args, "subject").unwrap_or("");
        let body = js::string(args, "body").unwrap_or("");
        if to.is_empty() {
            return fail("send_mail: 'to' (string) is required");
        }
        if js::trim(subject).is_empty() {
            return fail("send_mail: 'subject' (string) is required");
        }
        if js::trim(body).is_empty() {
            return fail("send_mail: 'body' (string) is required");
        }
        let key = match &self.args.call_id {
            Some(id) => id.clone(),
            None => uuid_v4()?,
        };
        let mut payload = Map::new();
        payload.insert("to".into(), json!(to));
        payload.insert("subject".into(), json!(subject));
        payload.insert("body".into(), json!(body));
        payload.insert("key".into(), json!(key));
        for name in ["cc", "account"] {
            if let Some(v) = js::string(args, name).map(js::trim).filter(|v| !v.is_empty()) {
                payload.insert(name.into(), json!(v));
            }
        }
        if let Some(a) = js::array(args, "attachments") {
            let kept: Vec<&str> = a.iter().filter_map(Value::as_str).filter(|a| !js::trim(a).is_empty()).collect();
            payload.insert("attachments".into(), json!(kept));
        }
        let res = self.poll_outbound("send_mail", &self.session_path("/outbound/mail"), payload, progress).await?;
        let traced = if js::truthy(js::field(&res, "traced")) { " A trace was left on the card." } else { "" };
        let id = js::field(&res, "messageId").filter(|v| js::truthy(Some(v))).map_or_else(String::new, |v| format!(" Message id: {}.", js::text(Some(v))));
        Ok(format!("sent from {} to {} - subject \"{}\".{id}{traced}", js::or(&res, "account", "?"), js::or(&res, "to", to), js::or(&res, "subject", subject)))
    }

    pub(crate) async fn google_call(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let word = |k: &str| js::string(args, k).map_or("", js::trim);
        let mut payload = Map::new();
        for name in ["service", "resource", "method"] {
            if word(name).is_empty() {
                return fail(format!("google_call: '{name}' (string) is required"));
            }
            payload.insert(name.into(), json!(word(name)));
        }
        if !word("subresource").is_empty() {
            payload.insert("subresource".into(), json!(word("subresource")));
        }
        for name in ["params", "body"] {
            if let Some(v) = js::some(args, name) {
                payload.insert(name.into(), v.clone());
            }
        }
        let res = self.poll_outbound("google_call", &self.session_path("/outbound/google"), payload, progress).await?;
        let output = js::or(&res, "output", "");
        let output = js::trim(&output);
        let call = js::or(&res, "call", word("method"));
        Ok(if output.is_empty() { format!("{call}: done, no output") } else { format!("{call}:\n{output}") })
    }
}

enum Lost {
    Gone { seconds: f64, attempts: usize, why: String },
    Refused(String),
}

impl Lost {
    fn said(self, tool: &str) -> String {
        match self {
            Lost::Gone { seconds, attempts, why } => format!("{tool}: lost contact with topics-app for {seconds}s over {attempts} attempts ({why})"),
            Lost::Refused(why) => why,
        }
    }
}

pub(crate) fn uuid_v4() -> Tool {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}
