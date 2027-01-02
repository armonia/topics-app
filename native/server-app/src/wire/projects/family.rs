//! A folder registered as a project of its own that is a git worktree of a known
//! project goes under that project at boot (`services/project-family-backfill.ts`).

use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;
use topics_server_core::js;
use topics_server_core::rusqlite::Connection;
use topics_server_shared::ports::BoardIds;
use topics_server_shared::services::project_path_resolver as resolver;
use topics_server_shared::services::project_store;
use topics_server_shared::shared::project_family::{refuse_parent, FamilyRow};
use topics_server_system_around::product::ports::ProjectFamily;
use topics_server_system_around::product::projects::backfill_project_parents;
use topics_server_tasks::pure::board_base::project_id_for_path;

use crate::App;

/// Only `parent_id` and `merge_mode` change: no row, card or chat is removed.
pub(super) fn adopt_worktree_projects(app: &App) {
    // The folders are asked first and the parents written after: a slow disk must not
    // hold the writer of the whole server.
    let looked = app.ctx.db.read_blocking(|db| {
        let mut family = Family { db, parents: Vec::new() };
        let found = backfill_project_parents(&mut family, true, js::now_ms());
        Ok((found, family.parents))
    });
    let written = looked.and_then(|(found, parents)| {
        if !parents.is_empty() {
            app.ctx.db.write_blocking(|db| {
                for (child, parent, at) in &parents {
                    if let Err(error) = project_store::adopt(db, child, parent, at) {
                        eprintln!("[Startup] project {child} stays where it is: {error}");
                    }
                }
                Ok(())
            })?;
        }
        Ok(found)
    });
    match written {
        Ok(found) => {
            for a in found["assigned"].as_array().into_iter().flatten() {
                println!("[Startup] project {} is a worktree of {}: parent set, cards untouched", a["slug"], a["parentSlug"]);
            }
        }
        Err(error) => eprintln!("[Startup] project family backfill failed: {error}"),
    }
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        project_id_for_path(path)
    }
}

fn candidates(rows: &[Value]) -> Vec<resolver::CanonicalProjectRow> {
    let text = |r: &Value, key: &str| r[key].as_str().unwrap_or_default().to_string();
    rows.iter()
        .map(|r| resolver::CanonicalProjectRow { id: text(r, "id"), path: text(r, "path"), slug: Some(text(r, "slug")), parent_id: r["parentId"].as_str().map(str::to_owned) })
        .collect()
}

struct Family<'a> {
    db: &'a Connection,
    /// Child, parent and time of what is left to write.
    parents: Vec<(String, String, String)>,
}

impl ProjectFamily for Family<'_> {
    fn family_rows(&self) -> Vec<Value> {
        let rows = project_store::family_rows(self.db).unwrap_or_default();
        rows.iter().filter_map(|r| serde_json::to_value(r).ok()).collect()
    }

    fn slugs_if_family_columns(&self) -> Option<HashMap<String, String>> {
        let mut query = self.db.prepare("SELECT id, slug, parent_id FROM projects").ok()?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).ok()?;
        Some(rows.filter_map(Result::ok).collect())
    }

    fn projects_inside_worktrees(&self, rows: &[Value]) -> Vec<Value> {
        let known = candidates(rows);
        let found = resolver::projects_inside_worktrees(&known, &Default::default());
        // A folder that is gone proves nothing about git: its project stays as it is.
        let on_disk: Vec<&str> = found.iter().filter(|p| Path::new(&p.path).is_dir()).map(|p| p.id.as_str()).collect();
        rows.iter().filter(|r| r["id"].as_str().is_some_and(|id| on_disk.contains(&id))).cloned().collect()
    }

    fn canonical_project_for(&self, path: &str, rows: &[Value]) -> Option<Value> {
        let known = candidates(rows);
        let owner = resolver::canonical_project_for(path, &known, &Default::default())?;
        rows.iter().find(|r| r["id"] == owner.id.as_str()).cloned()
    }

    fn refuses_parent(&self, family: &[Value], child: &str, parent: &str) -> bool {
        let rows: Vec<FamilyRow> = family.iter().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect();
        refuse_parent(&Ids, &rows, child, Some(parent)).is_some()
    }

    fn set_parent(&mut self, child: &str, parent: &str, updated_at: &str) {
        self.parents.push((child.into(), parent.into(), updated_at.into()));
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let done = Command::new("git").current_dir(dir).args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]).args(args).output().expect("git runs");
        assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    }

    /// The boot puts a worktree registered as a project under its repository's,
    /// and leaves every other project as it is.
    /// @covers PROJ-FAMILY-01
    #[tokio::test(flavor = "multi_thread")]
    async fn the_boot_puts_a_worktree_project_under_its_repository_only() {
        let app = crate::wire::nodes::test_app("project-family");
        let root = std::fs::canonicalize(&app.ctx.home).unwrap();
        let [repo, tree, plain, stranger, strange_tree] = ["repo", "tree", "plain", "stranger", "strange-tree"].map(|n| root.join(n));
        for dir in [&repo, &plain, &stranger] {
            std::fs::create_dir_all(dir).unwrap();
        }
        for (main, linked) in [(&repo, &tree), (&stranger, &strange_tree)] {
            git(main, &["init", "-q"]);
            git(main, &["commit", "-q", "--allow-empty", "-m", "first"]);
            git(main, &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]);
        }
        // `stranger` is not a project, and `gone` has no folder to ask git about.
        let gone = repo.join(".claude/worktrees/gone");
        let folders = [("repo", &repo), ("tree", &tree), ("plain", &plain), ("strange-tree", &strange_tree), ("gone", &gone)];
        let rows: Vec<(String, String)> = folders.iter().map(|(id, path)| (id.to_string(), path.to_string_lossy().into_owned())).collect();
        app.ctx
            .db
            .write(move |db| {
                for (id, path) in rows {
                    db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?1, ?1, ?1, ?2, 'then', 'then')", [id, path])?;
                }
                Ok(())
            })
            .await
            .unwrap();

        crate::wire::projects::start(&app);

        let after: Vec<(String, Option<String>)> = app
            .ctx
            .db
            .read(|db| db.prepare("SELECT id, parent_id FROM projects ORDER BY id")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
            .await
            .unwrap();
        let expected = [("gone", None), ("plain", None), ("repo", None), ("strange-tree", None), ("tree", Some("repo"))];
        assert_eq!(after, expected.map(|(id, parent)| (id.to_string(), parent.map(str::to_owned))));
    }
}
