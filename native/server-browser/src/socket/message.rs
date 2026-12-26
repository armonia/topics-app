//! The frames a browser socket sends, and what two doors ask of the server's
//! Chromium (`server/browser-viewer-actions.ts`).

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::api::parse_host_frame;
use topics_server_chat::checks::shared_browser_ws_messages::parse_browser_ws_message;
use topics_server_system_around::integrations::webrtc_bridge::PeerEvent;

use super::delegate::is_delegate_frame_allowed;
use super::handoff::{self, Handoff};
use super::{answer_focus, Executor, Job, PaneHub, Socket, State};
use crate::cdp::lock;
use crate::viewport::{claimant_of, judge_input, judge_resize, Verdict};

impl PaneHub {
    /// One text or binary message of a socket, in the order they arrive.
    pub fn message(&self, socket: &Arc<Socket>, data: &[u8]) {
        socket.touch();
        let context = socket.info.context.clone();
        let raw: Value = match serde_json::from_str(&String::from_utf8_lossy(data)) {
            Ok(raw) => raw,
            Err(error) => {
                eprintln!("[WS][browser] Failed to parse message from {}: {error}", socket.id);
                return;
            }
        };
        let mut state = lock(&self.state);
        if raw["type"] == "host_pong" {
            self.pong(&mut state, socket.n);
            return;
        }
        if socket.is_native_delegate() && !is_delegate_frame_allowed(&raw) {
            eprintln!("[WS][browser] ignored non-delegate frame from native executor");
            return;
        }
        // SECURITY: as in Bun, any socket the gate let through may claim to be the
        // executor of a context no live executor serves, and then gets its tool-calls.
        if raw["type"] == "register_native_executor" {
            if self.delegates.register(&context, socket.clone() as Arc<dyn Executor>) {
                self.registered(&mut state, socket);
            } else {
                // Said, then closed: a client that thinks it registered would
                // wait forever for tool-calls. The reason is Bun's, byte for byte.
                socket.send(&json!({ "type": "register_native_executor_rejected", "contextId": context, "reason": "un esecutore nativo vivo serve gia' questo contextId" }));
                socket.close(1008, "native executor already registered");
            }
            return;
        }
        if raw["type"] == "release_native_executor" {
            // Let go on purpose: nothing to wait for.
            self.delegates.unregister(&context, Some(socket.n));
            return;
        }
        if raw["type"] == "browser_op_result" && raw["opId"].is_string() {
            self.delegates.resolve_op(&raw, socket.n);
            return;
        }
        if let Some(frame) = parse_host_frame(&raw) {
            self.host_frame(&mut state, socket, frame);
            return;
        }
        let frame = match parse_browser_ws_message(&raw) {
            Ok(frame) => frame,
            Err(error) => {
                eprintln!("[WS][browser] Invalid message from {}: {error}", socket.id);
                return;
            }
        };
        if state.waits.hold(socket.n, &frame) || self.route_viewer(&mut state, socket, &frame) {
            return;
        }
        match frame["type"].as_str().unwrap_or_default() {
            "input" => {
                let action = frame["action"].as_str().unwrap_or_default().to_owned();
                // Using the page is what makes a client the driver of its viewport.
                judge_input(&mut state.arbiter, &context, &socket.viewport_socket(), &action);
                let _ = socket.jobs.send(Job::Input { action, payload: frame["payload"].clone() });
            }
            "focus_query" => {
                let (Some(browser), socket) = (self.browser(), socket.clone()) else { return };
                tokio::spawn(async move { answer_focus(browser.as_ref(), &socket).await });
            }
            "nav" if frame["phase"] == "request" => self.navigate(socket, frame["url"].as_str().unwrap_or_default()),
            "take_control" => {
                eprintln!("[WS][browser] take_control received for ctx {context}");
                drop(state);
                if let Some(browser) = self.browser() {
                    browser.broadcast_agent_active(&context, false);
                }
            }
            "resize" => self.resize_from_viewer(&mut state, socket, &frame),
            "set_engine" => self.set_engine(socket, frame["engine"] == "chromium"),
            "set_stream" => self.set_stream(&mut state, socket, frame["active"] == true),
            "set_watching" => {
                socket.watching.store(frame["active"] == true, Ordering::SeqCst);
                self.publish(&mut state, &context, None);
                // A mirror leaving the screen may be the last one.
                self.mirror_watching(&mut state, socket);
            }
            "set_native_host_sharing" => {
                if socket.is_native_delegate() {
                    self.set_sharing(&mut state, socket, frame["active"] == true);
                }
            }
            "set_render" if frame["mode"] == "dom" => self.enable_chromium_dom(socket),
            "set_render" => self.to_video(&mut state, socket),
            "webrtc_offer" => self.webrtc_offer(socket, &frame),
            "webrtc_ice" => {
                if let Some(bridge) = &self.bridge {
                    let peer = format!("{}:{}", socket.id, frame["stream"].as_str().unwrap_or("default"));
                    bridge.ice(&peer, frame["candidate"].as_str().unwrap_or_default(), &frame["sdpMid"], &frame["sdpMLineIndex"]);
                }
            }
            // The rest is server -> client only.
            _ => {}
        }
    }

    /// This socket executes, it does not watch.
    fn registered(&self, state: &mut State, socket: &Arc<Socket>) {
        let context = socket.info.context.clone();
        self.register_liveness(state, socket.clone());
        state.arbiter.note_executor(&context, &claimant_of(&socket.viewport_socket()));
        // The screencast that may have started for it stops, and the delegate
        // leaves the count before anybody counts it.
        let stopped = self.cleanup(state, socket);
        socket.native_delegate.store(true, Ordering::SeqCst);
        self.publish(state, &context, None);
        eprintln!("[WS][browser] native executor registered for ctx {context}");
        let Some(hub) = self.me() else { return };
        tokio::spawn(async move {
            if let Some(stopped) = stopped {
                let _ = stopped.await;
            }
            let Some(browser) = hub.browser() else { return };
            // A native pane's server context must not exist: it goes unless somebody watches it.
            if hub.sockets(&context).iter().all(|s| s.is_native_delegate()) {
                match browser.destroy_context(&context).await {
                    Ok(()) => eprintln!("[WS][browser] destroyed phantom context {context} (native pane delegates ops, 0 viewers)"),
                    Err(error) => eprintln!("[WS][browser] destroyContext({context}) failed: {error}"),
                }
            }
            // What the shared session logged into goes to the native pane.
            browser.flush_storage_state(&context).await;
            match handoff::seed_native_from_shared(&hub.delegates, &hub.store, &hub.laid, &context).await {
                Handoff::Done { cookies, .. } => eprintln!("[WS][browser] shared session cookies passed to the native pane {context} ({cookies} cookies)"),
                Handoff::Skipped("empty" | "unchanged" | "no-native-pane", _) => {}
                Handoff::Skipped(why, error) => eprintln!("[WS][browser] shared -> native cookie handoff skipped for {context}: {why} {}", error.unwrap_or_default()),
            }
        });
    }

    /// Only the driver's size reaches the shared page.
    pub(super) fn resize_from_viewer(&self, state: &mut State, socket: &Socket, frame: &Value) {
        let driving = frame["driving"] == true;
        if judge_resize(&mut state.arbiter, &socket.info.context, &socket.viewport_socket(), driving) != Verdict::Applied {
            return;
        }
        // The schema asked for positive integers.
        let size = |k: &str| frame[k].as_f64().filter(|n| *n >= 1.0 && *n <= f64::from(u32::MAX)).map(|n| n as u32);
        if let (Some(width), Some(height)) = (size("width"), size("height")) {
            let _ = socket.jobs.send(Job::Resize { width, height, device_scale_factor: frame["deviceScaleFactor"].as_f64() });
        }
    }

    pub(super) fn navigate(&self, socket: &Arc<Socket>, url: &str) {
        let (Some(browser), socket, url) = (self.browser(), socket.clone(), url.to_owned()) else { return };
        tokio::spawn(async move {
            match browser.navigate(&socket.info.context, &url).await {
                Ok(None) => {
                    socket.send(&json!({ "type": "nav", "url": url, "phase": "response" }));
                }
                Ok(Some(_)) => {}
                Err(error) => {
                    let line = error.lines().next().filter(|l| !l.is_empty()).unwrap_or("Browser failed to start").to_owned();
                    eprintln!("[WS][browser] navigate failed for {}: {line}", socket.info.context);
                    socket.send(&json!({ "type": "nav", "url": url, "phase": "error", "error": line }));
                }
            }
        });
    }

    /// Back to pixels; DOM emission stops once no viewer renders it.
    pub(super) fn to_video(&self, state: &mut State, socket: &Arc<Socket>) {
        socket.dom_render.store(false, Ordering::SeqCst);
        self.set_stream(state, socket, true);
        socket.send(&json!({ "type": "render_mode", "mode": "video" }));
        let context = &socket.info.context;
        if !self.sockets(context).iter().any(|s| s.is_mirror()) {
            self.set_dom_emit(context, false);
        }
    }

    fn set_engine(&self, socket: &Arc<Socket>, chromium: bool) {
        let (Some(browser), Some(hub), socket) = (self.browser(), self.me(), socket.clone()) else { return };
        tokio::spawn(async move {
            let context = socket.info.context.clone();
            match browser.switch_engine(&context, chromium).await {
                Ok(()) => {
                    let mut message = json!({ "type": "engine", "engine": if chromium { "chromium" } else { "native" } });
                    if chromium {
                        message["extensions"] = browser.extensions_count().into();
                    }
                    hub.broadcast(&context, &message);
                }
                Err(error) => {
                    eprintln!("[WS][browser] set_engine failed for {context}: {error}");
                    socket.send(&json!({ "type": "engine", "engine": "native" }));
                }
            }
        });
    }

    fn webrtc_offer(&self, socket: &Arc<Socket>, frame: &Value) {
        let context = socket.info.context.clone();
        let bridge = self.bridge.clone().filter(|b| b.available());
        let word = if bridge.is_some() { "available" } else { "missing, the viewer keeps JPEG" };
        eprintln!("[WS][browser] webrtc offer for {context} (bridge {word})");
        let (Some(bridge), Some(browser)) = (bridge, self.browser()) else { return };
        let stream = frame["stream"].as_str().unwrap_or("default").to_owned();
        let peer = format!("{}:{stream}", socket.id);
        lock(&socket.webrtc_peers).insert(peer.clone());
        let (socket, sdp) = (socket.clone(), frame["sdp"].as_str().unwrap_or_default().to_owned());
        tokio::spawn(async move {
            // The pane's target may still be on its way: wait a little.
            let mut target = None;
            for _ in 0..12 {
                target = browser.target_id(&context).await;
                if target.is_some() {
                    break;
                }
                if !lock(&socket.webrtc_peers).contains(&peer) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            let Some(target) = target else {
                eprintln!("[WS][browser] webrtc: no CDP target for {context} after wait (pane not streaming?)");
                return;
            };
            let answer = move |event: PeerEvent| match event {
                PeerEvent::Answer(sdp) => {
                    socket.send(&json!({ "type": "webrtc_answer", "sdp": sdp, "stream": stream }));
                }
                PeerEvent::Ice { candidate, sdp_mid, sdp_m_line_index } => {
                    socket.send(&json!({ "type": "webrtc_ice", "candidate": candidate, "sdpMid": sdp_mid, "sdpMLineIndex": sdp_m_line_index, "stream": stream }));
                }
                PeerEvent::Error(error) => eprintln!("[WS][browser] webrtc offer failed for {context}: {error}"),
            };
            bridge.offer(&peer, &target, &sdp, Arc::new(answer));
        });
    }
}
