//! The writes of `server/routes/auth.ts` on pairing, devices, organisations and
//! people, and those of `people.ts` on the `people` table.

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params, Connection, Result};

use super::{cut, field, hex, pairing, random_bytes, short_uuid, tail, text, trim, uuid, Ask, Done, Effect, Here};
use crate::db::{self, number, text as cell};

/// 400 days, the cookie and the session.
const SESSION_MAX_AGE_S: i64 = 400 * 24 * 60 * 60;

fn session_cookie(token: &str, secure: bool, max_age: i64) -> String {
    let secure = if secure { "; Secure" } else { "" };
    format!("topics_device={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}")
}

pub(crate) fn internal() -> Done {
    Done::error(500, "Internal Server Error")
}

/// What Bun answers when the database throws inside its own `try`.
fn guarded(run: impl FnOnce() -> Result<Done>) -> Done {
    run().unwrap_or_else(|error| {
        eprintln!("[people] database: {error}");
        Done::refuse(400, "db_unavailable")
    })
}

/// Where Bun lets it throw.
fn thrown(run: impl FnOnce() -> Result<Done>) -> Done {
    run().unwrap_or_else(|error| {
        eprintln!("[people] database: {error}");
        internal()
    })
}

/// The devices to tell when what a subject reaches changes.
pub(crate) fn devices_of_subject(db: &Connection, kind: &str, id: &str) -> Vec<String> {
    if kind == "device" {
        return vec![id.to_string()];
    }
    let sql = if kind == "person" {
        "SELECT id FROM devices WHERE person_id = ? AND revoked_at IS NULL"
    } else {
        "SELECT d.id FROM devices d JOIN org_members om ON om.person_id = d.person_id
          WHERE om.org_id = ? AND om.revoked_at IS NULL AND om.local_blocked_at IS NULL AND d.revoked_at IS NULL"
    };
    db::all(db, sql, [id]).map(|rows| rows.iter().map(|r| cell(&r[0]).to_string()).collect()).unwrap_or_default()
}

/// A revoked device keeps no push subscription: a push needs no open socket.
fn forget_push(db: &Connection, device_id: &str) {
    if let Err(error) = db.execute("DELETE FROM push_subscriptions WHERE auth_device_id = ?", [device_id]) {
        let message = error.to_string();
        if !message.contains("no such column") && !message.contains("no such table") {
            eprintln!("[Push] revoke {device_id}: subscriptions NOT removed: {message}");
        }
    }
}

/// Who holds this node's channel today, for a pairing that would take it over.
fn holder(db: &Connection, here: &Here, machine_id: Option<&str>) -> (Value, Value) {
    let Some((device, machine)) = machine_id.and(here.channel.as_ref()) else { return (Value::Null, Value::Null) };
    let label = || -> Result<Option<String>> {
        if let Some(m) = db::first(db, "SELECT name, hostname FROM machines WHERE id = ?", [machine])? {
            if let Some(name) = m.iter().map(|v| trim(cell(v))).find(|v| !v.is_empty()) {
                return Ok(Some(name.to_string()));
            }
        }
        let generic = ["iPhone", "iPad", "Android", "Mac", "Windows", "Linux", "Dispositivo sconosciuto"];
        let row = db::first(db, "SELECT name FROM devices WHERE id = ?", [device])?;
        Ok(row.as_ref().map(|r| cell(&r[0])).filter(|n| !n.is_empty() && !generic.contains(n)).map(str::to_string))
    };
    (machine.clone().into(), label().ok().flatten().into())
}

fn epoch_json(epoch: Option<i64>) -> Value {
    epoch.map_or(Value::Null, Value::from)
}

fn pair_request(db: &Connection, here: &Here, ask: &Ask) -> Done {
    let ua = ask.user_agent.as_deref();
    let name = pairing::server_agent(ua)
        .map(trim)
        .filter(|h| !h.is_empty())
        .map(|h| crate::js::slice_units(h, 60))
        .unwrap_or_else(|| pairing::device_name(ua).to_string());
    let declared = trim(ask.machine_id.as_deref().unwrap_or(""));
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    let machine_id = ((1..=128).contains(&declared.len()) && declared.bytes().all(word)).then(|| declared.to_string());
    let epoch = trim(ask.epoch.as_deref().unwrap_or(""));
    let epoch: Option<i64> = ((1..=15).contains(&epoch.len()) && epoch.bytes().all(|b| b.is_ascii_digit())).then(|| epoch.parse().ok()).flatten();
    let secrets = || -> std::result::Result<_, Done> { Ok((uuid()?, pairing::code(random_bytes()?), hex(&random_bytes::<32>()?))) };
    let (id, code, claim) = match secrets() {
        Ok(s) => s,
        Err(done) => return done,
    };
    let entry = pairing::Entry {
        id: id.clone(),
        code: code.clone(),
        claim: claim.clone(),
        name: name.clone(),
        user_agent: super::stored_user_agent(ua),
        ip: ask.ip.clone(),
        created_at: here.now_ms,
        state: pairing::State::Pending,
        token: None,
        machine: machine_id.is_some() || pairing::server_agent(ua).is_some(),
        machine_id: machine_id.clone(),
        epoch,
    };
    let evicted = here.pairing.add(entry);
    let (holder_id, holder_name) = holder(db, here, machine_id.as_deref());
    let mut done = Done::ok(json!({ "requestId": id, "code": code, "claim": claim, "name": name, "expiresInMs": pairing::CODE_TTL_MS }));
    if let Some(evicted) = evicted {
        done = done.with(Effect::Publish(pairing::resolved(&evicted, false)));
    }
    done.with(Effect::Publish(json!({
        "type": "auth:pair-requested", "requestId": id, "code": code, "name": name, "ip": ask.ip,
        "from": pairing::origin_of(ask.ip.as_deref()),
        "machineId": machine_id, "machineEpoch": epoch_json(epoch),
        "currentPrimaryMachineId": holder_id, "currentPrimaryMachineName": holder_name,
    })))
}

fn pair_status(here: &Here, ask: &Ask) -> Done {
    let param = |name| crate::js::param(ask.query.as_deref(), name).unwrap_or_default();
    let state = |s: &str| Done::ok(json!({ "state": s }));
    let id = param("requestId");
    // An unknown id and a wrong claim read the same.
    let Some(entry) = here.pairing.find(&id).filter(|e| e.claim == param("claim")) else { return state("expired") };
    if entry.state == pairing::State::Denied {
        here.pairing.remove(&id);
        return state("denied");
    }
    let Some(token) = entry.token.filter(|_| entry.state == pairing::State::Approved) else { return state("pending") };
    // Delivered once.
    here.pairing.remove(&id);
    Done {
        no_store: false,
        set_cookie: Some(session_cookie(&token, ask.secure, SESSION_MAX_AGE_S)),
        ..Done::ok(json!({ "state": "approved", "name": entry.name }))
    }
}

fn pair_pending(db: &Connection, here: &Here) -> Done {
    let waiting: Vec<pairing::Entry> = here.pairing.entries().iter().filter(|e| e.state == pairing::State::Pending).cloned().collect();
    let requests: Vec<Value> = waiting
        .iter()
        .map(|p| {
            let (holder_id, holder_name) = holder(db, here, p.machine_id.as_deref());
            json!({
                "id": p.id, "code": p.code, "name": p.name, "ip": p.ip, "createdAt": p.created_at,
                "from": pairing::origin_of(p.ip.as_deref()),
                "machineId": p.machine_id, "machineEpoch": epoch_json(p.epoch),
                "currentPrimaryMachineId": holder_id, "currentPrimaryMachineName": holder_name,
            })
        })
        .collect();
    Done::ok(json!({ "requests": requests }))
}

/// Whose device this is: `(person, owner)`. `None`: nothing to decide from, and
/// the legacy `role` of the body counts.
fn person_for_pairing(db: &Connection, body: &Option<Value>, now: i64) -> Option<(Option<String>, bool)> {
    let decide = || -> Result<Option<(Option<String>, bool)>> {
        if let Some(id) = text(body, "personId").filter(|s| !s.is_empty()) {
            let Some(p) = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [id])? else { return Ok(None) };
            if !p[0].is_null() {
                return Ok(None);
            }
            let owner = db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [id])?;
            return Ok(Some((Some(id.to_string()), owner)));
        }
        if let Some(name) = text(body, "personName").map(trim).filter(|s| !s.is_empty()) {
            // A new person is never an owner.
            let Ok(id) = short_uuid() else { return Ok(None) };
            db.execute(
                "INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES (?,?,?,'local',1,?)",
                params![id, crate::js::slice_units(name, 60), now, now],
            )?;
            return Ok(Some((Some(id), false)));
        }
        let io = db::first(db, "SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [])?;
        Ok(io.map(|r| (r[0].as_str().map(str::to_string), true)))
    };
    decide().ok().flatten()
}

/// The person a `personId` names, or the refusal: an id that names nobody must
/// not fall back to the owner (Bun does, a defect corrected here).
fn named_person(db: &Connection, body: &Option<Value>) -> Option<Done> {
    let id = match field(body, "personId") {
        None | Some(Value::Null) => return None,
        Some(Value::String(id)) if !id.is_empty() => id,
        Some(_) => return Some(Done::refuse(400, "unknown_person")),
    };
    match db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [id]) {
        Ok(Some(p)) if p[0].is_null() => None,
        Ok(Some(_)) => Some(Done::refuse(400, "person_revoked")),
        Ok(None) => Some(Done::refuse(404, "unknown_person")),
        Err(error) => {
            eprintln!("[people] pairing: {error}");
            Some(internal())
        }
    }
}

fn pair_decide(db: &Connection, here: &Here, ask: &Ask, deny: bool) -> Done {
    let body = &ask.body;
    // Answered also after the new device collected its session and the entry is gone.
    if deny && here.pairing.was_approved(text(body, "requestId").unwrap_or("")) {
        return Done::refuse(409, "pairing_already_approved");
    }
    let Some(entry) = here.pairing.find(text(body, "requestId").unwrap_or("")) else { return Done::refuse(404, "pairing_expired") };
    // A machine pairing hands over this node's channel: only at this computer.
    if !deny && (entry.machine_id.is_some() || entry.epoch.is_some()) && !ask.loopback {
        return Done::refuse(403, "machine_pairing_requires_local_session");
    }
    let screen = text(body, "scope") == Some("screen") && !entry.machine;
    if let Some(refusal) = (!deny && !screen).then(|| named_person(db, body)).flatten() {
        return refusal;
    }
    // One decision per request: it is taken here, under the lock, or a second
    // approval makes a second device (Bun does, a defect corrected here).
    if !here.pairing.decide(&entry.id, if deny { pairing::State::Denied } else { pairing::State::Approved }) {
        return Done::refuse(404, "pairing_expired");
    }
    if deny {
        return Done::ok(json!({ "ok": true })).with(Effect::Publish(pairing::resolved(&entry.id, false)));
    }
    let (token, device_id) = match random_bytes::<32>().and_then(|b| Ok((hex(&b), uuid()?))) {
        Ok(pair) => pair,
        Err(done) => {
            here.pairing.undecide(&entry.id);
            return done;
        }
    };
    let now = here.now_ms;
    let decided = if screen { Some((None, false)) } else { person_for_pairing(db, body, now) };
    let role = match &decided {
        _ if screen => "guest",
        Some((_, true)) => "owner",
        Some((_, false)) => "guest",
        None if text(body, "role") == Some("guest") => "guest",
        None => "owner",
    };
    let person = decided.and_then(|d| d.0).filter(|p| !p.is_empty());
    let written = || -> Result<()> {
        db.execute(
            "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, first_ip, revoked_at, role, user_agent) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            params![device_id, entry.name, db::hash_token(&token), now, now, entry.ip, role, entry.user_agent],
        )?;
        if screen {
            db.execute("INSERT INTO screen_devices (device_id, created_at) VALUES (?, ?)", params![device_id, now])?;
        }
        // A server gets the fleet's routes, never an owner's session.
        if entry.machine {
            db.execute(
                "INSERT OR IGNORE INTO node_devices (device_id, machine_id, created_at, origin) VALUES (?, ?, ?, 'paired')",
                params![device_id, entry.machine_id, now],
            )?;
        }
        if let Some(person) = &person {
            let _ = db.execute("UPDATE devices SET person_id = ? WHERE id = ?", [person, &device_id]);
        }
        Ok(())
    };
    if let Err(error) = written() {
        eprintln!("[people] pairing: {error}");
        here.pairing.undecide(&entry.id);
        return internal();
    }
    here.pairing.deliver(&entry.id, token);
    here.pairing.remember_approved(&entry.id, now);
    let mut done = Done::ok(json!({ "ok": true, "deviceId": device_id, "role": if entry.machine { "node" } else { role } }));
    if let Some(machine_id) = entry.machine_id.clone().filter(|_| role == "owner" && !screen) {
        done = done.with(Effect::RecordChannel { device_id: device_id.clone(), machine_id, epoch: entry.epoch });
    }
    done.with(Effect::Publish(json!({ "type": "auth:pair-resolved", "requestId": entry.id, "approved": true, "deviceId": device_id })))
}

fn devices(db: &Connection, here: &Here, ask: &Ask) -> Done {
    let token = (!ask.loopback).then(|| topics_gate::read_session_cookie(ask.cookie.as_deref())).flatten();
    let this_hash = token.map(db::hash_token);
    let people: Vec<Value> = db::all(
        db,
        "SELECT p.id, p.display_name, (p.id IN (SELECT person_id FROM installation_owners)) AS owner
           FROM people p WHERE p.revoked_at IS NULL ORDER BY owner DESC, p.display_name",
        [],
    )
    .map(|rows| rows.iter().map(|r| json!({ "id": r[0], "name": r[1], "owner": number(&r[2]) != 0.0 })).collect())
    .unwrap_or_default();
    thrown(|| {
        let rows = db::all(
            db,
            "SELECT id, name, token_hash, created_at, last_seen_at, first_ip, revoked_at, user_agent, access
               FROM devices ORDER BY revoked_at IS NOT NULL, last_seen_at DESC, created_at DESC",
            [],
        )?;
        let mut list = Vec::new();
        for r in rows {
            let id = cell(&r[0]);
            let confined = db::resolve_principals(db, id)?.confined;
            let node = db::exists(db, "SELECT 1 FROM node_devices WHERE device_id = ?", [id]).unwrap_or(false);
            let person = db::first(db, "SELECT p.id, p.display_name FROM devices d JOIN people p ON p.id = d.person_id WHERE d.id = ?", [id])
                .ok()
                .flatten()
                .map(|p| json!({ "id": p[0], "name": p[1] }));
            list.push(json!({
                "id": r[0], "name": r[1],
                "role": if node { "node" } else if confined { "guest" } else { "owner" },
                "createdAt": r[3], "person": person, "lastSeenAt": r[4], "firstIp": r[5], "userAgent": r[7], "revokedAt": r[6],
                "access": if r[8] == "full" { "full" } else { "shared" },
                "connected": (here.connected)(id),
                "current": this_hash.as_deref().is_some_and(|h| r[2].as_str() == Some(h)),
            }));
        }
        Ok(Done::ok(json!({
            "thisComputer": { "name": "Questo computer", "current": ask.loopback },
            "people": people,
            "devices": list,
        })))
    })
}

/// Rename a device, or move it to another person.
fn patch_device(db: &Connection, ask: &Ask, id: String) -> Done {
    let body = &ask.body;
    if body.as_ref().is_some_and(|b| !(b.is_object() || b.is_array() || b.is_null())) {
        // `"personId" in body` throws on a bare string or number.
        return internal();
    }
    if let Some(access) = field(body, "access") {
        return match access.as_str() {
            Some(access @ ("full" | "shared")) => set_access(db, ask, &id, access),
            _ => Done::refuse(400, "bad_access"),
        };
    }
    if let Some(person) = field(body, "personId") {
        let person = match person {
            Value::Null => None,
            Value::String(s) => Some(s.clone()),
            _ => return Done::refuse(400, "bad_person_id"),
        };
        return guarded(|| {
            if let Some(pid) = &person {
                let Some(p) = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [pid])? else { return Ok(Done::refuse(404, "unknown_person")) };
                if !p[0].is_null() {
                    return Ok(Done::refuse(400, "person_revoked"));
                }
            }
            db.execute(
                "UPDATE devices SET person_id = ?1, role = CASE
                   WHEN EXISTS(SELECT 1 FROM installation_owners WHERE person_id = ?1) THEN 'owner' ELSE 'guest' END
                 WHERE id = ?2",
                params![person, id],
            )?;
            Ok(Done::ok(json!({ "ok": true, "personId": person }))
                .with(Effect::CloseDevice(id.clone()))
                .with(Effect::Publish(json!({ "type": "auth:device-revoked", "deviceId": id }))))
        });
    }
    let name = cut(text(body, "name").unwrap_or(""), 60);
    if name.is_empty() {
        return Done::refuse(400, "name_required");
    }
    thrown(|| {
        db.execute("UPDATE devices SET name = ? WHERE id = ?", [&name, &id])?;
        Ok(Done::ok(json!({ "ok": true, "name": name })))
    })
}

/// What a device may do: everything, or only what is shared with it.
fn set_access(db: &Connection, ask: &Ask, id: &str, access: &str) -> Done {
    thrown(|| {
        let Some(target) = db::first(db, "SELECT token_hash FROM devices WHERE id = ? AND revoked_at IS NULL", [id])? else {
            return Ok(Done::refuse(404, "unknown_device"));
        };
        // Nobody widens or narrows the device in their own hand.
        let own = (!ask.loopback).then(|| topics_gate::read_session_cookie(ask.cookie.as_deref())).flatten().map(db::hash_token);
        if own.as_deref().is_some_and(|h| target[0].as_str() == Some(h)) {
            return Ok(Done::refuse(403, "own_device"));
        }
        // A node and a screen have a scope of their own, decided when they paired.
        let has = |sql: &str| db::exists(db, sql, [id]).unwrap_or(false);
        if has("SELECT 1 FROM node_devices WHERE device_id = ?") || has("SELECT 1 FROM screen_devices WHERE device_id = ?") {
            return Ok(Done::refuse(400, "device_has_scope"));
        }
        db.execute("UPDATE devices SET access = ? WHERE id = ?", [access, id])?;
        // Browser and terminal sockets are judged once, at the upgrade: closed, they come back as what the device is now.
        Ok(Done::ok(json!({ "ok": true, "access": access }))
            .with(Effect::CloseDevice(id.to_string()))
            .with(Effect::Publish(json!({ "type": "auth:device-revoked", "deviceId": id }))))
    })
}

fn revoke_device(db: &Connection, here: &Here, id: String) -> Done {
    thrown(|| {
        db.execute("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", params![here.now_ms, id])?;
        forget_push(db, &id);
        Ok(Done::ok(json!({ "ok": true }))
            .with(Effect::CloseDevice(id.clone()))
            .with(Effect::Publish(json!({ "type": "auth:device-revoked", "deviceId": id }))))
    })
}

fn logout(db: &Connection, here: &Here, ask: &Ask) -> Done {
    let mut done = Done { no_store: false, set_cookie: Some(session_cookie("", ask.secure, 0)), ..Done::ok(json!({ "ok": true })) };
    let Some(token) = topics_gate::read_session_cookie(ask.cookie.as_deref()) else { return done };
    if let Err(error) = db.execute("UPDATE devices SET revoked_at = ? WHERE token_hash = ?", params![here.now_ms, db::hash_token(token)]) {
        eprintln!("[people] logout: {error}");
        return internal();
    }
    if let Some(device) = ask.device_id.as_deref().filter(|d| !d.is_empty()) {
        forget_push(db, device);
        done = done.with(Effect::CloseDevice(device.to_string()));
    }
    done
}

fn create_org(db: &Connection, here: &Here, ask: &Ask) -> Done {
    let name = cut(text(&ask.body, "name").unwrap_or(""), 80);
    if name.is_empty() {
        return Done::refuse(400, "name_required");
    }
    let Some(io) = db::acting_person_id(db, ask.device_id.as_deref()).filter(|p| !p.is_empty()) else {
        return Done::refuse(400, "no_person_for_org");
    };
    let Ok(id) = short_uuid() else { return internal() };
    guarded(|| {
        let now = here.now_ms;
        db.execute("INSERT INTO orgs (id, name, created_at, origin, rev, updated_at) VALUES (?,?,?,'local',1,?)", params![id, name, now, now])?;
        db.execute("INSERT INTO org_members (org_id, person_id, role, joined_at, rev, updated_at) VALUES (?,?, 'owner', ?, 1, ?)", params![id, io, now, now])?;
        Ok(Done::ok(json!({ "ok": true, "id": id, "name": name })))
    })
}

fn can_administer(db: &Connection, org: &str, person: Option<&str>) -> bool {
    matches!(db::org_role(db, org, person), Some("owner" | "admin"))
}

/// Making an owner, or changing or removing one, is an owner's alone: an `admin`
/// who could would take the organisation (Bun lets it, a defect corrected here).
fn owner_only(db: &Connection, org: &str, acting: Option<&str>, touches_owner: bool) -> Option<Done> {
    (touches_owner && db::org_role(db, org, acting) != Some("owner")).then(|| Done::refuse(403, "not_org_owner"))
}

fn live_owner_count(db: &Connection, org: &str) -> i64 {
    db::count(db, "SELECT COUNT(*) FROM org_members WHERE org_id = ? AND role = 'owner' AND revoked_at IS NULL AND local_blocked_at IS NULL", [org]).unwrap_or(0)
}

/// May `acting` rewrite this person's name and address? The person themself, or
/// an owner of the installation, and then never another owner of it (stricter
/// than Bun, which lets one owner of the installation edit another).
fn may_edit_person(db: &Connection, acting: Option<&str>, id: &str) -> Result<bool> {
    if acting == Some(id) {
        return Ok(true);
    }
    if db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [id])? {
        return Ok(false);
    }
    Ok(match acting {
        Some(me) => db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [me])?,
        None => false,
    })
}

/// The refusals every write on a live organisation starts with.
fn org_gate(db: &Connection, org: &str, person: Option<&str>) -> Option<Done> {
    match db::org_alive(db, org) {
        None => Some(Done::refuse(400, "db_unavailable")),
        Some(false) => Some(Done::refuse(404, "unknown_org")),
        Some(true) => (!can_administer(db, org, person)).then(|| Done::refuse(403, "not_org_admin")),
    }
}

fn delete_org(db: &Connection, here: &Here, ask: &Ask, id: String) -> Done {
    match db::org_alive(db, &id) {
        None => return Done::refuse(400, "db_unavailable"),
        Some(false) => return Done::refuse(404, "unknown_org"),
        Some(true) => {}
    }
    if db::installation_org_id(db).as_deref() == Some(id.as_str()) {
        return Done::refuse(400, "installation_org_undeletable");
    }
    let acting = db::acting_person_id(db, ask.device_id.as_deref());
    if !can_administer(db, &id, acting.as_deref()) {
        return Done::refuse(403, "not_org_admin");
    }
    // Deleting the group takes its owner roles away: same rule as demoting one.
    if db::org_role(db, &id, acting.as_deref()) != Some("owner") && live_owner_count(db, &id) > 0 {
        return Done::refuse(403, "not_org_owner");
    }
    // Before the revocation: after it the join finds nobody.
    let devices = devices_of_subject(db, "org", &id);
    guarded(|| {
        db.execute("UPDATE orgs SET revoked_at = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND revoked_at IS NULL", params![here.now_ms, here.now_ms, id])?;
        let done = Done::ok(json!({ "ok": true }));
        Ok(devices.into_iter().fold(done, |done, d| done.with(Effect::CloseDevice(d))))
    })
}

fn delete_person(db: &Connection, here: &Here, id: String) -> Done {
    guarded(|| {
        let person = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [&id])?;
        if !person.is_some_and(|p| p[0].is_null()) {
            return Ok(Done::refuse(404, "unknown_person"));
        }
        if db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [&id])? {
            return Ok(Done::refuse(400, "cannot_remove_self"));
        }
        if db::count(db, "SELECT COUNT(*) FROM org_members WHERE person_id = ? AND revoked_at IS NULL AND local_blocked_at IS NULL", [&id])? > 0 {
            return Ok(Done::refuse(409, "still_a_member"));
        }
        if db::count(db, "SELECT COUNT(*) FROM devices WHERE person_id = ? AND revoked_at IS NULL", [&id])? > 0 {
            return Ok(Done::refuse(409, "still_has_devices"));
        }
        db.execute("UPDATE people SET revoked_at = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND revoked_at IS NULL", params![here.now_ms, here.now_ms, id])?;
        Ok(Done::ok(json!({ "ok": true })))
    })
}

/// `body.<key> === null` clears, a string replaces, anything else leaves it.
fn optional(body: &Option<Value>, key: &str, max: usize) -> Option<Option<String>> {
    match field(body, key) {
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => Some(Some(cut(s, max))),
        _ => None,
    }
}

/// Rename a person (and their email) or an organisation (and its logo).
fn patch_person_or_org(db: &Connection, here: &Here, ask: &Ask, person: bool, id: String) -> Done {
    let body = &ask.body;
    let name = text(body, "name").map(|n| cut(n, 80));
    let email = optional(body, "email", 200);
    let logo = optional(body, "logo_url", 4096);
    if name.as_deref() == Some("") {
        return Done::refuse(400, "name_required");
    }
    if !person {
        if let Some(refusal) = org_gate(db, &id, db::acting_person_id(db, ask.device_id.as_deref()).as_deref()) {
            return refusal;
        }
    }
    let now = here.now_ms;
    guarded(|| {
        if person && !may_edit_person(db, db::acting_person_id(db, ask.device_id.as_deref()).as_deref(), &id)? {
            return Ok(Done::refuse(403, "not_server_owner"));
        }
        if let Some(name) = &name {
            let (table, column) = if person { ("people", "display_name") } else { ("orgs", "name") };
            db.execute(&format!("UPDATE {table} SET {column} = ?, rev = rev + 1, updated_at = ? WHERE id = ?"), params![name, now, id])?;
        }
        if let (true, Some(email)) = (person, &email) {
            let email = email.as_deref().filter(|e| !e.is_empty());
            db.execute("UPDATE people SET email = ?, rev = rev + 1, updated_at = ? WHERE id = ?", params![email, now, id])?;
        }
        if let (false, Some(logo)) = (person, &logo) {
            db.execute("UPDATE orgs SET logo_url = ?, rev = rev + 1, updated_at = ? WHERE id = ?", params![logo, now, id])?;
        }
        Ok(Done::ok(json!({ "ok": true })))
    })
}

/// A refusal of the licence carries the two numbers.
fn seat_refusal(answer: &Value) -> Option<Done> {
    if answer["ok"] != Value::Bool(false) {
        return None;
    }
    Some(match answer["codice"].as_str() {
        Some("no_seats_left") => Done::json(403, json!({ "error": "no_seats_left", "seats": answer["posti"], "members": answer["membri"] })),
        code => Done::json(403, json!({ "error": code })),
    })
}

fn add_member(db: &Connection, here: &Here, ask: &Ask, org: &str, acting: Option<&str>) -> Done {
    if let Some(refusal) = org_gate(db, org, acting) {
        return refusal;
    }
    let body = &ask.body;
    let asked = text(body, "personId").filter(|s| !s.is_empty());
    // Unblocking a removed owner hands the owner role back, so it takes an owner.
    if let Some(id) = asked.filter(|_| db::org_role(db, org, acting) != Some("owner")) {
        match db::exists(db, "SELECT 1 FROM org_members WHERE org_id = ? AND person_id = ? AND role = 'owner' AND local_blocked_at IS NOT NULL", [org, id]) {
            Ok(false) => {}
            Ok(true) => return Done::refuse(403, "not_org_owner"),
            Err(error) => {
                eprintln!("[people] database: {error}");
                return internal();
            }
        }
    }
    if !asked.is_some_and(|p| db::org_role(db, org, Some(p)).is_some()) {
        if let Some(refusal) = seat_refusal(&(here.seat)(db::live_member_count(db, org))) {
            return refusal;
        }
    }
    let now = here.now_ms;
    guarded(|| {
        let person = match asked {
            Some(id) => {
                let Some(p) = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [id])? else { return Ok(Done::refuse(404, "unknown_person")) };
                if !p[0].is_null() {
                    return Ok(Done::refuse(400, "person_revoked"));
                }
                id.to_string()
            }
            None => {
                let name = cut(text(body, "name").unwrap_or(""), 80);
                if name.is_empty() {
                    return Ok(Done::refuse(400, "name_required"));
                }
                let email = text(body, "email").map(|e| cut(e, 200)).filter(|e| !e.is_empty());
                let Ok(id) = short_uuid() else { return Ok(internal()) };
                db.execute(
                    "INSERT INTO people (id, display_name, email, created_at, origin, rev, updated_at) VALUES (?,?,?,?,'local',1,?)",
                    params![id, name, email, now, now],
                )?;
                id
            }
        };
        db.execute("INSERT OR IGNORE INTO org_members (org_id, person_id, role, joined_at, rev, updated_at) VALUES (?,?, 'member', ?, 1, ?)", params![org, person, now, now])?;
        // Coming back lifts the local block only: `revoked_at` belongs to the control plane.
        db.execute("UPDATE org_members SET local_blocked_at = NULL WHERE org_id = ? AND person_id = ?", [org, &person])?;
        let row = db::first(db, "SELECT revoked_at FROM org_members WHERE org_id = ? AND person_id = ?", [org, &person])?;
        Ok(match row {
            Some(r) if !r[0].is_null() => Done::ok(json!({ "ok": true, "personId": person, "revocataAltrove": true })),
            _ => Done::ok(json!({ "ok": true, "personId": person })),
        })
    })
}

fn remove_member(db: &Connection, here: &Here, ask: &Ask, org: &str, acting: Option<&str>) -> Done {
    if let Some(refusal) = org_gate(db, org, acting) {
        return refusal;
    }
    let person = crate::js::param(ask.query.as_deref(), "personId").unwrap_or_default();
    if let Some(refusal) = owner_only(db, org, acting, db::org_role(db, org, Some(&person)) == Some("owner")) {
        // An owner of the installation gets the refusal of its own, below.
        if !db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [&person]).unwrap_or(false) {
            return refusal;
        }
    }
    guarded(|| {
        if db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [&person])? {
            return Ok(Done::refuse(400, "cannot_remove_self"));
        }
        // Removing an owner takes the role away: same rules as demoting one.
        if db::org_role(db, org, Some(&person)) == Some("owner") && live_owner_count(db, org) <= 1 {
            return Ok(Done::refuse(400, "last_owner"));
        }
        db.execute("UPDATE org_members SET local_blocked_at = ? WHERE org_id = ? AND person_id = ? AND local_blocked_at IS NULL", params![here.now_ms, org, person])?;
        let done = Done::ok(json!({ "ok": true }));
        Ok(devices_of_subject(db, "person", &person).into_iter().fold(done, |done, d| done.with(Effect::CloseDevice(d))))
    })
}

fn set_role(db: &Connection, here: &Here, ask: &Ask, org: &str, acting: Option<&str>) -> Done {
    let person = text(&ask.body, "personId").unwrap_or("").to_string();
    if person.is_empty() {
        return Done::refuse(400, "person_required");
    }
    let Some(role) = text(&ask.body, "role").filter(|r| ["owner", "admin", "member"].contains(r)) else {
        return Done::refuse(400, "unknown_role");
    };
    if let Some(refusal) = org_gate(db, org, acting) {
        return refusal;
    }
    let Some(current) = db::org_role(db, org, Some(&person)) else { return Done::refuse(404, "not_a_member") };
    let done = || Done::ok(json!({ "ok": true, "personId": person, "role": role }));
    if current == role {
        return done();
    }
    if let Some(refusal) = owner_only(db, org, acting, role == "owner" || current == "owner") {
        return refusal;
    }
    if current == "owner" && live_owner_count(db, org) <= 1 {
        return Done::refuse(400, "last_owner");
    }
    guarded(|| {
        db.execute("UPDATE org_members SET role = ?, rev = rev + 1, updated_at = ? WHERE org_id = ? AND person_id = ?", params![role, here.now_ms, org, person])?;
        Ok(done())
    })
}

/// `/api/auth/*`, what is not a read of `crate::access` and not a share.
pub(super) fn route(db: &Connection, here: &Here, ask: &Ask) -> Option<Done> {
    let (method, path) = (ask.method.as_str(), ask.path.as_str());
    // One segment after the prefix.
    let one = |prefix: &str| path.strip_prefix(prefix).filter(|rest| !rest.is_empty() && !rest.contains('/'));
    let with_tail = |prefix: &str, run: &dyn Fn(String) -> Done| tail(path, prefix).map_or_else(|d| d, run);
    Some(match (method, path) {
        ("POST", "/api/auth/pair/request") => pair_request(db, here, ask),
        ("GET", "/api/auth/pair/status") => pair_status(here, ask),
        ("GET", "/api/auth/pair/pending") => pair_pending(db, here),
        ("POST", "/api/auth/pair/approve") => pair_decide(db, here, ask, false),
        ("POST", "/api/auth/pair/deny") => pair_decide(db, here, ask, true),
        ("GET", "/api/auth/devices") => devices(db, here, ask),
        ("POST", "/api/auth/logout") => logout(db, here, ask),
        ("POST", "/api/auth/orgs") => create_org(db, here, ask),
        ("PATCH", _) if path.starts_with("/api/auth/devices/") => with_tail("/api/auth/devices/", &|id| patch_device(db, ask, id)),
        ("DELETE", _) if path.starts_with("/api/auth/devices/") => with_tail("/api/auth/devices/", &|id| revoke_device(db, here, id)),
        ("DELETE", _) if one("/api/auth/orgs/").is_some() => with_tail("/api/auth/orgs/", &|id| delete_org(db, here, ask, id)),
        ("DELETE", _) if one("/api/auth/people/").is_some() => with_tail("/api/auth/people/", &|id| delete_person(db, here, id)),
        ("PATCH", _) if one("/api/auth/people/").is_some() => with_tail("/api/auth/people/", &|id| patch_person_or_org(db, here, ask, true, id)),
        ("PATCH", _) if one("/api/auth/orgs/").is_some() => with_tail("/api/auth/orgs/", &|id| patch_person_or_org(db, here, ask, false, id)),
        _ => {
            let raw = path.strip_prefix("/api/auth/orgs/")?.strip_suffix("/members").filter(|id| !id.is_empty() && !id.contains('/'))?;
            let Some(org) = crate::js::decode_uri_component(raw) else { return Some(internal()) };
            let acting = db::acting_person_id(db, ask.device_id.as_deref());
            match method {
                "POST" => add_member(db, here, ask, &org, acting.as_deref()),
                "DELETE" => remove_member(db, here, ask, &org, acting.as_deref()),
                "PATCH" => set_role(db, here, ask, &org, acting.as_deref()),
                _ => return None,
            }
        }
    })
}

/// `people.ts`: what `crate::people` leaves over.
pub(super) fn people(db: &Connection, here: &Here, ask: &Ask) -> Option<Done> {
    let (method, path) = (ask.method.as_str(), ask.path.as_str());
    let not_allowed = || Done::error(405, "method not allowed");
    if path == "/api/friendships" {
        return (method != "GET").then(not_allowed);
    }
    let rest = path.strip_prefix("/api/people/")?;
    let mut parts = rest.split('/');
    let id = crate::js::decode_uri_component(parts.next()?)?;
    let tail: Vec<&str> = parts.collect();
    Some(match (method, tail.as_slice()) {
        // Reached only for the person themself: `crate::people` refused everybody else.
        ("PATCH", ["privacy"]) => patch_privacy(db, here, ask, &id),
        ("PATCH", []) => patch_login(db, here, ask, &id),
        (_, [] | ["privacy"] | ["follow"] | ["friend"] | ["followers"] | ["following"] | ["friend", "accept" | "decline"]) => not_allowed(),
        _ => return None,
    })
}

/// `!body` of JavaScript.
fn falsy(body: &Option<Value>) -> bool {
    match body {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::String(s)) => s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(_) => false,
    }
}

fn patch_privacy(db: &Connection, here: &Here, ask: &Ask, id: &str) -> Done {
    if falsy(&ask.body) {
        return Done::error(400, "body required");
    }
    let mut set = Vec::new();
    let mut values: Vec<Sql> = Vec::new();
    // Only a real boolean of a known switch: the string "false" is dropped.
    for (key, column) in [("showProfile", "show_profile"), ("showStats", "show_stats"), ("showEmail", "show_email"), ("showFollowers", "show_followers"), ("showPresence", "show_presence")] {
        if let Some(Value::Bool(on)) = field(&ask.body, key) {
            set.push(format!("{column} = ?"));
            values.push(Sql::Integer(i64::from(*on)));
        }
    }
    if !set.is_empty() {
        values.push(Sql::Integer(here.now_ms));
        values.push(Sql::Text(id.to_string()));
        let sql = format!("UPDATE people SET {}, rev = rev + 1, updated_at = ? WHERE id = ?", set.join(", "));
        let _ = db.execute(&sql, topics_server_core::rusqlite::params_from_iter(values));
    }
    Done::ok(json!({ "privacy": db::privacy(db, id).to_json() }))
}

fn patch_login(db: &Connection, here: &Here, ask: &Ask, id: &str) -> Done {
    if falsy(&ask.body) {
        return Done::error(400, "body required");
    }
    let Some(login) = field(&ask.body, "githubLogin") else { return Done::error(400, "githubLogin required") };
    // The person themself, or an administrator of this installation's organisation.
    let io = db::acting_person_id(db, ask.device_id.as_deref());
    let allowed = io.as_deref() == Some(id) || db::installation_org_id(db).is_some_and(|org| can_administer(db, &org, io.as_deref()));
    if !allowed {
        return Done::error(403, "not allowed to set this person's GitHub login");
    }
    let login = match login {
        Value::Null => None,
        Value::String(s) if super::github::login_is_valid(s) => Some(s.clone()),
        _ => return Done::error(400, "invalid GitHub login"),
    };
    if db.execute("UPDATE people SET github_login = ?, rev = rev + 1, updated_at = ? WHERE id = ?", params![login, here.now_ms, id]).is_err() {
        return Done::error(409, "that GitHub login already belongs to another person");
    }
    // The caller fills `github` when there is a login to ask about.
    Done::ok(json!({ "id": id, "githubLogin": login, "github": null }))
}
