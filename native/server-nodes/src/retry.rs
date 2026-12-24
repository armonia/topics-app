//! `server/services/delegated-revocation-retry.ts`, the node side: a revoked
//! authorization is closed only once the board has archived every run of it.
//! The origin side (rows of direction `origin`) calls a node and belongs to the
//! machines routes: it is left alone here.

use rusqlite::params_from_iter;
use rusqlite::types::Value as Sql;
use serde_json::json;

use crate::serve::{now_ms, Fail, Nodes};

const BLOCKED: &str = "blocked:";
const BLOCKS_LIVE_DEPENDENT: &str = "blocked:blocks_live_dependent";
const BACKOFF_MS: i64 = 10_000;

impl Nodes {
    /// One tick: every pending revocation, or one request. Blocks.
    pub fn tick(&self) {
        if let Err(error) = self.tick_revocations(None, false) {
            eprintln!("[delegated-revoke] retry failed: {error:?}");
        }
    }

    /// The boot tick: every pending revocation at once, whatever its backoff.
    pub fn tick_at_boot(&self) {
        if let Err(error) = self.tick_revocations(None, true) {
            eprintln!("[delegated-revoke] boot retry failed: {error:?}");
        }
    }

    pub(crate) fn tick_revocations(&self, request: Option<&str>, force: bool) -> Result<(), Fail> {
        let _one = self.ticking.lock().unwrap_or_else(|p| p.into_inner());
        let at = now_ms();
        let mut sql = "SELECT id, authorization_id FROM delegated_node_requests WHERE revoke_pending=1 AND direction='node'".to_string();
        let mut args: Vec<Sql> = Vec::new();
        if let Some(id) = request {
            sql.push_str(" AND id=?");
            args.push(Sql::Text(id.into()));
        }
        if !force {
            sql.push_str(&format!(
                " AND (last_error IS NULL OR (last_error NOT LIKE '{BLOCKED}%' AND updated_at<=?) OR (last_error LIKE '{BLOCKED}%' AND updated_at<=?))"
            ));
            // A blocked cancel waits far longer: only a person can clear it.
            args.push(Sql::Integer(at - BACKOFF_MS));
            args.push(Sql::Integer(at - BACKOFF_MS * 60));
        }
        let rows = self.read(move |db| {
            db.prepare(&sql)?
                .query_map(params_from_iter(args), |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        for (id, authorization) in rows {
            let Some(authorization) = authorization.filter(|a| !a.is_empty()) else { continue };
            self.cancel_runs(id, authorization)?;
        }
        Ok(())
    }

    fn cancel_runs(&self, request: String, authorization: String) -> Result<(), Fail> {
        let runs = self.read(move |db| {
            db.prepare(
                "SELECT r.run_id,t.project_id FROM delegated_node_runs r LEFT JOIN tasks t ON t.id=r.run_id
                  WHERE r.authorization_id=? AND r.cancel_confirmed_at IS NULL",
            )?
            .query_map([&authorization], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        let mut confirmed = true;
        let mut blocked: Option<String> = None;
        let mut live_dependent: Option<String> = None;
        for (run, project) in runs {
            // The error, as Bun's `String(error)` writes it.
            let failed = match project.filter(|p| !p.is_empty()) {
                None => None,
                Some(project) => match self.host.delete_card(&project, &run) {
                    Err(missing) => Some(format!("Error: not wired: {}", missing.0)),
                    Ok(Some(reply)) if reply.ok() => None,
                    Ok(reply) => {
                        let message = match &reply {
                            Some(reply) if reply.status == 409 => {
                                let code = reply.body["code"].as_str().filter(|c| !c.is_empty()).unwrap_or("409");
                                format!("{BLOCKED}{code}")
                            }
                            Some(reply) => format!("cancel returned {}", reply.status),
                            None => "cancel returned no response".to_string(),
                        };
                        if message.starts_with(BLOCKED) {
                            blocked = Some(message.clone());
                        }
                        if message == BLOCKS_LIVE_DEPENDENT {
                            live_dependent = Some(run.clone());
                        }
                        Some(format!("Error: {message}"))
                    }
                },
            };
            match failed {
                None => {
                    self.write(move |db| {
                        db.execute("UPDATE delegated_node_runs SET cancel_confirmed_at=?,cancel_error=NULL WHERE run_id=?", rusqlite::params![now_ms(), run])
                    })?;
                }
                Some(error) => {
                    confirmed = false;
                    eprintln!("[delegated-revoke] delegated node run {run} cancellation failed: {error}");
                    self.write(move |db| db.execute("UPDATE delegated_node_runs SET cancel_error=? WHERE run_id=?", [error, run]))?;
                }
            }
        }
        if confirmed {
            self.write(move |db| {
                db.execute(
                    "UPDATE delegated_node_requests SET state='revoked',revoke_pending=0,last_error=NULL,updated_at=? WHERE id=? AND revoke_pending=1",
                    rusqlite::params![now_ms(), request],
                )
            })?;
        } else if let Some(run) = live_dependent {
            // Terminal: nothing this retry does will change it, so a person is told once.
            let row = request.clone();
            self.write(move |db| {
                db.execute(
                    "UPDATE delegated_node_requests SET revoke_pending=0,last_error=?,updated_at=? WHERE id=? AND revoke_pending=1",
                    rusqlite::params![BLOCKS_LIVE_DEPENDENT, now_ms(), row],
                )
            })?;
            let notification = json!({
                "kind": "task-parked",
                "title": "Una revoca delegata e' bloccata da un dipendente vivo",
                "body": format!("La card {run} blocca ancora un dipendente: la revoca non riprovera' da sola, serve finire o archiviare quel dipendente."),
                "targetKind": "task",
                "targetId": run,
                "dedupeKey": format!("delegated-revocation-blocked:{request}"),
                "source": "push",
            });
            if let Err(missing) = self.host.notify(notification) {
                eprintln!("[delegated-revoke] {request} is blocked and nobody was told: not wired: {}", missing.0);
            }
        } else {
            let error = blocked.unwrap_or_else(|| "delegated_cancel_unconfirmed".to_string());
            self.write(move |db| {
                db.execute(
                    "UPDATE delegated_node_requests SET last_error=?,updated_at=? WHERE id=? AND revoke_pending=1",
                    rusqlite::params![error, now_ms(), request],
                )
            })?;
        }
        Ok(())
    }
}
