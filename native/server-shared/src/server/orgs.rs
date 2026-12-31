//! `scripts/lib/orgs.ts`: the one door for the questions about an organization.
//! It reads only; a schema without the tables answers "nobody".

use topics_server_core::rusqlite::{Connection, OptionalExtension, Params, Result};

/// The roles inside an organization, as the CHECK of migration 084.
pub const ORG_ROLES: [&str; 3] = ["owner", "admin", "member"];
/// `OrgRole` is one of [`ORG_ROLES`].
pub type OrgRole = &'static str;

/// `isOrgRole`.
pub fn is_org_role(value: &str) -> bool {
    ORG_ROLES.contains(&value)
}

fn text(db: &Connection, sql: &str, params: impl Params) -> Result<Option<String>> {
    Ok(db.query_row(sql, params, |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
}

fn count(db: &Connection, sql: &str, params: impl Params) -> i64 {
    db.query_row(sql, params, |r| r.get(0)).unwrap_or(0)
}

/// `installationOrgId`.
pub fn installation_org_id(db: &Connection) -> Option<String> {
    let pointed = text(
        db,
        "SELECT i.org_id FROM installation i JOIN orgs o ON o.id = i.org_id
          WHERE i.singleton = 1 AND o.revoked_at IS NULL",
        [],
    )
    .ok()?;
    if pointed.is_some() {
        return pointed;
    }
    text(
        db,
        "SELECT o.id
           FROM installation_owners io
           JOIN org_members m ON m.person_id = io.person_id
           JOIN orgs o       ON o.id = m.org_id
          WHERE m.revoked_at IS NULL AND m.local_blocked_at IS NULL AND o.revoked_at IS NULL
          ORDER BY io.is_default DESC, o.created_at
          LIMIT 1",
        [],
    )
    .ok()?
}

/// `orgAlive`: `None` when the schema has no organizations at all.
pub fn org_alive(db: &Connection, org_id: &str) -> Option<bool> {
    db.query_row("SELECT 1 FROM orgs WHERE id = ? AND revoked_at IS NULL", [org_id], |_| Ok(()))
        .optional()
        .ok()
        .map(|row| row.is_some())
}

/// `liveMemberCount`: without either revocation.
pub fn live_member_count(db: &Connection, org_id: &str) -> i64 {
    count(db, "SELECT COUNT(*) FROM org_members WHERE org_id = ? AND revoked_at IS NULL AND local_blocked_at IS NULL", [org_id])
}

/// `orgRole`: `None` for whoever is not a live member.
pub fn org_role(db: &Connection, org_id: &str, person_id: Option<&str>) -> Option<OrgRole> {
    let person = person_id.filter(|p| !p.is_empty())?;
    let role = text(
        db,
        "SELECT role FROM org_members
          WHERE org_id = ? AND person_id = ? AND revoked_at IS NULL AND local_blocked_at IS NULL",
        [org_id, person],
    )
    .ok()??;
    ORG_ROLES.into_iter().find(|r| *r == role)
}

/// `canAdministerOrg`.
pub fn can_administer_org(db: &Connection, org_id: &str, person_id: Option<&str>) -> bool {
    matches!(org_role(db, org_id, person_id), Some("owner" | "admin"))
}

/// `liveOwnerCount`.
pub fn live_owner_count(db: &Connection, org_id: &str) -> i64 {
    count(db, "SELECT COUNT(*) FROM org_members WHERE org_id = ? AND role = 'owner' AND revoked_at IS NULL AND local_blocked_at IS NULL", [org_id])
}

/// `actingPersonId`: the person of the device, else the default owner.
pub fn acting_person_id(db: &Connection, device_id: Option<&str>) -> Option<String> {
    if let Some(device) = device_id.filter(|d| !d.is_empty()) {
        let person = text(db, "SELECT person_id FROM devices WHERE id = ? AND revoked_at IS NULL", [device]).ok()?;
        if let Some(person) = person.filter(|p| !p.is_empty()) {
            return Some(person);
        }
    }
    text(db, "SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", []).ok()?
}
