//! `server/lib/delegated-agent-start.ts`: who may start an agent on whose
//! computer. Writes `agent_start_capabilities`, `delegated_run_audit` and, in
//! `queue_delegated_run`, `tasks`.

use serde::{Deserialize, Serialize};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, params_from_iter, types::Value as Sql, Connection, OptionalExtension, Row};

use super::project_identity::{canonical_project_identity, project_alias_placeholders, CanonicalProjectIdentity};
use crate::ports::{BoardIds, IdSource};
use crate::shared::provider_hold::js_trim;

pub const DELEGATED_MAX_ATTEMPTS: u32 = 1;
pub const DELEGATED_PARALLEL_LIMIT: u32 = 1;

/// Git transport is not repository identity: the host/path key.
pub fn normalize_repository_key(raw: Option<&str>) -> Option<String> {
    let value = js_trim(raw?);
    if value.is_empty() {
        return None;
    }
    let scp = regex::Regex::new(r"^(?:[A-Za-z0-9_.-]+@)?([A-Za-z0-9_.-]+):([^\n\r\u{2028}\u{2029}]+)$").ok()?;
    // The `(?!//)` of the TypeScript: a path that starts so is a URL.
    let (host, path) = match scp.captures(value).filter(|c| !c[2].starts_with("//")) {
        Some(c) => (c[1].to_string(), c[2].to_string()),
        None => {
            let url = url::Url::parse(value).ok()?;
            (url.host_str().unwrap_or("").to_string(), url.path().to_string())
        }
    };
    let path = path.trim_matches('/');
    let path = match path.len().checked_sub(4).and_then(|at| path.get(at..)) {
        Some(end) if end.eq_ignore_ascii_case(".git") => &path[..path.len() - 4],
        _ => path,
    };
    (!host.is_empty() && !path.is_empty()).then(|| format!("{}/{}", host.to_lowercase(), path.to_lowercase()))
}

/// `AgentStartCapability`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartCapability {
    pub id: String,
    pub subject_type: String,
    pub subject_id: String,
    pub project_id: String,
    pub machine_id: String,
    pub machine_name: Option<String>,
    pub repository_key: String,
    pub model: String,
    pub effort: String,
    pub max_duration_minutes: i64,
    pub max_attempts: u32,
    pub fanout: u32,
    pub granted_by_person_id: String,
    pub granted_at: i64,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedRunPolicy {
    #[serde(flatten)]
    pub capability: AgentStartCapability,
    pub task_id: String,
    pub initiator_person_id: Option<String>,
    pub initiator_device_id: String,
    pub deadline_at: Option<i64>,
}

/// A `Principal` of `server/lib/grants-query.ts`.
#[derive(Clone, Debug, Deserialize)]
pub struct Principal {
    pub kind: String,
    pub id: String,
}

fn map_capability(r: &Row<'_>) -> rusqlite::Result<AgentStartCapability> {
    Ok(AgentStartCapability {
        id: r.get("id")?,
        subject_type: r.get("recipient_kind")?,
        subject_id: r.get("recipient_id")?,
        project_id: r.get("project_id")?,
        machine_id: r.get("machine_id")?,
        machine_name: r.get("machine_name")?,
        repository_key: r.get("repository_key")?,
        model: r.get("model")?,
        effort: r.get("effort")?,
        max_duration_minutes: r.get("max_duration_minutes")?,
        max_attempts: DELEGATED_MAX_ATTEMPTS,
        fanout: DELEGATED_PARALLEL_LIMIT,
        granted_by_person_id: r.get("granted_by_person_id")?,
        granted_at: r.get("granted_at")?,
        expires_at: r.get("expires_at")?,
        revoked_at: r.get("revoked_at")?,
    })
}

const CAPABILITY_SELECT: &str = "
  SELECT c.*, m.name AS machine_name
    FROM agent_start_capabilities c
    LEFT JOIN machines m ON m.id = c.machine_id";

/// `db.transaction`: everything or nothing, nestable.
fn transaction<T, E: From<rusqlite::Error>>(db: &Connection, work: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    let outer = db.is_autocommit();
    db.execute_batch(if outer { "BEGIN" } else { "SAVEPOINT delegated" })?;
    let done = work().and_then(|value| {
        db.execute_batch(if outer { "COMMIT" } else { "RELEASE delegated" })?;
        Ok(value)
    });
    if done.is_err() {
        let _ = db.execute_batch(if outer { "ROLLBACK" } else { "ROLLBACK TO delegated; RELEASE delegated" });
    }
    done
}

pub fn list_agent_start_capabilities(db: &Connection, project_id: &str) -> rusqlite::Result<Vec<AgentStartCapability>> {
    let mut statement = db.prepare(&format!("{CAPABILITY_SELECT} WHERE c.project_id = ? ORDER BY c.granted_at DESC"))?;
    let rows = statement.query_map([project_id], map_capability)?.collect();
    rows
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCapability {
    pub subject_type: String,
    pub subject_id: String,
    pub project_id: String,
    pub machine_id: String,
    pub repository_key: String,
    pub model: String,
    pub effort: String,
    pub max_duration_minutes: i64,
    pub granted_by_person_id: String,
    #[serde(default)]
    pub now: Option<i64>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

pub fn put_agent_start_capability(db: &Connection, ids: &dyn IdSource, input: &NewCapability) -> rusqlite::Result<AgentStartCapability> {
    let now = input.now.unwrap_or_else(js::now_ms);
    let id = ids.new_id();
    transaction(db, || -> rusqlite::Result<()> {
        db.execute(
            "UPDATE agent_start_capabilities SET revoked_at = ?, revoked_by_person_id = ?
               WHERE recipient_kind = ? AND recipient_id = ? AND project_id = ? AND revoked_at IS NULL",
            params![now, input.granted_by_person_id, input.subject_type, input.subject_id, input.project_id],
        )?;
        db.execute(
            "INSERT INTO agent_start_capabilities
      (id, recipient_kind, recipient_id, project_id, machine_id, repository_key, model, effort,
       max_duration_minutes, max_attempts, fanout, granted_by_person_id, granted_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,1,1,?,?,?)",
            params![id, input.subject_type, input.subject_id, input.project_id, input.machine_id, input.repository_key, input.model, input.effort, input.max_duration_minutes, input.granted_by_person_id, now, input.expires_at],
        )?;
        Ok(())
    })?;
    db.query_row(&format!("{CAPABILITY_SELECT} WHERE c.id = ?"), [&id], map_capability)
}

pub fn revoke_agent_start_capability(
    db: &Connection,
    capability_id: &str,
    project_id: &str,
    revoked_by_person_id: &str,
    now: i64,
) -> rusqlite::Result<bool> {
    let changes = db.execute(
        "UPDATE agent_start_capabilities
      SET revoked_at = ?, revoked_by_person_id = ?
    WHERE id = ? AND project_id = ? AND revoked_at IS NULL",
        params![now, revoked_by_person_id, capability_id, project_id],
    )?;
    Ok(changes == 1)
}

fn text(value: &str) -> Sql {
    Sql::Text(value.to_string())
}

fn maybe(value: Option<&str>) -> Sql {
    value.map_or(Sql::Null, text)
}

/// Live authority for one guest and project.
pub fn live_agent_start_capability(
    db: &Connection,
    ids: &dyn BoardIds,
    principals: &[Principal],
    project_id: &str,
    now: i64,
    canonical_local_machine_id: Option<&str>,
    project_identity: Option<CanonicalProjectIdentity>,
) -> rusqlite::Result<Option<AgentStartCapability>> {
    let usable: Vec<&Principal> = principals.iter().filter(|p| !p.id.is_empty()).collect();
    if usable.is_empty() {
        return Ok(None);
    }
    let subjects = vec!["(c.recipient_kind = ? AND c.recipient_id = ?)"; usable.len()].join(" OR ");
    let project = project_identity.unwrap_or_else(|| canonical_project_identity(db, ids, project_id));
    let sql = format!(
        "{CAPABILITY_SELECT}
    WHERE c.project_id IN ({})
      AND c.revoked_at IS NULL
      AND (c.expires_at IS NULL OR c.expires_at > ?)
      AND ({subjects})
      AND (? IS NULL OR m.base_url IS NOT NULL OR c.machine_id = ?)
      AND (
        m.base_url IS NULL OR EXISTS (
          SELECT 1 FROM machine_repository_authorizations a
           WHERE a.machine_id = c.machine_id
             AND a.repository_key = c.repository_key
             AND a.revoked_at IS NULL
        )
      )
    ORDER BY c.granted_at DESC LIMIT 1",
        project_alias_placeholders(&project)
    );
    let mut args: Vec<Sql> = project.aliases.iter().map(|a| text(a)).collect();
    args.push(Sql::Integer(now));
    args.extend(usable.iter().flat_map(|p| [text(&p.kind), text(&p.id)]));
    args.extend([maybe(canonical_local_machine_id), maybe(canonical_local_machine_id)]);
    db.query_row(&sql, params_from_iter(args), map_capability).optional()
}

/// The policy copied onto a queued task, revalidated before every seam.
pub fn delegated_policy_for_task(
    db: &Connection,
    ids: &dyn BoardIds,
    task_id: &str,
    now: i64,
    canonical_local_machine_id: Option<&str>,
) -> rusqlite::Result<Option<DelegatedRunPolicy>> {
    let task_project: Option<String> =
        db.query_row("SELECT project_id FROM tasks WHERE id = ?", [task_id], |r| r.get(0)).optional()?;
    let project = canonical_project_identity(db, ids, task_project.as_deref().unwrap_or(""));
    let sql = format!(
        "
    SELECT c.*, m.name AS machine_name,
           t.run_initiator_person_id, t.run_initiator_device_id,
           dra.deadline_at AS run_deadline_at
      FROM agent_start_capabilities c
      LEFT JOIN machines m ON m.id = c.machine_id
      JOIN tasks t ON t.delegated_start_capability_id = c.id
      JOIN devices d ON d.id = t.run_initiator_device_id AND d.revoked_at IS NULL
      LEFT JOIN people p ON p.id = d.person_id
      LEFT JOIN delegated_run_audit dra ON dra.id = (
        SELECT id FROM delegated_run_audit WHERE task_id = t.id ORDER BY id DESC LIMIT 1
      )
    WHERE t.id = ?
      AND c.project_id IN ({})
      AND t.machine_id = c.machine_id
      AND c.revoked_at IS NULL
      AND (c.expires_at IS NULL OR c.expires_at > ?)
      AND (dra.deadline_at IS NULL OR dra.deadline_at > ?)
      AND m.id IS NOT NULL
      AND t.run_initiator_person_id IS d.person_id
      AND (? IS NULL OR m.base_url IS NOT NULL OR c.machine_id = ?)
      AND (d.person_id IS NULL OR (p.id IS NOT NULL AND p.revoked_at IS NULL))
      AND (
        (c.recipient_kind = 'device' AND c.recipient_id = d.id) OR
        (c.recipient_kind = 'person' AND c.recipient_id = p.id) OR
        (c.recipient_kind = 'org' AND p.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM org_members om
          JOIN orgs o ON o.id = om.org_id
          WHERE om.org_id = c.recipient_id
            AND om.person_id = p.id
            AND om.revoked_at IS NULL
            AND om.local_blocked_at IS NULL
            AND o.revoked_at IS NULL
        ))
      )
      AND (
        m.base_url IS NULL OR EXISTS (
          SELECT 1 FROM machine_repository_authorizations a
           WHERE a.machine_id = c.machine_id
             AND a.repository_key = c.repository_key
             AND a.revoked_at IS NULL
        )
      )",
        project_alias_placeholders(&project)
    );
    let mut args = vec![text(task_id)];
    args.extend(project.aliases.iter().map(|a| text(a)));
    args.extend([Sql::Integer(now), Sql::Integer(now), maybe(canonical_local_machine_id), maybe(canonical_local_machine_id)]);
    let row = db
        .query_row(&sql, params_from_iter(args), |r| {
            Ok(DelegatedRunPolicy {
                capability: map_capability(r)?,
                task_id: task_id.to_string(),
                initiator_person_id: r.get("run_initiator_person_id")?,
                initiator_device_id: r.get("run_initiator_device_id")?,
                deadline_at: r.get("run_deadline_at")?,
            })
        })
        .optional()?;
    if row.is_some() {
        return Ok(row);
    }

    // On the execution computer the confined envelope is the local truth.
    let node = db
        .query_row(
            "SELECT n.*, m.name AS machine_name
      FROM delegated_node_runs n
      JOIN delegated_node_authorizations a ON a.id = n.authorization_id
      LEFT JOIN machines m ON m.id = n.machine_id
      JOIN tasks t ON t.id = n.run_id
     WHERE n.run_id = ?1
       AND t.project_id = n.project_id
       AND n.revoked_at IS NULL
       AND (n.expires_at IS NULL OR n.expires_at > ?2)
       AND n.deadline_at > ?2
       AND a.revoked_at IS NULL
       AND (a.expires_at IS NULL OR a.expires_at > ?2)
       AND a.capability_id = n.capability_id
       AND a.subject_device_id = n.subject_device_id
       AND a.subject_person_id IS n.subject_person_id
       AND a.machine_id = n.machine_id
       AND a.repository_key = n.repository_key
       AND a.model = n.model
       AND a.effort = n.effort
       AND a.max_duration_minutes = n.max_duration_minutes
       AND a.max_attempts = n.max_attempts
       AND a.fanout = n.fanout
       AND (?3 IS NULL OR n.machine_id = ?3)",
            params![task_id, now, canonical_local_machine_id],
            |r| {
                if r.get::<_, i64>("max_attempts")? != 1 || r.get::<_, i64>("fanout")? != 1 {
                    return Ok(None);
                }
                let person: Option<String> = r.get("subject_person_id")?;
                let device: String = r.get("subject_device_id")?;
                Ok(Some(DelegatedRunPolicy {
                    capability: AgentStartCapability {
                        id: r.get("capability_id")?,
                        subject_type: if person.as_deref().is_some_and(|p| !p.is_empty()) { "person" } else { "device" }.into(),
                        subject_id: person.clone().unwrap_or_else(|| device.clone()),
                        project_id: r.get("project_id")?,
                        machine_id: r.get("machine_id")?,
                        machine_name: r.get("machine_name")?,
                        repository_key: r.get("repository_key")?,
                        model: r.get("model")?,
                        effort: r.get("effort")?,
                        max_duration_minutes: r.get("max_duration_minutes")?,
                        max_attempts: DELEGATED_MAX_ATTEMPTS,
                        fanout: DELEGATED_PARALLEL_LIMIT,
                        granted_by_person_id: String::new(),
                        granted_at: r.get("created_at")?,
                        expires_at: r.get("expires_at")?,
                        revoked_at: None,
                    },
                    task_id: task_id.to_string(),
                    initiator_person_id: person,
                    initiator_device_id: device,
                    deadline_at: r.get("deadline_at")?,
                }))
            },
        )
        .optional()?;
    Ok(node.flatten())
}

/// What Bun throws from the writes of this module: a code, or the database's.
#[derive(Debug)]
pub enum DelegatedError {
    /// "capability_project_mismatch" or "task_not_executable".
    Refused(&'static str),
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for DelegatedError {
    fn from(error: rusqlite::Error) -> Self {
        DelegatedError::Db(error)
    }
}

impl std::fmt::Display for DelegatedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DelegatedError::Refused(code) => f.write_str(code),
            DelegatedError::Db(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for DelegatedError {}

pub fn queue_delegated_run(
    db: &Connection,
    ids: &dyn BoardIds,
    task_id: &str,
    capability: &AgentStartCapability,
    initiator_person_id: Option<&str>,
    initiator_device_id: &str,
    now: i64,
) -> Result<(), DelegatedError> {
    transaction(db, || {
        let task: Option<(String, String, Option<String>)> = db
            .query_row("SELECT project_id, status, delegated_start_capability_id FROM tasks WHERE id = ?", [task_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        let found = task.filter(|t| canonical_project_identity(db, ids, &t.0).aliases.contains(&capability.project_id));
        let Some((project_id, status, held)) = found else {
            return Err(DelegatedError::Refused("capability_project_mismatch"));
        };
        if status != "backlog" || held.is_some_and(|h| !h.is_empty()) {
            return Err(DelegatedError::Refused("task_not_executable"));
        }
        db.execute(
            "UPDATE tasks SET status = 'todo', machine_id = ?, model = ?, model_effort = ?,
        delegated_start_capability_id = ?, run_initiator_person_id = ?, run_initiator_device_id = ?, updated_at = ?
      WHERE id = ?",
            params![capability.machine_id, capability.model, capability.effort, capability.id, initiator_person_id, initiator_device_id, js::iso_time(now), task_id],
        )?;
        db.execute(
            "INSERT INTO delegated_run_audit
      (capability_id, task_id, project_id, initiator_person_id, initiator_device_id,
       machine_id, repository_key, model, effort, max_duration_minutes, max_attempts,
       fanout, phase, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,1,1,'queued',?,?)",
            params![capability.id, task_id, project_id, initiator_person_id, initiator_device_id, capability.machine_id, capability.repository_key, capability.model, capability.effort, capability.max_duration_minutes, now, now],
        )?;
        Ok(())
    })
}

/// "dispatch", "resume", "cancelled", "completed" or "failed".
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub task_id: String,
    pub phase: String,
    #[serde(default)]
    pub execution_session_id: Option<String>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub now: Option<i64>,
}

/// `boolean | number` of Bun.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(untagged)]
pub enum Appended {
    Done(bool),
    /// The absolute deadline of a dispatched or resumed run.
    Deadline(i64),
}

pub fn append_delegated_run_audit(
    db: &Connection,
    ids: &dyn BoardIds,
    input: &AuditEntry,
    canonical_local_machine_id: Option<&str>,
) -> rusqlite::Result<Appended> {
    let now = input.now.unwrap_or_else(js::now_ms);
    let deadline = |d: Option<i64>| d.map_or(Appended::Done(false), Appended::Deadline);
    if input.phase == "dispatch" || input.phase == "resume" {
        return transaction(db, || {
            let Some(policy) = delegated_policy_for_task(db, ids, &input.task_id, now, canonical_local_machine_id)? else {
                return Ok(Appended::Done(false));
            };
            let audit: Option<(i64, String)> = db
                .query_row(
                    "SELECT id, capability_id
          FROM delegated_run_audit
         WHERE task_id = ?
         ORDER BY id DESC LIMIT 1",
                    [&input.task_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((id, capability_id)) = audit else { return Ok(deadline(policy.deadline_at)) };
            if capability_id != policy.capability.id {
                return Ok(Appended::Done(false));
            }
            let changes = db.execute(
                "UPDATE delegated_run_audit
          SET phase = ?, execution_session_id = COALESCE(?, execution_session_id), outcome = ?,
              deadline_at = COALESCE(deadline_at, ? + max_duration_minutes * 60000),
              updated_at = ?
        WHERE id = ?
          AND task_id = ?
          AND capability_id = ?
          AND phase IN ('queued', 'dispatch', 'resume')",
                params![input.phase, input.execution_session_id, input.outcome, now, now, id, input.task_id, policy.capability.id],
            )?;
            if changes != 1 {
                return Ok(Appended::Done(false));
            }
            let persisted: Option<Option<i64>> =
                db.query_row("SELECT deadline_at FROM delegated_run_audit WHERE id = ?", [id], |r| r.get(0)).optional()?;
            Ok(deadline(persisted.flatten()))
        });
    }
    let changes = db.execute(
        "UPDATE delegated_run_audit
      SET phase = ?, execution_session_id = COALESCE(?, execution_session_id), outcome = ?,
          updated_at = ?
    WHERE id = (SELECT id FROM delegated_run_audit WHERE task_id = ? ORDER BY id DESC LIMIT 1)",
        params![input.phase, input.execution_session_id, input.outcome, now, input.task_id],
    )?;
    Ok(Appended::Done(changes == 1))
}
