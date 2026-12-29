//! One pane's browser context: its page and what the page told us so far.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::cdp::{lock, Connection};
use crate::engine::*;
use crate::launch::Launched;
use crate::page::Page;

pub const MAX_CONSOLE: usize = 100;
pub const MAX_NETWORK: usize = 500;
pub const MAX_DOM_INCREMENTALS: usize = 4000;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Debug, Clone, Default)]
pub struct NetworkEntry {
    request: String,
    pub started_at: u64,
    pub method: String,
    pub url: String,
    pub resource_type: String,
    pub status: Option<i64>,
    pub duration_ms: Option<u64>,
    pub failure: Option<String>,
}

impl NetworkEntry {
    /// Bun's key order: the request fields, then the outcome.
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "startedAt": self.started_at, "method": self.method, "url": self.url, "resourceType": self.resource_type });
        if let Some(s) = self.status {
            v["status"] = json!(s);
        }
        if let Some(f) = &self.failure {
            v["failure"] = json!(f);
        }
        if let Some(d) = self.duration_ms {
            v["durationMs"] = json!(d);
        }
        v
    }
}

/// Meta, FullSnapshot and the incrementals since, for late joiners.
#[derive(Default)]
pub struct DomBuffer {
    pub meta: Option<Value>,
    pub full: Option<Value>,
    pub incremental: VecDeque<Value>,
}

impl DomBuffer {
    pub fn push(&mut self, event: Value) {
        match event.get("type").and_then(Value::as_i64) {
            Some(4) => self.meta = Some(event),
            Some(2) => {
                self.full = Some(event);
                self.incremental.clear();
            }
            _ => {
                self.incremental.push_back(event);
                if self.incremental.len() > MAX_DOM_INCREMENTALS {
                    self.incremental.pop_front();
                }
            }
        }
    }

    pub fn bootstrap(&self) -> Vec<Value> {
        self.meta.iter().chain(self.full.iter()).chain(self.incremental.iter()).cloned().collect()
    }
}

#[derive(Default)]
pub struct Data {
    pub url: String,
    pub title: String,
    pub created_at: String,
    pub last_activity: u64,
    pub console: VecDeque<ConsoleMessage>,
    pub network: VecDeque<NetworkEntry>,
    pub dialog: Option<DialogInfo>,
    pub viewport: Option<Viewport>,
    /// `(can go back, can go forward)` once the history has been read.
    pub history: Option<(bool, bool)>,
    pub published_history: Option<(String, bool, bool)>,
    pub origins: BTreeSet<String>,
    pub dom: DomBuffer,
    /// Frames of this page, to route browser-level download events.
    pub frames: BTreeSet<String>,
    pub downloads: HashMap<String, (String, String, std::path::PathBuf)>,
    console_tokens: f64,
    console_refill: u64,
}

impl Data {
    pub fn new(now: u64) -> Self {
        Self { url: "about:blank".into(), last_activity: now, console_tokens: 10.0, console_refill: now, ..Self::default() }
    }

    /// log/info/debug reach the viewers at 10 a second, errors always.
    pub fn take_console_token(&mut self, now: u64) -> bool {
        self.console_tokens = (self.console_tokens + now.saturating_sub(self.console_refill) as f64 / 100.0).min(10.0);
        self.console_refill = now;
        if self.console_tokens < 1.0 {
            return false;
        }
        self.console_tokens -= 1.0;
        true
    }

    pub fn request_started(&mut self, request: &str, method: &str, url: &str, resource_type: &str) {
        self.network.push_back(NetworkEntry {
            request: request.to_owned(),
            started_at: now_ms(),
            method: method.to_owned(),
            url: url.to_owned(),
            resource_type: resource_type.to_owned(),
            ..NetworkEntry::default()
        });
        while self.network.len() > MAX_NETWORK {
            self.network.pop_front();
        }
    }

    pub fn request_done(&mut self, request: &str, status: Option<i64>, failure: Option<String>) {
        let Some(e) = self.network.iter_mut().rev().find(|e| e.request == request && e.status.is_none() && e.failure.is_none()) else { return };
        e.status = status;
        e.failure = failure;
        e.duration_ms = Some(now_ms().saturating_sub(e.started_at));
    }
}

#[derive(Default)]
pub struct Cast {
    pub running: bool,
    pub options: ScreencastOptions,
    pub viewers: Vec<(u64, mpsc::Sender<Frame>)>,
    /// The latest frame, for a viewer that joins: a still page sends no other.
    pub last: Option<Frame>,
}

pub enum Owner {
    /// A browser context of ours in a browser we launched.
    Ours { browser: Arc<Launched>, context: String },
    /// A tab in the sidecar's own profile: never close anything but the tab.
    Sidecar,
}

pub struct Context {
    pub id: String,
    pub page: Page,
    pub owner: Owner,
    pub data: Mutex<Data>,
    pub cast: tokio::sync::Mutex<Cast>,
    pub casting: AtomicBool,
    pub device_scale_factor: f64,
    pub persist_cookies: bool,
    pub history_lock: tokio::sync::Mutex<()>,
    pub dom_bound: AtomicBool,
    pub dom_emit: AtomicBool,
    pub saved_activity: AtomicU64,
}

impl Context {
    pub fn connection(&self) -> &Arc<Connection> {
        &self.page.conn
    }

    pub fn browser_context(&self) -> Option<&str> {
        match &self.owner {
            Owner::Ours { context, .. } => Some(context),
            Owner::Sidecar => None,
        }
    }

    pub fn is_sidecar(&self) -> bool {
        matches!(self.owner, Owner::Sidecar)
    }

    pub fn touch(&self) {
        lock(&self.data).last_activity = now_ms();
    }

    pub fn is_dead(&self) -> bool {
        self.page.is_closed()
    }

    pub fn url(&self) -> String {
        lock(&self.data).url.clone()
    }

    pub fn dom_emitting(&self) -> bool {
        self.dom_emit.load(Ordering::SeqCst)
    }
}
