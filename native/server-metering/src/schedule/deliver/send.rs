//! `deliver/send.ts`: one text through the adapter, once. Repeated only when the
//! adapter exits by itself with a failure, three times at most.

use std::collections::BTreeMap;
use std::sync::Arc;

use crate::schedule::agent::Store;
use crate::schedule::deliver::adapter::{adapter_call, AdapterRunner, AdapterValues};
use crate::schedule::deliver::registry;
use crate::schedule::deliver::settings::{parse_delivery_settings, AdapterConfig, DeliverySettings, Destination, OWNER_ALERT_ENV};
use crate::schedule::ports::ScheduleHost;
use crate::schedule::store::Fail;
use crate::schedule::time::{js_head, js_trim};

pub const MAX_ATTEMPTS: u32 = 3;
const RETRY_DELAY_MS: u64 = 2_000;

#[derive(Debug, Clone)]
pub struct SendRequest {
    pub key: String,
    pub kind: String,
    pub text: String,
    pub destination: Destination,
    pub title: String,
    pub job_id: String,
    pub run_id: String,
}

fn takes_destination(adapter: &AdapterConfig) -> bool {
    let env = adapter.env.values().filter_map(|v| v.as_str());
    adapter.argv.iter().map(String::as_str).chain(env).any(|item| ["{channel}", "{chat}", "{thread}"].iter().any(|p| item.contains(p)))
}

pub struct Sender {
    pub host: Arc<dyn ScheduleHost>,
    pub runner: Arc<dyn AdapterRunner>,
    /// What a child process inherits.
    pub env: BTreeMap<String, String>,
    pub wait: Box<dyn Fn(u64) + Send + Sync>,
}

impl Sender {
    /// Read at every use: the person changes the setting while the app runs.
    pub fn settings(&self) -> DeliverySettings {
        parse_delivery_settings(self.host.delivery_setting().as_deref(), self.env.get(OWNER_ALERT_ENV).map(String::as_str))
    }

    fn state_of(&self, store: &dyn Store, key: &str, fallback: &str) -> Result<String, Fail> {
        let mut state = fallback.to_string();
        store.with(&mut |db| {
            if let Some(row) = registry::get(db, key)? {
                state = row.state;
            }
            Ok(())
        })?;
        Ok(state)
    }

    fn finish(&self, store: &dyn Store, key: &str, state: &str, detail: Option<&str>) -> Result<(), Fail> {
        store.with(&mut |db| registry::finish(db, key, state, detail, self.host.now_ms()).map(drop))
    }

    /// The state the send ended in; a key already claimed returns the state it has.
    /// The database is taken only around each write, never while the adapter runs.
    pub fn send(&self, store: &dyn Store, request: &SendRequest) -> Result<String, Fail> {
        // Quiet mode claims no key and sends nothing.
        if self.host.quiet("owner channel delivery") {
            return Ok("not_delivered".into());
        }
        let refuse = |detail: &str| -> Result<String, Fail> {
            store.with(&mut |db| registry::record(db, &request.key, &request.kind, "not_delivered", detail, self.host.now_ms()).map(drop))?;
            self.state_of(store, &request.key, "not_delivered")
        };
        let Some(adapter) = self.settings().adapter else { return refuse("No delivery adapter is configured.") };
        let d = &request.destination;
        if !(d.channel.is_empty() && d.chat.is_empty() && d.thread.is_empty()) && !takes_destination(&adapter) {
            return refuse("The adapter has no {channel}, {chat} or {thread} placeholder, so it cannot be told the destination this job names.");
        }
        let mut claimed = false;
        store.with(&mut |db| {
            claimed = registry::claim(db, &request.key, &request.kind, self.host.now_ms())?;
            Ok(())
        })?;
        if !claimed {
            return self.state_of(store, &request.key, "unknown");
        }
        let values = AdapterValues {
            destination: request.destination.clone(),
            title: request.title.clone(),
            job_id: request.job_id.clone(),
            run_id: request.run_id.clone(),
            key: request.key.clone(),
        };
        let mut detail = String::new();
        for attempt in 1..=MAX_ATTEMPTS {
            if attempt > 1 {
                (self.wait)(RETRY_DELAY_MS * u64::from(attempt - 1));
            }
            store.with(&mut |db| registry::begin_attempt(db, &request.key, self.host.now_ms()).map(drop))?;
            match adapter_call(&adapter, &values, &request.text, &self.env).and_then(|call| self.runner.run(&call)) {
                Ok(result) => {
                    // A timeout or a signal is not a refusal: it may have gone out.
                    if result.timed_out || result.signal.is_some() {
                        let why = if result.timed_out { "went over its time limit".to_string() } else { format!("was stopped by {}", result.signal.unwrap_or_default()) };
                        self.finish(store, &request.key, "unknown", Some(&format!("The adapter {why}: it may have gone out.")))?;
                        return Ok("unknown".into());
                    }
                    if result.exit_code == 0 {
                        self.finish(store, &request.key, "delivered", None)?;
                        return Ok("delivered".into());
                    }
                    let last = js_trim(&result.stderr).split('\n').next_back().unwrap_or("");
                    detail = js_head(&format!("Exit code {}: {last}", result.exit_code), 300).to_string();
                }
                Err(error) => detail = js_head(&error, 300).to_string(),
            }
        }
        self.finish(store, &request.key, "delivery_failed", Some(&detail))?;
        Ok("delivery_failed".into())
    }
}
