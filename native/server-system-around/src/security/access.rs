//! `lib/socket-principals.ts` and `lib/project-visibility.ts`.

use serde_json::{json, Value};

use super::ports::{Grants, Principals};

/// What an open socket knows about who is on it.
#[derive(Debug, Clone, Default)]
pub struct SocketData {
    pub device_id: Option<String>,
    pub principal: Option<Principals>,
}

impl SocketData {
    fn is_guest(&self) -> bool {
        self.device_id.as_deref().is_some_and(|d| !d.is_empty()) && self.principal.as_ref().is_none_or(|p| p.confined)
    }
}

/// Refreshes the identity held by an open socket after a principals change.
pub fn refresh_socket_principal(grants: &dyn Grants, data: &mut SocketData) {
    let Some(device) = data.device_id.as_deref().filter(|d| !d.is_empty()) else { return };
    let rev = grants.principals_rev();
    if data.principal.as_ref().is_some_and(|p| p.rev == rev) {
        return;
    }
    data.principal = Some(grants.resolve_principals(device));
}

pub fn socket_may_receive_frame(grants: &dyn Grants, data: &mut SocketData, message: &Value) -> bool {
    refresh_socket_principal(grants, data);
    if !data.is_guest() {
        return true;
    }
    let Some(kind) = message["type"].as_str() else { return false };
    if !grants.is_guest_safe_frame(kind) {
        return false;
    }
    let named = |key: &str| message[key].as_str().filter(|id| !id.is_empty());
    let resource = named("taskId").map(|id| ("task", id)).or_else(|| named("topicId").map(|id| ("topic", id)));
    match (resource, &data.principal) {
        (Some((resource, id)), Some(p)) => grants.has_grant(&p.list, resource, id),
        _ => false,
    }
}

pub fn socket_may_read_topic(grants: &dyn Grants, data: &mut SocketData, topic_id: &str) -> bool {
    refresh_socket_principal(grants, data);
    !data.is_guest() || data.principal.as_ref().is_some_and(|p| grants.has_grant(&p.list, "topic", topic_id))
}

/// The three columns that decide who sees a project.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectVisibility {
    pub org_id: Option<String>,
    pub owner_person_id: Option<String>,
    pub incognito: bool,
}

/// Who is looking. `machine` is loopback, which has no person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Observer {
    pub machine: bool,
    pub person_id: Option<String>,
    pub org_ids: Vec<String>,
    pub installation_owner: bool,
}

pub fn observer_from_device(grants: &dyn Grants, device_id: Option<&str>) -> Observer {
    let Some(device) = device_id.filter(|d| !d.is_empty()) else {
        return Observer { machine: true, person_id: None, org_ids: vec![], installation_owner: false };
    };
    let p = grants.resolve_principals(device);
    Observer {
        machine: false,
        org_ids: p.list.iter().filter(|s| s.kind == "org").map(|s| s.id.clone()).collect(),
        installation_owner: !p.confined,
        person_id: p.person_id,
    }
}

pub fn sees_project(who: &Observer, project: &ProjectVisibility) -> bool {
    if who.machine {
        return true;
    }
    let mine = project.owner_person_id.is_some() && project.owner_person_id == who.person_id;
    if project.incognito {
        return mine || (project.owner_person_id.is_none() && who.installation_owner);
    }
    if project.org_id.as_ref().is_some_and(|org| who.org_ids.contains(org)) {
        return true;
    }
    mine || who.installation_owner
}

/// `visibilitaDi`: `incognito` counts only as the boolean `true`.
pub fn visibility_of(project: &Value) -> ProjectVisibility {
    ProjectVisibility {
        org_id: project["orgId"].as_str().map(str::to_string),
        owner_person_id: project["ownerPersonId"].as_str().map(str::to_string),
        incognito: project["incognito"] == Value::Bool(true),
    }
}

/// The frame one socket gets: the whole row, or the retraction with the id only.
pub fn project_envelope_for(who: &Observer, kind: &str, project: &Value) -> Value {
    if sees_project(who, &visibility_of(project)) {
        return json!({ "type": kind, "project": project, "payload_version": 1 });
    }
    json!({ "type": "project:deleted", "project": { "id": project["id"] }, "payload_version": 1 })
}
