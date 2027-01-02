//! This machine's worktree summary (`services/worktree-summary.ts`), one measure
//! for both readers: the node routes and the machines overview.
//!
//! Read only. The numbers count folders by class and weigh them; neither depends
//! on who is inside a folder. What the pass would DO to a folder does, so no
//! action or reason built here is ever served (see `NodeHost::worktree_entries`).

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Duration;

use topics_server_core::{js, Db};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_worktrees::cleanup::disk::{canonical_text, exists};
use topics_server_worktrees::cleanup::{
    has_creator_marker, index_listed_worktrees, list_quarantine, owned_worktree_roots, plan_root, project_of_folder, read_volume,
    scan_worktree_root, volume_stat, weigh_folders, PlanEntryPayload, PlanPayload, RootPlanInput, RootRow, RootScan, SummaryHost,
    SummarySource,
};
use topics_server_worktrees::ports::KnownProject;

use crate::App;

/// Only moves a ghost or a quarantined folder between actions, which are not served.
const UNSERVED_QUARANTINE_DAYS: i64 = 30;

pub(super) fn install(app: &Arc<App>) {
    app.services.put(SummarySource::new(Box::new(Measure(Arc::downgrade(app)))));
}

/// Weak: the app holds the registry, the registry holds this.
struct Measure(Weak<App>);

/// What the scan needs of the database.
struct Stored {
    root: String,
    rows: Vec<RootRow>,
    projects: Vec<KnownProject>,
}

fn stored(db: &Connection, env: &topics_server_projects::Env, now: i64) -> rusqlite::Result<Stored> {
    let rows = db
        .prepare("SELECT id, project_id, abs_path, created_at FROM worktrees")?
        .query_map([], |r| {
            let born: Option<String> = r.get(3)?;
            Ok(RootRow {
                id: r.get(0)?,
                project_id: r.get(1)?,
                abs_path: r.get(2)?,
                created_at_ms: born.and_then(|at| topics_server_worktrees::cleanup::disk::parse_date(&at)).unwrap_or(now),
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let projects = db
        .prepare("SELECT id, slug, path FROM projects WHERE archived = 0 ORDER BY updated_at DESC")?
        .query_map([], |r| Ok(KnownProject { id: r.get(0)?, slug: r.get(1)?, path: r.get(2)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Stored { root: topics_server_projects::worktree_root(env, db), rows, projects })
}

impl Measure {
    fn projects_env(&self) -> Option<(Arc<App>, Arc<topics_server_projects::Env>)> {
        let app = self.0.upgrade()?;
        let env = app.services.find::<topics_server_projects::Env>()?;
        Some((app, env))
    }
}

/// The folders under the roots Topics owns, by class and weight. Blocks.
fn folders(db: &Db, env: &Arc<topics_server_projects::Env>) -> Result<PlanPayload, String> {
    let now = js::now_ms();
    let db_env = env.clone();
    let Stored { root, rows, projects } = db.read_blocking(move |db| stored(db, &db_env, now)).map_err(|e| e.to_string())?;

    let read_env = |name: &str| match name {
        "TOPICS_WORKTREES_DIR" => env.worktrees_dir.clone(),
        "TOPICS_HOME" => Some(env.topics_home.to_string_lossy().into_owned()),
        _ => None,
    };
    let paths: Vec<String> = rows.iter().map(|r| r.abs_path.clone()).collect();
    let slugs: HashSet<String> = projects.iter().map(|p| p.slug.clone()).collect();
    let owned = owned_worktree_roots(&paths, &slugs, &read_env, Some(&root));
    let roots = owned.all();
    let project_paths = projects.iter().map(|p| canonical_text(&p.path)).collect();
    let scans: Vec<RootScan> = roots.iter().map(|r| scan_worktree_root(Path::new(r), now, &project_paths)).collect();
    let scan_ms: f64 = scans.iter().map(|s| s.ms).sum();
    let checkouts: Vec<String> = scans.iter().flat_map(|s| s.checkouts.clone()).collect();
    let scanned: Vec<_> = scans.into_iter().flat_map(|s| s.entries).collect();
    let listing = index_listed_worktrees(&projects);
    let quarantined: Vec<_> = roots.iter().flat_map(|r| list_quarantine(Path::new(r))).collect();
    let plan = plan_root(&RootPlanInput {
        root: &owned.root,
        extra_roots: &owned.extra_roots,
        rows: &rows,
        scanned: &scanned,
        listed: &listing.listed,
        repo_paths: &listing.repo_paths,
        // Nobody can be asked here: "somebody is" keeps the unserved verdict harmless.
        live_inside: &|_| Some("a live session is inside".into()),
        project_of: &|e| project_of_folder(e, &projects, &listing.listed),
        creator_marked: &|e| has_creator_marker(e, &projects),
        now_ms: now,
        checkouts: &checkouts,
        quarantined: &quarantined,
        quarantine_days: UNSERVED_QUARANTINE_DAYS,
    });

    let there: Vec<String> = plan.iter().filter(|e| exists(&e.abs_path)).map(|e| e.abs_path.clone()).collect();
    let sizes = weigh_folders(&there, Duration::from_secs(60), 6);
    let entries: Vec<PlanEntryPayload> = plan
        .into_iter()
        .map(|e| PlanEntryPayload {
            bytes: there.iter().position(|p| *p == e.abs_path).and_then(|at| sizes.get(at).copied().flatten()),
            cls: e.verdict.cls.as_str().to_owned(),
            abs_path: e.abs_path,
            project_id: e.project_id,
            project_name: None,
            row_id: e.row_id,
            root_action: String::new(),
            planned_action: None,
            reason: String::new(),
            from: e.from,
            judging: false,
        })
        .collect();
    let foreign_count = entries.iter().filter(|e| e.cls == "foreign").count();
    Ok(PlanPayload { entries, foreign_count, scan_ms: scan_ms.round() as i64, over_cap: Vec::new(), pending: 0, run: None })
}

impl SummaryHost for Measure {
    fn plan(&self) -> Result<Option<PlanPayload>, String> {
        let Some((app, env)) = self.projects_env() else { return Err("not wired: server-projects::Env".into()) };
        folders(&app.ctx.db, &env).map(Some)
    }

    /// The root new worktrees are born in; empty only when the server is closing.
    fn root(&self) -> String {
        let Some((app, env)) = self.projects_env() else { return String::new() };
        app.ctx.db.read_blocking(move |db| Ok(topics_server_projects::worktree_root(&env, db))).unwrap_or_default()
    }

    fn free_gb(&self, path: &str) -> Option<f64> {
        read_volume(path, &volume_stat).map(|volume| volume.free_gb)
    }

    fn log(&self, message: &str) {
        eprintln!("[worktree-summary] {message}");
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use topics_server_worktrees::cleanup::summarize_plan;

    /// A folder under the root that no row knows and Topics did not mark is a
    /// ghost; the measure counts it and leaves it where it is.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_measure_counts_the_folders_and_touches_none() {
        let app = crate::wire::nodes::test_app("summary");
        // A home of the test's own: the person's real root is never scanned.
        let home = app.root.join("topics-home");
        let env = Arc::new(topics_server_projects::Env { home: app.root.clone(), topics_home: home.clone(), worktrees_dir: None, state_dir: app.root.clone() });
        let folder = home.join("worktrees").join("slug").join("left-over");
        std::fs::create_dir_all(&folder).expect("folder");
        let db = app.ctx.db.clone();
        let plan = tokio::task::spawn_blocking(move || super::folders(&db, &env)).await.expect("thread").expect("measured");
        let measured = summarize_plan(&plan, "root", None, 0);
        assert_eq!((measured.ghosts, measured.count, measured.foreign), (1, 0, 0));
        assert!(folder.is_dir());
    }
}
