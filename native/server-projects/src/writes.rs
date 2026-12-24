//! The writing routes of `server/routes/projects.ts`, and the reads `handle`
//! leaves (the icon, the quota pause). No route here touches a project's folder:
//! they write rows, and the sidebar's pins.

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_chat::checks::session_defaults as defaults;
use topics_server_chat::checks::shared_session_defaults::SessionDefaults;
use topics_server_chat::ports::DefaultsHost;
use topics_server_chat_api::api::remove_project_pin_from_ui_state_value;
use topics_server_files::paths;
use topics_server_system_around::api::strip_ctrl;
use unicode_normalization::UnicodeNormalization;

use crate::{icon, js, pause, projects, quota, rows, visibility, Env, Outcome, Reply, Request};

const NAME_MAX: usize = 200;
const ICON_MAX: usize = 16;
const NOT_FOUND: &str = "Project not found";
const PROVIDERS_NOT_WIRED: &str = "not wired: providers::listProviders";

pub(crate) fn handle(env: &Env, db: &Connection, request: &Request) -> Option<Outcome> {
    if let Some((outcome, _)) = pause::handle(env, db, request, &pause::Meter::NotWired) {
        return Some(outcome);
    }
    let parts: Vec<&str> = request.path.split('/').collect();
    let answer = match (request.method, parts.as_slice()) {
        ("GET", ["", "api", "projects", "icon"]) => Ok(icon::get(env, db, request)),
        ("POST", ["", "api", "projects", "icon-versions"]) => Ok(icon::versions(env, db, request)),
        ("POST", ["", "api", "projects"]) => create(env, db, request),
        ("PUT", ["", "api", "projects", id, "session-defaults"]) => with_id(id, |id| put_session_defaults(db, request, id, None)),
        ("PATCH", ["", "api", "projects", id]) if !id.is_empty() => with_id(id, |id| patch(db, request, id)),
        ("DELETE", ["", "api", "projects", id]) if !id.is_empty() => with_id(id, |id| delete(db, request, id)),
        ("POST", ["", "api", "projects", id, "archive"]) => with_id(id, |id| set_archived(db, request, id, true)),
        ("POST", ["", "api", "projects", id, "restore"]) => with_id(id, |id| set_archived(db, request, id, false)),
        // A read `handle` claims and could not answer: the database failed.
        ("GET", ["", "api", "projects", ..]) if crate::claims(request.method, request.path) => Err(rusqlite::Error::InvalidQuery),
        _ => return None,
    };
    Some(answered(request, answer))
}

/// A database error is Bun's 500.
fn answered(request: &Request, answer: rusqlite::Result<Outcome>) -> Outcome {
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
    db.query_row(&format!("SELECT * FROM projects WHERE {column} = ?"), [value], rows::project).optional()
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

// ── Frames ──────────────────────────────────────────────────────────────────

/// A frame with the whole row goes out only when every paired device may see
/// the project: the sockets here take one frame for all, and Bun decides socket
/// by socket (`broadcastProject`). Otherwise it is withheld: a missed update is
/// cured by a reload, a leaked name and path are not.
fn row_frames(db: &Connection, device: Option<&str>, kind: &str, project: &Value) -> Vec<Value> {
    let everyone = || -> rusqlite::Result<bool> {
        let mut statement = db.prepare("SELECT id FROM devices WHERE revoked_at IS NULL")?;
        let devices = statement.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for id in devices.iter().map(String::as_str).chain(device) {
            if !visibility::viewer(db, Some(id))?.sees(project) {
                return Ok(false);
            }
        }
        Ok(true)
    };
    // A database from before devices has none to hide from.
    let has_devices = db.query_row("SELECT 1 FROM sqlite_master WHERE name = 'devices'", [], |_| Ok(())).optional();
    let visible = match has_devices {
        Ok(None) => true,
        Ok(Some(())) => everyone().unwrap_or(false),
        Err(_) => false,
    };
    if !visible {
        eprintln!("[projects] {kind} not sent: not wired: hub::broadcastProject (per-viewer fan-out)");
        return Vec::new();
    }
    vec![json!({ "type": kind, "project": project, "payload_version": 1 })]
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
    let found = rows::query(db, "SELECT * FROM projects WHERE archived = 0 ORDER BY updated_at DESC", &[], rows::project)?;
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
fn installation_org(db: &Connection) -> Option<String> {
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
fn acting_person(db: &Connection, device: Option<&str>) -> Option<String> {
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

fn create(env: &Env, db: &Connection, request: &Request) -> rusqlite::Result<Outcome> {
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
    let id: String = db.query_row(
        "SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || \
         substr('89ab', 1 + abs(random() % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
        [],
        |r| r.get(0),
    )?;
    let now = js::now_iso();
    let inserted = db.execute(
        "INSERT INTO projects (id, name, slug, path, color, icon, archived, created_at, updated_at, org_id, owner_person_id) \
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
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
    let frames = row_frames(db, request.device_id, "project:new", &project);
    Ok(Outcome { reply: Reply::json(201, project), frames, raw: None })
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
    Ok(None)
}

fn patch(db: &Connection, request: &Request, id: &str) -> rusqlite::Result<Outcome> {
    let (current, hidden) = visible(db, request, id)?;
    if hidden {
        return refuse(404, NOT_FOUND);
    }
    let body = body(request);
    if !js::truthy(&body) {
        return refuse(400, "body required");
    }
    let mut changes: Changes = Vec::new();
    if let Some(chat) = body.get("channelChat") {
        let valid = chat.is_null()
            || chat.as_str().is_some_and(|c| (1..=64).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)));
        if !valid {
            return refuse(400, "channelChat must be null or a chat id");
        }
        changes.push(("channel_chat", Box::new(chat.as_str().map(str::to_owned))));
    }
    if let Some(mode) = body.get("publishMode") {
        let Some(mode) = mode.as_str().filter(|m| ["github", "publish-script", "none"].contains(m)) else {
            return refuse(400, "publishMode must be github, publish-script or none");
        };
        changes.push(("publish_mode", Box::new(mode.to_owned())));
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
    if !changes.is_empty() || !family {
        // An empty patch still stamps the row, as the store does.
        let mut sets = vec!["updated_at = ?".to_owned()];
        let mut values: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(js::now_iso())];
        for (column, value) in changes {
            sets.push(format!("{column} = ?"));
            values.push(value);
        }
        values.push(Box::new(id.to_owned()));
        let sql = format!("UPDATE projects SET {} WHERE id = ?", sets.join(", "));
        db.execute(&sql, rusqlite::params_from_iter(values.iter()))?;
    }
    let Some(project) = by(db, "id", id)? else { return refuse(404, NOT_FOUND) };
    let frames = row_frames(db, request.device_id, "project:updated", &project);
    Ok(Outcome { reply: Reply::ok(project), frames, raw: None })
}

/// The row only: the folder, its repository and its files stay where they are.
fn delete(db: &Connection, request: &Request, id: &str) -> rusqlite::Result<Outcome> {
    let (doomed, hidden) = visible(db, request, id)?;
    let Some(doomed) = doomed.filter(|_| !hidden) else { return refuse(404, NOT_FOUND) };
    let count: i64 = db.query_row("SELECT COUNT(*) FROM worktrees WHERE project_id = ?", [id], |r| r.get(0))?;
    if count > 0 {
        return refuse(409, &format!("Project has {count} worktree(s). Delete them first."));
    }
    // The children become top-level again; a database from before families has none.
    let _ = db.execute("UPDATE projects SET parent_id = NULL WHERE parent_id = ?", [id]);
    if db.execute("DELETE FROM projects WHERE id = ?", [id])? == 0 {
        return refuse(404, NOT_FOUND);
    }
    let mut frames = unpin(db, text(&doomed, "path")).unwrap_or_else(|error| {
        eprintln!("[projects] unpin of a deleted project failed: {error}");
        Vec::new()
    });
    frames.push(json!({ "type": "project:deleted", "project": { "id": id }, "payload_version": 1 }));
    Ok(Outcome { reply: Reply::ok(json!({ "ok": true })), frames, raw: None })
}

fn set_archived(db: &Connection, request: &Request, id: &str, archived: bool) -> rusqlite::Result<Outcome> {
    let (project, hidden) = visible(db, request, id)?;
    if project.is_none() || hidden {
        return refuse(404, NOT_FOUND);
    }
    db.execute("UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?", params![archived, js::now_iso(), id])?;
    let Some(project) = by(db, "id", id)? else { return refuse(404, NOT_FOUND) };
    let mut frames = Vec::new();
    if archived {
        // An archived project must leave the sidebar: its pin would keep the row alive.
        frames = unpin(db, text(&project, "path")).unwrap_or_else(|error| {
            eprintln!("[projects] unpin of an archived project failed: {error}");
            Vec::new()
        });
    }
    let kind = if archived { "project:archived" } else { "project:updated" };
    frames.extend(row_frames(db, request.device_id, kind, &project));
    Ok(Outcome { reply: Reply::ok(project), frames, raw: None })
}

// ── Session defaults ────────────────────────────────────────────────────────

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
        self.0
            .execute(
                "UPDATE projects SET session_default_provider = ?, session_default_model = ?, session_default_effort = ?, \
                 session_default_fast = ?, session_default_subagent_model = ? WHERE id = ?",
                params![d.provider, d.model, d.effort, d.fast, d.subagent_model, project_id],
            )
            .map(drop)
            .map_err(|e| e.to_string())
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
