//! `native/server-terminals` in the server without Bun.
//!
//! The roster is put in the registry both as itself and as the
//! [`TerminalsHandle`] neighbours use. What it asks of them is found when asked:
//! a neighbour that is not in the registry is said once, by the name of what is
//! missing, and nothing is made up in its place.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, Weak};

use axum::body::Bytes;
use axum::extract::Path;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::AttentionStore;
use topics_server_browser::BrowserEngine;
use topics_server_browser::ChromiumEngine;
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_subagents::{Subagents, Term};
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_shared::services::daemon_state;
use topics_server_terminals::api::{TerminalPort, TerminalsHandle};
use topics_server_terminals::live::{EndedTerminal, Neighbours, Terminals, TrackedState};

use super::browser_api::ProjectDirs;
use crate::App;

mod attention;

/// Weak: the registry holds the roster, which holds this.
struct Registry {
    app: Weak<App>,
    said: Mutex<HashSet<&'static str>>,
    runtime: tokio::runtime::Handle,
    attention: attention::Queue,
}

impl Registry {
    fn tell_attention(&self, fact: attention::Fact) {
        if let Some(store) = self.find::<Mutex<AttentionStore>>("server-attention::api::AttentionStore") {
            self.attention.tell(store, fact);
        }
    }

    fn missing(&self, what: &'static str) {
        if self.said.lock().unwrap_or_else(|p| p.into_inner()).insert(what) {
            eprintln!("[terminals] not wired: {what}");
        }
    }

    fn find<T: std::any::Any + Send + Sync>(&self, what: &'static str) -> Option<Arc<T>> {
        let found = self.app.upgrade()?.services.find::<T>();
        if found.is_none() {
            self.missing(what);
        }
        found
    }

    fn tracker(&self) -> Option<Arc<Tracker>> {
        self.find("server-claude-code::session::tracker::Tracker")
    }

    fn subagents(&self) -> Option<Arc<Subagents>> {
        self.find("server-agents-around::subagents::Subagents")
    }
}

impl Neighbours for Registry {
    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn register_session(&self, claude_session_id: &str, cwd: &str) {
        if let Some(t) = self.tracker() {
            t.register_terminal_session(claude_session_id, Some(cwd).filter(|c| !c.is_empty()), None);
        }
    }

    fn drop_session(&self, claude_session_id: &str) {
        if let Some(t) = self.tracker() {
            t.drop_terminal_session(claude_session_id);
        }
    }

    fn note_dormant(&self, claude_session_id: &str) {
        if let Some(t) = self.tracker() {
            t.note_dormant(claude_session_id, None);
        }
    }

    fn note_pty_activity(&self, claude_session_id: &str) {
        if let Some(t) = self.tracker() {
            t.note_pty_activity(claude_session_id, None);
        }
    }

    fn note_pty_crash(&self, claude_session_id: &str, exit_code: i32) {
        if let Some(t) = self.tracker() {
            t.note_pty_crash(claude_session_id, exit_code, None);
        }
    }

    fn tracked_state(&self, claude_session_id: &str) -> Option<TrackedState> {
        let state = self.tracker()?.get_session(claude_session_id)?;
        Some(TrackedState {
            phase: serde_json::to_value(state.phase).ok().and_then(|p| p.as_str().map(str::to_string)),
            awaiting_human: state.pending_approval.is_some_and(|p| !p.is_null()),
        })
    }

    fn attention_activity(&self, id: &str, kind: &str, claude_session_id: Option<&str>, busy: bool) {
        // Only claude panes move the attention state.
        if kind != "claude-code" && kind != "claude-code-team" {
            return;
        }
        // A terminal whose hooks already spoke is driven by them: read now, not when applied.
        let tracked = claude_session_id.filter(|c| !c.is_empty()).and_then(|c| self.tracker()?.get_session(c));
        let last_hook_at = tracked.and_then(|state| state.last_hook_at);
        let claude_session_id = claude_session_id.map(str::to_string);
        self.tell_attention(attention::Fact::Activity { id: id.into(), kind: kind.into(), claude_session_id, busy, last_hook_at });
    }

    fn attention_exited(&self, id: &str, by_person: bool) {
        self.tell_attention(attention::Fact::Exited { id: id.into(), by_person });
    }

    fn attention_closed(&self, id: &str) {
        self.tell_attention(attention::Fact::Closed { id: id.into() });
    }

    fn child_phase(&self, id: &str) -> Option<Value> {
        self.subagents()?.child_phase(id)
    }

    fn report_child_end(&self, child: EndedTerminal, exit_code: Option<i64>, how: &str) {
        // Only a sub-agent has a parent to tell. A plain exit reaches the
        // sub-agents through `TerminalPort::on_exit`: said here, it would be said twice.
        if how == "exited" || child.parent_session_key.as_deref().is_none_or(str::is_empty) {
            return;
        }
        if let Some(subagents) = self.subagents() {
            let child = Term {
                id: child.id,
                name: child.name,
                cwd: child.cwd,
                session_type: "claude-code".into(),
                topic_id: None,
                parent_session_key: child.parent_session_key,
                claude_session_id: child.claude_session_id,
                pty_pid: None,
                busy: false,
                created_at: child.created_at,
            };
            subagents.report_child_end(&child, exit_code, how);
        }
    }

    /// The boot sweep of the children runs only now: before, it would report living ones lost.
    fn roster_ready(&self) {
        if let Some(subagents) = self.subagents() {
            subagents.boot_child_sweep();
        }
    }

    /// `setTerminalBrowserCloser`: the pane is closed and its context destroyed.
    fn close_browser(&self, context_id: &str) {
        let Some(app) = self.app.upgrade() else { return };
        app.ctx.events.publish(json!({ "type": "browser:close-pane", "contextId": context_id }));
        if let Some(engine) = self.find::<ChromiumEngine>("server-browser::service::ChromiumEngine") {
            let context = context_id.to_string();
            self.runtime.spawn(async move {
                // No such context is the common case, and nothing to say.
                let _ = engine.destroy_context(&context).await;
            });
        }
    }

    fn holds_frozen_tree(&self, id: &str) -> bool {
        self.find::<SwapFreezeHold>("server-shared::server::swap_freeze_hold::SwapFreezeHold").is_some_and(|hold| hold.is_swap_freeze_hold(id))
    }

    fn resolve_project_path(&self, path: &str) -> Option<String> {
        let folders = self.find::<ProjectDirs>("server-app::wire::browser_api::ProjectDirs")?;
        // Database and disk, asked from a request: off the threads that move bytes.
        tokio::task::block_in_place(|| folders.resolve(path))
    }

    /// `memSignal.swap().sustained`: the swap that really bites.
    fn memory_at_ceiling(&self) -> Option<bool> {
        Some(self.find::<MemSignal>("server-fleet::nodes::mem_signal::MemSignal")?.swap().sustained)
    }
}

pub fn install(app: &Arc<App>) {
    let neighbours = Arc::new(Registry { app: Arc::downgrade(app), said: Mutex::default(), runtime: tokio::runtime::Handle::current(), attention: attention::Queue::start() });
    let terminals = Terminals::new(app.ctx.clone(), app.root.clone(), neighbours);
    app.services.put(Arc::new(TerminalsHandle(terminals.clone())));
    app.services.put(terminals);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let terminals = app.services.get::<Terminals>();
    let router = terminals.router();
    // The E2E router of Bun answers nothing on a server that is not a test one.
    if std::env::var("TOPICS_E2E").ok().as_deref() != Some("1") {
        return router;
    }
    router.merge(e2e_router(terminals))
}

pub fn start(app: &Arc<App>) {
    write_daemon_state(app.port);
    app.services.get::<Terminals>().start()
}

/// Panes, their hooks and their MCP servers call back with the daemon token, and
/// without Bun the boot writes no state file yet. A file this process already
/// wrote is left alone, so a later owner of the boot wins without a change here.
fn write_daemon_state(port: u16) {
    let home = dirs::topics_home().to_string_lossy().into_owned();
    if daemon_state::read_state(&home).is_some_and(|state| state.pid.as_u64() == Some(u64::from(std::process::id()))) {
        return;
    }
    if let Err(error) = daemon_state::write_state(&home, port) {
        eprintln!("[terminals] the daemon state file was not written: {error}");
    }
}

/// The terminal fixtures of `server/routes/e2e.ts`.
fn e2e_router(terminals: Arc<Terminals>) -> Router<Ctx> {
    let park_idle = terminals.clone();
    let park = terminals.clone();
    let orphan = terminals;
    Router::new()
        .route(
            "/api/test/terminal/park-idle",
            post(move |body: Bytes| async move {
                let threshold = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b["thresholdMs"].as_f64()).filter(|ms| *ms >= 0.0).unwrap_or(0.0);
                let mut answer = serde_json::Map::from_iter([("ok".to_string(), Value::Bool(true))]);
                if let Value::Object(result) = park_idle.park_idle(threshold as i64) {
                    answer.extend(result);
                }
                reply(StatusCode::OK, Value::Object(answer))
            }),
        )
        .route(
            "/api/test/terminal/{id}/park",
            post(move |Path(id): Path<String>, body: Bytes| async move {
                let code = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b["exitCode"].as_i64());
                fixture(park.park_for_test(&id, code), id)
            }),
        )
        .route(
            "/api/test/terminal/{id}/orphan",
            post(move |Path(id): Path<String>| async move { fixture(orphan.orphan_for_test(&id, "claude-code"), id) }),
        )
}

fn fixture(found: bool, id: String) -> Response {
    if found {
        reply(StatusCode::OK, json!({ "ok": true, "id": id }))
    } else {
        reply(StatusCode::NOT_FOUND, json!({ "error": "no live session with this id" }))
    }
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store"), (header::CONTENT_TYPE, "application/json")], body.to_string()).into_response()
}
