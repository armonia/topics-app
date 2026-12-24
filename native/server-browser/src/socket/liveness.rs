//! Is the native pane's JavaScript alive (`server/browser-native-host-liveness.ts`):
//! the protocol ping is answered by the network stack even when the page is frozen.
//! Only an executor that answered once is held to it.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::time::Instant;

use super::{timer, PaneHub, Socket, State};
use crate::cdp::lock;

pub const HOST_PING_INTERVAL: Duration = Duration::from_secs(5);
pub const HOST_PONG_TIMEOUT: Duration = Duration::from_secs(15);

struct Host {
    socket: Arc<Socket>,
    last_pong: Instant,
    timeout: Option<timer::Timer>,
}

#[derive(Default)]
pub struct Liveness {
    hosts: HashMap<u64, Host>,
    pinging: Option<timer::Timer>,
}

impl Liveness {
    pub fn unregister(&mut self, socket: u64) {
        if let Some(timeout) = self.hosts.remove(&socket).and_then(|h| h.timeout) {
            timeout.cancel();
        }
        self.stop_if_idle();
    }

    fn stop_if_idle(&mut self) {
        if self.hosts.is_empty() {
            if let Some(timer) = self.pinging.take() {
                timer.cancel();
            }
        }
    }
}

impl PaneHub {
    pub(super) fn register_liveness(&self, state: &mut State, socket: Arc<Socket>) {
        state.liveness.hosts.insert(socket.n, Host { socket, last_pong: Instant::now(), timeout: None });
        self.arm_ping(state);
    }

    fn arm_ping(&self, state: &mut State) {
        if state.liveness.pinging.is_some() || state.liveness.hosts.is_empty() {
            return;
        }
        let Some(hub) = self.me() else { return };
        state.liveness.pinging = Some(timer::after(&hub, HOST_PING_INTERVAL, |hub, state| {
            state.liveness.pinging = None;
            for host in state.liveness.hosts.values() {
                host.socket.send(&json!({ "type": "host_ping" }));
            }
            hub.arm_ping(state);
        }));
    }

    pub(super) fn pong(&self, state: &mut State, socket: u64) {
        let Some(hub) = self.me() else { return };
        let Some(host) = state.liveness.hosts.get_mut(&socket) else { return };
        host.last_pong = Instant::now();
        let timeout = timer::after(&hub, HOST_PONG_TIMEOUT, move |hub, state| hub.host_lost(state, socket));
        if let Some(previous) = host.timeout.replace(timeout) {
            previous.cancel();
        }
    }

    fn host_lost(&self, state: &mut State, socket: u64) {
        if state.liveness.hosts.get(&socket).is_none_or(|h| h.last_pong.elapsed() < HOST_PONG_TIMEOUT) {
            return;
        }
        let Some(host) = state.liveness.hosts.remove(&socket) else { return };
        state.liveness.stop_if_idle();
        let socket = host.socket;
        let context = socket.info.context.clone();
        eprintln!("[WS][browser] native host for {context} stopped answering application pings");
        self.delegates.drop_pane(&context, Some(socket.n));
        if let Some(set) = lock(&self.clients).get_mut(&context) {
            set.retain(|s| s.n != socket.n);
        }
        self.mirror_closed(state, &socket);
        socket.close(1001, "Native host unresponsive");
    }
}
