//! `server/routes/terminal-bridge-roster.ts` and the boot of the terminal
//! router: the roster against what the bridge holds, then the timers.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;
use topics_server_chat::external::claude_transcript_path::claude_transcript_path;
use topics_server_chat::external::transcript_keeper::restore_swept_transcript;
use topics_server_chat_api::terminal::session_create::{auto_name_sweeps, SessionRequest};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{Connection, Row};
use topics_server_core::{dirs, js};

use super::park::{self, decide_on_restart, is_claude, RestartAction};
use super::{host, lock, EndedTerminal, Terminals, TerminalSession};

struct Saved {
    session: TerminalSession,
    dormant: bool,
}

fn text(row: &Row, name: &str) -> Option<String> {
    row.get::<_, Option<String>>(name).ok().flatten().filter(|s| !s.is_empty())
}

fn number(row: &Row, name: &str) -> Option<i64> {
    row.get::<_, Option<i64>>(name).ok().flatten()
}

fn saved_rows(c: &Connection) -> topics_server_core::rusqlite::Result<Vec<Saved>> {
    let mut statement = c.prepare("SELECT * FROM terminal_sessions")?;
    let rows = statement.query_map([], |row| {
        let side = |name: &str, default: u16| number(row, name).and_then(|n| u16::try_from(n).ok()).filter(|n| *n > 0).unwrap_or(default);
        Ok(Saved {
            dormant: text(row, "status").as_deref() == Some("dormant"),
            session: TerminalSession {
                id: row.get("id")?,
                name: text(row, "name").unwrap_or_default(),
                name_source: text(row, "name_source").unwrap_or_else(|| "default".into()),
                created_at: text(row, "created_at").unwrap_or_else(|| js::iso_time(js::now_ms())),
                cwd: text(row, "cwd").unwrap_or_default(),
                command: text(row, "command").unwrap_or_default(),
                cols: side("cols", 120),
                rows: side("rows", 30),
                topic_id: text(row, "topic_id"),
                kind: text(row, "type").unwrap_or_else(|| "shell".into()),
                skip_permissions: number(row, "skip_permissions") != Some(0),
                claude_session_id: text(row, "claude_session_id"),
                pty_pid: None,
                parent_session_key: text(row, "parent_session_key"),
                spawn_prompt_snippet: None,
            },
        })
    })?;
    // A row that cannot be read does not take the others with it.
    Ok(rows.filter_map(Result::ok).collect())
}

pub(super) fn request_of(s: &TerminalSession) -> SessionRequest {
    SessionRequest {
        id: s.id.clone(),
        name: s.name.clone(),
        cwd: s.cwd.clone(),
        command: None,
        cols: s.cols.into(),
        rows: s.rows.into(),
        topic_id: s.topic_id.clone(),
        session_type: s.kind.clone(),
        skip_permissions: s.skip_permissions,
        claude_session_id: s.claude_session_id.clone(),
        parent_session_key: s.parent_session_key.clone(),
        name_source: s.name_source.clone(),
        launch: None,
    }
}

impl Terminals {
    fn saved(&self) -> Vec<Saved> {
        self.ctx.db.read_blocking(saved_rows).unwrap_or_else(|error| {
            eprintln!("[Terminal] terminal_sessions cannot be read: {error}");
            Vec::new()
        })
    }

    /// Lists a surviving (or presumably surviving) PTY again.
    fn reattach(&self, session: TerminalSession) {
        let claude = session.claude_session_id.clone().filter(|_| is_claude(&session.kind));
        let cwd = session.cwd.clone();
        {
            let mut inner = lock(&self.inner);
            inner.state.session_sockets.entry(session.id.clone()).or_default();
            // Its first frame repaints a screen that already existed.
            inner.marks.note_reattached(&session.id);
            inner.state.sessions.insert(session.id.clone(), session);
        }
        if let Some(claude) = claude {
            self.neighbours.register_session(&claude, &cwd);
        }
    }

    /// The `id → pid` the bridge holds; `None` when it did not answer, which is
    /// not an empty list.
    async fn bridge_list(&self) -> Option<HashMap<String, i64>> {
        let (tx, rx) = oneshot::channel();
        *lock(&self.list_waiter) = Some(tx);
        // Not connected yet: the deadline drives the retry.
        let _ = self.send_to_bridge(json!({ "type": "list" }));
        let answer = tokio::time::timeout(Duration::from_secs(2), rx).await.ok().and_then(Result::ok);
        if answer.is_none() {
            lock(&self.list_waiter).take();
        }
        answer.map(|list| list.as_array().into_iter().flatten().filter_map(|s| Some((s["id"].as_str()?.to_string(), s["pid"].as_i64().unwrap_or(0)))).collect())
    }

    /// `reconcileSessions`. A bridge that does not answer is retried and then the
    /// rows are restored untouched: its PTYs may be alive.
    pub(super) async fn reconcile(&self) {
        if self.disabled() {
            self.warming_promoted();
            return;
        }
        let mut listed = None;
        for attempt in 0..=8 {
            listed = self.bridge_list().await;
            if listed.is_some() || attempt == 8 {
                break;
            }
            eprintln!("[Terminal] bridge 'list' unanswered (attempt {}/8): reconnecting and retrying, live PTYs left untouched", attempt + 1);
            let _ = self.ensure_bridge().await;
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let Some(listed) = listed else {
            eprintln!("[Terminal] bridge 'list' never answered: restoring the saved sessions without reconciling, to keep live PTYs");
            for saved in self.saved() {
                if !self.exists(&saved.session.id) {
                    self.reattach(saved.session);
                }
            }
            self.warming_promoted();
            return;
        };

        let rows = self.saved();
        let known: HashSet<&str> = rows.iter().map(|r| r.session.id.as_str()).collect();
        for saved in rows.iter().filter(|r| listed.contains_key(&r.session.id)) {
            if !self.exists(&saved.session.id) {
                let mut session = saved.session.clone();
                session.pty_pid = listed.get(&session.id).copied();
                println!("[Terminal] Reattached to surviving session {} ({})", session.id, session.kind);
                self.reattach(session);
            }
        }
        for id in listed.keys().filter(|id| !known.contains(id.as_str())) {
            self.kill(id, "orphan-cleanup", "startup-reconcile");
        }
        for saved in rows.iter().filter(|r| !listed.contains_key(&r.session.id)) {
            self.settle_lost(saved).await;
        }
        self.warming_promoted();
    }

    /// A row whose PTY did not survive: park, drop or relaunch.
    async fn settle_lost(&self, saved: &Saved) {
        let s = &saved.session;
        let claude = s.claude_session_id.as_deref().filter(|_| is_claude(&s.kind));
        if let Some(claude) = claude {
            // The CLI's own cleanup may have taken it: put the kept one back first.
            let (cwd, id, label) = (s.cwd.clone(), claude.to_string(), format!("tab {}", s.id));
            let _ = self.ctx.db.read_blocking(move |c| Ok(restore_swept_transcript(&dirs::home(), Some(c), Some(&cwd), Some(&id), &label)));
        }
        let has_transcript = claude.is_some_and(|c| claude_transcript_path(&dirs::home(), &s.cwd, c).exists());
        // No `exit` frame will come for a child lost with its PTY: told once, while the row is active.
        if !saved.dormant && s.parent_session_key.is_some() {
            let child = EndedTerminal {
                id: s.id.clone(),
                name: s.name.clone(),
                cwd: s.cwd.clone(),
                created_at: s.created_at.clone(),
                claude_session_id: s.claude_session_id.clone(),
                parent_session_key: s.parent_session_key.clone(),
                spawn_prompt_snippet: None,
            };
            self.neighbours.report_child_end(child, None, "lost");
        }
        let park = || {
            if let Err(error) = self.execute("UPDATE terminal_sessions SET status = 'dormant' WHERE id = ?", vec![Sql::Text(s.id.clone())]) {
                eprintln!("[Terminal] terminal_sessions: marking {} dormant failed: {error}", s.id);
            }
        };
        match decide_on_restart(&s.kind, s.claude_session_id.as_deref(), has_transcript) {
            RestartAction::Drop => {
                println!("[Terminal] removed {} {}: its transcript is gone, it cannot be restored", s.kind, s.id);
                if let Err(error) = self.execute("DELETE FROM terminal_sessions WHERE id = ?", vec![Sql::Text(s.id.clone())]) {
                    eprintln!("[Terminal] terminal_sessions: deleting {} failed: {error}", s.id);
                }
            }
            RestartAction::Park => {
                println!("[Terminal] parked {} {} (dormant, revived on focus)", s.kind, s.id);
                park();
            }
            // A standalone codex pane has no revive path: relaunched, not parked.
            RestartAction::Recreate => {
                println!("[Terminal] recreating codex session {}", s.id);
                if let Err(error) = self.create_session(request_of(s)).await {
                    eprintln!("[Terminal] failed to recreate codex session {}: {error}; parking it", s.id);
                    park();
                }
            }
        }
    }
}

pub(super) fn start(terminals: &Arc<Terminals>) {
    let t = terminals.clone();
    terminals.runtime.spawn(t.clone().idle_loop());
    // The reconcile runs even when the first connect fails: only it opens the roster.
    terminals.runtime.spawn(async move {
        if let Err(error) = t.ensure_bridge().await {
            eprintln!("[Terminal] Bridge init failed: {error}");
        }
        t.reconcile().await;
    });
    terminals.runtime.spawn(auto_name_sweeps(terminals.clone()));
    let Some(threshold) = park::idle_park_threshold_ms(host::var("TOPICS_TERMINAL_IDLE_PARK_MS").as_deref()) else { return };
    println!("[Terminal] parking of idle sessions is on: threshold {} min.", (threshold + 30_000) / 60_000);
    let t = terminals.clone();
    terminals.runtime.spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let pressure = t.neighbours.memory_at_ceiling();
            let wanted = park::threshold_under_pressure(threshold, pressure == Some(true));
            let _: Value = t.park_idle_sessions(wanted);
        }
    });
}
