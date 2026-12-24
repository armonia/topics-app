//! The desktop app's native pane as the source of the DOM mirror
//! (`server/lib/native-dom-host.ts`). Pure: the host's `send` is injected.

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::dom_resource_rewrite::rewrite_dom_event_resources;

/// Server -> host pane.
#[derive(Debug, Clone, PartialEq)]
pub enum HostCommand {
    DomStart,
    DomStop,
    DomSnapshot,
    Input { action: String, payload: Value },
    Nav { action: String, url: Option<String> },
    /// The viewport command of another module, passed through as it is.
    Viewport(Value),
}

impl HostCommand {
    pub fn to_json(&self) -> Value {
        match self {
            HostCommand::DomStart => json!({"type":"host_dom_start"}),
            HostCommand::DomStop => json!({"type":"host_dom_stop"}),
            HostCommand::DomSnapshot => json!({"type":"host_dom_snapshot"}),
            HostCommand::Input { action, payload } => json!({"type":"host_input","action":action,"payload":payload}),
            HostCommand::Nav { action, url: Some(url) } => json!({"type":"host_nav","action":action,"url":url}),
            HostCommand::Nav { action, url: None } => json!({"type":"host_nav","action":action}),
            HostCommand::Viewport(v) => v.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct HostPage {
    pub url: String,
    pub title: Option<String>,
    pub can_go_back: Option<bool>,
    pub can_go_forward: Option<bool>,
}

impl HostPage {
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("url".into(), self.url.clone().into());
        if let Some(title) = &self.title {
            out.insert("title".into(), title.clone().into());
        }
        if let Some(back) = self.can_go_back {
            out.insert("canGoBack".into(), back.into());
        }
        if let Some(forward) = self.can_go_forward {
            out.insert("canGoForward".into(), forward.into());
        }
        Value::Object(out)
    }
}

/// Host pane -> server.
#[derive(Debug, Clone, PartialEq)]
pub enum HostFrame {
    NativeDomHost { used: bool },
    DomEvents { events: Vec<Value> },
    DomEventsChunk { id: String, index: serde_json::Number, total: serde_json::Number, data: String },
    LocalUse,
    Page(HostPage),
}

impl HostFrame {
    pub fn to_json(&self) -> Value {
        match self {
            HostFrame::NativeDomHost { used: true } => json!({"type":"native_dom_host","used":true}),
            HostFrame::NativeDomHost { used: false } => json!({"type":"native_dom_host"}),
            HostFrame::DomEvents { events } => json!({"type":"host_dom_events","events":events}),
            HostFrame::DomEventsChunk { id, index, total, data } => {
                json!({"type":"host_dom_events_chunk","id":id,"index":index,"total":total,"data":data})
            }
            HostFrame::LocalUse => json!({"type":"host_local_use"}),
            HostFrame::Page(page) => {
                let mut out = Map::new();
                out.insert("type".into(), "host_page".into());
                if let Value::Object(fields) = page.to_json() {
                    out.extend(fields);
                }
                Value::Object(out)
            }
        }
    }
}

/// Classify a raw frame from a browser socket; `None` when it is not a host frame.
pub fn parse_host_frame(raw: &Value) -> Option<HostFrame> {
    let text = |k: &str| raw.get(k).and_then(Value::as_str).map(str::to_owned);
    match raw.get("type")?.as_str()? {
        "native_dom_host" => Some(HostFrame::NativeDomHost { used: raw.get("used") == Some(&Value::Bool(true)) }),
        "host_local_use" => Some(HostFrame::LocalUse),
        "host_dom_events" => Some(HostFrame::DomEvents { events: raw.get("events")?.as_array()?.clone() }),
        "host_dom_events_chunk" => Some(HostFrame::DomEventsChunk {
            id: text("id")?,
            index: raw.get("index")?.as_number()?.clone(),
            total: raw.get("total")?.as_number()?.clone(),
            data: text("data")?,
        }),
        "host_page" => Some(HostFrame::Page(HostPage {
            url: text("url")?,
            title: text("title"),
            can_go_back: raw.get("canGoBack").and_then(Value::as_bool),
            can_go_forward: raw.get("canGoForward").and_then(Value::as_bool),
        })),
        _ => None,
    }
}

/// Incrementals kept after the last FullSnapshot.
pub const MAX_HOST_INCREMENTALS: usize = 4000;
const META: f64 = 4.0;
const FULL_SNAPSHOT: f64 = 2.0;

/// Sends one command to a host; `false` when it could not.
pub type HostSend = Box<dyn FnMut(&HostCommand) -> bool + Send>;

struct HostEntry {
    owner: u64,
    send: HostSend,
    recording: bool,
    meta: Option<Value>,
    full: Option<Value>,
    increments: Vec<Value>,
    overflowed: bool,
    snapshot_pending: bool,
}

impl HostEntry {
    fn clear_buffer(&mut self) {
        self.meta = None;
        self.full = None;
        self.increments = Vec::new();
        self.overflowed = false;
        self.snapshot_pending = false;
    }
}

/// `owner` identifies the socket of the host.
pub struct DomHostRegistry {
    hosts: HashMap<String, HostEntry>,
    pages: HashMap<String, HostPage>,
    sharing: HashMap<String, bool>,
    max_increments: usize,
}

impl Default for DomHostRegistry {
    fn default() -> Self {
        Self::new(MAX_HOST_INCREMENTALS)
    }
}

impl DomHostRegistry {
    pub fn new(max_increments: usize) -> Self {
        Self { hosts: HashMap::new(), pages: HashMap::new(), sharing: HashMap::new(), max_increments }
    }

    fn own(&mut self, context_id: &str, owner: u64) -> Option<&mut HostEntry> {
        self.hosts.get_mut(context_id).filter(|h| h.owner == owner)
    }

    pub fn declare(&mut self, context_id: &str, owner: u64, send: HostSend) {
        let entry = HostEntry {
            owner,
            send,
            recording: false,
            meta: None,
            full: None,
            increments: Vec::new(),
            overflowed: false,
            snapshot_pending: false,
        };
        self.hosts.insert(context_id.to_owned(), entry);
    }

    pub fn withdraw(&mut self, context_id: &str, owner: u64) -> bool {
        let owned = self.is_host(context_id, owner);
        if owned {
            self.hosts.remove(context_id);
        }
        owned
    }

    pub fn is_hosting(&self, context_id: &str) -> bool {
        self.hosts.contains_key(context_id)
    }

    pub fn is_host(&self, context_id: &str, owner: u64) -> bool {
        self.hosts.get(context_id).is_some_and(|h| h.owner == owner)
    }

    pub fn is_sharing(&self, context_id: &str) -> bool {
        self.sharing.get(context_id) != Some(&false)
    }

    pub fn set_sharing(&mut self, context_id: &str, enabled: bool) {
        self.sharing.insert(context_id.to_owned(), enabled);
        if !enabled {
            if let Some(h) = self.hosts.get_mut(context_id) {
                h.recording = false;
                h.clear_buffer();
                (h.send)(&HostCommand::DomStop);
            }
        }
    }

    pub fn set_wanted(&mut self, context_id: &str, wanted: bool) {
        if !self.is_sharing(context_id) && wanted {
            return;
        }
        let Some(h) = self.hosts.get_mut(context_id).filter(|h| h.recording != wanted) else { return };
        h.recording = wanted;
        h.clear_buffer();
        (h.send)(&if wanted { HostCommand::DomStart } else { HostCommand::DomStop });
    }

    pub fn bootstrap(&mut self, context_id: &str) -> Vec<Value> {
        let sharing = self.is_sharing(context_id);
        let Some(h) = self.hosts.get_mut(context_id).filter(|h| h.recording && sharing) else { return Vec::new() };
        if h.overflowed {
            if !h.snapshot_pending {
                h.snapshot_pending = true;
                (h.send)(&HostCommand::DomSnapshot);
            }
            return Vec::new();
        }
        let Some(full) = &h.full else { return Vec::new() };
        h.meta.iter().chain([full]).chain(&h.increments).cloned().collect()
    }

    /// Events from the host, in order: buffered, rewritten, and returned for broadcast.
    pub fn ingest(&mut self, context_id: &str, owner: u64, events: Vec<Value>) -> Vec<Value> {
        let sharing = self.is_sharing(context_id);
        let max = self.max_increments;
        let Some(h) = self.own(context_id, owner).filter(|h| h.recording && sharing) else { return Vec::new() };
        let mut out = Vec::new();
        for mut event in events {
            if !event.is_object() && !event.is_array() {
                continue;
            }
            rewrite_dom_event_resources(context_id, &mut event);
            let kind = event.get("type").and_then(Value::as_f64);
            if kind == Some(META) {
                h.meta = Some(event.clone());
            } else if kind == Some(FULL_SNAPSHOT) {
                h.full = Some(event.clone());
                h.increments = Vec::new();
                h.overflowed = false;
                h.snapshot_pending = false;
            } else if h.full.is_none() {
                continue;
            } else if !h.overflowed {
                h.increments.push(event.clone());
                if h.increments.len() > max {
                    h.increments = Vec::new();
                    h.overflowed = true;
                }
            }
            out.push(event);
        }
        out
    }

    /// Record where the host page is. True when it moved.
    pub fn note_page(&mut self, context_id: &str, owner: u64, page: HostPage) -> bool {
        if !self.is_host(context_id, owner) {
            return false;
        }
        let moved = self.pages.get(context_id) != Some(&page);
        self.pages.insert(context_id.to_owned(), page);
        moved
    }

    pub fn page(&self, context_id: &str) -> Option<&HostPage> {
        self.pages.get(context_id)
    }

    pub fn command(&mut self, context_id: &str, cmd: &HostCommand) -> bool {
        self.hosts.get_mut(context_id).is_some_and(|h| (h.send)(cmd))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn recorder() -> (Arc<Mutex<Vec<Value>>>, HostSend) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let into = sent.clone();
        (sent, Box::new(move |c| {
            into.lock().map(|mut s| s.push(c.to_json())).is_ok()
        }))
    }

    #[test]
    fn a_late_viewer_rebuilds_or_asks_for_a_snapshot() {
        let (sent, send) = recorder();
        let mut r = DomHostRegistry::new(2);
        r.declare("c", 1, send);
        assert!(r.ingest("c", 1, vec![json!({"type":2})]).is_empty(), "nobody asked to record");
        r.set_wanted("c", true);
        let out = r.ingest("c", 1, vec![json!({"type":3}), json!({"type":4}), json!({"type":2}), json!({"type":3}), json!(5)]);
        assert_eq!(out.len(), 3);
        assert_eq!(r.bootstrap("c").len(), 3);
        r.ingest("c", 1, vec![json!({"type":3}), json!({"type":3})]);
        assert!(r.bootstrap("c").is_empty() && r.bootstrap("c").is_empty());
        r.set_sharing("c", false);
        r.set_wanted("c", true);
        let types: Vec<Value> = sent.lock().map(|s| s.iter().map(|c| c["type"].clone()).collect()).unwrap_or_default();
        assert_eq!(types, vec![json!("host_dom_start"), json!("host_dom_snapshot"), json!("host_dom_stop")]);
        assert!(!r.withdraw("c", 2) && r.withdraw("c", 1));
    }

    #[test]
    fn frames_and_pages() {
        assert!(parse_host_frame(&json!({"type":"host_dom_events","events":{}})).is_none());
        assert!(parse_host_frame(&json!(null)).is_none());
        let mut r = DomHostRegistry::default();
        r.declare("c", 1, Box::new(|_| false));
        let page = HostPage { url: "u".into(), ..Default::default() };
        assert!(r.note_page("c", 1, page.clone()));
        assert!(!r.note_page("c", 1, page));
        assert!(!r.command("c", &HostCommand::DomStart));
    }
}
