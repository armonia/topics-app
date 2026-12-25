//! `GET /api/projects/quota-limit`: the reading half of `usage/project-limit.ts`
//! and `usage/project-folders.ts`. The limit is the metering crate's.

use std::collections::HashMap;

use rusqlite::Connection;
use topics_server_files::paths;

use crate::{pause, roots, Answer, Env, Reply, Request};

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

fn real(folder: &str) -> String {
    paths::real(std::path::Path::new(folder)).map(|p| paths::text(&paths::resolve(p))).unwrap_or_else(|_| folder.to_owned())
}

fn key(real: &str) -> String {
    let k = real.replace('\\', "/");
    let k = k.trim_end_matches('/');
    if CASE_INSENSITIVE { k.to_lowercase() } else { k.to_owned() }
}

/// `projectIdOfFolder`: the registered project that holds the folder, else the folder itself.
pub(crate) fn id_of_folder(env: &Env, db: &Connection, folder: &str) -> rusqlite::Result<String> {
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
            return Ok(project_id(project));
        }
    }
    let root = key(&real(&roots::worktree_root(env, db))) + "/";
    if let Some(rest) = wanted.strip_prefix(&root) {
        let fold = |s: String| if CASE_INSENSITIVE { s.to_lowercase() } else { s };
        let by_slug: HashMap<String, String> = pairs("SELECT slug, path FROM projects")?.into_iter().map(|(s, p)| (fold(s), p)).collect();
        if let Some(project) = rest.split('/').next().and_then(|slug| by_slug.get(slug)) {
            return Ok(project_id(project));
        }
    }
    if wanted == key(&real(&paths::text(&env.home))) {
        return Ok(project_id(folder));
    }
    let canonical = folder_real.trim_end_matches(['/', '\\']);
    Ok(project_id(canonical))
}

pub fn limit(env: &Env, db: &Connection, request: &Request) -> Answer {
    let Some(folder) = request.param("path").filter(|p| !p.is_empty()) else {
        return Ok(Some(Reply::error(400, "path required")));
    };
    let id = id_of_folder(env, db, &folder)?;
    Ok(Some(Reply::ok(pause::limit_answer(db, &id)?)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn project_id_matches_the_shared_function() {
        assert_eq!(super::project_id("/x/proj"), "proj-xwac8t");
        assert!(super::project_id("C:\\p\\proj\\").starts_with("proj-"));
    }
}
