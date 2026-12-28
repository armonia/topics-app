//! What the disk map of `server-fleet` asks of the running app
//! (`services/disk-map-known.ts` and the wiring of `boot/routers-first.ts`).

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{js, Db};
use topics_server_fleet::nodes::disk_map::catalog::{self, CatalogEnv, CatalogRoot};
use topics_server_fleet::nodes::disk_map::peers::{DiskPeers, PeerHost, PeerNode};
use topics_server_fleet::nodes::disk_map::round::{weigh_once, ChildRounds, RoundRunner};
use topics_server_fleet::nodes::disk_map::service::{system_watch, DiskMapService, MapHost};
use topics_server_fleet::nodes::disk_map::volumes;
use topics_server_fleet::nodes::disk_service::{disk_usage, Sizer};
use topics_server_fleet::nodes::transport::HttpTransport;
use topics_server_fleet::wiring::Processes;

use super::ports;
use crate::App;

fn home() -> String {
    let var = |name| std::env::var(name).ok().filter(|v| !v.is_empty());
    var("HOME").or_else(|| var("USERPROFILE")).unwrap_or_else(|| "/".into())
}

/// Where the projects are and where their worktrees are born, and our own data.
fn known_roots(db: &Db, app_data_dir: &std::path::Path) -> Vec<CatalogRoot> {
    let projects: Vec<Option<String>> = db
        .read_blocking(|c| c.prepare("SELECT path FROM projects")?.query_map([], |r| r.get(0))?.collect())
        .unwrap_or_default();
    std::iter::once(CatalogRoot::new("projects", ports::worktree_root(db).to_string_lossy()))
        .chain(projects.into_iter().flatten().filter(|p| !p.is_empty()).map(|p| CatalogRoot::new("projects", p)))
        .chain([CatalogRoot::new("agents", app_data_dir.to_string_lossy())])
        .collect()
}

/// Worktree first (its card and chat), else the project whose folder contains the path.
fn writer_of(db: &Db, path: &str) -> Value {
    let found = db.read_blocking(|c| {
        let worktrees: Vec<(String, String, String)> = c
            .prepare("SELECT w.id, w.abs_path, p.name FROM worktrees w JOIN projects p ON p.id = w.project_id")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<_, _>>()?;
        if let Some((id, _, project)) = worktrees.into_iter().find(|w| catalog::is_within(&w.1, path)) {
            let mut writer = Map::from_iter([("project".to_string(), json!(project))]);
            let card = c
                .query_row(
                    "SELECT t.id, t.text FROM task_attempts a JOIN tasks t ON t.id = a.task_id WHERE a.worktree_id = ? ORDER BY a.idx DESC LIMIT 1",
                    [&id],
                    |r| Ok(json!({ "id": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)? })),
                )
                .optional()?;
            let chat = c
                .query_row("SELECT id, name FROM topics WHERE worktree_id = ? LIMIT 1", [&id], |r| Ok(json!({ "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)? })))
                .optional()?;
            writer.extend(card.map(|card| ("card".to_string(), card)));
            writer.extend(chat.map(|chat| ("chat".to_string(), chat)));
            return Ok(Value::Object(writer));
        }
        let projects: Vec<(String, Option<String>)> =
            c.prepare("SELECT name, path FROM projects")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
        let project = projects
            .into_iter()
            .filter(|p| p.1.as_deref().is_some_and(|at| !at.is_empty() && catalog::is_within(at, path)))
            .max_by_key(|p| p.1.as_ref().map(String::len));
        Ok(project.map_or(Value::Null, |p| json!({ "project": p.0 })))
    });
    found.unwrap_or(Value::Null)
}

struct Host {
    app: Weak<App>,
    db: Db,
    app_data_dir: PathBuf,
}

impl MapHost for Host {
    fn roots(&self) -> Vec<CatalogRoot> {
        let env = |name: &str| std::env::var(name).ok();
        let at = CatalogEnv { platform: catalog::platform(), home: home(), env: &env };
        catalog::roots(&self.app_data_dir, &known_roots(&self.db, &self.app_data_dir), &at)
    }

    fn closed(&self) -> Vec<String> {
        catalog::closed(&self.app_data_dir, catalog::platform(), &home())
    }

    fn skipped(&self) -> Vec<String> {
        catalog::skipped(catalog::platform())
    }

    fn hot(&self) -> bool {
        self.app.upgrade().is_some_and(|app| crate::wire::metering::heat::level(&app) > 0)
    }

    fn writer_of(&self, path: &str) -> Value {
        writer_of(&self.db, path)
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
}

struct Nodes {
    db: Db,
    state_dir: PathBuf,
}

impl PeerHost for Nodes {
    fn nodes(&self) -> Vec<PeerNode> {
        let rows: Vec<(String, String, Option<String>)> = self
            .db
            .read_blocking(|c| {
                c.prepare("SELECT id, name, base_url FROM machines ORDER BY last_heartbeat_at DESC")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect()
            })
            .unwrap_or_default();
        rows.into_iter()
            .filter_map(|(id, name, url)| Some(PeerNode { id, name, base_url: url.filter(|u| !u.is_empty() && !ports::is_cloud_base_url(u))? }))
            .collect()
    }

    fn token_of(&self, machine_id: &str) -> Option<String> {
        ports::node_token(&self.state_dir, machine_id)
    }
}

/// The process of a round is this same binary.
pub(super) fn runner() -> Option<Arc<dyn RoundRunner>> {
    ChildRounds::own().map(|r| Arc::new(r) as Arc<dyn RoundRunner>)
}

pub(super) fn service(app: &Arc<App>, app_data_dir: PathBuf) -> Arc<DiskMapService> {
    let host = Host { app: Arc::downgrade(app), db: app.ctx.db.clone(), app_data_dir: app_data_dir.clone() };
    DiskMapService::new(app_data_dir, Box::new(host), runner(), Arc::new(volumes::System::default()), system_watch())
}

pub(super) fn peers(db: Db, state_dir: PathBuf, app_data_dir: PathBuf, transport: HttpTransport) -> Arc<DiskPeers<HttpTransport>> {
    DiskPeers::new(app_data_dir, Box::new(Nodes { db, state_dir }), transport)
}

/// An entry weighs what clearing it gives back, where a round can say: `du`
/// counts every clone in full, and says nothing on Windows.
pub struct Weigher {
    pub runner: Option<Arc<dyn RoundRunner>>,
    pub app_data_dir: PathBuf,
}

impl Sizer for Weigher {
    async fn size(&self, path: &std::path::Path) -> Option<u64> {
        match &self.runner {
            Some(runner) => weigh_once(runner.as_ref(), path, catalog::closed(&self.app_data_dir, catalog::platform(), &home())).await,
            None => disk_usage(&Processes, path).await,
        }
    }
}

