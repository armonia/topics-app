//! The project picker, new projects, the two names of a project and the board's
//! dispatch machine.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::services::project_family_rows::{load_family_rows, FamilyRow};
use topics_server_capacity::ports::{BoardMachine, BoardMachines};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_fleet::machine::store::MachineStore;
use topics_server_shared::server::project_identity::{canonical_project_identity, CanonicalProjectIdentity};
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::side::misc::board_alias::BoardAliases;
use topics_server_tasks_api::{Answer, PortError};

use super::{arg, failed, filled, first, missing, read, text, write, Env};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    Some(match name {
        "new_project_parent_dir" => Ok(json!(parent_dir(arg(args, 0), Path::new(text(arg(args, 1))), &env.app.ctx.home))),
        "scaffold_new_project" => scaffold(env, first(args), Path::new(text(arg(args, 1))), arg(args, 2)),
        "list_picker_projects" => picker(env, arg(args, 0)),
        "project_families" => families(env),
        "orphaned_members" => orphaned(env),
        "canonical_board_id_for_path" => Ok(json!(BoardAliases::new(env.app.ctx.home.clone()).canonical_board_id_for_path(first(args)))),
        "canonical_project_store_id" => {
            let id = first(args).to_string();
            read(env, move |c| Ok(identity(c, &id).store_id)).map(|id| json!(id))
        }
        "session_big_cards" => {
            let (project, method) = (first(args), text(arg(args, 1)));
            crate::wire::system_around::session_big_cards(&env.app, project, method, arg(args, 2).as_str(), arg(args, 3))
                .map(|(status, body)| json!({ "status": status, "body": body }))
                .map_err(failed)
        }
        "check_dispatch_machine" => check_machine(env, first(args), filled(arg(args, 1))),
        _ => return None,
    })
}

struct Ids;

impl topics_server_shared::ports::BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

impl topics_server_system_around::product::ports::ProjectIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

pub(super) fn identity(c: &Connection, id: &str) -> CanonicalProjectIdentity {
    canonical_project_identity(c, &Ids, id)
}

fn picker(env: &Env, known: &Value) -> Answer {
    use topics_server_system_around::product::projects::{list_picker_projects, load_registered_projects};
    let registered = read(env, |c| Ok(load_registered_projects(c)))?;
    let dirs = known.as_array().cloned().unwrap_or_default();
    Ok(list_picker_projects(&registered, &dirs, &Ids))
}

/// `familyLinks(loadFamilyRows(db))`.
fn family_rows(env: &Env) -> Result<Vec<FamilyRow>, PortError> {
    struct Modes;
    impl topics_server_agents_around::ports::MergeModes for Modes {
        fn is_merge_mode(&self, value: &str) -> bool {
            matches!(value, "accorpa" | "separa")
        }
    }
    read(env, |c| Ok(load_family_rows(c, &Modes)))
}

fn board_of(path: &str) -> String {
    project_id_for_path(path.trim_end_matches(['/', '\\']))
}

/// `isLinkedCheckout`: a path that is no folder, or whose `.git` file points
/// into another repository's `worktrees/`.
fn is_linked_checkout(path: &str) -> bool {
    let path = Path::new(path);
    if !path.is_dir() {
        return true;
    }
    let Ok(pointer) = std::fs::read_to_string(path.join(".git")) else { return false };
    pointer.lines().any(|line| line.starts_with("gitdir:") && (line.contains("/worktrees/") || line.contains("\\worktrees\\")))
}

fn families(env: &Env) -> Answer {
    let rows = family_rows(env)?;
    let by_id: HashMap<&str, _> = rows.iter().map(|r| (r.id.as_str(), r)).collect();
    let links = rows.iter().filter(|r| !r.archived).filter_map(|r| {
        let parent = by_id.get(r.parent_id.as_deref().filter(|p| !p.is_empty())?)?;
        (!parent.archived).then(|| {
            json!({ "projectId": board_of(&r.path), "parentProjectId": board_of(&parent.path), "mode": r.merge_mode, "rowId": r.id, "parentRowId": parent.id, "linkedCheckout": is_linked_checkout(&r.path) })
        })
    });
    Ok(Value::Array(links.collect()))
}

fn orphaned(env: &Env) -> Answer {
    let rows = family_rows(env)?;
    let gone: HashSet<&str> = rows.iter().filter(|r| r.archived).map(|r| r.id.as_str()).collect();
    let members = rows.iter().filter(|r| {
        !r.archived && r.parent_id.as_deref().is_some_and(|p| gone.contains(p)) && r.merge_mode == "accorpa" && !is_linked_checkout(&r.path)
    });
    Ok(json!(members.map(|r| board_of(&r.path)).collect::<Vec<_>>()))
}

/// `path.resolve` of an absolute path: `.` and `..` folded, no filesystem read.
fn resolved(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn is_temporary(path: &Path) -> bool {
    let roots = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"];
    roots.iter().map(PathBuf::from).chain([std::env::temp_dir()]).any(|root| path.starts_with(resolved(&root)))
}

/// `newProjectParentDir`: the folder where at least two known projects live, else the workspace.
fn parent_dir(known: &Value, workspace: &Path, home: &Path) -> String {
    let workspace = resolved(workspace);
    let home = resolved(home);
    let sandboxed = is_temporary(&workspace);
    let mut seen = std::collections::HashSet::new();
    let mut counts: Vec<(PathBuf, usize)> = Vec::new();
    for raw in known.as_array().into_iter().flatten().filter_map(Value::as_str).filter(|d| Path::new(d).is_absolute()) {
        let path = resolved(Path::new(raw));
        if !seen.insert(path.clone()) || path.starts_with(&workspace) {
            continue;
        }
        let Some(parent) = path.parent() else { continue };
        if parent.parent().is_none() || parent == home {
            continue;
        }
        let hidden = parent.components().any(|c| c.as_os_str().to_str().is_some_and(|s| s.len() > 1 && s.starts_with('.') && s != ".."));
        if hidden || (!sandboxed && is_temporary(parent)) {
            continue;
        }
        match counts.iter_mut().find(|(p, _)| p == parent) {
            Some(entry) => entry.1 += 1,
            None => counts.push((parent.to_path_buf(), 1)),
        }
    }
    let shortest_first = |p: &PathBuf| (p.as_os_str().len(), p.clone());
    counts
        .into_iter()
        .filter(|(p, n)| *n >= 2 && p.exists())
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| shortest_first(&b.0).cmp(&shortest_first(&a.0))))
        .map_or(workspace, |(p, _)| p)
        .display()
        .to_string()
}

/// `slugify` of the project store.
fn slugify(name: &str) -> String {
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_matches('-').chars().take(64).collect();
    if slug.is_empty() {
        "project".into()
    } else {
        slug
    }
}

/// `scaffoldNewProject`: `{dir, exists}`; nothing is overwritten.
fn scaffold(env: &Env, name: &str, workspace: &Path, known: &Value) -> Answer {
    // The route hands a sanitised name; a separator here would leave the parent folder.
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err(PortError::new("invalid project name"));
    }
    let dir = Path::new(&parent_dir(known, workspace, &env.app.ctx.home)).join(name);
    let shown = dir.display().to_string();
    if dir.exists() {
        return Ok(json!({ "dir": shown, "exists": true }));
    }
    std::fs::create_dir_all(&dir).map_err(failed)?;
    std::fs::write(dir.join("CLAUDE.md"), format!("# {name}\n")).map_err(failed)?;
    let (name, path) = (name.to_string(), shown.clone());
    let mut ids = [String::new(), String::new()];
    for id in &mut ids {
        *id = topics_server_db::Env::new_id(&topics_server_db::SystemEnv).map_err(failed)?;
    }
    write(env, move |c| {
        let known: Option<i64> = c.query_row("SELECT 1 FROM projects WHERE path = ?1", [&path], |r| r.get(0)).optional()?;
        if known.is_some() {
            return Ok(());
        }
        let base = slugify(&name);
        let board = project_id_for_path(&path);
        let other = format!("{base}-{}", board.rsplit('-').next().unwrap_or_default());
        let now = iso_time(now_ms());
        for (slug, id) in [base, other].into_iter().zip(ids) {
            let taken = c.execute(
                "INSERT INTO projects (id, name, slug, path, color, icon, archived, created_at, updated_at, org_id, owner_person_id)
                 VALUES (?1, ?2, ?3, ?4, NULL, NULL, 0, ?5, ?5, NULL, NULL)",
                params![id, name, slug, path, now],
            );
            // A taken slug: the next one. A folder left unregistered is what Bun leaves too.
            if taken.is_ok() {
                break;
            }
        }
        Ok(())
    })?;
    Ok(json!({ "dir": shown, "exists": false }))
}

struct Machines {
    found: Option<BoardMachine>,
    local: String,
}

impl BoardMachines for Machines {
    fn get(&self, _id: &str) -> Result<Option<BoardMachine>, String> {
        Ok(self.found.clone())
    }
    fn upsert_local(&self) -> Result<String, String> {
        Ok(self.local.clone())
    }
    async fn query(&self, argv: &[&str]) -> Result<(i32, Vec<u8>), String> {
        let (program, args) = argv.split_first().ok_or("no command")?;
        let mut command = tokio::process::Command::new(program);
        command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
        let out = tokio::time::timeout(Duration::from_secs(30), command.output()).await.map_err(|_| "timeout")?.map_err(|e| e.to_string())?;
        Ok((out.status.code().unwrap_or(-1), out.stdout))
    }
}

fn check_machine(env: &Env, machine_id: &str, project_path: Option<&str>) -> Answer {
    let Some(store) = env.app.services.find::<MachineStore>() else { return missing("server-fleet::MachineStore") };
    let runtime = tokio::runtime::Handle::current();
    let text_of = |v: &Value| v.as_str().map(String::from);
    let found = runtime.block_on(store.get(machine_id)).map_err(|e| PortError::new(format!("{e:?}")))?;
    let found = found.map(|m| BoardMachine { id: text_of(&m.id).unwrap_or_default(), name: text_of(&m.name).unwrap_or_default(), base_url: text_of(&m.base_url) });
    // The local row is written only for a machine that exists, as Bun does.
    let local = match found {
        Some(_) => text_of(&runtime.block_on(store.upsert_local()).map_err(|e| PortError::new(format!("{e:?}")))?.id).unwrap_or_default(),
        None => String::new(),
    };
    let machines = Machines { found, local };
    value!(runtime.block_on(topics_server_capacity::api::check_dispatch_machine(&machines, machine_id, project_path)).map_err(PortError::new)?)
}
