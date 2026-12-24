//! `services/delegated-revocation-retry.ts`.
//!
//! Works on the connection it is given: `delegated_node_requests` and
//! `delegated_node_runs` have other writers in Bun, so whoever wires this decides
//! who writes them.

use std::sync::{Mutex, TryLockError};

use serde::Serialize;
use serde_json::json;
use topics_server_core::rusqlite::{params, params_from_iter, types::Value as Sql, Connection, Result};

use super::ports::{BoardTasks, NodeRevoker, Notifications};

const BLOCKED: &str = "blocked:";
const BLOCKS_LIVE_DEPENDENT: &str = "blocked:blocks_live_dependent";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Tick {
    pub attempted: usize,
    pub pending: i64,
}

pub struct RevocationRetry<'a> {
    pub node: Option<&'a dyn NodeRevoker>,
    pub board: Option<&'a dyn BoardTasks>,
    pub notify: &'a dyn Notifications,
    pub now_ms: &'a (dyn Fn() -> i64 + Sync),
    pub backoff_ms: i64,
}

/// One tick at a time: a tick asked while another runs gets that one's answer.
#[derive(Default)]
pub struct Running(Mutex<Tick>);

struct Row {
    id: String,
    direction: String,
    base_url: Option<String>,
    remote_request_id: Option<String>,
    claim_secret: Option<String>,
    capability_id: Option<String>,
    authorization_id: Option<String>,
}

impl RevocationRetry<'_> {
    pub fn tick(&self, running: &Running, db: &Connection, request_id: Option<&str>, force: bool) -> Result<Tick> {
        let mut last = match running.0.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(p)) => p.into_inner(),
            Err(TryLockError::WouldBlock) => return Ok(*running.0.lock().unwrap_or_else(|p| p.into_inner())),
        };
        *last = self.run(db, request_id, force)?;
        Ok(*last)
    }

    fn run(&self, db: &Connection, request_id: Option<&str>, force: bool) -> Result<Tick> {
        let at = (self.now_ms)();
        let mut sql = "SELECT id, direction, base_url, remote_request_id, claim_secret, capability_id, authorization_id FROM delegated_node_requests WHERE revoke_pending=1".to_string();
        let mut args: Vec<Sql> = Vec::new();
        if let Some(id) = request_id.filter(|id| !id.is_empty()) {
            sql.push_str(" AND id=?");
            args.push(Sql::Text(id.into()));
        }
        if !force {
            sql.push_str(&format!(
                " AND (last_error IS NULL OR (last_error NOT LIKE '{BLOCKED}%' AND updated_at<=?) OR (last_error LIKE '{BLOCKED}%' AND updated_at<=?))"
            ));
            // A blocked cancel waits far longer: only a person can clear it.
            args.push(Sql::Integer(at - self.backoff_ms));
            args.push(Sql::Integer(at - self.backoff_ms * 60));
        }
        let rows: Vec<Row> = db
            .prepare(&sql)?
            .query_map(params_from_iter(args), |r| {
                Ok(Row {
                    id: r.get(0)?,
                    direction: r.get(1)?,
                    base_url: r.get(2)?,
                    remote_request_id: r.get(3)?,
                    claim_secret: r.get(4)?,
                    capability_id: r.get(5)?,
                    authorization_id: r.get(6)?,
                })
            })?
            .collect::<Result<_>>()?;
        let attempted = rows.len();
        for row in rows {
            match row.direction.as_str() {
                "origin" => self.origin(db, &row)?,
                "node" => self.node_side(db, &row)?,
                _ => {}
            }
        }
        let pending = db.query_row("SELECT COUNT(*) AS n FROM delegated_node_requests WHERE revoke_pending=1", [], |r| r.get(0))?;
        Ok(Tick { attempted, pending })
    }

    fn revoked(&self, db: &Connection, id: &str) -> Result<()> {
        db.execute("UPDATE delegated_node_requests SET state='revoked',revoke_pending=0,last_error=NULL,updated_at=? WHERE id=? AND revoke_pending=1", params![(self.now_ms)(), id])?;
        Ok(())
    }

    fn failed(&self, db: &Connection, id: &str, error: &str) -> Result<()> {
        db.execute("UPDATE delegated_node_requests SET last_error=?,updated_at=? WHERE id=? AND revoke_pending=1", params![error, (self.now_ms)(), id])?;
        Ok(())
    }

    fn origin(&self, db: &Connection, row: &Row) -> Result<()> {
        let present = |v: &Option<String>| v.clone().filter(|v| !v.is_empty());
        let (Some(node), Some(base), Some(remote)) = (self.node, present(&row.base_url), present(&row.remote_request_id)) else { return Ok(()) };
        match node.revoke_delegated_request(&base, &remote, row.claim_secret.as_deref(), row.capability_id.as_deref()) {
            Ok(()) => self.revoked(db, &row.id),
            Err(error) => {
                eprintln!("delegated origin revocation {} failed: {error}", row.id);
                self.failed(db, &row.id, &format!("Error: {error}"))
            }
        }
    }

    fn node_side(&self, db: &Connection, row: &Row) -> Result<()> {
        let (Some(board), Some(authorization)) = (self.board, row.authorization_id.as_deref().filter(|a| !a.is_empty())) else { return Ok(()) };
        let runs: Vec<(String, Option<String>)> = db
            .prepare("SELECT r.run_id,t.project_id FROM delegated_node_runs r LEFT JOIN tasks t ON t.id=r.run_id WHERE r.authorization_id=? AND r.cancel_confirmed_at IS NULL")?
            .query_map([authorization], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_>>()?;
        let confirm = |run: &str| db.execute("UPDATE delegated_node_runs SET cancel_confirmed_at=?,cancel_error=NULL WHERE run_id=?", params![(self.now_ms)(), run]);
        let (mut all, mut blocked, mut live) = (true, None, None);
        for (run, project) in &runs {
            let Some(project) = project.as_deref().filter(|p| !p.is_empty()) else {
                confirm(run)?;
                continue;
            };
            let error = match board.delete_task(project, run) {
                Ok(Some(a)) if (200..300).contains(&a.status) => {
                    confirm(run)?;
                    continue;
                }
                Ok(Some(a)) if a.status == 409 => {
                    let code = a.body.as_ref().and_then(|b| b["code"].as_str()).filter(|c| !c.is_empty()).unwrap_or("409");
                    format!("{BLOCKED}{code}")
                }
                Ok(Some(a)) => format!("cancel returned {}", a.status),
                Ok(None) => "cancel returned no response".into(),
                Err(error) => error,
            };
            if error.starts_with(BLOCKED) {
                blocked = Some(error.clone());
            }
            if error == BLOCKS_LIVE_DEPENDENT {
                live = Some(run.clone());
            }
            all = false;
            db.execute("UPDATE delegated_node_runs SET cancel_error=? WHERE run_id=?", params![format!("Error: {error}"), run])?;
            eprintln!("delegated node run {run} cancellation failed: {error}");
        }
        if all {
            self.revoked(db, &row.id)
        } else if let Some(run) = live {
            // Definitive: stop retrying and tell a person once.
            db.execute("UPDATE delegated_node_requests SET revoke_pending=0,last_error=?,updated_at=? WHERE id=? AND revoke_pending=1", params![BLOCKS_LIVE_DEPENDENT, (self.now_ms)(), row.id])?;
            self.notify.record(json!({
                "kind": "task-parked",
                "title": "Una revoca delegata e' bloccata da un dipendente vivo",
                "body": format!("La card {run} blocca ancora un dipendente: la revoca non riprovera' da sola, serve finire o archiviare quel dipendente."),
                "targetKind": "task",
                "targetId": run,
                "dedupeKey": format!("delegated-revocation-blocked:{}", row.id),
                "source": "push",
            }));
            Ok(())
        } else {
            self.failed(db, &row.id, blocked.as_deref().unwrap_or("delegated_cancel_unconfirmed"))
        }
    }
}
