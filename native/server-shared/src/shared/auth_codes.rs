//! `shared/auth-codes.ts`: why an identity, group or sharing gesture was
//! refused. A closed list: these strings are what travels on the wire.

pub const CODICI_AUTH: [&str; 37] = [
    "db_unavailable",
    "host_not_allowed",
    "unknown_device",
    "device_not_guest",
    "unknown_person",
    "person_revoked",
    "person_is_owner",
    "person_removed",
    "unknown_org",
    "org_revoked",
    "not_org_admin",
    "not_org_owner",
    "not_server_owner",
    "installation_org_undeletable",
    "cannot_remove_self",
    "not_a_member",
    "last_owner",
    "no_person_for_org",
    "still_a_member",
    "still_has_devices",
    "plan_required",
    "no_seats_left",
    "public_sharing_off",
    "pairing_expired",
    "pairing_already_approved",
    "too_many_requests",
    "machine_pairing_requires_local_session",
    "name_required",
    "person_required",
    "unknown_role",
    "unknown_resource_type",
    "unknown_subject_kind",
    "resource_id_required",
    "unknown_resource",
    "subject_required",
    "bad_person_id",
    "unknown_level",
];

/// `CodiceAuth` is one of the strings above.
pub type CodiceAuth = &'static str;

/// `isCodiceAuth`.
pub fn is_codice_auth(value: &str) -> bool {
    CODICI_AUTH.contains(&value)
}
