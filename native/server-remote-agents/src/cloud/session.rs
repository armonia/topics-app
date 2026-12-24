//! A chat that lives in a cloud session: creates it, follows its events one turn
//! at a time, sends messages, answers permissions.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::sync::watch;

use super::api::{CloudApi, CloudError, CloudSource, CreateSession, Environment};
use super::events::{apply_event, content, text, PermissionAsk, TurnState};
use super::permission_policy::{decide_cloud_permission, PermissionVerdict};
use super::{js, lock, BoxFuture, Clock};
use crate::provider::{Event, EventSink};

/// The stop button of one turn.
#[derive(Clone)]
pub struct Aborter(Arc<watch::Sender<bool>>);

impl Default for Aborter {
    fn default() -> Self {
        Self(Arc::new(watch::channel(false).0))
    }
}

impl Aborter {
    pub fn abort(&self) {
        self.0.send_replace(true);
    }

    pub fn is_aborted(&self) -> bool {
        *self.0.borrow()
    }

    /// Two clones of the same button.
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    async fn sleep(&self, time: Duration) {
        let mut seen = self.0.subscribe();
        let _ = tokio::time::timeout(time, seen.wait_for(|stopped| *stopped)).await;
    }
}

pub type DecidePermission = Arc<dyn Fn(PermissionAsk) -> BoxFuture<PermissionVerdict> + Send + Sync>;

#[derive(Clone)]
pub struct CloudTurnOptions {
    pub source: CloudSource,
    pub delivery_branch: String,
    pub model: String,
    pub effort: Option<String>,
    pub title: Option<String>,
    /// Decides a permission. Without it: the shared card policy.
    pub on_permission: Option<DecidePermission>,
    /// Polling interval while the turn is working (default 2 s).
    pub poll: Option<Duration>,
    /// A turn with no new events for this long = stalled (default 15 min).
    pub stall_ms: Option<i64>,
    pub abort: Aborter,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Done,
    Error,
    /// Polling no longer sees anything: never a delivery.
    Stalled,
    Aborted,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTurnResult {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivered_url: Option<String>,
    pub outcome: Outcome,
}

struct Session {
    sid: String,
    pin: Option<String>,
    cursor: Mutex<Option<String>>,
}

impl Session {
    fn cursor(&self) -> Option<String> {
        lock(&self.cursor).clone()
    }

    fn seen(&self, last: Option<String>) {
        if last.is_some() {
            *lock(&self.cursor) = last;
        }
    }
}

/// Passes everything on and remembers that the turn ended badly.
struct Watched<'a> {
    sink: &'a dyn EventSink,
    failed: AtomicBool,
}

impl EventSink for Watched<'_> {
    fn emit(&self, event: Event) {
        if matches!(event, Event::Error { .. }) {
            self.failed.store(true, Ordering::Relaxed);
        }
        self.sink.emit(event);
    }
}

pub struct CloudSessionRunner {
    api: Arc<CloudApi>,
    now: Clock,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    environment: Mutex<Option<Environment>>,
}

impl CloudSessionRunner {
    pub fn new(api: Arc<CloudApi>, now: Clock) -> Self {
        Self { api, now, sessions: Mutex::default(), environment: Mutex::default() }
    }

    async fn environment(&self) -> Result<Environment, CloudError> {
        let known = lock(&self.environment).clone();
        if let Some(env) = known {
            return Ok(env);
        }
        let env = self.api.default_environment_id(None).await?;
        *lock(&self.environment) = Some(env.clone());
        Ok(env)
    }

    /// One turn: the first creates the session, later ones write to it.
    pub async fn send_turn(&self, session_key: &str, message: &str, sink: &dyn EventSink, o: &CloudTurnOptions) -> Result<CloudTurnResult, CloudError> {
        let known = lock(&self.sessions).get(session_key).cloned();
        let session = match known {
            Some(s) => {
                // The new turn starts after the last event of the old one.
                self.drain(&s).await?;
                self.api.send_message(&s.sid, message, s.pin.as_deref()).await?;
                s
            }
            None => {
                let env = self.environment().await?;
                let input = CreateSession {
                    title: o.title.clone().unwrap_or_else(|| js::head(message, 60)),
                    prompt: message.to_owned(),
                    source: o.source.clone(),
                    extra_sources: Vec::new(),
                    delivery_branch: o.delivery_branch.clone(),
                    model: o.model.clone(),
                    effort: o.effort.clone(),
                    environment_id: env.id,
                };
                let sid = self.api.create_session(&input, env.account.as_deref()).await?;
                let s = Arc::new(Session { sid, pin: env.account, cursor: Mutex::default() });
                lock(&self.sessions).insert(session_key.to_owned(), s.clone());
                s
            }
        };
        self.follow(&session, sink, o).await
    }

    async fn drain(&self, s: &Session) -> Result<(), CloudError> {
        loop {
            let page = self.api.events(&s.sid, s.cursor().as_deref(), s.pin.as_deref()).await?;
            s.seen(page.last_id);
            if !page.has_more {
                return Ok(());
            }
        }
    }

    async fn follow(&self, s: &Session, sink: &dyn EventSink, o: &CloudTurnOptions) -> Result<CloudTurnResult, CloudError> {
        let poll = o.poll.unwrap_or(Duration::from_secs(2));
        let stall_ms = o.stall_ms.unwrap_or(15 * 60_000);
        let mut st = TurnState::default();
        let mut last_news = (self.now)();
        let watched = Watched { sink, failed: AtomicBool::new(false) };
        let end = |outcome, branch: Option<&String>, url: Option<&String>| CloudTurnResult {
            session_id: s.sid.clone(),
            delivered_branch: branch.cloned(),
            delivered_url: url.cloned(),
            outcome,
        };

        while !st.done {
            if o.abort.is_aborted() {
                return Ok(end(Outcome::Aborted, None, None));
            }
            let page = match self.api.events(&s.sid, s.cursor().as_deref(), s.pin.as_deref()).await {
                Ok(page) => page,
                Err(e @ CloudError::Malformed(_)) => return Err(e),
                // A network error does not end the turn: it counts as silence, up to the stall.
                Err(_) => Default::default(),
            };
            s.seen(page.last_id);
            if !page.data.is_empty() {
                last_news = (self.now)();
            }
            let mut asks = Vec::new();
            for ev in &page.data {
                // The echo of the message just sent is not an event of the turn.
                if text(ev, "type") == Some("user") && content(ev).is_some_and(|c| c.is_string()) {
                    continue;
                }
                asks.extend(apply_event(ev, &mut st, &watched));
            }
            for ask in asks {
                let request_id = ask.request_id.clone();
                let verdict = match &o.on_permission {
                    Some(decide) => decide(ask).await,
                    None => decide_cloud_permission(&ask.tool_name),
                };
                self.api.respond_permission(&s.sid, &request_id, verdict.allow, verdict.message.as_deref(), s.pin.as_deref()).await?;
            }
            if st.done {
                break;
            }
            if (self.now)() - last_news > stall_ms {
                return Ok(end(Outcome::Stalled, st.delivered_branch.as_ref(), None));
            }
            if !page.has_more {
                o.abort.sleep(poll).await;
            }
        }
        let outcome = if watched.failed.load(Ordering::Relaxed) { Outcome::Error } else { Outcome::Done };
        Ok(end(outcome, st.delivered_branch.as_ref(), st.delivered_url.as_ref()))
    }
}
