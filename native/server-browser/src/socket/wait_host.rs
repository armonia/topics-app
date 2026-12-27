//! After a restart, a viewer of a hosted context waits for its host instead of
//! starting Chromium (`server/browser-host-boot-race.ts`): the last frame of each
//! kind is held and replayed once.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::{timer, PaneHub, Socket, State};

pub const BOOT_HOST_WAIT: Duration = Duration::from_secs(10);

struct Wait {
    socket: Arc<Socket>,
    timer: timer::Timer,
    /// `(type, frame)`, in the order each type first arrived.
    frames: Vec<(String, Value)>,
}

#[derive(Default)]
pub struct Waits(HashMap<u64, Wait>);

impl Waits {
    pub fn is_waiting(&self, socket: u64) -> bool {
        self.0.contains_key(&socket)
    }

    /// True when the frame is kept, or is one that only Chromium could answer now.
    pub fn hold(&mut self, socket: u64, frame: &Value) -> bool {
        let Some(wait) = self.0.get_mut(&socket) else { return false };
        let kind = frame["type"].as_str().unwrap_or_default();
        if kind == "set_render" || kind == "resize" || (kind == "nav" && frame["phase"] == "request") {
            match wait.frames.iter_mut().find(|(k, _)| k == kind) {
                Some(held) => held.1 = frame.clone(),
                None => wait.frames.push((kind.to_owned(), frame.clone())),
            }
            return true;
        }
        matches!(kind, "input" | "focus_query")
    }

    pub fn cancel(&mut self, socket: u64) {
        if let Some(wait) = self.0.remove(&socket) {
            wait.timer.cancel();
        }
    }
}

impl PaneHub {
    pub(super) fn wait_for_host(&self, state: &mut State, socket: &Arc<Socket>) {
        let context = &socket.info.context;
        if !socket.info.expects_native_host || state.mirror.is_hosting(context) || state.mirror.has_seen_host(context) || state.waits.is_waiting(socket.n) {
            return;
        }
        let Some(hub) = self.me() else { return };
        let n = socket.n;
        let timer = timer::after(&hub, BOOT_HOST_WAIT, move |hub, state| hub.finish_wait(state, n, true));
        state.waits.0.insert(n, Wait { socket: socket.clone(), timer, frames: Vec::new() });
    }

    fn finish_wait(&self, state: &mut State, n: u64, timed_out: bool) {
        let Some(wait) = state.waits.0.remove(&n) else { return };
        if !timed_out {
            wait.timer.cancel();
        }
        let socket = wait.socket;
        if !socket.is_open() {
            return;
        }
        for (_, frame) in &wait.frames {
            self.replay(state, &socket, frame);
        }
        let asked_render = wait.frames.iter().any(|(k, _)| k == "set_render");
        let idle = !socket.cancelled.load(Ordering::SeqCst) && !socket.cast_started.load(Ordering::SeqCst);
        if timed_out && idle && !asked_render && socket.stream_active.load(Ordering::SeqCst) {
            self.start_cast(&socket);
        }
    }

    /// The host of a context is back: its viewers stop waiting.
    pub(super) fn host_ready(&self, state: &mut State, context: &str) {
        let waiting: Vec<u64> = state.waits.0.values().filter(|w| w.socket.info.context == context).map(|w| w.socket.n).collect();
        for n in waiting {
            self.finish_wait(state, n, false);
        }
    }

    fn replay(&self, state: &mut State, socket: &Arc<Socket>, frame: &Value) {
        if self.route_viewer(state, socket, frame) {
            return;
        }
        match frame["type"].as_str() {
            Some("set_render") if frame["mode"] == "dom" => self.enable_chromium_dom(socket),
            Some("set_render") => self.to_video(state, socket),
            Some("resize") => self.resize_from_viewer(state, socket, frame),
            Some("nav") if frame["phase"] == "request" => self.navigate(socket, frame["url"].as_str().unwrap_or_default()),
            _ => {}
        }
    }
}
