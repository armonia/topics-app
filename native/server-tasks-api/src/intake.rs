//! `tasks-intake.ts`: where a new card is born, and its readable title.

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::call::{string, truthy, Call, Detached};
use crate::patch::js_trim;
use crate::ports::PortError;

/// A readable title for a newborn card, after the reply. A comfort: it never
/// fails a card.
pub(crate) fn title_in_background(call: &mut Call, task: &Value, project_id: &str) {
    let (task, project_id) = (task.clone(), project_id.to_string());
    call.later(move |d: &Detached| {
        let title = || -> Result<(), PortError> {
            if !truthy(&d.ports.host_has(json!("namingProvider"))?) {
                return Ok(());
            }
            let better = d.ports.title_better(json!({ "text": task["text"], "description": task["description"] }))?;
            if !truthy(&better) {
                return Ok(());
            }
            // Read again BEFORE writing: a person may have renamed the card meanwhile.
            let fresh = d.ports.svc_get(task["id"].clone(), Value::Null)?;
            if fresh["task"].is_null() || fresh["task"]["text"] != task["text"] {
                return Ok(());
            }
            let updated = d.ports.svc_update(json!({
                "taskId": task["id"], "actor": "agent", "by": "system",
                "projectId": project_id, "patch": { "text": better },
            }))?;
            if truthy(&updated) {
                d.ports.broadcast(crate::call::event("task:updated", &project_id, updated))?;
            }
            Ok(())
        };
        let _ = title();
    });
}

/// A `projects.id` (a UUID) is translated to the board it belongs to.
fn board_of_project_row(call: &Call, project_id: &str) -> Result<String, PortError> {
    let groups: Vec<&str> = project_id.split('-').collect();
    let uuid = groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, n)| g.len() == n && g.bytes().all(|c| c.is_ascii_hexdigit()));
    if uuid {
        let id = project_id.to_string();
        let path = call.ports.db().read_blocking(move |db| db.query_row("SELECT path FROM projects WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)));
        if let Some(path) = path.ok().flatten().filter(|p| !p.is_empty()) {
            if let Ok(board) = call.project_id_for(&path) {
                return Ok(board);
            }
        }
    }
    Ok(project_id.to_string())
}

/// `path.replace(/\/+$/, "")`.
fn without_slashes(path: &str) -> &str {
    path.trim_end_matches('/')
}

struct NamedBoard {
    board_id: String,
    name: String,
}

/// Boards of the known project folders, with the lowercase folder name of each.
fn named_boards(call: &Call) -> Result<Vec<NamedBoard>, PortError> {
    let mut boards = Vec::new();
    for raw in call.project_dirs() {
        if !raw.starts_with('/') {
            continue;
        }
        let path = without_slashes(&raw);
        let name = path.rsplit('/').next().unwrap_or("").to_lowercase();
        if crate::call::utf16_len(&name) < 3 {
            continue; // too generic to be a mention
        }
        boards.push(NamedBoard { board_id: call.project_id_for(path)?, name });
    }
    Ok(boards)
}

/// Boards of the registered, not archived projects.
fn registered_boards(call: &Call) -> BTreeSet<String> {
    let paths = call.ports.db().read_blocking(|db| {
        let mut read = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
        let rows = read.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()
    });
    let boards = paths.ok().map(|paths| paths.iter().map(|p| call.project_id_for(without_slashes(p))).collect::<Result<BTreeSet<_>, _>>());
    boards.and_then(Result::ok).unwrap_or_default()
}

/// `(^|[^a-z0-9])name($|[^a-z0-9])`.
fn mentions(haystack: &str, name: &str) -> bool {
    let word = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    haystack.char_indices().any(|(at, _)| {
        haystack[at..].starts_with(name)
            && !haystack[..at].chars().next_back().is_some_and(word)
            && !haystack[at + name.len()..].chars().next().is_some_and(word)
    })
}

fn boards_mentioned(call: &Call, haystack: &str) -> Result<Vec<String>, PortError> {
    let mut hits: Vec<String> = Vec::new();
    for board in named_boards(call)? {
        if mentions(haystack, &board.name) && !hits.contains(&board.board_id) {
            hits.push(board.board_id);
        }
    }
    Ok(hits)
}

/// The board a card belongs to by what its TITLE says, or `None`.
fn board_named_in_title(call: &Call, text: &Value) -> Result<Option<String>, PortError> {
    let title = text.as_str().unwrap_or("").to_lowercase();
    // Ambiguity is judged over every folder, registration only on the winner.
    let if_registered = |hits: &[String]| hits.first().filter(|w| registered_boards(call).contains(*w)).cloned();
    let lead = js_trim(title.split(':').next().unwrap_or(""));
    if title.contains(':') && (4..=30).contains(&crate::call::utf16_len(lead)) {
        let mut hits: Vec<String> = Vec::new();
        for board in named_boards(call)? {
            if board.name.starts_with(lead) && !hits.contains(&board.board_id) {
                hits.push(board.board_id);
            }
        }
        if hits.len() == 1 {
            return Ok(if_registered(&hits));
        }
    }
    let words = boards_mentioned(call, &title)?;
    Ok(if words.len() == 1 { if_registered(&words) } else { None })
}

/// Every board that has a folder on this host, with the directory name; empty
/// when it cannot list projects.
fn boards_with_folder(call: &Call) -> Result<Vec<(String, String)>, PortError> {
    let mut paths = call.project_dirs();
    let mut boards: Vec<(String, String)> = Vec::new();
    if paths.is_empty() {
        return Ok(boards);
    }
    let registered = call.ports.db().read_blocking(|db| {
        let mut read = db.prepare("SELECT path FROM projects WHERE archived = 0 AND path IS NOT NULL")?;
        let rows = read.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()
    });
    paths.extend(registered.unwrap_or_default());
    let workspace = string(&call.ports.workspace_dir()?);
    if !workspace.is_empty() {
        let catch_all = std::path::Path::new(&workspace).join("generale");
        if catch_all.exists() {
            paths.push(catch_all.to_string_lossy().into_owned());
        }
    }
    for raw in paths.iter().filter(|p| p.starts_with('/')) {
        let path = without_slashes(raw);
        if path.is_empty() {
            continue;
        }
        let id = call.project_id_for(path)?;
        let name = path.rsplit('/').next().unwrap_or("").to_string();
        boards.retain(|(board, _)| *board != id);
        boards.push((id, name));
    }
    Ok(boards)
}

/// The board a caller NAMES as the destination of a card. A short project name
/// resolves to the real id. A name that fits no project, or several, is refused:
/// the card would sit on a board with no folder, unable to dispatch.
pub(crate) fn target_board(call: &Call, raw: &str) -> Result<String, PortError> {
    let id = board_of_project_row(call, raw)?;
    let unassigned = call.text("UNASSIGNED_PROJECT_ID")?;
    if id == unassigned {
        return Ok(id);
    }
    let boards = boards_with_folder(call)?;
    if boards.is_empty() || boards.iter().any(|(board, _)| *board == id) {
        return Ok(id);
    }
    let wanted = id.to_lowercase();
    let named: Vec<&String> = boards.iter().filter(|(_, name)| name.to_lowercase() == wanted).map(|(board, _)| board).collect();
    if let [only] = named[..] {
        return Ok(only.clone());
    }
    // A board with no folder that somebody configured on purpose (`*` holds the global settings).
    if named.is_empty() && id != "*" {
        let board = id.clone();
        let configured = call.ports.db().read_blocking(move |db| {
            db.prepare("SELECT 1 FROM board_settings WHERE project_id = ?")?.exists([board])
        });
        if configured.unwrap_or(false) {
            return Ok(id);
        }
    }
    let reason = if named.is_empty() { "does not match any project" } else { "names more than one project" };
    let mut choices: Vec<&str> = if named.is_empty() { boards.iter().map(|(board, _)| board.as_str()).collect() } else { named.iter().map(|b| b.as_str()).collect() };
    choices.sort_unstable();
    Err(PortError {
        name: "TaskServiceError".into(),
        code: Some("invalid_input".into()),
        message: format!("board \"{id}\" {reason}. Use one of: {}, {}, {unassigned}", choices.join(", "), call.text("AUTO_PROJECT_ID")?),
        ..PortError::default()
    })
}

/// `resolveBoardId`: project "Auto" becomes a real board. Shared by the create
/// and by the intake suggester.
pub(crate) fn resolve_board_id(call: &Call, project_id: &str, text: &Value, description: &Value, by_title: bool) -> Result<String, PortError> {
    if by_title {
        if let Some(titled) = board_named_in_title(call, text)? {
            return Ok(titled);
        }
    }
    if project_id != call.text("AUTO_PROJECT_ID")? {
        return board_of_project_row(call, project_id);
    }
    let haystack = format!("{}\n{}", text.as_str().unwrap_or(""), description.as_str().unwrap_or("")).to_lowercase();
    let hits = boards_mentioned(call, &haystack)?;
    if hits.len() == 1 {
        return Ok(hits[0].clone());
    }
    let unassigned = call.text("UNASSIGNED_PROJECT_ID")?;
    let workspace = string(&call.ports.workspace_dir()?);
    if workspace.is_empty() {
        return Ok(unassigned); // degraded host
    }
    let dir = std::path::Path::new(&workspace).join("generale");
    let shown = dir.to_string_lossy().into_owned();
    if !dir.exists() {
        // A fall through to unassigned on any failure.
        let _ = std::fs::create_dir_all(&dir)
            .and_then(|()| std::fs::write(dir.join("CLAUDE.md"), "# generale\n\nWorkspace catch-all: i task senza progetto girano qui, in-place (non-git).\n")) // allow-italian: file content
            .map_err(|e| PortError::new(e.to_string()))
            .and_then(|()| {
                let board = call.project_id_for(&shown)?;
                call.ports.svc_update_board_settings(json!(board), json!({ "dispatchUseWorktree": false }))
            });
    }
    if dir.exists() {
        call.project_id_for(&shown)
    } else {
        Ok(unassigned)
    }
}

