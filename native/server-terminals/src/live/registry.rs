//! `server/routes/terminal-registry.ts`: retiring a pane, parking an idle one,
//! and following the conversation a CLI is on.

use std::collections::HashSet;
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use topics_server_chat::external::claude_transcript_path::claude_transcript_path;
use topics_server_chat::external::orphan_sessions::referenced_session_ids_in;
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js};

use super::park::{decide_park, is_claude, ParkCandidate};
use super::{lock, socket, Out, Terminals};

/// The conversation a running Claude CLI is on: the file it keeps for its own
/// process follows a `/clear`, the id it was spawned with does not.
fn live_claude_session_id(pid: i64) -> Option<String> {
    let file = dirs::home().join(".claude/sessions").join(format!("{pid}.json"));
    let entry: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    entry["sessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

impl Terminals {
    /// Moves a pane's resume id, row included.
    pub(super) fn move_claude_session(&self, id: &str, claude_session_id: &str) {
        let cwd = {
            let mut inner = lock(&self.inner);
            let Some(pane) = inner.state.sessions.get_mut(id) else { return };
            pane.claude_session_id = Some(claude_session_id.to_string());
            pane.cwd.clone()
        };
        if let Err(error) = self.execute("UPDATE terminal_sessions SET claude_session_id = ? WHERE id = ?", vec![Sql::Text(claude_session_id.into()), Sql::Text(id.into())]) {
            eprintln!("[Terminal] terminal_sessions: moving {id} to session {claude_session_id} failed: {error}");
        }
        self.neighbours.register_session(claude_session_id, &cwd);
        self.broadcast_roster();
    }

    /// `followClaudeSessionIds`: every Claude pane behind its CLI, or only `id`.
    pub(super) fn follow_claude_sessions(&self, only: Option<&str>) {
        let panes = match only {
            Some(id) => self.session(id).into_iter().collect(),
            None => self.session_list(),
        };
        for pane in panes {
            let child = pane.parent_session_key.as_deref().is_some_and(|p| !p.is_empty());
            let Some(pid) = pane.pty_pid.filter(|p| *p > 0 && is_claude(&pane.kind) && !child) else { continue };
            if let Some(current) = live_claude_session_id(pid).filter(|c| pane.claude_session_id.as_deref() != Some(c)) {
                self.move_claude_session(&pane.id, &current);
            }
        }
    }

    pub(super) fn children_of(&self, parent: &str) -> Vec<String> {
        self.session_list().into_iter().filter(|s| s.parent_session_key.as_deref() == Some(parent)).map(|s| s.id).collect()
    }

    /// Model-spawned children are reaped with their parent: no drivable PTY with a dead owner.
    pub(super) fn kill_children(&self, parent: &str, caller: &str) {
        for child in self.children_of(parent) {
            self.kill(&child, "subagent-cascade", caller);
        }
    }

    /// `retireTerminalSession`. `false`: nothing to retire, in memory or written.
    pub(super) fn retire(&self, id: &str, swept: bool, caller: &str) -> bool {
        let session = self.session(id);
        let key = id.to_string();
        let row: Option<(Option<String>, Option<String>)> = self
            .ctx
            .db
            .read_blocking(move |c| c.query_row("SELECT claude_session_id, type FROM terminal_sessions WHERE id = ?", [key], |r| Ok((r.get(0)?, r.get(1)?))).optional())
            .ok()
            .flatten();
        if session.is_none() && row.is_none() {
            return false;
        }
        // Read before row and entry go, or the phase stays in the tracker for ever.
        let (row_claude, row_kind) = row.unwrap_or_default();
        let claude = session.as_ref().and_then(|s| s.claude_session_id.clone()).or(row_claude).filter(|c| !c.is_empty());
        let kind = session.as_ref().map(|s| s.kind.clone()).or(row_kind).unwrap_or_default();
        if session.is_some() {
            self.kill(id, if swept { "retirement-sweep" } else { "user-close" }, caller);
            let mut inner = lock(&self.inner);
            inner.state.sessions.shift_remove(id);
            for socket in inner.state.session_sockets.shift_remove(id).into_iter().flatten() {
                if let Some(s) = inner.sockets.get(&socket) {
                    let _ = s.tx.send(Out::Close(1000, "Session killed".into()));
                }
            }
        }
        if let Err(error) = self.execute("DELETE FROM terminal_sessions WHERE id = ?", vec![Sql::Text(id.into())]) {
            eprintln!("[Terminal] terminal_sessions: deleting the row of retired {id} failed: {error}");
        }
        if let Some(claude) = claude.filter(|_| is_claude(&kind)) {
            self.neighbours.drop_session(&claude);
        }
        self.clear_activity(id);
        self.kill_children(id, if swept { "retirement-sweep" } else { "parent-delete" });
        // The entry is gone before the `exit` frame arrives: reported from here.
        if let Some(session) = &session {
            self.neighbours.report_child_end(
                super::EndedTerminal {
                    id: session.id.clone(),
                    name: session.name.clone(),
                    cwd: session.cwd.clone(),
                    created_at: session.created_at.clone(),
                    claude_session_id: session.claude_session_id.clone(),
                    parent_session_key: session.parent_session_key.clone(),
                    spawn_prompt_snippet: session.spawn_prompt_snippet.clone(),
                },
                None,
                if swept { "swept" } else { "closed" },
            );
            self.exited(session, None);
        }
        self.neighbours.close_browser(&format!("term-{id}"));
        self.neighbours.attention_closed(id);
        self.broadcast_roster();
        true
    }

    /// Session ids some Topics tab shows; `None` when unreadable: not knowing is
    /// not a licence to kill.
    fn open_tabs(&self) -> Option<HashSet<String>> {
        let values = self.ctx.db.read_blocking(|c| {
            let mut statement = c.prepare("SELECT value FROM ui_state")?;
            let rows = statement.query_map([], |r| r.get::<_, Option<String>>(0))?;
            rows.collect::<Result<Vec<_>, _>>()
        });
        match values {
            Ok(values) => Some(values.into_iter().flatten().flat_map(|v| referenced_session_ids_in(&v)).collect()),
            Err(error) => {
                eprintln!("[Terminal] reading the open tabs failed, nothing is parked in this pass: {error}");
                None
            }
        }
    }

    /// `tryParkSession`: the one gate both sweeps go through.
    fn try_park(&self, id: &str, threshold_ms: i64, why: &str, caller: &str, open_tab: bool, child: Option<&dyn Fn()>) -> Result<(), &'static str> {
        // The park resumes from this id: it must be the conversation the CLI is on.
        self.follow_claude_sessions(Some(id));
        let Some(s) = self.session(id) else { return Err("gone") };
        let (busy, last_at, attached) = {
            let inner = lock(&self.inner);
            let activity = inner.state.activity.get(id);
            (activity.is_some_and(|a| a.busy), activity.map(|a| a.last_at).filter(|at| *at != 0), inner.state.session_sockets.get(id).map_or(0, |set| set.len()))
        };
        let claude = s.claude_session_id.as_deref().filter(|c| !c.is_empty());
        let tracked = claude.and_then(|c| self.neighbours.tracked_state(c)).unwrap_or_default();
        decide_park(
            &ParkCandidate {
                kind: &s.kind,
                claude_session_id: claude,
                busy,
                idle_ms: last_at.map(|at| js::now_ms() - at),
                attached_clients: attached,
                has_open_tab: open_tab,
                has_transcript: claude.is_some_and(|c| claude_transcript_path(&dirs::home(), &s.cwd, c).exists()),
                // A child's own transcript says its turn ended: the tracker's phase
                // (which can miss a turn end) does not veto it.
                phase: tracked.phase.as_deref().filter(|_| child.is_none()),
                has_frozen_tree: self.neighbours.holds_frozen_tree(id),
                awaiting_human: tracked.awaiting_human,
            },
            threshold_ms,
        )?;
        // A sub-agent is retired by its orchestrator.
        if child.is_none() && s.parent_session_key.as_deref().is_some_and(|p| !p.is_empty()) {
            return Err("sub-agent");
        }
        println!("[Terminal] parking {id} ({}): {why}. It comes back with --resume on the next open.", s.kind);
        if let Some(before_kill) = child {
            before_kill();
        }
        lock(&self.inner).state.parked_by_server.insert(id.to_string());
        // The rest (row dormant, sockets closed) is the exit path's.
        self.kill(id, "park", caller);
        Ok(())
    }

    fn sweep(&self, ids: Vec<String>, threshold_ms: i64, why: &str, caller: &str, tabs: Option<Option<HashSet<String>>>) -> Value {
        let (mut parked, mut skipped) = (Vec::new(), Vec::new());
        for id in ids {
            if !self.exists(&id) {
                continue;
            }
            let open_tab = tabs.as_ref().is_some_and(|t| t.as_ref().is_none_or(|t| t.contains(&id)));
            match self.try_park(&id, threshold_ms, why, caller, open_tab, None) {
                Ok(()) => parked.push(id),
                Err(reason) => skipped.push(json!({ "id": id, "reason": reason })),
            }
        }
        json!({ "parked": parked, "skipped": skipped })
    }

    pub(super) fn park_finished_child(&self, id: &str, threshold_ms: i64, before_kill: &dyn Fn()) -> bool {
        self.try_park(id, threshold_ms, "its turn was reported", "subagent-retire", false, Some(before_kill)).is_ok()
    }

    pub(super) fn park_idle_sessions(&self, threshold_ms: i64) -> Value {
        let ids = self.session_list().into_iter().map(|s| s.id).collect();
        let tabs = self.open_tabs();
        self.sweep(ids, threshold_ms, "no activity", "idle-reaper", Some(tabs))
    }

    pub(super) fn park_orphan_sessions(&self, ids: &[String], threshold_ms: i64) -> Value {
        self.sweep(ids.to_vec(), threshold_ms, "no interface shows it", "orphan-sweep", None)
    }

    /// `parkTerminalSession`: the state a restart leaves, without a restart.
    pub(super) fn park_now(&self, id: &str, exit_code: Option<i64>) -> bool {
        let Some(session) = self.session(id) else { return false };
        let resumable = session.claude_session_id.as_deref().is_some_and(|c| !c.is_empty());
        {
            // The entry goes before the kill: the `exit` handler deletes the row of a shell it still finds.
            let mut inner = lock(&self.inner);
            inner.state.sessions.shift_remove(id);
            let (code, reason) = if resumable {
                (socket::CLOSE_DORMANT, topics_server_chat::checks::shared_terminal_messages::encode_exit_reason("dormant", exit_code.map(|c| c as f64)))
            } else {
                (1000, "Session parked".to_string())
            };
            for s in inner.state.session_sockets.shift_remove(id).into_iter().flatten() {
                if let Some(s) = inner.sockets.get(&s) {
                    let _ = s.tx.send(Out::Close(code, reason.clone()));
                }
            }
        }
        self.clear_activity(id);
        if let Err(error) = self.execute("UPDATE terminal_sessions SET status = 'dormant', exit_code = ? WHERE id = ?", vec![exit_code.map_or(Sql::Null, Sql::Integer), Sql::Text(id.into())]) {
            eprintln!("[Terminal] terminal_sessions: marking parked {id} dormant failed: {error}");
        }
        self.kill(id, "test-park-fixture", "e2e-fixture");
        self.broadcast_roster();
        true
    }

    /// `orphanTerminalSession`: listed, with nothing running behind it.
    pub(super) fn orphan_now(&self, id: &str, session_type: &str) -> bool {
        if !self.exists(id) {
            return false;
        }
        lock(&self.inner).orphaned.insert(id.to_string());
        self.kill(id, "test-orphan-fixture", "e2e-fixture");
        {
            let mut inner = lock(&self.inner);
            if let Some(s) = inner.state.sessions.get_mut(id) {
                s.kind = session_type.to_string();
                s.created_at = js::iso_time(js::now_ms() - 60_000);
            }
        }
        self.broadcast_roster();
        true
    }

    pub(super) fn warming_promoted(&self) {
        let first = !self.reconciled.swap(true, Ordering::SeqCst);
        let deferred = self.warming.swap(0, Ordering::SeqCst);
        if deferred > 0 {
            println!("[Terminal] roster warming finished: {deferred} request(s) answered 503 instead of a false 404");
        }
        self.broadcast_roster();
        if first {
            self.neighbours.roster_ready();
        }
    }
}
