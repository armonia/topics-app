//! `scripts/mail-adapters/lib/gmail-adapter.ts` and `gmail-watch.ts`.

use std::sync::Arc;

use serde_json::{json, Value};

use super::abort::Abort;
use super::address::{addresses_of, sender_address_of};
use super::contract::{AdapterError, ContractMessage, ListAdapter, ListRequest, ListResponse};
use super::js::{self, iso_time, str_of, trim};
use crate::ports::inbox::{BoxFuture, Gws, HttpPost, PubsubPull};

pub const OVERLAP_MS: i64 = 60_000;
const MAX_PAGES: usize = 20;
const PAGE_SIZE: usize = 500;
const CHUNK: usize = 25;
const PARALLEL_GETS: usize = 5;
const HEADERS: [&str; 7] = ["From", "To", "Subject", "Message-ID", "In-Reply-To", "Date", "Authentication-Results"];

fn header_of(message: &Value, name: &str) -> String {
    message["payload"]["headers"]
        .as_array()
        .and_then(|headers| headers.iter().find(|h| h["name"].as_str().is_some_and(|n| n.to_lowercase() == name.to_lowercase())))
        .map(|h| trim(str_of(h.get("value"))).to_string())
        .unwrap_or_default()
}

fn to_contract(message: &Value) -> Result<ContractMessage, AdapterError> {
    let id = str_of(message.get("id")).to_string();
    let internal = js::number_of(message.get("internalDate"));
    if id.is_empty() || !internal.is_finite() || internal.abs() > 8.64e15 {
        return Err(AdapterError("a Gmail message has no id or internalDate".into()));
    }
    let present = |name: &str| Some(header_of(message, name)).filter(|v| !v.is_empty());
    let from = header_of(message, "From");
    let sender = sender_address_of(&from);
    Ok(ContractMessage {
        id,
        thread_id: message.get("threadId").and_then(Value::as_str).map(str::to_string),
        message_id: present("Message-ID"),
        in_reply_to: present("In-Reply-To"),
        from: if sender.is_empty() { trim(&from).to_string() } else { sender },
        to: addresses_of(&header_of(message, "To")),
        subject: header_of(message, "Subject"),
        snippet: str_of(message.get("snippet")).to_string(),
        auth_results: present("Authentication-Results"),
        sent_at: present("Date").and_then(|d| js::date_parse(&d)).map(iso_time),
        received_at: iso_time(internal.trunc() as i64),
    })
}

/// Where a call starts: the query's lower bound, and the last id of a catch-up.
fn start_of(request: &ListRequest) -> (f64, Option<String>) {
    let cursor = request.cursor.clone().unwrap_or_default();
    if let Some((from, last)) = cursor.split_once('@') {
        if !from.is_empty() && from.bytes().all(|b| b.is_ascii_digit()) && !last.is_empty() && !last.contains(['\n', '\r']) {
            return (js::number_of_text(from), Some(last.to_string()));
        }
    }
    let number = js::number_of_text(&cursor);
    if !cursor.is_empty() && number.is_finite() {
        return (number - OVERLAP_MS as f64, None);
    }
    (request.since_ms as f64, None)
}

pub struct GmailList {
    pub gws: Arc<dyn Gws>,
}

impl GmailList {
    async fn run(&self, request: ListRequest) -> Result<ListResponse, AdapterError> {
        let (from_ms, last_id) = start_of(&request);
        let q = format!("after:{}", js::stringify(&json!((from_ms / 1000.0).floor().max(0.0))));
        let mut ids: Vec<String> = Vec::new();
        let mut page_token: Option<String> = None;
        for page in 0.. {
            if page >= MAX_PAGES {
                return Err(AdapterError("the window has more pages than the adapter reads".into()));
            }
            let mut params = json!({ "userId": "me", "q": q, "maxResults": PAGE_SIZE });
            if let Some(token) = &page_token {
                params["pageToken"] = json!(token);
            }
            let answer = self.gws.call("list", params).await.map_err(AdapterError)?;
            if let Some(list) = answer["messages"].as_array() {
                ids.extend(list.iter().filter_map(|m| js::non_empty(m.get("id"))));
            }
            page_token = js::non_empty(answer.get("nextPageToken"));
            if page_token.is_none() {
                break;
            }
        }
        ids.reverse();
        // An id that is gone restarts the fixed query from its oldest end.
        let start = last_id.as_ref().and_then(|last| ids.iter().position(|id| id == last)).map_or(0, |i| i + 1);
        let size = request.limit.clamp(1, CHUNK);
        let chunk: Vec<String> = ids.iter().skip(start).take(size).cloned().collect();
        let more = start + size < ids.len();
        let mut messages = Vec::with_capacity(chunk.len());
        for group in chunk.chunks(PARALLEL_GETS) {
            let mut running = Vec::new();
            for id in group {
                let (gws, params) = (self.gws.clone(), json!({ "userId": "me", "id": id, "format": "metadata", "metadataHeaders": HEADERS }));
                running.push(tokio::spawn(async move { gws.call("get", params).await }));
            }
            for task in running {
                let answer = task.await.map_err(|e| AdapterError(e.to_string()))?.map_err(AdapterError)?;
                messages.push(to_contract(&answer)?);
            }
        }
        messages.sort_by_key(|m| js::date_parse(&m.received_at));
        if more {
            let last = chunk.last().cloned().unwrap_or_else(|| "undefined".into());
            let cursor = format!("{}@{last}", js::stringify(&json!(from_ms)));
            return Ok(ListResponse { messages, cursor: Some(cursor), more: true, expired: false });
        }
        let newest = messages.last().and_then(|m| js::date_parse(&m.received_at)).map(|n| n as f64);
        let previous = request.cursor.as_deref().filter(|c| last_id.is_none() && !c.is_empty()).map(js::number_of_text).filter(|n| n.is_finite());
        // An empty last chunk of a catch-up keeps its query start.
        let fallback = previous.or_else(|| last_id.as_ref().map(|_| from_ms + OVERLAP_MS as f64));
        let text = |n: f64| js::stringify(&json!(n));
        let cursor = match newest {
            None => fallback.map(text).or(request.cursor),
            Some(newest) => Some(text(previous.unwrap_or(newest).max(newest))),
        };
        Ok(ListResponse { messages, cursor, more: false, expired: false })
    }
}

impl ListAdapter for GmailList {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>> {
        Box::pin(self.run(request))
    }
}

pub const RENEW_MS: i64 = 24 * 60 * 60 * 1000;
pub const IDLE_MS: u64 = 1000;

pub struct GmailWatch<'a> {
    /// `users.watch` on the topic (idempotent).
    pub start_watch: &'a (dyn Fn() -> BoxFuture<'static, Result<(), String>> + Send + Sync),
    pub pubsub: &'a dyn PubsubPull,
    pub on_bell: &'a (dyn Fn() + Send + Sync),
    pub abort: Abort,
    pub now: &'a (dyn Fn() -> i64 + Send + Sync),
    pub renew_ms: i64,
    pub idle_ms: u64,
}

/// Runs until the abort; a failed call ends it with the error.
pub async fn run_gmail_watch(options: GmailWatch<'_>) -> Result<(), String> {
    let mut renewed_at: Option<i64> = None;
    while !options.abort.aborted() {
        if renewed_at.is_none_or(|at| (options.now)() - at >= options.renew_ms) {
            (options.start_watch)().await?;
            renewed_at = Some((options.now)());
        }
        let pulled = tokio::select! {
            () = options.abort.wait() => return Ok(()),
            pulled = options.pubsub.pull() => pulled,
        };
        let ack_ids = match pulled {
            Ok(ids) => ids,
            Err(_) if options.abort.aborted() => return Ok(()),
            Err(error) => return Err(error),
        };
        if ack_ids.is_empty() {
            options.abort.sleep(options.idle_ms).await;
            continue;
        }
        // Ring first: an ack that fails only brings the same notification again.
        (options.on_bell)();
        options.pubsub.ack(&ack_ids).await?;
    }
    Ok(())
}

/// The Pub/Sub REST pull and acknowledge calls, with a bearer token from the caller.
pub struct PubsubHttp {
    pub subscription: String,
    pub token: Box<dyn Fn() -> BoxFuture<'static, Result<String, String>> + Send + Sync>,
    pub http: Arc<dyn HttpPost>,
}

impl PubsubHttp {
    async fn call(&self, verb: &str, body: Value) -> Result<Value, String> {
        let headers = vec![("authorization".into(), format!("Bearer {}", (self.token)().await?)), ("content-type".into(), "application/json".into())];
        let url = format!("https://pubsub.googleapis.com/v1/{}:{verb}", self.subscription);
        let (status, answer) = self.http.post(url, headers, js::stringify(&body)).await?;
        if !(200..300).contains(&status) {
            return Err(format!("pubsub {verb} answered {status}"));
        }
        serde_json::from_str(&answer).map_err(|e| e.to_string())
    }
}

impl PubsubPull for PubsubHttp {
    fn pull(&self) -> BoxFuture<'_, Result<Vec<String>, String>> {
        Box::pin(async move {
            let answer = self.call("pull", json!({ "maxMessages": 100 })).await?;
            Ok(answer["receivedMessages"].as_array().map(|list| list.iter().filter_map(|m| js::non_empty(m.get("ackId"))).collect()).unwrap_or_default())
        })
    }

    fn ack<'a>(&'a self, ack_ids: &'a [String]) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move { self.call("acknowledge", json!({ "ackIds": ack_ids })).await.map(|_| ()) })
    }
}
