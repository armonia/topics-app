//! `/api/machines/delegated-requests*`: the origin's half of a delegated
//! capability (`routes/machines.ts`), and its revocations to retry
//! (`delegated-revocation-retry.ts`).

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Extension, Path};
use axum::http::Method;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Params, Row};
use topics_server_core::{js, Ctx, Reply, Role};
use topics_server_metering::machine::node_token;
use topics_server_shared::ports::BoardIds;
use topics_server_shared::server::project_identity::canonical_project_identity;
use topics_server_system_around::security::ports::{NodeRevoker, Notifications};
use topics_server_system_around::security::revocation::RevocationRetry;
use topics_server_system_around::security::small::strip_ctrl;

use super::routes::{answer, coded, internal, node_failure, not_found, ok, read_json, repository_key_of_folder, St};
use super::services::{Client, Machines};

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/machines/delegated-requests", any(collection))
        .route("/api/machines/delegated-requests/{id}", any(one))
        .route("/api/machines/delegated-requests/{id}/reissue", any(reissue))
}

struct Revoker {
    client: Arc<Client>,
    runtime: tokio::runtime::Handle,
}

impl NodeRevoker for Revoker {
    fn revoke_delegated_request(&self, base_url: &str, request_id: &str, claim: Option<&str>, capability_id: Option<&str>) -> Result<(), String> {
        self.runtime.block_on(self.client.revoke_delegated_request(base_url, request_id, None, capability_id, claim)).map_err(|e| e.to_string())
    }
}

/// The bell, on the connection of the round.
struct Bell<'a>(&'a Connection);

impl Notifications for Bell<'_> {
    fn record(&self, notification: Value) {
        crate::wire::nodes::record_notification(self.0, &notification);
    }
}

fn open(m: &Machines) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(&m.database, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(std::time::Duration::from_secs(10))?;
    db.pragma_update(None, "foreign_keys", true)?;
    Ok(db)
}

/// One round of the revocations still owed to a node.
pub async fn tick_revocations(m: &Arc<Machines>, request_id: Option<String>, force: bool) -> Result<(), String> {
    let m = m.clone();
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || {
        // A connection of its own: the writer of `Db` must not wait on the network.
        let db = open(&m).map_err(|e| e.to_string())?;
        let node = Revoker { client: m.client.clone(), runtime };
        // The node's half cancels cards on the board: the tasks area owns that.
        let retry = RevocationRetry { node: Some(&node), board: None, notify: &Bell(&db), now_ms: &js::now_ms, backoff_ms: 10_000 };
        retry.tick(&m.revocations, &db, request_id.as_deref(), force).map(drop).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The installation owner behind the request, a person. A loopback owner with no
/// device is refused: Bun does the same, unlike its node routes.
async fn installation_owner(m: &Machines, ctx: &Ctx) -> Option<String> {
    let (role, device) = (ctx.caller.role, ctx.caller.device.clone());
    if role.is_some() && (role != Some(Role::Owner) || device.is_none()) {
        return None;
    }
    m.db.read(move |c| {
        let owner = || c.query_row("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [], |r| r.get::<_, String>(0)).optional();
        if role.is_none() {
            return owner();
        }
        let person: Option<Option<String>> = c.query_row("SELECT person_id FROM devices WHERE id = ? AND revoked_at IS NULL", [&device], |r| r.get(0)).optional()?;
        let person = match person.flatten().filter(|p| !p.is_empty()) {
            Some(person) => Some(person),
            None => owner()?,
        };
        let Some(person) = person else { return Ok(None) };
        let known = c.query_row("SELECT 1 FROM installation_owners WHERE person_id = ?", [&person], |_| Ok(())).optional()?;
        Ok(known.map(|()| person))
    })
    .await
    .ok()
    .flatten()
}

fn refused() -> Response {
    coded(403, "owner_required", "installation owner required")
}

fn cell(row: &Row<'_>, i: usize) -> rusqlite::Result<Value> {
    use rusqlite::types::ValueRef;
    Ok(match row.get_ref(i)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(n) => Value::from(n),
        ValueRef::Text(t) | ValueRef::Blob(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
    })
}

fn rows(c: &Connection, sql: &str, args: impl Params) -> rusqlite::Result<Vec<Map<String, Value>>> {
    let mut statement = c.prepare(sql)?;
    let names: Vec<String> = statement.column_names().into_iter().map(str::to_string).collect();
    let found = statement.query_map(args, |r| names.iter().enumerate().map(|(i, n)| Ok((n.clone(), cell(r, i)?))).collect())?;
    found.collect()
}

fn text<'a>(row: &'a Map<String, Value>, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(row: &Map<String, Value>, key: &str) -> i64 {
    row.get(key).and_then(Value::as_i64).unwrap_or(0)
}

async fn origin_row(m: &Machines, id: String) -> Result<Option<Map<String, Value>>, Response> {
    m.db.read(move |c| rows(c, "SELECT * FROM delegated_node_requests WHERE id=? AND direction='origin'", [id]))
        .await
        .map(|found| found.into_iter().next())
        .map_err(internal)
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
}

async fn repository_key_of(m: &Machines, project_id: String) -> Option<String> {
    let path = m
        .db
        .read(move |c| {
            let identity = canonical_project_identity(c, &Ids, &project_id);
            c.query_row("SELECT path FROM projects WHERE id = ?", [identity.store_id], |r| r.get::<_, String>(0)).optional()
        })
        .await
        .ok()
        .flatten()?;
    repository_key_of_folder(&path).await
}

/// `opened.expiresInMs`.
fn ttl(value: &Value) -> i64 {
    value.as_f64().unwrap_or(0.0) as i64
}

async fn local_machine_id(m: &Machines) -> String {
    m.store.get_local().await.ok().flatten().and_then(|l| l.id.as_str().map(str::to_string)).unwrap_or_default()
}

/// The request the node gets for a capability; `capability` holds the columns of
/// an authorization.
struct Authorization {
    capability_id: String,
    person: Option<String>,
    device: String,
    machine_id: String,
    repository_key: String,
    model: String,
    effort: String,
    max_minutes: i64,
}

impl Authorization {
    fn body(&self, origin_machine: &str) -> Value {
        json!({
            "purpose": "authorization",
            "capabilityId": self.capability_id,
            "subjectPersonId": self.person,
            "subjectDeviceId": self.device,
            "machineId": self.machine_id,
            "repositoryKey": self.repository_key,
            "model": self.model,
            "effort": self.effort,
            "maxDurationMinutes": self.max_minutes,
            "maxAttempts": 1,
            "fanout": 1,
            "originPersonId": self.person,
            "originDeviceId": self.device,
            "originMachineId": origin_machine,
        })
    }
}

fn catalog_body(repository_key: &str, origin_machine: &str) -> Value {
    json!({ "purpose": "catalog", "repositoryKey": repository_key, "originMachineId": origin_machine })
}

async fn collection(Extension(m): St, ctx: Ctx, method: Method, body: Bytes) -> Response {
    match method {
        Method::GET => list(&m, &ctx).await,
        Method::POST => create(&m, &ctx, &body).await,
        _ => not_found(),
    }
}

async fn list(m: &Arc<Machines>, ctx: &Ctx) -> Response {
    if installation_owner(m, ctx).await.is_none() {
        return refused();
    }
    if let Err(error) = tick_revocations(m, None, false).await {
        return internal(error);
    }
    let found = m
        .db
        .read(|c| {
            rows(
                c,
                "SELECT id,purpose,code,state,machine_id AS machineId,capability_id AS capabilityId,
                 repository_key AS repositoryKey,expires_at AS expiresAt,revoke_pending AS revokePending,last_error AS lastError
                 FROM delegated_node_requests WHERE direction='origin' ORDER BY created_at DESC",
                [],
            )
        })
        .await;
    match found {
        Ok(requests) => ok(json!({ "requests": requests })),
        Err(error) => internal(error),
    }
}

async fn create(m: &Arc<Machines>, ctx: &Ctx, body: &Bytes) -> Response {
    if installation_owner(m, ctx).await.is_none() {
        return refused();
    }
    let body = read_json(body).unwrap_or(Value::Null);
    let catalog = body["purpose"] == "catalog";
    let purpose = if catalog { "catalog" } else { "authorization" };
    let stripped = |k: &str| strip_ctrl(&body[k]).filter(|v| !v.is_empty());
    let (machine_id, capability_id) = (stripped("machineId"), stripped("capabilityId"));
    let Some(machine_id) = machine_id.filter(|_| catalog || capability_id.is_some()) else {
        let message = if catalog { "machineId required" } else { "machineId and capabilityId required" };
        return coded(400, "invalid_input", message);
    };
    let base_url = match m.store.get(&machine_id).await {
        Ok(found) => found.and_then(|x| x.base_url.as_str().filter(|u| !u.is_empty()).map(str::to_string)),
        Err(error) => return internal(error),
    };
    let Some(base_url) = base_url else { return coded(404, "machine_not_found", "remote machine not found") };

    if catalog {
        let key = match stripped("projectId") {
            Some(project) => repository_key_of(m, project).await,
            None => None,
        };
        let Some(key) = key else { return coded(409, "repository_unresolved", "project repository unresolved") };
        let opened = match m.client.open_delegated_request(&base_url, &catalog_body(&key, &local_machine_id(m).await)).await {
            Ok(opened) => opened,
            Err(error) => return node_failure(error),
        };
        let now = js::now_ms();
        let expires = now + ttl(&opened.expires_in_ms);
        let id = topics_server_fleet::machine::store::random_uuid();
        let (row_id, code) = (id.clone(), opened.code.clone());
        let written = m
            .db
            .write(move |c| {
                c.execute(
                    "INSERT INTO delegated_node_requests
                     (id,direction,purpose,remote_request_id,claim_secret,code,state,machine_id,base_url,repository_key,
                      origin_device_id,expires_at,created_at,updated_at)
                     VALUES (?,'origin','catalog',?,?,?,'pending',?,?,?,?,?,?,?)",
                    params![row_id, opened.request_id, opened.claim, opened.code, machine_id, base_url, key, "catalog", expires, now, now],
                )
            })
            .await;
        return match written {
            Ok(_) => answer(201, json!({ "request": { "id": id, "purpose": purpose, "code": code, "state": "pending", "expiresAt": expires } })),
            Err(error) => internal(error),
        };
    }

    let Some(capability_id) = capability_id else { return coded(400, "invalid_input", "machineId and capabilityId required") };
    let (capability, machine) = (capability_id.clone(), machine_id.clone());
    let found = m
        .db
        .read(move |c| {
            let capability_row = rows(
                c,
                "SELECT * FROM agent_start_capabilities WHERE id=? AND machine_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)",
                params![capability, machine, js::now_ms()],
            )?;
            let existing: Option<String> = c
                .query_row(
                    "SELECT id FROM delegated_node_requests WHERE direction='origin' AND capability_id=? AND state IN ('pending','approved','active') ORDER BY created_at DESC LIMIT 1",
                    [&capability],
                    |r| r.get(0),
                )
                .optional()?;
            Ok((capability_row.into_iter().next(), existing))
        })
        .await;
    let (row, existing) = match found {
        Ok(found) => found,
        Err(error) => return internal(error),
    };
    let Some(row) = row else { return coded(404, "not_found", "capability not found") };
    if let Some(existing) = existing {
        return answer(409, json!({ "error": "request already exists", "code": "already_exists", "requestId": existing }));
    }
    let local = match m.store.upsert_local().await {
        Ok(local) => local.id.as_str().unwrap_or("").to_string(),
        Err(error) => return internal(error),
    };
    let kind = text(&row, "recipient_kind");
    let recipient = text(&row, "recipient_id").to_string();
    let asked = Authorization {
        capability_id,
        person: (kind == "person").then(|| recipient.clone()),
        device: if kind == "device" { recipient.clone() } else { format!("cap-{}", text(&row, "id")) },
        machine_id,
        repository_key: text(&row, "repository_key").to_string(),
        model: text(&row, "model").to_string(),
        effort: text(&row, "effort").to_string(),
        max_minutes: number(&row, "max_duration_minutes"),
    };
    let opened = match m.client.open_delegated_request(&base_url, &asked.body(&local)).await {
        Ok(opened) => opened,
        Err(error) => return node_failure(error),
    };
    let now = js::now_ms();
    let expires = now + ttl(&opened.expires_in_ms);
    let id = topics_server_fleet::machine::store::random_uuid();
    let (row_id, code) = (id.clone(), opened.code.clone());
    let written = m
        .db
        .write(move |c| {
            c.execute(
                "INSERT INTO delegated_node_requests
                 (id,direction,purpose,remote_request_id,claim_secret,code,state,machine_id,base_url,capability_id,repository_key,
                  origin_person_id,origin_device_id,model,effort,max_duration_minutes,expires_at,created_at,updated_at)
                 VALUES (?,'origin','authorization',?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?)",
                params![
                    row_id, opened.request_id, opened.claim, opened.code, asked.machine_id, base_url, asked.capability_id, asked.repository_key,
                    asked.person, asked.device, asked.model, asked.effort, asked.max_minutes, expires, now, now
                ],
            )
        })
        .await;
    match written {
        Ok(_) => answer(201, json!({ "request": { "id": id, "code": code, "state": "pending", "expiresAt": expires } })),
        Err(error) => internal(error),
    }
}

fn state_dir(m: &Machines) -> String {
    m.state_dir.to_string_lossy().into_owned()
}

fn forget_token(m: &Machines, machine_id: &str, capability_id: &str) {
    if capability_id.is_empty() {
        return;
    }
    if let Err(error) = node_token::remove_delegated_node_token(&state_dir(m), machine_id, capability_id) {
        eprintln!("[fleet] delegated token not removed: {error}");
    }
}

async fn reissue(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>) -> Response {
    if method != Method::POST {
        return not_found();
    }
    if installation_owner(&m, &ctx).await.is_none() {
        return refused();
    }
    let row = match origin_row(&m, id).await {
        Ok(Some(row)) => row,
        Ok(None) => return coded(404, "not_found", "request not found"),
        Err(response) => return response,
    };
    let (machine_id, capability_id, base_url) = (text(&row, "machine_id"), text(&row, "capability_id"), text(&row, "base_url"));
    let token = match capability_id {
        "" => None,
        _ => node_token::read_delegated_node_token(&state_dir(&m), machine_id, capability_id).ok().flatten(),
    };
    let capability = Some(capability_id).filter(|c| !c.is_empty());
    // A new approval replaces the same capability atomically on the node, so a
    // failed revocation here is not an error.
    let _ = m.client.revoke_delegated_request(base_url, text(&row, "remote_request_id"), token.as_deref(), capability, Some(text(&row, "claim_secret"))).await;
    forget_token(&m, machine_id, capability_id);
    let local = local_machine_id(&m).await;
    let asked = if text(&row, "purpose") == "catalog" {
        catalog_body(text(&row, "repository_key"), &local)
    } else {
        Authorization {
            capability_id: capability_id.to_string(),
            person: row.get("origin_person_id").and_then(Value::as_str).map(str::to_string),
            device: text(&row, "origin_device_id").to_string(),
            machine_id: machine_id.to_string(),
            repository_key: text(&row, "repository_key").to_string(),
            model: text(&row, "model").to_string(),
            effort: text(&row, "effort").to_string(),
            max_minutes: number(&row, "max_duration_minutes"),
        }
        .body(&local)
    };
    let opened = match m.client.open_delegated_request(base_url, &asked).await {
        Ok(opened) => opened,
        Err(error) => return node_failure(error),
    };
    let now = js::now_ms();
    let expires = now + ttl(&opened.expires_in_ms);
    let row_id = text(&row, "id").to_string();
    let (out_id, code) = (row_id.clone(), opened.code.clone());
    let written = m
        .db
        .write(move |c| {
            c.execute(
                "UPDATE delegated_node_requests SET remote_request_id=?,claim_secret=?,code=?,state='pending',
                 authorization_id=NULL,expires_at=?,updated_at=?,revoke_pending=0,last_error=NULL WHERE id=?",
                params![opened.request_id, opened.claim, opened.code, expires, now, row_id],
            )
        })
        .await;
    match written {
        Ok(_) => ok(json!({ "request": { "id": out_id, "code": code, "state": "pending", "expiresAt": expires } })),
        Err(error) => internal(error),
    }
}

const CATALOG_UPSERT: &str = "INSERT INTO machine_delegated_model_catalogs
    (machine_id,repository_key,authorization_id,models_json,verified_at,expires_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(machine_id,repository_key) DO UPDATE SET
      authorization_id=excluded.authorization_id,models_json=excluded.models_json,
      verified_at=excluded.verified_at,expires_at=excluded.expires_at,revoked_at=NULL";

async fn one(Extension(m): St, ctx: Ctx, method: Method, Path(id): Path<String>) -> Response {
    if method != Method::GET && method != Method::DELETE {
        return not_found();
    }
    let Some(owner) = installation_owner(&m, &ctx).await else { return refused() };
    let row = match origin_row(&m, id).await {
        Ok(Some(row)) => row,
        Ok(None) => return coded(404, "not_found", "request not found"),
        Err(response) => return response,
    };
    let result = if method == Method::DELETE { revoke(&m, &row, owner).await } else { poll(&m, row, owner).await };
    result.unwrap_or_else(|response| response)
}

async fn revoke(m: &Arc<Machines>, row: &Map<String, Value>, owner: String) -> Result<Response, Response> {
    let owned = row.clone();
    m.db.write(move |c| {
        let now = js::now_ms();
        let transaction = c.unchecked_transaction()?;
        let capability = owned.get("capability_id").and_then(Value::as_str);
        transaction.execute(
            "UPDATE agent_start_capabilities SET revoked_at=COALESCE(revoked_at,?),revoked_by_person_id=COALESCE(revoked_by_person_id,?) WHERE id=?",
            params![now, owner, capability],
        )?;
        if text(&owned, "purpose") == "catalog" {
            transaction.execute(
                "UPDATE machine_delegated_model_catalogs SET revoked_at=COALESCE(revoked_at,?) WHERE machine_id=? AND repository_key=? AND authorization_id=?",
                params![now, text(&owned, "machine_id"), text(&owned, "repository_key"), text(&owned, "remote_request_id")],
            )?;
        }
        transaction.execute("UPDATE delegated_node_requests SET state='revoked',revoke_pending=1,updated_at=? WHERE id=?", params![now, text(&owned, "id")])?;
        transaction.commit()
    })
    .await
    .map_err(internal)?;
    // The queue and the runs here hear of it on this road too, before the node does.
    let stopped = match (m.app.upgrade(), row.get("capability_id").and_then(Value::as_str)) {
        (Some(app), Some(capability)) => crate::wire::people::stop_local_runs(&app, &app.ctx, capability).await.map(drop),
        _ => Ok(()),
    };
    let id = text(row, "id").to_string();
    tick_revocations(m, Some(id.clone()), true).await.map_err(internal)?;
    let pending = m
        .db
        .read(move |c| c.query_row("SELECT 1 FROM delegated_node_requests WHERE id=? AND revoke_pending=1", [id], |_| Ok(())).optional())
        .await
        .map_err(internal)?
        .is_some();
    forget_token(m, text(row, "machine_id"), text(row, "capability_id"));
    // The capability is revoked all the same; the caller learns that runs may still be going.
    if let Err(why) = stopped {
        return Err(coded(500, "delegated_runs_not_stopped", &why));
    }
    Ok(if pending { answer(202, json!({ "ok": true, "remoteRevoked": false, "retryPending": true })) } else { ok(json!({ "ok": true, "remoteRevoked": true })) })
}

/// A read moves the request on: it claims a pending one and acknowledges an
/// approved one.
async fn poll(m: &Arc<Machines>, mut row: Map<String, Value>, owner: String) -> Result<Response, Response> {
    let (base_url, remote, claim) = (text(&row, "base_url").to_string(), text(&row, "remote_request_id").to_string(), text(&row, "claim_secret").to_string());
    if text(&row, "state") == "approved" && !text(&row, "authorization_id").is_empty() {
        // Still safe on failure: no repository consent, so dispatch stays closed.
        if m.client.acknowledge_delegated_request(&base_url, &remote, &claim).await.is_ok() {
            let owned = row.clone();
            let activated = m
                .db
                .write(move |c| {
                    let transaction = c.unchecked_transaction()?;
                    transaction.execute(
                        "INSERT INTO machine_repository_authorizations (id,machine_id,repository_key,authorized_by_person_id,authorized_at)
                         VALUES (?,?,?,?,?) ON CONFLICT(machine_id,repository_key) WHERE revoked_at IS NULL DO NOTHING",
                        params![topics_server_fleet::machine::store::random_uuid(), text(&owned, "machine_id"), text(&owned, "repository_key"), owner, js::now_ms()],
                    )?;
                    if !text(&owned, "models_json").is_empty() {
                        transaction.execute(
                            CATALOG_UPSERT,
                            params![text(&owned, "machine_id"), text(&owned, "repository_key"), text(&owned, "authorization_id"), text(&owned, "models_json"), js::now_ms(), number(&owned, "expires_at")],
                        )?;
                    }
                    transaction.execute("UPDATE delegated_node_requests SET state='active',updated_at=? WHERE id=?", params![js::now_ms(), text(&owned, "id")])?;
                    transaction.commit()
                })
                .await;
            if activated.is_ok() {
                row.insert("state".into(), json!("active"));
            }
        }
    } else if text(&row, "state") == "pending" {
        let outcome = m.client.claim_delegated_request(&base_url, &remote, &claim).await.map_err(node_failure)?;
        let state = outcome.state.as_str().map(str::to_string).unwrap_or_else(|| topics_server_fleet::nodes::jsval::to_string(&outcome.state));
        let approved = state == "approved";
        let expires = outcome.expires_at.as_ref().and_then(Value::as_i64).unwrap_or_else(|| number(&row, "expires_at"));
        let owned = row.clone();
        if let (true, true, Some(models)) = (text(&row, "purpose") == "catalog", approved, &outcome.models) {
            m.client.acknowledge_delegated_request(&base_url, &remote, &claim).await.map_err(node_failure)?;
            let models = js::stringify(&json!(models));
            m.db.write(move |c| {
                let transaction = c.unchecked_transaction()?;
                transaction.execute(
                    CATALOG_UPSERT,
                    params![text(&owned, "machine_id"), text(&owned, "repository_key"), text(&owned, "remote_request_id"), models, js::now_ms(), expires],
                )?;
                transaction.execute("UPDATE delegated_node_requests SET state='active',expires_at=?,updated_at=? WHERE id=?", params![expires, js::now_ms(), text(&owned, "id")])?;
                transaction.commit()
            })
            .await
            .map_err(internal)?;
            row.insert("state".into(), json!("active"));
            row.insert("expires_at".into(), json!(expires));
        } else if let (true, Some(token), Some(authorization)) = (approved, &outcome.token, outcome.authorization_id.clone()) {
            node_token::write_delegated_node_token(&state_dir(m), text(&row, "machine_id"), text(&row, "capability_id"), token).map_err(internal)?;
            let models = js::stringify(&json!(outcome.models.clone().unwrap_or_default()));
            m.db.write(move |c| {
                let transaction = c.unchecked_transaction()?;
                transaction.execute(
                    "UPDATE delegated_node_requests SET state='approved',authorization_id=?,models_json=?,expires_at=?,updated_at=? WHERE id=?",
                    params![authorization, models, expires, js::now_ms(), text(&owned, "id")],
                )?;
                transaction.execute(
                    "UPDATE agent_start_capabilities SET expires_at=CASE WHEN expires_at IS NULL OR expires_at>? THEN ? ELSE expires_at END WHERE id=?",
                    params![expires, expires, text(&owned, "capability_id")],
                )?;
                transaction.commit()
            })
            .await
            .map_err(internal)?;
            row.insert("state".into(), json!("approved"));
        } else if state != "pending" {
            let (stored, id) = (state.clone(), text(&row, "id").to_string());
            m.db.write(move |c| c.execute("UPDATE delegated_node_requests SET state=?,updated_at=? WHERE id=?", params![stored, js::now_ms(), id]))
                .await
                .map_err(internal)?;
            row.insert("state".into(), json!(state));
        }
    }
    let field = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    Ok(Reply::json(json!({ "request": {
        "id": field("id"), "purpose": field("purpose"), "capabilityId": field("capability_id"), "repositoryKey": field("repository_key"),
        "code": field("code"), "state": field("state"), "expiresAt": field("expires_at"),
    } })))
}

/// `revokeRemoteDelegatedCapability`: for the area that revokes a capability.
/// Revokes the origin half now and keeps a retry for the node.
pub async fn revoke_capability(m: &Arc<Machines>, capability_id: &str) -> Result<(), String> {
    let capability = capability_id.to_string();
    let found = m
        .db
        .read(move |c| {
            rows(
                c,
                "SELECT id,machine_id FROM delegated_node_requests WHERE direction='origin' AND purpose='authorization'
                 AND capability_id=? AND state NOT IN ('revoked','denied','expired')",
                [capability],
            )
        })
        .await
        .map_err(|e| e.to_string())?;
    for row in found {
        let id = text(&row, "id").to_string();
        let owned = id.clone();
        m.db.write(move |c| c.execute("UPDATE delegated_node_requests SET state='revoked',revoke_pending=1,updated_at=? WHERE id=?", params![js::now_ms(), owned]))
            .await
            .map_err(|e| e.to_string())?;
        forget_token(m, text(&row, "machine_id"), capability_id);
        tick_revocations(m, Some(id), true).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// This road asks for the runs here to stop, like the capability's own.
    /// With no dispatcher to ask, a card still bound is said, never counted as none.
    ///
    /// @covers GUEST-15
    #[tokio::test(flavor = "multi_thread")]
    async fn revoking_a_request_stops_the_runs_here_or_says_it_could_not() {
        let app = crate::wire::nodes::test_app("delegated-revoke");
        let m = app.services.find::<Machines>().expect("machines");
        let node = m.store.upsert_node("node.test:3333", "node", "http://127.0.0.1:1", None).await.expect("node");
        let node = node.id.as_str().expect("id").to_string();
        let sql = format!(
            "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('project', 'repo', 'repo', '/nowhere', 'x', 'x');
             INSERT OR IGNORE INTO people (id, display_name, created_at, updated_at) VALUES ('owner', 'Owner', 1, 1);
             INSERT INTO agent_start_capabilities (id, recipient_kind, recipient_id, project_id, machine_id, repository_key, model, effort,
               max_duration_minutes, granted_by_person_id, granted_at)
               VALUES ('cap', 'device', 'tablet', 'project', '{node}', 'example.com/team/repo', 'a', 'low', 30, 'owner', 1);
             INSERT INTO tasks (id, project_id, text, status, delegated_start_capability_id, created_at, updated_at)
               VALUES ('card', 'project', 'a', 'todo', 'cap', '2026-01-01', '2026-01-01');
             INSERT INTO delegated_node_requests (id, direction, purpose, code, state, machine_id, base_url, capability_id, repository_key,
               origin_device_id, expires_at, created_at, updated_at)
               VALUES ('req', 'origin', 'authorization', 'c', 'active', '{node}', 'http://127.0.0.1:1', 'cap', 'example.com/team/repo', 'tablet', 9999999999999, 1, 1);"
        );
        app.ctx.db.write(move |c| c.execute_batch(&sql)).await.expect("rows");
        let row = || async { origin_row(&m, "req".into()).await.ok().flatten().expect("the request") };
        let said = revoke(&m, &row().await, "owner".into()).await.expect_err("a card is still bound");
        assert_eq!(said.status().as_u16(), 500);
        app.ctx.db.write(|c| c.execute("UPDATE tasks SET status = 'done'", [])).await.expect("row");
        let status = revoke(&m, &row().await, "owner".into()).await.expect("nothing left to stop").status().as_u16();
        assert!(status == 200 || status == 202, "{status}");
    }
}
