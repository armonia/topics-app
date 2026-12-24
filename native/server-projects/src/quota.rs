//! `GET /api/projects/quota-limit`: the reading half of `usage/project-limit.ts`
//! and `usage/project-folders.ts`.

use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_files::paths;

use crate::{js, roots, Answer, Env, Reply, Request};

const CASE_INSENSITIVE: bool = cfg!(any(windows, target_os = "macos"));

/// `projectIdForPath` (`shared/board-base.ts`): djb2 over the UTF-16 units.
pub fn project_id(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    let name = trimmed.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or("project");
    let hash = path.encode_utf16().fold(0i32, |h, c| h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(c)));
    let mut n = hash.unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(std::char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    let code: String = digits.iter().rev().take(6).collect();
    format!("{name}-{code}")
}

/// An agent's home is not a project. Bun also remembers, in memory, the ones it saw.
fn is_agent_home(folder: &str) -> bool {
    format!("{folder}/").replace('\\', "/").contains("/.topics/agents/")
}

fn real(folder: &str) -> String {
    std::fs::canonicalize(folder).map(|p| paths::text(&paths::resolve(p))).unwrap_or_else(|_| folder.to_owned())
}

fn key(real: &str) -> String {
    let k = real.replace('\\', "/");
    let k = k.trim_end_matches('/');
    if CASE_INSENSITIVE { k.to_lowercase() } else { k.to_owned() }
}

/// `projectIdOfFolder`: the registered project that holds the folder, else the folder itself.
fn id_of_folder(env: &Env, db: &Connection, folder: &str) -> rusqlite::Result<(String, bool)> {
    let pairs = |sql: &str| -> rusqlite::Result<Vec<(String, String)>> {
        let mut statement = db.prepare(sql)?;
        let found = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        found
    };
    let mut prefixes: Vec<(String, String)> = pairs(
        "SELECT w.abs_path, p.path FROM worktrees w JOIN projects p ON p.id = w.project_id \
         UNION ALL SELECT p.path, p.path FROM projects p",
    )?
    .into_iter()
    .map(|(path, project)| (key(&real(&path)), project))
    .collect();
    prefixes.sort_by_key(|(k, _)| std::cmp::Reverse(k.encode_utf16().count()));
    let folder_real = real(folder);
    let wanted = key(&folder_real);
    for (prefix, project) in &prefixes {
        if wanted == *prefix || wanted.starts_with(&format!("{prefix}/")) {
            return Ok((project_id(project), is_agent_home(project)));
        }
    }
    let root = key(&real(&roots::worktree_root(env, db))) + "/";
    if let Some(rest) = wanted.strip_prefix(&root) {
        let fold = |s: String| if CASE_INSENSITIVE { s.to_lowercase() } else { s };
        let by_slug: HashMap<String, String> = pairs("SELECT slug, path FROM projects")?.into_iter().map(|(s, p)| (fold(s), p)).collect();
        if let Some(project) = rest.split('/').next().and_then(|slug| by_slug.get(slug)) {
            return Ok((project_id(project), is_agent_home(project)));
        }
    }
    if wanted == key(&real(&paths::text(&env.home))) {
        return Ok((project_id(folder), false));
    }
    let canonical = folder_real.trim_end_matches(['/', '\\']);
    Ok((project_id(canonical), is_agent_home(canonical)))
}

fn unit_of(raw: Option<&str>) -> Option<&'static str> {
    match raw {
        Some("pct" | "points") => Some("pct"),
        Some("currency") => Some("currency"),
        _ => None,
    }
}

pub fn limit(env: &Env, db: &Connection, request: &Request) -> Answer {
    let Some(folder) = request.param("path").filter(|p| !p.is_empty()) else {
        return Ok(Some(Reply::error(400, "path required")));
    };
    let (id, agent_home) = id_of_folder(env, db, &folder)?;
    // Whether an agent home gets the default depends on what Bun has seen: its answer, not ours.
    if agent_home || is_agent_home(&folder) {
        return Ok(None);
    }
    let (default_value, default_unit) = db
        .query_row("SELECT quota_default_limit, quota_default_unit FROM app_settings WHERE id = 1", [], |r| {
            let value = match r.get_ref(0)? {
                rusqlite::types::ValueRef::Integer(i) => Some(i as f64),
                rusqlite::types::ValueRef::Real(f) => Some(f),
                _ => None,
            };
            Ok((value, r.get::<_, Option<String>>(1).unwrap_or(None)))
        })
        .optional()
        .ok()
        .flatten()
        .unwrap_or((None, None));
    let default_value = js::number(default_value.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(10.0));
    let default_unit = unit_of(default_unit.as_deref()).unwrap_or("pct");
    let row = db
        .query_row("SELECT limit_24h_pct, limit_none, limit_unit FROM project_quota WHERE project_id = ?", [&id], |r| {
            Ok((js::value(r.get_ref(0)?), js::value(r.get_ref(1)?), r.get::<_, Option<String>>(2)?))
        })
        .optional()?;
    // `None` = nobody chose; `Some(null)` = the choice "None".
    let (stored, row_unit) = match row {
        Some((_, none, unit)) if js::truthy(&none) => (Some(Value::Null), unit),
        Some((pct, _, unit)) => ((!pct.is_null()).then_some(pct), unit),
        None => (None, None),
    };
    let chosen = stored.is_some();
    let unit = match &stored {
        None => default_unit,
        Some(_) => unit_of(row_unit.as_deref()).unwrap_or("pct"),
    };
    let value = stored.unwrap_or(default_value);
    Ok(Some(Reply::ok(json!({ "limit": value, "unit": unit, "value": value, "chosen": chosen }))))
}

#[cfg(test)]
mod tests {
    #[test]
    fn project_id_matches_the_shared_function() {
        assert_eq!(super::project_id("/x/proj"), "proj-xwac8t");
        assert!(super::project_id("C:\\p\\proj\\").starts_with("proj-"));
    }
}
