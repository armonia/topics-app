//! Who sees which project (`server/lib/project-visibility.ts`, with the part of
//! `resolvePrincipals` it reads).

use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use serde_json::Value;

pub struct Viewer {
    machine: bool,
    person: Option<String>,
    orgs: Vec<String>,
    owner: bool,
}

/// No device is the machine itself, which sees everything.
pub fn viewer(db: &Connection, device: Option<&str>) -> rusqlite::Result<Viewer> {
    let nobody = |machine| Viewer { machine, person: None, orgs: Vec::new(), owner: false };
    let Some(device) = device.filter(|d| !d.is_empty()) else { return Ok(nobody(true)) };
    let row = db
        .query_row(
            "SELECT d.person_id, p.revoked_at IS NOT NULL, d.revoked_at IS NOT NULL, io.person_id IS NOT NULL \
             FROM devices d LEFT JOIN people p ON p.id = d.person_id \
             LEFT JOIN installation_owners io ON io.person_id = d.person_id AND d.access = 'full' WHERE d.id = ?",
            [device],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?, r.get::<_, bool>(3)?)),
        )
        .optional();
    // An older schema, an unknown or revoked device: no person and no powers.
    let Ok(Some((Some(person), false, false, owner))) = row else { return Ok(nobody(false)) };
    if person.is_empty() {
        return Ok(nobody(false));
    }
    let mut statement = db.prepare(
        "SELECT om.org_id FROM org_members om JOIN orgs o ON o.id = om.org_id \
         WHERE om.person_id = ? AND om.revoked_at IS NULL AND om.local_blocked_at IS NULL AND o.revoked_at IS NULL",
    )?;
    let orgs = statement.query_map([&person], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(Viewer { machine: false, person: Some(person), orgs, owner })
}

impl Viewer {
    /// `vedeProgetto` on a row shaped by `rows::project`.
    pub fn sees(&self, project: &Value) -> bool {
        if self.machine {
            return true;
        }
        let owner = project.get("ownerPersonId").and_then(Value::as_str);
        let mine = owner.is_some() && owner == self.person.as_deref();
        if project.get("incognito") == Some(&Value::Bool(true)) {
            return mine || (owner.is_none() && self.owner);
        }
        let shared = project.get("orgId").and_then(Value::as_str).is_some_and(|org| self.orgs.iter().any(|o| o == org));
        shared || mine || self.owner
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE devices (id TEXT, person_id TEXT, revoked_at TEXT);
             CREATE TABLE people (id TEXT, revoked_at TEXT);
             CREATE TABLE installation_owners (person_id TEXT);
             CREATE TABLE orgs (id TEXT, revoked_at TEXT);
             CREATE TABLE org_members (org_id TEXT, person_id TEXT, revoked_at TEXT, local_blocked_at TEXT);
             INSERT INTO people VALUES ('boss', NULL), ('mate', NULL), ('gone', 'x');
             INSERT INTO devices VALUES ('d-boss','boss',NULL), ('d-mate','mate',NULL), ('d-gone','gone',NULL), ('d-off','mate','x');
             ALTER TABLE devices ADD COLUMN access TEXT NOT NULL DEFAULT 'full';
             INSERT INTO installation_owners VALUES ('boss');
             INSERT INTO orgs VALUES ('org', NULL);
             INSERT INTO org_members VALUES ('org','mate',NULL,NULL), ('org','gone',NULL,NULL);",
        )
        .unwrap();
        db
    }

    #[test]
    fn the_rules_of_project_visibility() {
        let db = db();
        let sees = |device: Option<&str>, project: &Value| viewer(&db, device).unwrap().sees(project);
        let shared = json!({ "orgId": "org", "ownerPersonId": "boss", "incognito": false });
        let secret = json!({ "orgId": "org", "ownerPersonId": "boss", "incognito": true });
        let orphan = json!({ "orgId": null, "ownerPersonId": null, "incognito": true });
        assert!(sees(None, &secret));
        assert!(sees(Some("d-mate"), &shared));
        assert!(!sees(Some("d-mate"), &secret));
        assert!(!sees(Some("d-mate"), &orphan));
        assert!(sees(Some("d-boss"), &secret));
        assert!(sees(Some("d-boss"), &orphan));
        for device in ["d-gone", "d-off", "d-unknown"] {
            assert!(!sees(Some(device), &shared), "{device}");
        }
    }
}
