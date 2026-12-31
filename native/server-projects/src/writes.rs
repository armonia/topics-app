//! The writing routes of `server/routes/projects.ts`, and the reads `handle`
//! leaves (the icon, the quota pause). No route here touches a project's folder:
//! they write rows, and the sidebar's pins.

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_chat::checks::session_defaults as defaults;
use topics_server_chat::checks::shared_session_defaults::SessionDefaults;
use topics_server_chat::ports::DefaultsHost;
use topics_server_chat_api::api::{note_of_project_pin, remove_project_pin_from_ui_state_value};
use topics_server_files::paths;
use topics_server_shared::services::permission_policy::{self, PolicyWorld, MAX_PERMISSION_RULES_CHARS};
use topics_server_shared::services::project_store;
use topics_server_system_around::api::strip_ctrl;
use unicode_normalization::UnicodeNormalization;

use crate::{icon, js, pause, projects, quota, rows, visibility, Env, Outcome, PersonGate, Reply, Request};

const NAME_MAX: usize = 200;
const ICON_MAX: usize = 16;
const NOT_FOUND: &str = "Project not found";
const PROVIDERS_NOT_WIRED: &str = "not wired: providers::listProviders";

pub(crate) fn handle(env: &Env, db: &Connection, request: &Request, gate: PersonGate) -> Option<Outcome> {
    if let Some((outcome, _)) = pause::handle(env, db, request, &pause::Meter::NotWired) {
        return Some(outcome);
    }
    let parts: Vec<&str> = request.path.split('/').collect();
    let answer = match (request.method, parts.as_slice()) {
        ("GET", ["", "api", "projects", "icon"]) => Ok(icon::get(env, db, request)),
        ("POST", ["", "api", "projects", "icon-versions"]) => Ok(icon::versions(env, db, request)),
        ("POST", ["", "api", "projects"]) => create(env, db, request, gate),
        ("PUT", ["", "api", "projects", id, "session-defaults"]) => with_id(id, |id| put_session_defaults(db, request, id, None)),
        ("PATCH", ["", "api", "projects", id]) if !id.is_empty() => with_id(id, |id| patch(db, request, id, gate)),
        ("DELETE", ["", "api", "projects", id]) if !id.is_empty() => with_id(id, |id| delete(db, request, id, gate)),
        ("POST", ["", "api", "projects", id, "archive"]) => with_id(id, |id| set_archived(db, request, id, true, gate)),
        ("POST", ["", "api", "projects", id, "restore"]) => with_id(id, |id| set_archived(db, request, id, false, gate)),
        // A read `handle` claims and could not answer: the database failed.
        ("GET", ["", "api", "projects", ..]) if crate::claims(request.method, request.path) => Err(rusqlite::Error::InvalidQuery),
        _ => return None,
    };
    Some(answered(request, answer))
}

/// A database error is Bun's 500.
pub(crate) fn answered(request: &Request, answer: rusqlite::Result<Outcome>) -> Outcome {
    answer.unwrap_or_else(|error| {
        eprintln!("[projects] {} {}: {error}", request.method, request.path);
        Reply::error(500, "Internal Server Error").into()
    })
}

/// `matchRoute` decodes the parameter and throws on a broken one.
fn with_id(segment: &str, run: impl FnOnce(&str) -> rusqlite::Result<Outcome>) -> rusqlite::Result<Outcome> {
    run(&crate::decode(segment).ok_or(rusqlite::Error::InvalidQuery)?)
}

/// `PUT /api/projects/:id/session-defaults` with the names `listProviders` gave.
/// `None` when the request is another one.
pub fn session_defaults_put(env_request: &Request, db: &Connection, providers: &[String]) -> Option<Outcome> {
    let parts: Vec<&str> = env_request.path.split('/').collect();
    let ("PUT", ["", "api", "projects", id, "session-defaults"]) = (env_request.method, parts.as_slice()) else { return None };
    Some(answered(env_request, with_id(id, |id| put_session_defaults(db, env_request, id, Some(providers)))))
}

fn refuse(status: u16, message: &str) -> rusqlite::Result<Outcome> {
    Ok(Reply::error(status, message).into())
}

/// The request body as `readJSON` gives it: `null` when it does not parse.
fn body(request: &Request) -> Value {
    let bytes = request.body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(request.body);
    serde_json::from_str(&String::from_utf8_lossy(bytes)).unwrap_or(Value::Null)
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn is_color(value: &str) -> bool {
    value.len() == 7 && value.starts_with('#') && value[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn by(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<Value>> {
    Ok(rows::projects(db, &format!("SELECT * FROM projects WHERE {column} = ?"), &[&value])?.into_iter().next())
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

/// `worldRefusal`: 403 when a change to the set of live projects would loosen
/// any chat and no verified person asked.
fn world_refusal(db: &Connection, gate: PersonGate, world: &PolicyWorld, what: &str) -> Option<Outcome> {
    if !permission_policy::world_widens(db, world) {
        return None;
    }
    gate(what).map(|body| Reply::json(403, body).into())
}

/// `channelsPatch` (`lib/project-channels-patch.ts`): a list to store, nothing,
/// or why it is refused.
fn channels_patch(body: &Value) -> Result<Option<Vec<String>>, (u16, &'static str)> {
    // The single channel is gone: a window from before the list would save into nothing and look done.
    if body.get("channelChat").is_some() {
        return Err((409, "A project holds a list of channels now. Reload Topics to change them."));
    }
    let Some(chats) = body.get("channelChats") else { return Ok(None) };
    let valid = |chat: &Value| {
        let id = chat.as_str()?;
        ((1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:@-".contains(&b))).then(|| id.to_owned())
    };
    chats.as_array().and_then(|list| list.iter().map(valid).collect()).map(Some).ok_or((400, "channelChats must be a list of chat ids"))
}

// ── Frames ──────────────────────────────────────────────────────────────────

/// The answer of a write that changed a row, with the row's frame: the host
/// sends it window by window (`Outcome::project`).
fn told(reply: Reply, frames: Vec<Value>, kind: &'static str, project: &Value) -> Outcome {
    Outcome { frames, project: Some((kind, project.clone())), ..reply.into() }
}

/// `unpinArchivedProject`: the pin goes, and «Restore project» reads where it was.
/// The gesture archives the row before it asks for the chats, so the pin is read
/// before it goes; the note takes its `server_seq` after the records clients see.
fn unpin_archived(db: &Connection, project_path: &str) -> rusqlite::Result<Vec<Value>> {
    let has_table = db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'ui_state'", [], |_| Ok(())).optional()?;
    if has_table.is_none() {
        return Ok(Vec::new());
    }
    let mut statement = db.prepare("SELECT key, value FROM ui_state")?;
    let rows = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
        .filter_map(|row| row.map(|(key, raw)| raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).map(|value| (key, value))).transpose())
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let noted = note_of_project_pin(&rows, project_path);
    let frames = unpin(db, project_path)?;
    if let Some((key, note)) = noted {
        db.execute(
            "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at)
             VALUES (?, ?, 2, (SELECT COALESCE(MAX(server_seq), 0) + 1 FROM ui_state), datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, payload_version = 2, server_seq = excluded.server_seq, updated_at = datetime('now')",
            params![key, topics_server_core::js::stringify(&note)],
        )?;
    }
    Ok(frames)
}

/// `unpinProjectFromUiState`: every record loses the pin, with a new `server_seq`.
fn unpin(db: &Connection, project_path: &str) -> rusqlite::Result<Vec<Value>> {
    let has_table = db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'ui_state'", [], |_| Ok(())).optional()?;
    if has_table.is_none() {
        return Ok(Vec::new());
    }
    db.execute_batch("SAVEPOINT unpin")?;
    let rewrite = || -> rusqlite::Result<Vec<Value>> {
        let mut statement = db.prepare("SELECT key, value FROM ui_state")?;
        let records = statement
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut sequence: i64 = db.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
        let mut frames = Vec::new();
        for (key, raw) in records {
            let Some(mut value) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else { continue };
            if !remove_project_pin_from_ui_state_value(&mut value, project_path) {
                continue;
            }
            sequence += 1;
            db.execute(
                "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
                params![topics_server_core::js::stringify(&value), sequence, key],
            )?;
            frames.push(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": sequence }));
        }
        Ok(frames)
    };
    let frames = rewrite();
    db.execute_batch(if frames.is_ok() { "RELEASE unpin" } else { "ROLLBACK TO unpin; RELEASE unpin" })?;
    frames
}

// ── Create ──────────────────────────────────────────────────────────────────

/// `slugify` of the store.
fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in name.to_lowercase().nfkd() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('-');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out.truncate(64);
    if out.is_empty() { "project".to_owned() } else { out }
}

fn is_slug(slug: &str) -> bool {
    slug.len() <= 64
        && slug.starts_with(|c: char| c.is_ascii_lowercase())
        && slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The shared git dir and the top of the checkout a folder is in, read off the
/// `.git` entries (`readGitCheckoutFacts`).
fn checkout(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let top = dir.ancestors().find(|top| top.join(".git").exists())?;
    let dot_git = top.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        let file = std::fs::read_to_string(&dot_git).ok()?;
        let named = file.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        paths::resolve(top.join(named))
    };
    let common = std::fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .map_or_else(|| git_dir.clone(), |named| paths::resolve(git_dir.join(named.trim())));
    Some((paths::real(&common).ok()?, paths::real(top).ok()?))
}

/// `canonicalProjectFor` for a folder that exists: the project whose main
/// checkout the folder (a worktree of it, or an alias of it) is.
fn owner_of(db: &Connection, path: &str) -> rusqlite::Result<Option<Value>> {
    let Ok(real) = paths::real(Path::new(path)) else { return Ok(None) };
    let Some((common, top)) = checkout(&real) else { return Ok(None) };
    if top != real {
        return Ok(None);
    }
    let main = match common.file_name() {
        Some(name) if name == ".git" => common.parent().map(Path::to_path_buf).unwrap_or_else(|| common.clone()),
        _ => common,
    };
    let found = rows::projects(db, "SELECT * FROM projects WHERE archived = 0 ORDER BY updated_at DESC", &[])?;
    Ok(found.into_iter().find(|p| paths::real_or_same(Path::new(text(p, "path"))) == main))
}

/// `clientProjectPathRefused`: a paired device may only name a folder that is
/// too broad to join the allowlist, or one inside it already.
fn device_path_refused(env: &Env, db: &Connection, request: &Request, path: &str) -> bool {
    if request.device_id.is_none_or(str::is_empty) {
        return false;
    }
    let real = paths::real_or_same(&paths::resolve(path));
    let home = paths::real_or_same(&env.home);
    let broad = real.parent().is_none() || real == home || paths::is_inside(&home, &real);
    !broad && !icon::known_dirs(env, db).iter().any(|base| paths::is_inside(&real, base))
}

/// `installationOrgId`.
pub(crate) fn installation_org(db: &Connection) -> Option<String> {
    let first = |sql: &str| db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).optional();
    let pointed = first("SELECT i.org_id FROM installation i JOIN orgs o ON o.id = i.org_id WHERE i.singleton = 1 AND o.revoked_at IS NULL");
    match pointed {
        Ok(Some(id)) => id,
        Ok(None) => first(
            "SELECT o.id FROM installation_owners io JOIN org_members m ON m.person_id = io.person_id JOIN orgs o ON o.id = m.org_id \
             WHERE m.revoked_at IS NULL AND m.local_blocked_at IS NULL AND o.revoked_at IS NULL ORDER BY io.is_default DESC, o.created_at LIMIT 1",
        )
        .ok()
        .flatten()
        .flatten(),
        Err(_) => None,
    }
}

/// `actingPersonId`.
pub(crate) fn acting_person(db: &Connection, device: Option<&str>) -> Option<String> {
    let first = |sql: &str, values: &[&dyn rusqlite::ToSql]| {
        db.query_row(sql, values, |r| r.get::<_, Option<String>>(0)).optional().map(Option::flatten)
    };
    if let Some(device) = device.filter(|d| !d.is_empty()) {
        let own = first("SELECT person_id FROM devices WHERE id = ? AND revoked_at IS NULL", &[&device]).ok()?;
        if let Some(person) = own.filter(|p| !p.is_empty()) {
            return Some(person);
        }
    }
    first("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", &[]).ok()?
}

fn create(env: &Env, db: &Connection, request: &Request, gate: PersonGate) -> rusqlite::Result<Outcome> {
    let body = body(request);
    if !js::truthy(&body) {
        return refuse(400, "body required");
    }
    let field = |key: &str| body.get(key).unwrap_or(&Value::Null);
    let given = |key: &str| strip_ctrl(field(key)).filter(|s| !s.is_empty());
    let Some(name) = given("name") else { return refuse(400, "name required") };
    if units(&name) > NAME_MAX {
        return refuse(400, &format!("name too long (max {NAME_MAX})"));
    }
    let Some(path) = given("path") else { return refuse(400, "path required") };
    if !Path::new(&path).is_absolute() {
        return refuse(400, "path must be absolute");
    }
    if !Path::new(&path).exists() {
        return refuse(400, &format!("path does not exist: {path}"));
    }
    if !Path::new(&path).is_dir() {
        return refuse(400, &format!("path is not a directory: {path}"));
    }
    if device_path_refused(env, db, request, &path) {
        return refuse(400, "path must be inside a known project");
    }
    // A worktree or an alias of a registered repository answers with its project.
    if let Some(owner) = owner_of(db, &path)? {
        if text(&owner, "path") != path && visibility::viewer(db, request.device_id)?.sees(&owner) {
            return Ok(Reply::ok(owner).into());
        }
    }
    let slug = given("slug").unwrap_or_else(|| slugify(&name));
    if !is_slug(&slug) {
        return refuse(400, "invalid slug (must match /^[a-z][a-z0-9-]{0,63}$/)");
    }
    let color = strip_ctrl(field("color"));
    if color.as_deref().is_some_and(|c| !is_color(c)) {
        return refuse(400, "color must be #RRGGBB");
    }
    let icon = strip_ctrl(field("icon"));
    if icon.as_deref().is_some_and(|i| units(i) > ICON_MAX) {
        return refuse(400, &format!("icon too long (max {ICON_MAX})"));
    }
    let world = PolicyWorld { add_projects: vec![(path.clone(), None)], ..Default::default() };
    if let Some(looser) = world_refusal(db, gate, &world, "registering a project that loosens its chats' permissions") {
        return Ok(looser);
    }
    let id: String = db.query_row(
        "SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || \
         substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
        [],
        |r| r.get(0),
    )?;
    let now = js::now_iso();
    let inserted = db.execute(
        "INSERT INTO projects (id, name, slug, path, color, icon, archived, created_at, updated_at, org_id, owner_person_id, listed) \
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1)",
        params![id, name, slug, path, color, icon, now, now, installation_org(db), acting_person(db, request.device_id)],
    );
    if let Err(error) = inserted {
        let message = error.to_string();
        if message.contains("UNIQUE") && message.contains("projects.slug") {
            return refuse(409, &format!("slug already in use: {slug}"));
        }
        return Err(error);
    }
    let Some(project) = by(db, "id", &id)? else { return Err(rusqlite::Error::QueryReturnedNoRows) };
    Ok(told(Reply::json(201, project.clone()), Vec::new(), "project:new", &project))
}

// ── The single project ──────────────────────────────────────────────────────

/// The row, and whether the caller may not see it. A project you do not see
/// does not exist, for any verb.
fn visible(db: &Connection, request: &Request, id: &str) -> rusqlite::Result<(Option<Value>, bool)> {
    let project = by(db, "id", id)?;
    let hidden = match &project {
        Some(project) => !visibility::viewer(db, request.device_id)?.sees(project),
        None => false,
    };
    Ok((project, hidden))
}

/// What a PATCH writes: a column and its value.
type Changes = Vec<(&'static str, Box<dyn rusqlite::ToSql>)>;

/// `refuseParent` (`shared/project-family.ts`).
fn refuse_parent(db: &Connection, child: &str, parent: &str) -> rusqlite::Result<Option<&'static str>> {
    let mut statement = db.prepare("SELECT id, path, parent_id FROM projects")?;
    let family = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?.filter(|p| !p.is_empty()))))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let board = |path: &str| quota::project_id(path.trim_end_matches(['/', '\\']));
    let Some(child_row) = family.iter().find(|r| r.0 == child) else { return Ok(Some("unknown_project")) };
    if parent == child {
        return Ok(Some("self"));
    }
    let Some(parent_row) = family.iter().find(|r| r.0 == parent) else { return Ok(Some("unknown_parent")) };
    Ok(if parent_row.2.is_some() {
        Some("parent_is_child")
    } else if family.iter().any(|r| r.2.as_deref() == Some(child)) {
        Some("has_children")
    } else if board(&parent_row.1) == board(&child_row.1) {
        Some("same_path")
    } else {
        None
    })
}

/// `setFamily`: `parent` is `None` when it was not named.
fn set_family(db: &Connection, id: &str, parent: Option<Option<&str>>, mode: Option<&str>) -> rusqlite::Result<Option<&'static str>> {
    let (old_parent, old_mode) = db.query_row("SELECT parent_id, merge_mode FROM projects WHERE id = ?", [id], |r| {
        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
    })?;
    let next_parent = match parent {
        Some(named) => {
            if let Some(named) = named {
                if let Some(reason) = refuse_parent(db, id, named)? {
                    return Ok(Some(reason));
                }
            }
            named.map(str::to_owned)
        }
        None => old_parent.clone(),
    };
    // Leaving a family sticks ('separa'); joining one without a mode merges.
    let next_mode = match (mode, parent) {
        (Some(mode), _) => mode,
        (None, Some(None)) => "separa",
        (None, Some(Some(_))) if old_parent.as_deref().is_none_or(str::is_empty) => "accorpa",
        _ if old_mode.as_deref() == Some("separa") => "separa",
        _ => "accorpa",
    };
    db.execute(
        "UPDATE projects SET parent_id = ?, merge_mode = ?, updated_at = ? WHERE id = ?",
        params![next_parent, next_mode, js::now_iso(), id],
    )?;
    hand_folder_place_to_parent(db, id);
    Ok(None)
}

/// PROJECT-FILING-01: a filed project merged into an unfiled parent hands it its
/// place in the sidebar's folders. Left alone, the child is drawn in the folder,
/// pulled out of the parent's row, and the parent stays outside. A failure is
/// logged: joining a family must not depend on it.
fn hand_folder_place_to_parent(db: &Connection, child: &str) {
    let moved = db.execute(
        "UPDATE sidebar_folder_items SET item_key = 'project:' || (SELECT p.path FROM projects c JOIN projects p ON p.id = c.parent_id WHERE c.id = ?1)
         WHERE item_key = (SELECT 'project:' || c.path FROM projects c JOIN projects p ON p.id = c.parent_id WHERE c.id = ?1 AND c.merge_mode = 'accorpa')
           AND NOT EXISTS (SELECT 1 FROM sidebar_folder_items i JOIN projects p ON i.item_key = 'project:' || p.path
                           JOIN projects c ON c.parent_id = p.id WHERE c.id = ?1)",
        [child],
    );
    if let Err(error) = moved {
        eprintln!("[projects] the parent did not take the folder place of its child: {error}");
    }
}

fn patch(db: &Connection, request: &Request, id: &str, gate: PersonGate) -> rusqlite::Result<Outcome> {
    let (current, hidden) = visible(db, request, id)?;
    if hidden {
        return refuse(404, NOT_FOUND);
    }
    let body = body(request);
    if !js::truthy(&body) {
        return refuse(400, "body required");
    }
    let mut changes: Changes = Vec::new();
    let channels = match channels_patch(&body) {
        Ok(channels) => channels,
        Err((status, message)) => return refuse(status, message),
    };
    if let Some(mode) = body.get("publishMode") {
        let Some(mode) = mode.as_str().filter(|m| ["github", "publish-script", "none"].contains(m)) else {
            return refuse(400, "publishMode must be github, publish-script or none");
        };
        changes.push(("publish_mode", Box::new(mode.to_owned())));
    }
    // The reviewer's rules and the default belong to the person: an agent must not rewrite its own judge.
    let (policy, rules) = (body.get("permissionPolicy"), body.get("permissionRules"));
    if policy.is_some() || rules.is_some() {
        if let Some(refusal) = gate("changing the permission policy of a project") {
            return Ok(Reply::json(403, refusal).into());
        }
    }
    if let Some(policy) = policy {
        if !policy.is_null() && !policy.as_str().is_some_and(permission_policy::is_permission_policy) {
            return refuse(400, "permissionPolicy must be null, review, ask, auto-apply or yolo");
        }
        changes.push(("permission_policy", Box::new(policy.as_str().map(str::to_owned))));
    }
    if let Some(rules) = rules {
        if !rules.is_null() && !rules.is_string() {
            return refuse(400, "permissionRules must be text or null");
        }
        let rules = rules.as_str().map(str::trim).unwrap_or("");
        if units(rules) > MAX_PERMISSION_RULES_CHARS {
            return refuse(400, &format!("permissionRules too long (max {MAX_PERMISSION_RULES_CHARS})"));
        }
        changes.push(("permission_rules", Box::new(Some(rules.to_owned()).filter(|r| !r.is_empty()))));
    }
    if let Some(incognito) = body.get("incognito") {
        // A strict boolean: this is a visibility lever.
        let Some(incognito) = incognito.as_bool() else { return refuse(400, "incognito must be a boolean") };
        changes.push(("incognito", Box::new(incognito)));
    }
    if let Some(name) = body.get("name") {
        let Some(name) = strip_ctrl(name).filter(|n| !n.is_empty()) else { return refuse(400, "name cannot be empty") };
        if units(&name) > NAME_MAX {
            return refuse(400, &format!("name too long (max {NAME_MAX})"));
        }
        changes.push(("name", Box::new(name)));
    }
    if let Some(color) = body.get("color") {
        let value = strip_ctrl(color);
        if !color.is_null() && !value.as_deref().is_some_and(is_color) {
            return refuse(400, "color must be #RRGGBB or null");
        }
        changes.push(("color", Box::new(value)));
    }
    if let Some(icon) = body.get("icon") {
        let value = strip_ctrl(icon);
        if !icon.is_null() {
            let Some(text) = value.as_deref().filter(|v| !v.is_empty()) else {
                return refuse(400, "icon cannot be empty (use null to clear)");
            };
            if units(text) > ICON_MAX {
                return refuse(400, &format!("icon too long (max {ICON_MAX})"));
            }
        }
        changes.push(("icon", Box::new(value)));
    }
    if let Some(org) = body.get("orgId") {
        if !org.is_null() && (!org.is_string() || org.as_str().map(str::to_owned) != installation_org(db)) {
            return refuse(400, "unknown orgId");
        }
        let acting = acting_person(db, request.device_id);
        let Some(current) = &current else { return refuse(404, NOT_FOUND) };
        // Doubt refuses: an owner nobody wrote down proves nothing.
        let Some(owner) = current["ownerPersonId"].as_str().filter(|o| !o.is_empty()) else {
            return refuse(403, "this project has no recorded owner, so org visibility cannot be changed");
        };
        if Some(owner) != acting.as_deref() {
            return refuse(403, "only the owner can change org visibility");
        }
        changes.push(("org_id", Box::new(org.as_str().map(str::to_owned))));
    }
    let parent = body.get("parentId");
    let mode = body.get("mergeMode");
    let family = parent.is_some() || mode.is_some();
    if family {
        if let Some(parent) = parent {
            if !parent.is_null() && !parent.is_string() {
                return refuse(400, "parentId must be a project id or null");
            }
            if let Some(wanted) = parent.as_str() {
                let (found, hidden) = visible(db, request, wanted)?;
                if found.is_none() || hidden {
                    return refuse(404, "Parent project not found");
                }
            }
        }
        if let Some(mode) = mode {
            if !mode.as_str().is_some_and(|m| m == "accorpa" || m == "separa") {
                return refuse(400, "mergeMode must be accorpa or separa");
            }
        }
        if current.is_none() {
            return refuse(404, NOT_FOUND);
        }
        if let Some(reason) = set_family(db, id, parent.map(Value::as_str), mode.and_then(Value::as_str))? {
            return refuse(409, &format!("cannot change the family: {reason}"));
        }
    }
    if current.is_none() {
        return refuse(404, NOT_FOUND);
    }
    if !changes.is_empty() || channels.is_some() || !family {
        // An empty patch still stamps the row, as the store does.
        let mut sets = vec!["updated_at = ?".to_owned()];
        let now = js::now_iso();
        let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(now.clone())];
        for (column, value) in changes {
            sets.push(format!("{column} = ?"));
            values.push(value);
        }
        values.push(Box::new(id.to_owned()));
        let sql = format!("UPDATE projects SET {} WHERE id = ?", sets.join(", "));
        db.execute(&sql, rusqlite::params_from_iter(values.iter()))?;
        if let Some(chats) = &channels {
            project_store::set_channels(db, id, chats, &now)?;
        }
    }
    let Some(project) = by(db, "id", id)? else { return refuse(404, NOT_FOUND) };
    Ok(told(Reply::ok(project.clone()), Vec::new(), "project:updated", &project))
}

/// The row only: the folder, its repository and its files stay where they are.
fn delete(db: &Connection, request: &Request, id: &str, gate: PersonGate) -> rusqlite::Result<Outcome> {
    let (doomed, hidden) = visible(db, request, id)?;
    let Some(doomed) = doomed.filter(|_| !hidden) else { return refuse(404, NOT_FOUND) };
    let world = PolicyWorld { drop_project_id: Some(id.to_owned()), ..Default::default() };
    if let Some(looser) = world_refusal(db, gate, &world, "deleting a project that tightens its chats' permissions") {
        return Ok(looser);
    }
    let count: i64 = db.query_row("SELECT COUNT(*) FROM worktrees WHERE project_id = ?", [id], |r| r.get(0))?;
    if count > 0 {
        return refuse(409, &format!("Project has {count} worktree(s). Delete them first."));
    }
    // The children become top-level again; a database from before families has none.
    let _ = db.execute("UPDATE projects SET parent_id = NULL WHERE parent_id = ?", [id]);
    // Its place in the sidebar folders goes with the row (the folder stays).
    let _ = db.execute("DELETE FROM sidebar_folder_items WHERE item_key = 'project:' || (SELECT path FROM projects WHERE id = ?)", [id]);
    if db.execute("DELETE FROM projects WHERE id = ?", [id])? == 0 {
        return refuse(404, NOT_FOUND);
    }
    let mut frames = unpin(db, text(&doomed, "path")).unwrap_or_else(|error| {
        eprintln!("[projects] unpin of a deleted project failed: {error}");
        Vec::new()
    });
    frames.push(json!({ "type": "project:deleted", "project": { "id": id }, "payload_version": 1 }));
    let unwatch = Some(text(&doomed, "path").to_owned());
    Ok(Outcome { frames, unwatch, ..Reply::ok(json!({ "ok": true })).into() })
}

fn set_archived(db: &Connection, request: &Request, id: &str, archived: bool, gate: PersonGate) -> rusqlite::Result<Outcome> {
    let (project, hidden) = visible(db, request, id)?;
    let Some(before) = project.filter(|_| !hidden) else { return refuse(404, NOT_FOUND) };
    let (world, what) = if archived {
        (PolicyWorld { drop_project_id: Some(id.to_owned()), ..Default::default() }, "archiving a project that tightens its chats' permissions")
    } else {
        let back = (text(&before, "path").to_owned(), before["permissionPolicy"].as_str().map(str::to_owned));
        (PolicyWorld { add_projects: vec![back], ..Default::default() }, "restoring a project that loosens its chats' permissions")
    };
    if let Some(looser) = world_refusal(db, gate, &world, what) {
        return Ok(looser);
    }
    db.execute("UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?", params![archived, js::now_iso(), id])?;
    let Some(project) = by(db, "id", id)? else { return refuse(404, NOT_FOUND) };
    let mut frames = Vec::new();
    if archived {
        // An archived project must leave the sidebar: its pin would keep the row alive.
        frames = unpin_archived(db, text(&project, "path")).unwrap_or_else(|error| {
            eprintln!("[projects] unpin of an archived project failed: {error}");
            Vec::new()
        });
    }
    let kind = if archived { "project:archived" } else { "project:updated" };
    Ok(told(Reply::ok(project.clone()), frames, kind, &project))
}

// ── Session defaults ────────────────────────────────────────────────────────

/// `writeProjectSessionDefaults`: the five columns of a project's row. Also what
/// a chat area asks for (`write_project_defaults` of its ports).
pub fn write_project_defaults(db: &Connection, project_id: &str, d: &SessionDefaults) -> Result<(), String> {
    db.execute(
        "UPDATE projects SET session_default_provider = ?, session_default_model = ?, session_default_effort = ?, \
         session_default_fast = ?, session_default_subagent_model = ? WHERE id = ?",
        params![d.provider, d.model, d.effort, d.fast, d.subagent_model, project_id],
    )
    .map(drop)
    .map_err(|e| e.to_string())
}

struct Defaults<'a>(&'a Connection);

impl DefaultsHost for Defaults<'_> {
    fn effort_tiers(&self) -> Vec<String> {
        ["low", "medium", "high", "xhigh", "max"].map(str::to_owned).to_vec()
    }
    fn subagent_models(&self) -> Vec<String> {
        ["inherit", "sonnet", "opus", "fable", "haiku"].map(str::to_owned).to_vec()
    }
    fn task_subagent_model(&self) -> Option<String> {
        // Only the creation of a chat asks this.
        None
    }
    fn write_project_defaults(&self, project_id: &str, d: &SessionDefaults) -> Result<(), String> {
        write_project_defaults(self.0, project_id, d)
    }
}

fn put_session_defaults(db: &Connection, request: &Request, id: &str, providers: Option<&[String]>) -> rusqlite::Result<Outcome> {
    let (project, hidden) = visible(db, request, id)?;
    if project.is_none() || hidden {
        return refuse(404, NOT_FOUND);
    }
    let body = body(request);
    // The names are needed only to judge a provider that was given.
    let names_needed = body.get("provider").and_then(Value::as_str).is_some_and(|p| !p.trim().is_empty());
    if names_needed && providers.is_none() {
        return refuse(501, PROVIDERS_NOT_WIRED);
    }
    let host = Defaults(db);
    let patch = match defaults::parse_session_defaults_patch(&body, providers.unwrap_or_default(), &host) {
        Ok(patch) => patch,
        Err(error) => return refuse(400, &error),
    };
    if let Err(error) = defaults::write_project_session_defaults(db, &host, id, &patch) {
        eprintln!("[projects] session defaults not written: {error}");
        return Err(rusqlite::Error::InvalidQuery);
    }
    match projects::session_defaults(db, request, id)? {
        Some(reply) => Ok(reply.into()),
        None => Err(rusqlite::Error::QueryReturnedNoRows),
    }
}

#[cfg(test)]
#[path = "writes_tests.rs"]
mod tests;
