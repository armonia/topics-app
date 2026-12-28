//! What the server does with each message of the pty bridge.

use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::Value;

use crate::approvals::jsval;
use crate::ports::BridgeMessagePorts;

/// Consecutive spawn failures after which the bridge itself is taken for broken.
const SPAWN_ERROR_LIMIT: u32 = 3;

fn truthy_text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// `Buffer.from(text, "base64")`: lenient, stops at the first `=`.
pub fn decode_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut bits, mut have) = (0u32, 0u32);
    for byte in text.bytes() {
        let six = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6 | u32::from(six)) & 0x00ff_ffff;
        have += 6;
        if have >= 8 {
            have -= 8;
            out.push((bits >> have) as u8);
        }
    }
    out
}

fn is_claude(kind: &str) -> bool {
    kind == "claude-code" || kind == "claude-code-team"
}

#[derive(Default)]
pub struct BridgeMessages {
    spawn_errors: AtomicU32,
}

impl BridgeMessages {
    pub fn handle<P: BridgeMessagePorts>(&self, ports: &P, msg: &Value) {
        let id = msg["id"].as_str().unwrap_or("");
        match msg["type"].as_str().unwrap_or("") {
            "created" => {
                self.spawn_errors.store(0, Ordering::SeqCst);
                ports.settle_pending_create(&msg["id"], &msg["pid"]);
            }
            "error" => {
                // `exists` is a refused second create: the PTY layer is healthy.
                if msg["code"] != "exists" {
                    self.spawn_errors.fetch_add(1, Ordering::SeqCst);
                }
                let error = if jsval::truthy(&msg["error"]) { jsval::string(&msg["error"]) } else { "Bridge error".to_string() };
                if !id.is_empty() && ports.has_pending_create(id) {
                    ports.fail_pending_create(id, &error);
                } else {
                    ports.fail_all_pending_creates(&error);
                }
                if self.spawn_errors.load(Ordering::SeqCst) >= SPAWN_ERROR_LIMIT {
                    self.spawn_errors.store(0, Ordering::SeqCst);
                    ports.recycle_bridge(&format!("{SPAWN_ERROR_LIMIT} consecutive spawn errors"));
                }
            }
            "data" => data(ports, id, &msg["data"]),
            "exit" => exit(ports, id, &msg["exitCode"]),
            "list" => {
                let sessions = if msg["sessions"].is_null() { Value::Array(Vec::new()) } else { msg["sessions"].clone() };
                ports.handle_list_response(sessions);
            }
            "buffer" => {
                ports.resolve_buffer_request(id, truthy_text(&msg["data"]).map(decode_base64).unwrap_or_default());
            }
            "pong" => {
                ports.note_bridge_pong();
                if let Some(implementation @ ("rust" | "node")) = msg["implementation"].as_str() {
                    ports.set_bridge_implementation(implementation);
                }
                // Only a real pong disarms the escalation.
                ports.disarm_bridge_recycle();
                if ports.bridge_outside_gui_session(&msg["session"]) {
                    let name = msg.get("session").map(Value::to_string).unwrap_or_else(|| "undefined".into());
                    ports.recycle_bridge(&format!("bridge outside the GUI session (launchctl managername: {name})"));
                }
            }
            _ => {}
        }
    }
}

fn data<P: BridgeMessagePorts>(ports: &P, id: &str, data: &Value) {
    let Some(session) = ports.session(id) else { return };
    // Repaints, input echo, resize redraws and the first frame after a reattach
    // change the screen without the process doing work.
    let (cosmetic, sig) = ports.classify_frame(&ports.last_visible_sig(id), data);
    ports.set_last_visible_sig(id, sig);
    let input_echo = ports.is_input_echo(ports.last_input_at(id).map(|at| ports.now_ms() - at));
    let resize_echo = ports.is_resize_repaint(ports.last_resize_at(id).map(|at| ports.now_ms() - at));
    let baseline = ports.take_baseline_frame(id);
    if ports.counts_as_activity(baseline, cosmetic, input_echo, resize_echo) {
        ports.mark_terminal_activity(id);
        if let Some(claude) = session.claude_session_id.as_deref().filter(|c| !c.is_empty()) {
            if is_claude(&session.kind) {
                ports.note_pty_activity(claude);
            }
        }
    }
    if let Some(sockets) = ports.sockets(id) {
        // `string.length` counts UTF-16 units.
        let bytes = data.as_str().map(|s| s.encode_utf16().count()).unwrap_or(0);
        for socket in sockets {
            let compress = ports.should_compress_frame(bytes, ports.socket_may_compress(socket));
            if !ports.send_to_socket(socket, data, compress) {
                ports.drop_socket(id, socket);
            }
        }
    }
}

fn exit<P: BridgeMessagePorts>(ports: &P, id: &str, exit_code: &Value) {
    // The test fixture that orphans a PTY: its row must survive.
    if ports.take_orphaned_for_test(id) {
        return;
    }
    let session = ports.session(id);
    ports.delete_session(id);
    ports.clear_terminal_activity(id);
    let claude_kind = session.as_ref().is_some_and(|s| is_claude(&s.kind));
    if claude_kind {
        ports.cleanup_mcp_config(id);
    }
    let age = match &session {
        Some(s) => ports.date_ms(&s.created_at).map(|at| ports.now_ms() - at),
        None => Some(0),
    };
    let zero = exit_code.as_f64() == Some(0.0);
    let failed_quickly = session.is_some() && age.is_some_and(|age| age < 3000) && !zero;
    let claude = session.as_ref().and_then(|s| s.claude_session_id.as_deref()).filter(|c| !c.is_empty());
    let can_resume = claude_kind && claude.is_some() && !failed_quickly;
    let reloading = ports.is_reloading(id);
    let recorded = ports.recorded_exit_code(exit_code, ports.take_parked_by_server(id));
    if let Some(sockets) = ports.sockets(id) {
        let resting = can_resume && !reloading;
        let reason = ports.encode_exit_reason(if resting { "dormant" } else { "ended" }, &recorded);
        let code = if resting { ports.dormant_close_code() } else { 1000 };
        for socket in sockets {
            ports.close_socket(socket, code, &reason);
        }
        ports.drop_sockets(id);
    }
    if session.is_some() {
        // A launch that failed within seconds is deleted: parked, it would revive and exit again for ever.
        ports.settle_exited_session_row(id, can_resume, &recorded);
        if let Some(claude) = claude.filter(|_| claude_kind) {
            if can_resume {
                ports.note_dormant(claude);
            } else {
                if failed_quickly {
                    ports.note_pty_crash(claude, if exit_code.is_null() { Value::from(1) } else { exit_code.clone() });
                }
                ports.drop_tracker_session(claude);
            }
        }
    }
    // A dying orchestrator leaves no drivable orphans.
    ports.cascade_kill_children(id, "parent-exit");
    ports.broadcast_terminal_sessions();
    if let Some(session) = &session {
        let how = if ports.is_reloading(id) { "reloaded" } else { "exited" };
        ports.report_child_end(session, exit_code.as_f64(), how);
        ports.terminal_exited(id, zero || ports.is_reloading(id));
    }
}
