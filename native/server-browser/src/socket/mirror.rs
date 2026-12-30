//! The sockets around a native pane that hosts its context's DOM mirror
//! (`server/browser-host-mirror.ts`). While a pane hosts a context, nothing here
//! calls the server's browser for the viewers: any call would create the context
//! the host replaces.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::Instant;
use topics_server_agents_around::api::{DomHostRegistry, HostCommand, HostFrame};
use topics_server_shared::shared::browser_ws_chunks::{chunk_text, BrowserWsChunkAssembler};

use super::host_viewport::HostViewport;
use super::{timer, uuid, PaneHub, Socket, State};
use crate::cdp::lock;
use crate::viewport::is_driving_input;

/// How long viewers keep the last mirror before the server's Chromium takes over.
pub const FALLBACK_GRACE: Duration = Duration::from_secs(8);
const WHOLE_EVENT_BYTES: usize = 256 * 1024;

struct Sample {
    at: Instant,
    bytes: usize,
    last_frame: Instant,
}

#[derive(Default)]
pub struct Mirror {
    hosts: DomHostRegistry,
    viewport: HostViewport,
    fallbacks: HashMap<String, timer::Timer>,
    fallen_back: HashSet<String>,
    returning_urls: HashMap<String, String>,
    seen_hosts: HashSet<String>,
    /// Sockets already handled by `mirror_closed`.
    closed: HashSet<u64>,
    chunks: HashMap<String, BrowserWsChunkAssembler>,
    status_timers: HashMap<String, timer::Timer>,
    samples: HashMap<String, Sample>,
}

impl Mirror {
    pub fn is_hosting(&self, context: &str) -> bool {
        self.hosts.is_hosting(context)
    }

    pub fn has_seen_host(&self, context: &str) -> bool {
        self.seen_hosts.contains(context)
    }

    pub fn page(&self, context: &str) -> Option<Value> {
        self.hosts.page(context).map(|p| p.to_json())
    }

    /// A frame for the host, passed through as it is.
    pub fn command(&mut self, context: &str, frame: Value) {
        self.hosts.command(context, &HostCommand::Viewport(frame));
    }

    fn lay_out(&mut self, context: &str, command: Option<Value>) {
        if let Some(command) = command {
            self.command(context, command);
        }
    }
}

/// A mirror event as it goes on the wire: one frame, or pieces under the socket's ceiling.
fn event_frames(event: &Value) -> Vec<String> {
    let text = json!({ "type": "dom_event", "event": event }).to_string();
    if text.len() <= WHOLE_EVENT_BYTES {
        return vec![text];
    }
    chunk_text(&text, &uuid())
        .into_iter()
        .map(|c| json!({ "type": "dom_event_chunk", "id": c.id, "index": c.index, "total": c.total, "data": c.data }).to_string())
        .collect()
}

fn send_frames(socket: &Socket, frames: &[String]) {
    for frame in frames {
        socket.send_text(frame.clone());
    }
}

/// A number as `JSON.stringify` writes it: no `.0` on an integer.
fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn is_web(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

impl PaneHub {
    fn viewers(&self, context: &str) -> Vec<Arc<Socket>> {
        self.sockets(context).into_iter().filter(|s| s.is_open() && !s.is_native_delegate()).collect()
    }

    /// The viewers that render the page as a DOM mirror.
    fn mirrors(&self, context: &str) -> Vec<Arc<Socket>> {
        self.viewers(context).into_iter().filter(|s| s.is_mirror()).collect()
    }

    fn send_page(&self, state: &State, socket: &Socket) {
        let Some(page) = state.mirror.hosts.page(&socket.info.context) else { return };
        let mut message = json!({ "type": "nav", "url": page.url, "phase": "response" });
        if let Some(back) = page.can_go_back {
            message["canGoBack"] = back.into();
        }
        if let Some(forward) = page.can_go_forward {
            message["canGoForward"] = forward.into();
        }
        socket.send(&message);
    }

    /// The health line of the host pane, at most once a second.
    fn queue_status(&self, state: &mut State, context: &str) {
        if state.mirror.status_timers.contains_key(context) {
            return;
        }
        let Some(hub) = self.me() else { return };
        let id = context.to_owned();
        let timer = timer::after(&hub, Duration::from_secs(1), move |hub, state| {
            state.mirror.status_timers.remove(&id);
            // The registered host, not any native pane.
            let Some(host) = hub.sockets(&id).into_iter().find(|s| s.is_open() && state.mirror.hosts.is_host(&id, s.n)) else { return };
            let now = Instant::now();
            let sample = state.mirror.samples.remove(&id).unwrap_or(Sample { at: now, bytes: 0, last_frame: now });
            let elapsed = (now - sample.at).as_millis().max(1) as f64;
            let devices: HashSet<String> = hub.mirrors(&id).iter().filter(|s| s.is_watching()).map(|s| s.device()).collect();
            let rate = sample.bytes as f64 * 1000.0 / elapsed / 1024.0;
            host.send(&json!({
                "type": "native_host_status", "sharing": state.mirror.hosts.is_sharing(&id), "devices": devices.len(),
                "kbps": js_number((rate * 10.0).round() / 10.0), "delayMs": (now - sample.last_frame).as_millis() as u64,
            }));
            state.mirror.samples.insert(id, Sample { at: now, bytes: 0, last_frame: sample.last_frame });
        });
        state.mirror.status_timers.insert(context.to_owned(), timer);
    }

    /// The recorder runs on the host while a mirror is on screen somewhere, and only then.
    fn sync_recorder(&self, state: &mut State, context: &str) {
        if !state.mirror.is_hosting(context) {
            return;
        }
        let wanted = state.mirror.hosts.is_sharing(context) && self.mirrors(context).iter().any(|s| s.is_watching());
        state.mirror.hosts.set_wanted(context, wanted);
        self.queue_status(state, context);
    }

    /// Put a viewer on the host's mirror, DOM whatever mode it asked for.
    fn attach_viewer(&self, state: &mut State, socket: &Socket) {
        let context = socket.info.context.clone();
        socket.dom_render.store(true, Ordering::SeqCst);
        self.set_stream(state, socket, false);
        if !socket.send(&json!({ "type": "render_mode", "mode": "dom", "host": "native" })) {
            return;
        }
        self.send_page(state, socket);
        if !state.mirror.hosts.is_sharing(&context) {
            socket.send(&json!({ "type": "host_share_state", "sharing": false }));
            return;
        }
        self.sync_recorder(state, &context);
        for event in state.mirror.hosts.bootstrap(&context) {
            send_frames(socket, &event_frames(&event));
        }
    }

    /// A viewer that did not ask for the mirror by the time the screencast would start.
    pub(super) fn attach_if_idle(&self, state: &mut State, socket: &Socket) {
        if !socket.is_mirror() && socket.is_open() {
            self.attach_viewer(state, socket);
        }
    }

    /// DOM mode on the server's Chromium for one viewer.
    pub(super) fn enable_chromium_dom(&self, socket: &Arc<Socket>) {
        let (Some(browser), Some(hub), socket) = (self.browser(), self.me(), socket.clone()) else { return };
        tokio::spawn(async move {
            let context = socket.info.context.clone();
            let answer = browser.enable_dom_mode(&context).await;
            let mut state = lock(&hub.state);
            match answer {
                // A host declared while Chromium was starting: the viewer is on its mirror already.
                Ok(_) if state.mirror.is_hosting(&context) => {}
                Ok(Some(bootstrap)) => {
                    socket.dom_render.store(true, Ordering::SeqCst);
                    socket.send(&json!({ "type": "render_mode", "mode": "dom" }));
                    for event in bootstrap {
                        socket.send(&json!({ "type": "dom_event", "event": event }));
                    }
                    // No more JPEG frames this viewer would not render.
                    hub.set_stream(&mut state, &socket, false);
                }
                other => {
                    if let Err(error) = other {
                        eprintln!("[WS][browser] enableDomMode failed for {context}: {error}");
                    }
                    hub.set_stream(&mut state, &socket, true);
                    socket.send(&json!({ "type": "render_mode", "mode": "video" }));
                }
            }
        });
    }

    fn cancel_fallback(&self, state: &mut State, context: &str) {
        if let Some(timer) = state.mirror.fallbacks.remove(context) {
            timer.cancel();
        }
    }

    /// The host left: after a grace period the server's Chromium takes over at its page.
    fn schedule_fallback(&self, state: &mut State, context: &str) {
        self.cancel_fallback(state, context);
        let Some(hub) = self.me() else { return };
        let id = context.to_owned();
        let timer = timer::after(&hub, FALLBACK_GRACE, move |hub, state| {
            state.mirror.fallbacks.remove(&id);
            if state.mirror.is_hosting(&id) || !state.mirror.hosts.is_sharing(&id) || hub.mirrors(&id).is_empty() {
                return;
            }
            state.mirror.fallen_back.insert(id.clone());
            let url = state.mirror.hosts.page(&id).map(|p| p.url.clone()).filter(|u| is_web(u));
            let (Some(browser), Some(hub)) = (hub.browser(), hub.me()) else { return };
            tokio::spawn(async move {
                if let Some(url) = url {
                    // The failure of a navigation reaches the viewers from the engine.
                    let _ = browser.navigate(&id, &url).await;
                }
                lock(&hub.state).mirror.viewport.forget(&id);
                for socket in hub.mirrors(&id) {
                    hub.enable_chromium_dom(&socket);
                }
                // Whoever drives sent their size while the Mac hosted, and will not repeat it.
                let driver = lock(&hub.state).arbiter.driver_device(&id);
                if let Some(driver) = driver {
                    hub.ask_viewport(&id, &driver);
                }
            });
        });
        state.mirror.fallbacks.insert(context.to_owned(), timer);
    }

    pub(super) fn set_sharing(&self, state: &mut State, owner: &Socket, active: bool) {
        let context = owner.info.context.clone();
        if !state.mirror.hosts.is_host(&context, owner.n) {
            return;
        }
        state.mirror.hosts.set_sharing(&context, active);
        for viewer in self.viewers(&context) {
            viewer.send(&json!({ "type": "host_share_state", "sharing": active }));
        }
        self.sync_recorder(state, &context);
        self.queue_status(state, &context);
    }

    /// A host frame, from the context's registered executor or not.
    pub(super) fn host_frame(&self, state: &mut State, socket: &Arc<Socket>, frame: HostFrame) {
        let context = socket.info.context.clone();
        match frame {
            HostFrame::DomEventsChunk { id, index, total, data } => {
                if !state.mirror.hosts.is_host(&context, socket.n) {
                    return;
                }
                let chunk = json!({ "id": id, "index": index, "total": total, "data": data });
                let Some(text) = state.mirror.chunks.entry(context.clone()).or_default().add(&chunk) else { return };
                state.mirror.chunks.remove(&context);
                match serde_json::from_str::<Value>(&text) {
                    Ok(Value::Array(events)) => self.host_events(state, socket, events),
                    _ => eprintln!("[WS][browser] native DOM pieces for {context} are not an event list: dropped"),
                }
            }
            HostFrame::NativeDomHost { used } => self.declare_host(state, socket, used),
            // The Mac's own pane: the page goes back to its slot.
            HostFrame::LocalUse => {
                if state.mirror.hosts.is_host(&context, socket.n) {
                    let command = state.mirror.viewport.note_host_use(&context);
                    state.mirror.lay_out(&context, command);
                }
            }
            HostFrame::DomEvents { events } => self.host_events(state, socket, events),
            HostFrame::Page(page) => {
                let is_host = state.mirror.hosts.is_host(&context, socket.n);
                let returning = if is_host { state.mirror.returning_urls.remove(&context) } else { None };
                if let Some(url) = returning.filter(|u| *u != page.url) {
                    state.mirror.hosts.command(&context, &HostCommand::Nav { action: "navigate".into(), url: Some(url.clone()) });
                    for viewer in self.viewers(&context) {
                        viewer.send(&json!({ "type": "nav", "url": url, "phase": "request" }));
                    }
                }
                if state.mirror.hosts.note_page(&context, socket.n, page) {
                    for viewer in self.viewers(&context) {
                        self.send_page(state, &viewer);
                    }
                }
            }
        }
    }

    fn host_events(&self, state: &mut State, socket: &Socket, events: Vec<Value>) {
        let context = socket.info.context.clone();
        let events = state.mirror.hosts.ingest(&context, socket.n, events);
        if events.is_empty() {
            return;
        }
        // Serialized and cut once for every viewer.
        let payloads: Vec<Vec<String>> = events.iter().map(event_frames).collect();
        for viewer in self.mirrors(&context) {
            for frames in &payloads {
                let now = Instant::now();
                let sample = state.mirror.samples.entry(context.clone()).or_insert(Sample { at: now, bytes: 0, last_frame: now });
                sample.bytes += frames.iter().map(String::len).sum::<usize>();
                sample.last_frame = now;
                send_frames(&viewer, frames);
            }
        }
        self.queue_status(state, &context);
    }

    fn declare_host(&self, state: &mut State, socket: &Arc<Socket>, used: bool) {
        // Only the pane that won the executor registration hosts.
        if !socket.is_native_delegate() {
            return;
        }
        let context = socket.info.context.clone();
        state.mirror.chunks.remove(&context);
        state.mirror.seen_hosts.insert(context.clone());
        if state.mirror.fallen_back.remove(&context) {
            if let Some(url) = self.browser().and_then(|b| b.url_of(&context)).filter(|u| is_web(u)) {
                state.mirror.returning_urls.insert(context.clone(), url);
            }
        }
        let host = socket.clone();
        state.mirror.hosts.declare(&context, socket.n, Box::new(move |command| host.send(&command.to_json())));
        if !state.mirror.hosts.is_sharing(&context) {
            socket.send(&json!({ "type": "host_dom_stop" }));
        }
        socket.send(&json!({ "type": "native_dom_host_ack" }));
        // Every viewer moves onto the host's mirror, and the context that served them goes.
        self.cancel_fallback(state, &context);
        let command = state.mirror.viewport.note_host_ready(&context, used);
        state.mirror.lay_out(&context, command);
        for viewer in self.viewers(&context) {
            self.attach_viewer(state, &viewer);
        }
        self.host_ready(state, &context);
        self.queue_status(state, &context);
        if let Some(browser) = self.browser() {
            let id = context.clone();
            tokio::spawn(async move {
                if let Err(error) = browser.destroy_context(&id).await {
                    eprintln!("[WS][browser] destroyContext({id}) after host handover failed: {error}");
                }
            });
        }
        eprintln!("[WS][browser] native pane hosts the DOM mirror of ctx {context}");
    }

    /// A viewer's frame on a hosted context: what would drive the server's
    /// Chromium goes to the native pane. False: the ordinary path handles it.
    pub(super) fn route_viewer(&self, state: &mut State, socket: &Arc<Socket>, frame: &Value) -> bool {
        if socket.is_native_delegate() {
            return false;
        }
        let context = socket.info.context.clone();
        if !state.mirror.hosts.is_sharing(&context) {
            return true;
        }
        let kind = frame["type"].as_str().unwrap_or_default();
        // Kept whoever serves the page: a pane does not repeat a size it has sent.
        if kind == "resize" {
            let device = socket.device();
            let command = state.mirror.viewport.note_layout(&context, &device, frame["layout"] == "own");
            state.mirror.lay_out(&context, command);
            let (width, height) = (frame["width"].as_f64().unwrap_or(0.0), frame["height"].as_f64().unwrap_or(0.0));
            let command = state.mirror.viewport.note_size(&context, &device, width, height);
            state.mirror.lay_out(&context, command);
        }
        if !state.mirror.is_hosting(&context) {
            return false;
        }
        match kind {
            "input" => {
                let action = frame["action"].as_str().unwrap_or_default();
                // The input first: it was aimed at the layout the viewer is looking at.
                state.mirror.hosts.command(&context, &HostCommand::Input { action: action.to_owned(), payload: frame["payload"].clone() });
                if is_driving_input(action) {
                    let command = state.mirror.viewport.note_remote_use(&context, &socket.device());
                    state.mirror.lay_out(&context, command);
                }
                true
            }
            "nav" if frame["phase"] == "request" => {
                let url = frame["url"].as_str().unwrap_or_default();
                // Already there: a pane seeding its stored url, not a reload of the Mac's page.
                if state.mirror.hosts.page(&context).is_some_and(|p| is_same_page(&p.url, url)) {
                    self.send_page(state, socket);
                } else {
                    state.mirror.hosts.command(&context, &HostCommand::Nav { action: "navigate".into(), url: Some(url.to_owned()) });
                }
                true
            }
            "set_render" => {
                self.attach_viewer(state, socket);
                true
            }
            "resize" => {
                if frame["driving"] == true {
                    let command = state.mirror.viewport.note_remote_use(&context, &socket.device());
                    state.mirror.lay_out(&context, command);
                }
                true
            }
            // The mirror knows what has focus, and there is no video track to negotiate.
            "focus_query" | "webrtc_offer" | "webrtc_ice" => true,
            _ => false,
        }
    }

    /// A viewer's pane went off screen or came back.
    pub(super) fn mirror_watching(&self, state: &mut State, socket: &Socket) {
        let context = socket.info.context.clone();
        self.sync_recorder(state, &context);
        if socket.is_native_delegate() {
            return;
        }
        let device = socket.device();
        let command = if socket.is_watching() {
            state.mirror.viewport.note_viewer_shown(&context, &device)
        } else if self.viewers(&context).iter().any(|s| s.n != socket.n && s.is_watching() && s.device() == device) {
            None
        } else {
            state.mirror.viewport.note_viewer_hidden(&context, &device)
        };
        state.mirror.lay_out(&context, command);
    }

    /// A socket of the context closed (already out of its socket set).
    pub(super) fn mirror_closed(&self, state: &mut State, socket: &Socket) {
        // A host lost to the liveness check or the reaper comes here twice.
        if !state.mirror.closed.insert(socket.n) {
            return;
        }
        let context = socket.info.context.clone();
        if state.mirror.hosts.withdraw(&context, socket.n) {
            if state.mirror.hosts.is_sharing(&context) {
                for viewer in self.viewers(&context) {
                    viewer.send(&json!({ "type": "host_away" }));
                }
            }
            state.mirror.chunks.remove(&context);
            if let Some(timer) = state.mirror.status_timers.remove(&context) {
                timer.cancel();
            }
            self.schedule_fallback(state, &context);
            return;
        }
        self.queue_status(state, &context);
        if socket.is_mirror() {
            self.sync_recorder(state, &context);
        }
        // The device's last socket: the page it was using goes back to the Mac.
        let device = socket.device();
        if !self.sockets(&context).iter().any(|s| s.n != socket.n && s.is_open() && s.device() == device) {
            let command = state.mirror.viewport.note_viewer_gone(&context, &device);
            state.mirror.lay_out(&context, command);
        }
    }
}

/// Is the host's page the one asked for? A file of ours is asked for without an
/// origin, while the host shows it on its own.
fn is_same_page(shown: &str, asked: &str) -> bool {
    if !asked.starts_with("/api/media?path=") {
        return shown == asked;
    }
    let Ok(shown) = url::Url::parse(shown) else { return false };
    let loopback = matches!(shown.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    loopback && shown[url::Position::BeforePath..] == *asked
}
