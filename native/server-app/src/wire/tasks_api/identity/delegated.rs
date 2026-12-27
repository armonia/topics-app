//! `server/lib/delegated-agent-start.ts`, the two calls of the task routes: the
//! live capability of a guest and the queueing of a delegated run.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params_from_iter, types::Value as Sql, Connection, OptionalExtension, Row};
use topics_server_shared::server::delegated_agent_start::{queue_delegated_run, AgentStartCapability};
use topics_server_shared::server::project_identity::ProjectIdentityResolver;

use super::grants::{Boards, Principal};

fn capability_of(row: &Row<'_>) -> topics_server_core::rusqlite::Result<Value> {
    let text = |name: &str| row.get::<_, Option<String>>(name);
    let number = |name: &str| row.get::<_, Option<i64>>(name);
    Ok(json!({
        "id": text("id")?,
        "subjectType": text("recipient_kind")?,
        "subjectId": text("recipient_id")?,
        "projectId": text("project_id")?,
        "machineId": text("machine_id")?,
        "machineName": text("machine_name")?,
        "repositoryKey": text("repository_key")?,
        "model": text("model")?,
        "effort": text("effort")?,
        "maxDurationMinutes": number("max_duration_minutes")?,
        "maxAttempts": 1,
        "fanout": 1,
        "grantedByPersonId": text("granted_by_person_id")?,
        "grantedAt": number("granted_at")?,
        "expiresAt": number("expires_at")?,
        "revokedAt": number("revoked_at")?,
    }))
}

/// `liveAgentStartCapability`: `null` when nothing grants it.
pub(super) fn live_capability(
    db: &Connection,
    principals: &[Principal],
    project_id: &str,
    local_machine_id: &str,
    now: i64,
) -> topics_server_core::rusqlite::Result<Value> {
    if principals.is_empty() {
        return Ok(Value::Null);
    }
    let project = ProjectIdentityResolver::new(db, &Boards).resolve(project_id);
    let aliases = vec!["?"; project.aliases.len()].join(",");
    let subjects = vec!["(c.recipient_kind = ? AND c.recipient_id = ?)"; principals.len()].join(" OR ");
    let sql = format!(
        "SELECT c.*, m.name AS machine_name FROM agent_start_capabilities c LEFT JOIN machines m ON m.id = c.machine_id
          WHERE c.project_id IN ({aliases})
            AND c.revoked_at IS NULL
            AND (c.expires_at IS NULL OR c.expires_at > ?)
            AND ({subjects})
            AND (m.base_url IS NOT NULL OR c.machine_id = ?)
            AND (m.base_url IS NULL OR EXISTS (
                  SELECT 1 FROM machine_repository_authorizations a
                   WHERE a.machine_id = c.machine_id AND a.repository_key = c.repository_key AND a.revoked_at IS NULL))
          ORDER BY c.granted_at DESC LIMIT 1"
    );
    let text = |s: &String| Sql::Text(s.clone());
    let mut args: Vec<Sql> = project.aliases.iter().map(text).collect();
    args.push(Sql::Integer(now));
    for p in principals {
        args.extend([text(&p.kind), text(&p.id)]);
    }
    args.push(Sql::Text(local_machine_id.to_string()));
    Ok(db.query_row(&sql, params_from_iter(args), capability_of).optional()?.unwrap_or(Value::Null))
}

/// `queueDelegatedRun`. `Err` carries the code the route answers with.
pub(super) fn queue_run(db: &Connection, input: &Value, now: i64) -> Result<(), String> {
    let text = |v: &Value| v.as_str().map(str::to_string);
    let capability = &input["capability"];
    let (Some(task_id), Some(device), Some(capability_id)) =
        (text(&input["taskId"]), text(&input["initiatorDeviceId"]), text(&capability["id"]))
    else {
        return Err("task_not_executable".into());
    };
    let number = capability["maxDurationMinutes"].as_i64().unwrap_or(0);
    let held = AgentStartCapability {
        id: capability_id,
        project_id: text(&capability["projectId"]).unwrap_or_default(),
        machine_id: text(&capability["machineId"]).unwrap_or_default(),
        repository_key: text(&capability["repositoryKey"]).unwrap_or_default(),
        model: text(&capability["model"]).unwrap_or_default(),
        effort: text(&capability["effort"]).unwrap_or_default(),
        max_duration_minutes: number,
        // Not read by the write.
        subject_type: String::new(),
        subject_id: String::new(),
        machine_name: None,
        max_attempts: 1,
        fanout: 1,
        granted_by_person_id: String::new(),
        granted_at: 0,
        expires_at: None,
        revoked_at: None,
    };
    let person = text(&input["initiatorPersonId"]);
    queue_delegated_run(db, &Boards, &task_id, &held, person.as_deref(), &device, now).map_err(|e| e.to_string())
}
