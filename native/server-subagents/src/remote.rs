//! A child whose run lives on a paired node: what its caller reads of it and how
//! it ends here (`subagent-remote-{read,log-epoch,wiring}.ts`). The node itself is
//! behind [`RemoteChildren`], which the server wires.

use std::collections::HashSet;

use serde_json::Value;
use topics_server_core::js;
use topics_server_native_agent::subagent::types::{SubAgentResult, SubagentRow};
use topics_server_shared::ports::SubagentWaitEvents;
use topics_server_shared::server::subagent_store as rows;

use crate::{Pending, Refusal, Subagents};

/// A spawn that may leave this machine.
#[derive(Debug, Clone, Default)]
pub struct RemoteAttempt {
    pub parent_session_key: String,
    pub cwd: String,
    pub prompt: String,
    /// The name the caller chose.
    pub name: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub agent_type: Option<String>,
    /// `local` pins the child here, `node` gets a node or a refusal.
    pub machine: Option<String>,
    /// `asked` or `default`.
    pub runtime_reason: String,
    /// `isolation: "worktree"`: the node's checkout is born from origin's default branch.
    pub isolated: bool,
    /// Why this machine cannot start the child now (heat, ceiling, cap, memory): only what
    /// the MANDATE names of this machine keeps it here, wherever its checkout is.
    pub blocked: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RemoteStart {
    pub agent_id: String,
    pub name: String,
    pub branch: String,
    /// The node's name, for the answer.
    pub machine: String,
}

/// What asking the nodes gave.
#[derive(Debug, Clone, PartialEq)]
pub enum RemoteTry {
    Started(RemoteStart),
    /// No node takes it, the child stays here: why, when somebody can be told.
    Stayed(String),
}

/// The road to a child on a node (`createRemoteSubagentWiring`).
pub trait RemoteChildren: Send + Sync {
    /// `trySpawnRemote`.
    fn try_spawn(&self, attempt: RemoteAttempt) -> Pending<'_, Result<RemoteTry, Refusal>>;
    /// The body of `read_agent`; settles the child when its run is over.
    fn read(&self, row: SubagentRow, since: f64) -> Pending<'_, Result<Value, Refusal>>;
    /// Cancels the run on the node and closes the row, whether the node answers or not.
    fn stop(&self, row: SubagentRow) -> Pending<'_, ()>;
    /// `send_to_agent` on a child whose run is over: a new run for the same child.
    /// Answers the node's name.
    fn follow_up(&self, row: SubagentRow, input: String) -> Pending<'_, Result<(String, Option<String>), Refusal>>;
}

/// What `read_agent` and `list_agents` say of a child whose node is silent.
pub fn waiting_for_node(node: &str, since: i64, now: i64) -> String {
    let minutes = (((now - since) as f64 / 60_000.0).round() as i64).max(0);
    format!("waiting for the node {node}: silent for {minutes} min, its run may still be going (given up after {} h)", UNREACHABLE_GIVE_UP_MS / 3_600_000)
}

/// The ceiling on a silent node: until then its child is waiting, not failed.
pub const UNREACHABLE_GIVE_UP_MS: i64 = 24 * 60 * 60_000;

/// Room for 10 million events in one child's log.
const SCALE: i64 = 10_000_000;

/// The mark of one process, below a million: `epoch * SCALE` is a safe integer.
pub fn random_log_epoch() -> i64 {
    (uuid::Uuid::new_v4().as_u128() % 1_000_000) as i64
}

pub fn encode_log_offset(epoch: i64, index: usize) -> i64 {
    epoch * SCALE + index as i64
}

/// The index to resume from: 0 for a cursor of another process, which replays
/// instead of losing the first entries.
pub fn decode_log_since(epoch: i64, since: f64) -> usize {
    // `as` maps NaN to 0 and saturates.
    let asked = (since as i64).max(0);
    if asked / SCALE == epoch { (asked % SCALE) as usize } else { 0 }
}

/// What the caller can page of a child's run, keyed by comment id: a node's
/// report cannot be paged by itself.
#[derive(Debug, Default)]
pub struct RemoteChildLog {
    seen: HashSet<String>,
    texts: Vec<String>,
    /// The newest `createdAt` seen.
    pub last_at: Option<String>,
}

fn field<'a>(comment: &'a Value, key: &str) -> Option<&'a str> {
    comment.get(key).and_then(Value::as_str)
}

/// Whether a card comment of the node is the child speaking.
pub fn is_child_voice(comment: &Value) -> bool {
    field(comment, "author").is_some_and(|a| a == "agent" || a.starts_with("agent:")) && field(comment, "kind") != Some("status")
}

impl RemoteChildLog {
    pub fn fold(&mut self, comments: &[Value]) {
        for comment in comments {
            if !self.seen.insert(field(comment, "id").unwrap_or_default().to_string()) {
                continue;
            }
            if let Some(at) = field(comment, "createdAt").filter(|at| self.last_at.as_deref().is_none_or(|last| *at > last)) {
                self.last_at = Some(at.to_string());
            }
            // The node's own bookkeeping stays out; no author (an older node) is kept.
            if comment.get("author").is_some() && !is_child_voice(comment) {
                continue;
            }
            self.texts.push(field(comment, "content").unwrap_or_default().to_string());
        }
    }

    /// The entries from `since`, and the next index. Past the end: the log was
    /// born again, so it is replayed.
    pub fn page(&self, since: usize) -> (&[String], usize) {
        (self.texts.get(since..).unwrap_or(&self.texts), self.texts.len())
    }
}

/// What the child answered: its comments before the delivery and the delivery,
/// else its last word. The node's own services write after it.
pub fn child_answer_of(comments: &[Value]) -> String {
    let text = |c: &Value| field(c, "content").unwrap_or_default().to_string();
    let is = |c: &Value, kind: &str| is_child_voice(c) && field(c, "kind") == Some(kind);
    match comments.iter().rposition(|c| is(c, "delivery")) {
        Some(at) => comments[..at].iter().filter(|c| is(c, "comment")).chain([&comments[at]]).map(text).collect::<Vec<_>>().join("\n\n"),
        None => comments.iter().rfind(|c| is_child_voice(c)).or(comments.last()).map(text).unwrap_or_default(),
    }
}

struct Quiet;

impl SubagentWaitEvents for Quiet {
    fn note_subagent_wait_changed(&self, _: Option<&str>) {}
}

impl Subagents {
    /// The row of a child a node just took, with where its run is: one write, so
    /// that no sweep sees it as a local child. `Err`: there is no row.
    pub async fn insert_remote_child(&self, row: rows::NewSubagent, machine_id: &str, run_id: &str) -> Result<(), String> {
        let (parent, machine, run) = (row.parent_session_key.clone(), machine_id.to_string(), run_id.to_string());
        let written = self.inner.db.write(move |c| {
            let tx = c.unchecked_transaction()?;
            rows::insert_subagent(&tx, &Quiet, &row, &js::iso_time(js::now_ms()));
            crate::estimate::write_estimate(&tx, &row.id, row.runtime.as_deref());
            rows::mark_subagent_remote(&tx, &row.id, &machine, &run);
            let found = rows::get_subagent(&tx, &row.id).is_some_and(|r| r.remote_run_id.as_deref() == Some(run.as_str()));
            tx.commit()?;
            Ok(found)
        });
        match written.await {
            Ok(true) => {}
            Ok(false) => return Err("the row of the sub-agent was not written".into()),
            Err(error) => return Err(error.to_string()),
        }
        self.inner.server.wait_changed(&parent);
        self.inner.terminals.broadcast_sessions();
        Ok(())
    }

    /// A follow-up's run has started: the ended row works again, with what it was asked.
    pub async fn revive_remote_child(&self, row: &SubagentRow, machine_id: &str, run_id: &str, branch: &str, mandate: &str) -> Result<(), String> {
        let (id, parent) = (row.id.clone(), row.parent_session_key.clone());
        let (machine, run, at, mandate, prior) = (machine_id.to_string(), run_id.to_string(), branch.to_string(), mandate.to_string(), row.remote_run_id.clone().unwrap_or_default());
        let written = self.inner.db.write(move |c| {
            let tx = c.unchecked_transaction()?;
            let revived = rows::revive_remote_child(&tx, &Quiet, &id, &machine, &run, &at, &prior);
            rows::set_remote_mandate(&tx, &id, &mandate);
            tx.commit()?;
            Ok(revived)
        });
        match written.await {
            Ok(true) => {}
            Ok(false) => return Err("the row of the sub-agent was not written".into()),
            Err(error) => return Err(error.to_string()),
        }
        self.inner.server.wait_changed(&parent);
        self.inner.terminals.broadcast_sessions();
        Ok(())
    }

    /// A child given up while its run was still going on the node: the same run is waited for again.
    pub async fn resume_remote_child(&self, row: &SubagentRow, run_id: &str) -> Result<(), String> {
        let (id, parent, run) = (row.id.clone(), row.parent_session_key.clone(), run_id.to_string());
        self.inner.db.write(move |c| {
            rows::resume_remote_run(c, &Quiet, &id, &run);
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;
        self.inner.server.wait_changed(&parent);
        self.inner.terminals.broadcast_sessions();
        Ok(())
    }

    /// The end of a node child, told once: the row leaves `running` and owes the
    /// result to its parent chat in one write, so neither a restart nor a second
    /// reader of the same report loses or repeats it. `Ok(false)`: it was over already.
    /// Closed only while the row is still `running` `run_id`: a stop, another check or a
    /// follow-up may have got there while the node was being asked.
    pub async fn end_remote_child(&self, parent_session_key: &str, state: &str, run_id: &str, mandate: Option<String>, result: SubAgentResult) -> Result<bool, String> {
        let owed = serde_json::to_value(&result).map_err(|e| e.to_string())?;
        let (id, state, chat) = (result.agent_id.clone(), state.to_string(), parent_session_key.starts_with("topic:"));
        let (turn, run_id) = (result.turn, run_id.to_string());
        let ended = self.inner.db.write(move |c| {
            let tx = c.unchecked_transaction()?;
            let at = js::iso_time(js::now_ms());
            let moved = tx.execute("UPDATE subagents SET state = ?, ended_at = ? WHERE id = ? AND state = 'running' AND remote_run_id = ?", [&state, &at, &id, &run_id])?;
            if moved > 0 {
                if let Some(mandate) = &mandate {
                    rows::set_remote_mandate(&tx, &id, mandate);
                }
                rows::clear_remote_silent(&tx, &id);
                rows::mark_turn_reported(&tx, &id, turn, &at);
                // A terminal parent gets no push: it reads with `read_agent`.
                if chat {
                    rows::add_pending_result(&tx, &Quiet, &id, &owed);
                }
            }
            tx.commit()?;
            Ok(moved > 0)
        });
        if !ended.await.map_err(|e| e.to_string())? {
            return Ok(false);
        }
        self.inner.server.wait_changed(parent_session_key);
        let (runtime, parent) = (self.inner.runtime.clone(), parent_session_key.to_string());
        // Synchronous, and it writes: off the threads that serve requests.
        tokio::task::spawn_blocking(move || runtime.emit_child_result(&parent, result, None)).await.map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// `stop_agent` closed this child.
    pub fn mark_stopped(&self, id: &str) {
        self.close_row(id);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn said(id: &str, author: &str, kind: &str, content: &str) -> Value {
        json!({ "id": id, "author": author, "kind": kind, "content": content, "createdAt": format!("2026-01-01T00:00:0{}.000Z", id.len()) })
    }

    /// @covers SUBAGENT-29
    #[test]
    fn a_cursor_of_another_process_replays_and_junk_is_zero() {
        assert_eq!(decode_log_since(7, encode_log_offset(7, 42) as f64), 42);
        assert_eq!(decode_log_since(8, encode_log_offset(7, 42) as f64), 0);
        for junk in [0.0, -5.0, f64::NAN, f64::INFINITY] {
            assert_eq!(decode_log_since(7, junk), 0);
        }
        assert!(encode_log_offset(random_log_epoch(), 9_999_999) < 1 << 53);
    }

    #[test]
    fn a_comment_is_read_once_whatever_its_date_and_the_nodes_own_lines_stay_out() {
        let mut log = RemoteChildLog::default();
        let mut first = said("a", "agent:x", "comment", "one");
        log.fold(&[first.clone(), said("b", "system", "service", "mirror"), said("c", "agent:x", "status", "moved"), json!({ "id": "d", "content": "old node", "createdAt": "" })]);
        assert_eq!(log.page(0), (&["one".to_string(), "old node".into()][..], 2));
        // The cloud stamps the same comment with the time of each read.
        first["createdAt"] = "2027-01-01T00:00:00.000Z".into();
        log.fold(&[first, said("ee", "agent", "delivery", "two")]);
        assert_eq!(log.page(2), (&["two".to_string()][..], 3));
        assert_eq!(log.page(3).0.len(), 0);
        // Past the end the log was born again: replayed, never lost.
        assert_eq!(log.page(9).0.len(), 3);
    }

    #[test]
    fn the_answer_is_the_comments_and_the_delivery_not_a_line_written_after() {
        let delivered = [said("a", "agent:x", "comment", "table"), said("b", "agent:x", "delivery", "summary"), said("c", "system", "service", "no preview"), said("d", "agent:x", "comment", "late")];
        assert_eq!(child_answer_of(&delivered), "table\n\nsummary");
        assert_eq!(child_answer_of(&[said("a", "agent", "comment", "last"), said("b", "system", "service", "x")]), "last");
        assert_eq!(child_answer_of(&[said("b", "system", "service", "only")]), "only");
        assert_eq!(child_answer_of(&[]), "");
    }
}
