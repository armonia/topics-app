//! What the runtime asks of the terminal and of the server (`RuntimeHost`,
//! `configureSubagentRuntime` in Bun).

use std::collections::HashMap;
use std::sync::{Mutex, Weak};

use topics_server_core::js;
use topics_server_native_agent::ports::{PortFuture, RuntimeHost};
use topics_server_native_agent::subagent::types::{ChildRef, ExitInfo, SubAgentResult};
use topics_server_shared::server::subagent_store as rows;

use crate::{discovery, lock, write, Inner, Term};
use topics_server_agents_around::agents::subagent_births::ChildRoom;
use topics_server_agents_around::ports::SubagentRows;

const STALE_RESULT_MS: i64 = 15 * 60_000;
const STALE_SWEEP_MS: i64 = 60_000;

#[derive(Default)]
pub(crate) struct Sweep {
    first_seen: HashMap<String, i64>,
    last: i64,
}

pub(crate) struct Host {
    pub(crate) inner: Weak<Inner>,
    pub(crate) sweep: Mutex<Sweep>,
}

struct Rows<'a>(&'a Inner);

impl SubagentRows for Rows<'_> {
    fn count_local_children_born_since(&self, parent_session_key: &str, since_iso: &str) -> usize {
        self.0.read(|c| Ok(rows::count_local_children_born_since(c, parent_session_key, since_iso))).unwrap_or(0).max(0) as usize
    }
}

impl Inner {
    /// Adopt the conversation the child's CLI really writes onto the roster and
    /// the rows. `true` when the id changed.
    pub(crate) fn adopt_transcript(&self, child: &mut ChildRef) -> bool {
        if child.parent_session_key.is_none() {
            return false;
        }
        let pid = self.terminals.get(&child.id).ok().flatten().and_then(|t| t.pty_pid).filter(|p| *p > 0);
        let found = pid.and_then(|pid| discovery::live_claude_session_id(&self.home, pid)).or_else(|| self.found_by_prompt(child));
        let Some(found) = found.filter(|f| child.claude_session_id.as_deref() != Some(f.as_str())) else { return false };
        child.claude_session_id = Some(found.clone());
        let (id, session) = (child.id.clone(), found.clone());
        write(&self.db, &tokio::runtime::Handle::current(), move |c| {
            rows::set_subagent_session_id(c, &id, &session);
            Ok(())
        });
        // The roster moves its own resume id, the terminal row with it.
        self.terminals.adopt_session_id(&child.id, &found);
        true
    }

    fn found_by_prompt(&self, child: &ChildRef) -> Option<String> {
        let snippet = child.spawn_prompt_snippet.as_deref().filter(|s| !s.is_empty())?;
        let recorded = child.claude_session_id.as_deref().filter(|s| !s.is_empty());
        if recorded.is_some_and(|id| self.transcript_of(&child.cwd, id).exists()) {
            return None;
        }
        // The conversations held by every other session are never taken.
        let mut held: std::collections::HashSet<String> =
            self.terminals.list().unwrap_or_default().into_iter().filter(|t| t.id != child.id).filter_map(|t| t.claude_session_id).collect();
        let others = self.read(|c| {
            let mut statement = c.prepare("SELECT claude_session_id AS id FROM subagents WHERE id <> ? AND claude_session_id IS NOT NULL")?;
            let ids = statement.query_map([&child.id], |r| r.get::<_, String>(0))?.filter_map(Result::ok).collect::<Vec<_>>();
            Ok(ids)
        });
        held.extend(others.unwrap_or_default());
        let since = topics_server_native_agent::subagent::parse_iso(&child.created_at).unwrap_or(0) as f64;
        discovery::discover_subagent_session_id(&self.home, &child.cwd, snippet, since, &held)
    }

    pub(crate) fn transcript_of(&self, cwd: &str, session: &str) -> std::path::PathBuf {
        topics_server_chat::external::claude_transcript_path::claude_transcript_path(&self.home, cwd, session)
    }

    pub(crate) fn live_children(&self) -> Vec<Term> {
        self.terminals.list().unwrap_or_default().into_iter().filter(|t| t.parent_session_key.as_deref().is_some_and(|p| !p.is_empty())).collect()
    }
}

impl RuntimeHost for Host {
    fn live_children(&self) -> Vec<ChildRef> {
        let Some(inner) = self.inner.upgrade() else { return Vec::new() };
        inner.live_children().iter().map(|t| inner.child_ref(t)).collect()
    }

    fn adopt_transcript_id(&self, child: &mut ChildRef) {
        if let Some(inner) = self.inner.upgrade() {
            inner.adopt_transcript(child);
        }
    }

    fn read_lines(&self, child: &ChildRef) -> PortFuture<Option<Vec<String>>> {
        let (inner, mut child) = (self.inner.upgrade(), child.clone());
        Box::pin(async move {
            let inner = inner?;
            inner.adopt_transcript(&mut child);
            let session = child.claude_session_id.as_deref().filter(|s| !s.is_empty())?;
            let text = tokio::fs::read(inner.transcript_of(&child.cwd, session)).await.ok()?;
            Some(String::from_utf8_lossy(&text).split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect())
        })
    }

    fn branch_of(&self, cwd: &str) -> Option<String> {
        self.inner.upgrade()?.branch_of(cwd)
    }

    fn park(&self, child: &ChildRef, idle_ms: i64, before_kill: &dyn Fn()) -> bool {
        self.inner.upgrade().is_some_and(|inner| inner.terminals.park(&child.id, idle_ms, before_kill))
    }

    fn broadcast(&self) {
        if let Some(inner) = self.inner.upgrade() {
            inner.terminals.broadcast_sessions();
        }
    }

    /// Always: a result nobody can take yet stays owed on the child's row.
    fn has_result_handler(&self) -> bool {
        true
    }

    fn deliver_result(&self, info: ExitInfo) -> Result<(), String> {
        self.inner.upgrade().map_or(Ok(()), |inner| inner.server.deliver_result(info))
    }

    fn wait_changed(&self, parent_session_key: &str) {
        if let Some(inner) = self.inner.upgrade() {
            inner.server.wait_changed(parent_session_key);
        }
    }

    fn default_model(&self, provider: Option<&str>) -> Option<String> {
        self.inner.upgrade()?.server.default_model(provider)
    }

    fn machine_room(&self) -> Option<ChildRoom> {
        self.inner.upgrade()?.server.machine_room()
    }

    fn admit_local_child(&self, parent_session_key: &str, live_here: usize, room: Option<&ChildRoom>) -> Option<String> {
        let inner = self.inner.upgrade()?;
        let now = js::now_ms() as f64;
        let refusal = lock(&inner.births).admit(&Rows(&inner), parent_session_key, live_here, room, now);
        refusal
    }

    /// `sweepStaleResults`: a result owed for 15 minutes is delivered again.
    fn stale_results(&self) -> Vec<(SubAgentResult, String)> {
        let Some(inner) = self.inner.upgrade() else { return Vec::new() };
        let now = js::now_ms();
        let mut sweep = lock(&self.sweep);
        if now - sweep.last < STALE_SWEEP_MS {
            return Vec::new();
        }
        sweep.last = now;
        let mut owed = std::collections::HashSet::new();
        let mut again = Vec::new();
        for pending in inner.read(|c| Ok(rows::all_pending_results(c))).unwrap_or_default() {
            for result in pending.results {
                let Ok(result) = serde_json::from_value::<SubAgentResult>(result) else { continue };
                let key = result.key();
                owed.insert(key.clone());
                let since = *sweep.first_seen.entry(key.clone()).or_insert(now);
                if now - since < STALE_RESULT_MS {
                    continue;
                }
                sweep.first_seen.insert(key, now);
                again.push((result, pending.row.parent_session_key.clone()));
            }
        }
        sweep.first_seen.retain(|key, _| owed.contains(key));
        again
    }

    fn reset_stale_sweep(&self) {
        *lock(&self.sweep) = Sweep::default();
    }

    fn dormant_child_rows(&self) -> Vec<(String, Option<String>)> {
        let Some(inner) = self.inner.upgrade() else { return Vec::new() };
        inner
            .read(|c| {
                let mut statement = c.prepare("SELECT id, created_at FROM terminal_sessions WHERE parent_session_key IS NOT NULL AND status = 'dormant'")?;
                let found = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.filter_map(Result::ok).collect();
                Ok(found)
            })
            .unwrap_or_default()
    }

    fn delete_terminal_row(&self, id: &str) {
        let Some(inner) = self.inner.upgrade() else { return };
        let id = id.to_string();
        write(&inner.db, &tokio::runtime::Handle::current(), move |c| c.execute("DELETE FROM terminal_sessions WHERE id = ?", [id]));
    }
}
