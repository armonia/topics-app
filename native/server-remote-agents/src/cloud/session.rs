//! One chat in a cloud session (`claude-cloud/session.ts`): creates it, follows
//! the events, writes to it, answers its permission requests.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::watch;

use super::api::{CloudApi, CloudError, NewSession};
use super::events::{apply, decide_permission, Ask, TurnState};
use crate::provider::{Event, EventSink};
use crate::util::lock;

#[derive(Debug, Clone, Copy)]
pub struct Timings {
    /// Polling interval while the turn works.
    pub poll: Duration,
    /// A turn with no new events for this long is stalled.
    pub stall: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self { poll: Duration::from_secs(2), stall: Duration::from_secs(15 * 60) }
    }
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Done,
    Error,
    Stalled,
    Aborted,
}

struct Session {
    id: String,
    cursor: Option<String>,
    pin: Option<String>,
}

pub struct Runner {
    pub api: CloudApi,
    pub timings: Timings,
    sessions: Mutex<HashMap<String, Arc<tokio::sync::Mutex<Session>>>>,
    environment: tokio::sync::Mutex<Option<(String, Option<String>)>>,
}

impl Runner {
    pub fn new(api: CloudApi, timings: Timings) -> Self {
        Self { api, timings, sessions: Mutex::default(), environment: tokio::sync::Mutex::default() }
    }

    /// One turn: the first creates the session, later ones write to it.
    pub async fn turn(
        &self,
        session_key: &str,
        message: &str,
        sink: &Arc<dyn EventSink>,
        mut new: NewSession,
        aborted: &mut watch::Receiver<bool>,
    ) -> Result<Outcome, CloudError> {
        let known = lock(&self.sessions).get(session_key).cloned();
        let session = match known {
            Some(session) => {
                {
                    let mut s = session.lock().await;
                    // Skip old events: the turn starts after the last one seen.
                    self.drain(&mut s).await?;
                    self.api.send_message(&s.id, message, s.pin.as_deref()).await?;
                }
                session
            }
            None => {
                let (environment, pin) = {
                    let mut environment = self.environment.lock().await;
                    match environment.clone() {
                        Some(found) => found,
                        None => {
                            let found = self.api.default_environment(None).await?;
                            *environment = Some(found.clone());
                            found
                        }
                    }
                };
                new.environment_id = environment;
                let id = self.api.create_session(&new, pin.as_deref()).await?;
                let session = Arc::new(tokio::sync::Mutex::new(Session { id, cursor: None, pin }));
                lock(&self.sessions).insert(session_key.into(), session.clone());
                session
            }
        };
        self.follow(&session, sink, aborted).await
    }

    async fn drain(&self, session: &mut Session) -> Result<(), CloudError> {
        loop {
            let page = self.api.events(&session.id, session.cursor.as_deref(), session.pin.as_deref()).await?;
            // A page that claims more but moves nothing would loop for ever.
            let moved = page.last_id.is_some() && page.last_id != session.cursor;
            if page.last_id.is_some() {
                session.cursor = page.last_id;
            }
            if !page.has_more || !moved {
                return Ok(());
            }
        }
    }

    async fn follow(&self, session: &tokio::sync::Mutex<Session>, sink: &Arc<dyn EventSink>, aborted: &mut watch::Receiver<bool>) -> Result<Outcome, CloudError> {
        let (id, pin) = {
            let s = session.lock().await;
            (s.id.clone(), s.pin.clone())
        };
        let (id, pin) = (id.as_str(), pin.as_deref());
        let mut state = TurnState::default();
        let mut last_news = Instant::now();
        let mut failed = false;
        let mut asks: Vec<Ask> = Vec::new();
        while !state.done {
            if *aborted.borrow() {
                return Ok(Outcome::Aborted);
            }
            // A network error does not end the turn: it counts as silence.
            let cursor = session.lock().await.cursor.clone();
            let page = self.api.events(id, cursor.as_deref(), pin).await.unwrap_or_default();
            if page.last_id.is_some() {
                session.lock().await.cursor = page.last_id.clone();
            }
            if !page.data.is_empty() {
                last_news = Instant::now();
            }
            for event in &page.data {
                // The echo of the message just sent is not an event of the turn.
                if event["type"] == "user" && matches!(event["message"]["content"], Value::String(_)) {
                    continue;
                }
                let mut emit = |e: Event| {
                    failed |= matches!(e, Event::Error { .. });
                    sink.emit(e);
                };
                apply(event, &mut state, &mut emit, &mut asks);
            }
            for ask in asks.drain(..) {
                let (allow, why) = decide_permission(&ask.tool_name);
                self.api.respond_permission(id, &ask.request_id, allow, why, pin).await?;
            }
            if state.done {
                break;
            }
            if last_news.elapsed() > self.timings.stall {
                return Ok(Outcome::Stalled);
            }
            if !page.has_more {
                tokio::select! {
                    _ = tokio::time::sleep(self.timings.poll) => {}
                    _ = aborted.wait_for(|a| *a) => {}
                }
            }
        }
        Ok(if failed { Outcome::Error } else { Outcome::Done })
    }
}
