//! Every route of `server/routes/{nodes,nodes-worktrees}.ts` in the server
//! without Bun. The handlers block (git, SQLite): call them off the async
//! threads, inside a tokio runtime.

use std::net::IpAddr;
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;
use topics_server_core::DbError;

use crate::ports::{Host, NotWired};
use crate::{capabilities, coded, error_response, json_answer, match_one, runs, scope, Answer, Body, Identity};

/// Who the access gate accepted, `None` for a path it lets through unnamed.
#[derive(Debug, Clone, Default)]
pub struct Call {
    pub method: String,
    /// The pathname the gate judged, percent-encoded.
    pub pathname: String,
    pub query: Option<String>,
    /// Lowercase names.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub identity: Option<Identity>,
    pub peer: Option<IpAddr>,
    pub via_tunnel: bool,
}

impl Call {
    pub(crate) fn header(&self, name: &str) -> Option<String> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone())
    }

    pub(crate) fn query_value(&self, name: &str) -> Option<String> {
        url::form_urlencoded::parse(self.query.as_deref()?.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
    }

    /// `readJSON`: `None` when the body is not JSON.
    pub(crate) fn json(&self) -> Option<Value> {
        serde_json::from_slice(&self.body).ok()
    }

    /// `isLocalTransport`.
    fn local_transport(&self) -> bool {
        !self.via_tunnel && self.peer.is_some_and(|ip| match ip {
            IpAddr::V4(ip) => ip.is_loopback(),
            IpAddr::V6(ip) => ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|ip| ip.is_loopback()),
        })
    }

    pub(crate) fn delegated_id(&self) -> Option<&str> {
        let identity = self.identity.as_ref().filter(|i| !i.owner)?;
        identity.delegated_authorization_id.as_deref().filter(|id| !id.is_empty())
    }

    pub(crate) fn device(&self) -> Option<&str> {
        self.identity.as_ref()?.device_id.as_deref().filter(|d| !d.is_empty())
    }
}

/// How a route stops early.
#[derive(Debug)]
pub(crate) enum Fail {
    NotWired(NotWired),
    Db(String),
    Answer(Answer),
}

impl From<NotWired> for Fail {
    fn from(missing: NotWired) -> Self {
        Fail::NotWired(missing)
    }
}

impl From<DbError> for Fail {
    fn from(error: DbError) -> Self {
        Fail::Db(error.to_string())
    }
}

impl From<rusqlite::Error> for Fail {
    fn from(error: rusqlite::Error) -> Self {
        Fail::Db(error.to_string())
    }
}

impl From<Answer> for Fail {
    fn from(answer: Answer) -> Self {
        Fail::Answer(answer)
    }
}

pub(crate) type Routed = Result<Answer, Fail>;

pub(crate) fn not_wired(missing: NotWired) -> Answer {
    json_answer(501, json!({ "error": format!("not wired: {}", missing.0), "code": "not_wired" }))
}

/// Bun's own 404 for a request no router claims.
pub(crate) fn unclaimed() -> Answer {
    Answer { status: 404, headers: vec![("content-type", "text/plain;charset=utf-8".into())], body: Body::Text("Not Found".into()) }
}

/// The node routes and their state.
pub struct Nodes {
    pub(crate) host: Arc<dyn Host>,
    /// One revocation tick at a time.
    pub(crate) ticking: Mutex<()>,
}

pub(crate) fn now_ms() -> i64 {
    topics_server_core::js::now_ms()
}

/// `crypto.randomUUID()`.
pub(crate) fn uuid() -> Result<String, Fail> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| Fail::Db(e.to_string()))?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    Ok(format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..]))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `mintSessionToken`.
pub(crate) fn mint_token() -> Result<String, Fail> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| Fail::Db(e.to_string()))?;
    Ok(hex(&b))
}

/// `hashToken`.
pub(crate) fn hash_token(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

/// `stripCtrlOrNull`.
pub(crate) fn strip(value: Option<&Value>) -> Option<String> {
    let clean: String = value?.as_str()?.chars().filter(|c| !(*c < ' ' || *c == '\u{7f}')).collect();
    let clean = clean.trim().to_string();
    (!clean.is_empty()).then_some(clean)
}

/// The delegated credential behind a cookie, as the access gate resolves it: the
/// gate hands over only a guest with no device.
pub fn delegated_authorization(db: &Connection, cookie: Option<&str>, capability: Option<&str>) -> Option<String> {
    let token = cookie?.split(';').find_map(|part| part.trim().strip_prefix("topics_device="))?;
    let capability = capability.filter(|c| !c.is_empty())?;
    db.query_row(
        "SELECT id FROM delegated_node_authorizations
          WHERE credential_hash = ? AND capability_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        rusqlite::params![hash_token(token), capability, now_ms()],
        |r| r.get(0),
    )
    .ok()
}

impl Nodes {
    pub fn new(host: Arc<dyn Host>) -> Arc<Self> {
        Arc::new(Self { host, ticking: Mutex::new(()) })
    }

    pub(crate) fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, Fail> {
        Ok(self.host.db().read_blocking(query)?)
    }

    pub(crate) fn write<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Result<T, Fail> {
        Ok(Handle::current().block_on(self.host.db().write(change))?)
    }

    /// `installationOwner`: the person who owns this installation, when the caller is them.
    fn installation_owner(&self, call: &Call) -> Result<Option<String>, Fail> {
        let default_owner = |db: &Connection| {
            db.query_row("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [], |r| r.get::<_, String>(0)).optional()
        };
        let Some(identity) = &call.identity else {
            return if call.local_transport() { self.read(default_owner) } else { Ok(None) };
        };
        if !identity.owner {
            return Ok(None);
        }
        let Some(device) = call.device().map(str::to_string) else { return self.read(default_owner) };
        self.read(move |db| {
            // `actingPersonId`, which reads a failure as nobody.
            let person = db
                .query_row("SELECT person_id FROM devices WHERE id = ? AND revoked_at IS NULL", [&device], |r| r.get::<_, Option<String>>(0))
                .optional()
                .ok()
                .flatten()
                .flatten()
                .filter(|p| !p.is_empty())
                .or_else(|| default_owner(db).ok().flatten());
            let Some(person) = person else { return Ok(None) };
            let owns = db.query_row("SELECT 1 FROM installation_owners WHERE person_id = ?", [&person], |_| Ok(())).optional()?;
            Ok(owns.map(|()| person))
        })
    }

    pub(crate) fn guard_primary(&self, call: &Call) -> Result<Option<Answer>, Fail> {
        let declares = call.header("x-topics-primary-epoch").is_some_and(|raw| {
            let raw = raw.trim();
            !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit())
        });
        if !declares {
            return Ok(None);
        }
        let header = |name: &str| call.header(name);
        Ok(self.host.guard_nodes_call(&header, call.device())?.map(|(status, headers, body)| Answer {
            status,
            headers: headers.into_iter().map(|(k, v)| (k, v.to_string())).collect(),
            body: Body::Text(body),
        }))
    }

    /// Any request under `/api/nodes/` except the ones of the primary hand-over.
    /// Blocks.
    pub fn handle(self: &Arc<Self>, call: &Call) -> Answer {
        let done = if matches!(call.pathname.as_str(), "/api/nodes/worktrees" | "/api/nodes/worktree-policy" | "/api/nodes/worktrees/gc") {
            self.worktrees(call)
        } else {
            self.route(call)
        };
        match done {
            Ok(answer) | Err(Fail::Answer(answer)) => answer,
            Err(Fail::NotWired(missing)) => {
                eprintln!("[nodes] {} {}: not wired: {}", call.method, call.pathname, missing.0);
                not_wired(missing)
            }
            Err(Fail::Db(error)) => {
                eprintln!("[nodes] {} {}: {error}", call.method, call.pathname);
                error_response(500, "Internal Server Error")
            }
        }
    }

    fn route(&self, call: &Call) -> Routed {
        let (path, method) = (call.pathname.as_str(), call.method.as_str());
        if let Some(stale) = self.guard_primary(call)? {
            return Ok(stale);
        }
        let device = call.device().map(str::to_string);
        let pathname = path.to_string();
        if let Some(refusal) = self.read(move |db| scope::refuse_foreign_node_run(db, &pathname, device.as_deref()))? {
            return Ok(refusal);
        }
        if method == "GET" && path == "/api/nodes/capabilities" {
            return self.capabilities();
        }
        let confined = path.starts_with("/api/nodes/delegated-runs");

        if path == "/api/nodes/delegated-requests" && method == "POST" {
            return self.open_request(call);
        }
        if path == "/api/nodes/delegated-requests" && method == "GET" {
            if self.installation_owner(call)?.is_none() {
                return Ok(coded(403, "installation owner required", "owner_required"));
            }
            return self.list_requests();
        }
        let mut pathname = path.to_string();
        if let Some(id) = match_one(path, "/api/nodes/delegated-requests/:id/owner-revoke").filter(|_| method == "DELETE") {
            if self.installation_owner(call)?.is_none() {
                return Ok(coded(403, "installation owner required", "owner_required"));
            }
            pathname = format!("/api/nodes/delegated-requests/{}", url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>());
        }
        if let Some(id) = match_one(&pathname, "/api/nodes/delegated-requests/:id") {
            let Some(row) = self.request_row(&id)? else { return Ok(coded(404, "request not found", "not_found")) };
            if method == "DELETE" {
                return self.revoke_request(call, row);
            }
        }
        if method == "POST" {
            if let Some(id) = match_one(path, "/api/nodes/delegated-requests/:id/approve") {
                let Some(owner) = self.installation_owner(call)? else { return Ok(coded(403, "installation owner required", "owner_required")) };
                return self.approve_request(call, &id, owner);
            }
            if let Some(id) = match_one(path, "/api/nodes/delegated-requests/:id/deny") {
                if self.installation_owner(call)?.is_none() {
                    return Ok(coded(403, "installation owner required", "owner_required"));
                }
                return self.deny_request(&id);
            }
            if let Some(id) = match_one(path, "/api/nodes/delegated-requests/:id/ack") {
                return self.ack_request(call, &id);
            }
        }
        if method == "GET" {
            if let Some(id) = match_one(path, "/api/nodes/delegated-requests/:id/claim") {
                return self.claim_request(call, &id);
            }
        }
        if !confined && call.identity.as_ref().is_some_and(|i| !i.owner) {
            return Ok(coded(403, "owner device required", "owner_required"));
        }
        if confined && call.delegated_id().is_none() {
            return Ok(coded(403, "delegated credential required", "delegated_credential_required"));
        }
        if method == "POST" && path == "/api/nodes/delegated-runs" {
            return self.start_delegated_run(call);
        }
        if method == "POST" && path == "/api/nodes/runs" {
            return self.start_run(call);
        }
        if method == "GET" && path == "/api/nodes/runs" {
            return Ok(json_answer(200, json!({ "runs": self.read(runs::open_mirrors)? })));
        }
        self.existing_run(call)
    }

    fn capabilities(&self) -> Routed {
        let env = self.host.env();
        let names = capabilities::secret_names(env);
        let secrets = if names.is_empty() { Vec::new() } else { self.host.secrets_present(&names)? };
        Ok(capabilities::answer_with(env, secrets))
    }

    // ---- delegated requests, the node side ----

    // SECURITY (as in Bun): anyone the gate lets reach this route may open
    // requests, with no cap here, and each one raises a prompt on the owner's screens.
    fn open_request(&self, call: &Call) -> Routed {
        let body = call.json().unwrap_or(Value::Null);
        let purpose = body["purpose"].as_str().filter(|p| matches!(*p, "catalog" | "authorization")).map(str::to_string);
        let field = |name: &str| strip(body.get(name));
        let (capability, repository) = (field("capabilityId"), field("repositoryKey"));
        let origin_person = if body.get("originPersonId") == Some(&Value::Null) { None } else { field("originPersonId") };
        let (origin_device, origin_machine) = (field("originDeviceId"), field("originMachineId"));
        let (model, effort) = (field("model"), field("effort"));
        let duration = body.get("maxDurationMinutes").and_then(Value::as_f64);
        let invalid_authorization = purpose.as_deref() == Some("authorization")
            && (capability.is_none()
                || origin_device.is_none()
                || model.is_none()
                || effort.is_none()
                || (body.get("originPersonId") != Some(&Value::Null) && origin_person.is_none())
                || !duration.is_some_and(|d| d.fract() == 0.0 && (1.0..=1440.0).contains(&d)));
        let (Some(purpose), Some(repository), Some(machine), false) = (purpose, repository, origin_machine, invalid_authorization) else {
            return Ok(coded(400, "invalid delegated request", "invalid_input"));
        };
        let now = now_ms();
        let expires = now + 3 * 60_000;
        let id = uuid()?;
        let claim = mint_token()?;
        let mut random = [0u8; 4];
        getrandom::fill(&mut random).map_err(|e| Fail::Db(e.to_string()))?;
        let code = format!("{:06}", u32::from_le_bytes(random) % 1_000_000);
        let (row_id, hash, shown, kind) = (id.clone(), hash_token(&claim), code.clone(), purpose.clone());
        let duration = duration.map(|d| if d.fract() == 0.0 { rusqlite::types::Value::Integer(d as i64) } else { rusqlite::types::Value::Real(d) });
        self.write(move |db| {
            db.execute(
                "INSERT INTO delegated_node_requests
                    (id,direction,purpose,remote_request_id,claim_hash,code,state,machine_id,capability_id,repository_key,
                     origin_person_id,origin_device_id,model,effort,max_duration_minutes,expires_at,created_at,updated_at)
                  VALUES (?,'node',?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?)",
                rusqlite::params![
                    row_id, kind, row_id, hash, shown, machine, capability, repository, origin_person,
                    origin_device.as_deref().unwrap_or("catalog"), model, effort, duration, expires, now, now,
                ],
            )
        })?;
        self.host.broadcast(json!({ "type": "auth:pair-requested", "requestId": id, "code": code, "name": "Richiesta computer remoto", "ip": null, "purpose": "delegated-node" }));
        Ok(json_answer(201, json!({ "requestId": id, "claim": claim, "code": code, "expiresInMs": expires - now })))
    }

    fn list_requests(&self) -> Routed {
        let now = now_ms();
        self.write(move |db| {
            db.execute(
                "UPDATE delegated_node_requests SET state='expired', updated_at=? WHERE direction='node' AND state='pending' AND expires_at <= ?",
                [now, now],
            )
        })?;
        let requests = self.read(|db| {
            let mut stmt = db.prepare(
                "SELECT id,purpose,code,state,capability_id AS capabilityId,repository_key AS repositoryKey,
                        origin_person_id AS originPersonId,model,effort,max_duration_minutes AS maxDurationMinutes,
                        expires_at AS expiresAt,authorization_id AS authorizationId,local_project_id AS localProjectId,local_person_id AS localPersonId,
                        revoke_pending AS revokePending,last_error AS lastError
                   FROM delegated_node_requests WHERE direction='node' ORDER BY created_at DESC",
            )?;
            let names: Vec<String> = stmt.column_names().into_iter().map(str::to_string).collect();
            let rows = stmt.query_map([], |r| {
                let mut out = Map::new();
                for name in &names {
                    out.insert(name.clone(), runs::column(r, name)?);
                }
                Ok(Value::Object(out))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        Ok(json_answer(200, json!({ "requests": requests })))
    }

    fn request_row(&self, id: &str) -> Result<Option<RequestRow>, Fail> {
        let id = id.to_string();
        self.read(move |db| {
            db.query_row("SELECT * FROM delegated_node_requests WHERE id=? AND direction='node'", [&id], |r| {
                Ok(RequestRow {
                    id: r.get("id")?,
                    purpose: r.get("purpose")?,
                    state: r.get("state")?,
                    claim_hash: r.get("claim_hash")?,
                    authorization_id: r.get::<_, Option<String>>("authorization_id")?.filter(|a| !a.is_empty()),
                    repository_key: r.get("repository_key")?,
                    capability_id: r.get("capability_id")?,
                    origin_person_id: r.get("origin_person_id")?,
                    origin_device_id: r.get("origin_device_id")?,
                    model: r.get("model")?,
                    effort: r.get("effort")?,
                    max_duration_minutes: r.get("max_duration_minutes")?,
                    expires_at: r.get::<_, Option<i64>>("expires_at")?.unwrap_or(0),
                })
            })
            .optional()
        })
    }

    fn revoke_request(&self, call: &Call, row: RequestRow) -> Routed {
        let now = now_ms();
        let may_be_owner = call.identity.is_some() || call.local_transport();
        let owner = if may_be_owner { self.installation_owner(call)? } else { None };
        let by_credential = call.delegated_id().is_some_and(|id| Some(id) == row.authorization_id.as_deref());
        let claim = call.query_value("claim").unwrap_or_default();
        let claimed = !claim.is_empty() && Some(hash_token(&claim)) == row.claim_hash;
        if owner.is_none() && !by_credential && !claimed {
            return Ok(coded(403, "delegated request denied", "unauthorized"));
        }
        let (id, authorization) = (row.id.clone(), row.authorization_id.clone());
        self.write(move |db| {
            let tx = db.unchecked_transaction()?;
            if let Some(authorization) = &authorization {
                tx.execute(
                    "UPDATE delegated_node_authorizations SET revoked_at=COALESCE(revoked_at,?),revoked_by_person_id=COALESCE(revoked_by_person_id,?) WHERE id=?",
                    rusqlite::params![now, owner, authorization],
                )?;
                tx.execute(
                    "UPDATE delegated_node_runs SET revoked_at=COALESCE(revoked_at,?),cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE authorization_id=?",
                    rusqlite::params![now, now, authorization],
                )?;
                tx.execute("UPDATE delegated_node_requests SET revoke_pending=1,last_error=NULL,updated_at=? WHERE id=?", rusqlite::params![now, id])?;
            } else {
                tx.execute(
                    "UPDATE delegated_node_requests SET state='revoked',revoke_pending=0,last_error=NULL,updated_at=? WHERE id=?",
                    rusqlite::params![now, id],
                )?;
            }
            tx.commit()
        })?;
        if row.authorization_id.is_some() {
            self.tick_revocations(Some(&row.id), true)?;
            let id = row.id.clone();
            let pending = self.read(move |db| {
                db.query_row("SELECT 1 FROM delegated_node_requests WHERE id=? AND revoke_pending=1", [&id], |_| Ok(())).optional()
            })?;
            if pending.is_some() {
                self.resolved(&row.id, false);
                return Ok(json_answer(503, json!({ "error": "delegated run cancellation is not confirmed", "code": "delegated_cancel_unconfirmed", "retryPending": true })));
            }
        }
        self.resolved(&row.id, false);
        Ok(json_answer(200, json!({ "ok": true })))
    }

    fn resolved(&self, request: &str, approved: bool) {
        self.host.broadcast(json!({ "type": "auth:pair-resolved", "requestId": request, "approved": approved, "purpose": "delegated-node" }));
    }

    fn approve_request(&self, call: &Call, id: &str, owner: String) -> Routed {
        let body = call.json().unwrap_or(Value::Null);
        let project = strip(body.get("projectId"));
        let person = match body.get("localPersonId") {
            None | Some(Value::Null) => Some(owner.clone()),
            other => strip(other),
        };
        let (Some(project), true) = (project, person.as_deref() == Some(owner.as_str())) else {
            return Ok(coded(403, "local owner identity required", "owner_required"));
        };
        let Some(row) = self.request_row(id)? else { return Ok(coded(404, "request not found", "not_found")) };
        if row.state != "pending" || row.expires_at <= now_ms() {
            return Ok(coded(409, "request is not pending", "not_pending"));
        }
        let wanted = project.clone();
        let path = self.read(move |db| db.query_row("SELECT path FROM projects WHERE id = ?", [&wanted], |r| r.get::<_, Option<String>>(0)).optional())?;
        let Some(path) = path else { return Ok(coded(404, "checkout not found", "not_found")) };
        if path.and_then(|p| crate::repo::origin_of(&p)) != row.repository_key {
            return Ok(coded(409, "checkout repository mismatch", "repository_mismatch"));
        }
        let now = now_ms();
        if row.purpose.as_deref() == Some("catalog") {
            let (request, owner) = (row.id.clone(), owner.clone());
            self.write(move |db| {
                db.execute(
                    "UPDATE delegated_node_requests SET state='approved',local_project_id=?,local_person_id=?,expires_at=?,updated_at=? WHERE id=?",
                    rusqlite::params![project, owner, now + 10 * 60_000, now, request],
                )
            })?;
            self.resolved(&row.id, true);
            return Ok(json_answer(200, json!({ "ok": true, "state": "approved" })));
        }
        let machine = self.host.local_machine_id()?;
        let models = self.host.task_models()?;
        if !row.model.as_ref().is_some_and(|m| models.contains(m)) {
            return Ok(coded(409, "coding model unavailable on this computer", "model_unavailable"));
        }
        let capability = row.capability_id.clone();
        let prior = self.read(move |db| {
            db.query_row("SELECT id FROM delegated_node_authorizations WHERE capability_id=?", [&capability], |r| r.get::<_, String>(0)).optional()
        })?;
        let authorization = match &prior {
            Some(id) => id.clone(),
            None => uuid()?,
        };
        let repository_auth = uuid()?;
        let credential = hash_token(&mint_token()?);
        const DAY: i64 = 24 * 60 * 60_000;
        let expires = (row.expires_at + DAY).min(now_ms() + DAY);
        let request = row.id.clone();
        self.write(move |db| {
            let tx = db.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO machine_repository_authorizations (id,machine_id,repository_key,authorized_by_person_id,authorized_at)
                  VALUES (?,?,?,?,?) ON CONFLICT(machine_id,repository_key) WHERE revoked_at IS NULL DO NOTHING",
                rusqlite::params![repository_auth, machine, row.repository_key, owner, now],
            )?;
            if prior.is_some() {
                tx.execute("UPDATE delegated_node_runs SET revoked_at=COALESCE(revoked_at,?) WHERE authorization_id=?", rusqlite::params![now, authorization])?;
                tx.execute(
                    "UPDATE delegated_node_authorizations SET credential_hash=?,subject_person_id=?,subject_device_id=?,
                        machine_id=?,repository_key=?,model=?,effort=?,max_duration_minutes=?,authorized_by_person_id=?,
                        authorized_at=?,expires_at=?,revoked_at=NULL,revoked_by_person_id=NULL WHERE id=?",
                    rusqlite::params![
                        credential, row.origin_person_id, row.origin_device_id, machine, row.repository_key, row.model,
                        row.effort, row.max_duration_minutes, owner, now, expires, authorization,
                    ],
                )?;
                tx.execute(
                    "UPDATE delegated_node_requests SET state='revoked',updated_at=? WHERE authorization_id=? AND id<>?",
                    rusqlite::params![now, authorization, request],
                )?;
            } else {
                tx.execute(
                    "INSERT INTO delegated_node_authorizations
                        (id,capability_id,credential_hash,subject_person_id,subject_device_id,machine_id,repository_key,
                         model,effort,max_duration_minutes,max_attempts,fanout,authorized_by_person_id,authorized_at,expires_at)
                      VALUES (?,?,?,?,?,?,?,?,?,?,1,1,?,?,?)",
                    rusqlite::params![
                        authorization, row.capability_id, credential, row.origin_person_id, row.origin_device_id, machine,
                        row.repository_key, row.model, row.effort, row.max_duration_minutes, owner, now, expires,
                    ],
                )?;
            }
            tx.execute(
                "UPDATE delegated_node_requests SET state='approved',authorization_id=?,local_project_id=?,local_person_id=?,expires_at=?,updated_at=? WHERE id=?",
                rusqlite::params![authorization, project, owner, expires, now, request],
            )?;
            tx.commit()
        })?;
        self.resolved(id, true);
        Ok(json_answer(200, json!({ "ok": true, "state": "approved" })))
    }

    fn deny_request(&self, id: &str) -> Routed {
        let request = id.to_string();
        let changed = self.write(move |db| {
            db.execute(
                "UPDATE delegated_node_requests SET state='denied',updated_at=? WHERE id=? AND direction='node' AND state='pending'",
                rusqlite::params![now_ms(), request],
            )
        })?;
        if changed == 0 {
            return Ok(coded(409, "request is not pending", "not_pending"));
        }
        self.resolved(id, false);
        Ok(json_answer(200, json!({ "ok": true, "state": "denied" })))
    }

    fn claim_request(&self, call: &Call, id: &str) -> Routed {
        let claim = call.query_value("claim").unwrap_or_default();
        let row = self.request_row(id)?.filter(|row| !claim.is_empty() && Some(hash_token(&claim)) == row.claim_hash);
        let Some(row) = row else { return Ok(coded(403, "claim denied", "unauthorized")) };
        let state = |state: &str| json_answer(200, json!({ "state": state }));
        if row.state == "pending" {
            if row.expires_at <= now_ms() {
                let request = row.id.clone();
                self.write(move |db| db.execute("UPDATE delegated_node_requests SET state='expired',updated_at=? WHERE id=?", rusqlite::params![now_ms(), request]))?;
                return Ok(state("expired"));
            }
            return Ok(state("pending"));
        }
        let catalog = row.purpose.as_deref() == Some("catalog");
        let live = row.state == "approved" && row.expires_at > now_ms() && (catalog || row.authorization_id.is_some());
        if !live {
            return Ok(state(if row.state == "approved" { "expired" } else { &row.state }));
        }
        if catalog {
            let models = self.host.task_models()?;
            return Ok(json_answer(200, json!({ "state": "approved", "expiresAt": row.expires_at, "models": models })));
        }
        // Asked before the rotation: a credential nobody receives would lock the primary out.
        let models = self.host.task_models()?;
        let token = mint_token()?;
        let (hash, authorization) = (hash_token(&token), row.authorization_id.clone());
        let rotated = self.write(move |db| {
            db.execute(
                "UPDATE delegated_node_authorizations SET credential_hash=? WHERE id=? AND revoked_at IS NULL AND expires_at>?",
                rusqlite::params![hash, authorization, now_ms()],
            )
        })?;
        if rotated == 0 {
            return Ok(state("revoked"));
        }
        // The core's caller does not say whether the connection was TLS: everything
        // that is not this computer is taken as such.
        let secure = if call.local_transport() { "" } else { "; Secure" };
        let max_age = (row.expires_at - now_ms()).max(1) / 1000;
        Ok(Answer {
            status: 200,
            headers: vec![
                ("content-type", "application/json".into()),
                ("set-cookie", format!("topics_device={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}")),
            ],
            body: Body::Json(json!({ "state": "approved", "authorizationId": row.authorization_id, "expiresAt": row.expires_at, "models": models })),
        })
    }

    fn ack_request(&self, call: &Call, id: &str) -> Routed {
        let hash = hash_token(&call.query_value("claim").unwrap_or_default());
        let request = id.to_string();
        let changed = self.write(move |db| {
            db.execute(
                "UPDATE delegated_node_requests SET state='active',updated_at=? WHERE id=? AND direction='node' AND state IN ('approved','active') AND claim_hash=?",
                rusqlite::params![now_ms(), request, hash],
            )
        })?;
        if changed == 0 {
            return Ok(coded(403, "ack denied", "unauthorized"));
        }
        self.resolved(id, true);
        Ok(json_answer(200, json!({ "ok": true, "state": "active" })))
    }
}

pub(crate) struct RequestRow {
    id: String,
    purpose: Option<String>,
    state: String,
    claim_hash: Option<String>,
    authorization_id: Option<String>,
    repository_key: Option<String>,
    capability_id: Option<String>,
    origin_person_id: Option<String>,
    origin_device_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    max_duration_minutes: Option<i64>,
    expires_at: i64,
}
