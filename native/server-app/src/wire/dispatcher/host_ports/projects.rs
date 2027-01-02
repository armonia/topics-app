//! Project folders (`services/project-path-resolver.ts`) and the census of the
//! sessions Topics did not start (`services/external-sessions.ts`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};

use serde_json::{json, Value};
use topics_server_chat::api::{CensusHost, CensusOptions, ExternalSessionsService};
use topics_server_chat::external::external_sessions_registry::{default_providers, scan_all_external_sessions, SessionProvider};
use topics_server_chat::ports::{ExternalSession, ScanOptions, SessionProjects};
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::external as claude;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_core::dirs;
use topics_server_dispatcher::ports::ResolvedProject;
use topics_server_providers::codex::external as codex;
use topics_server_providers::host::bins::Bins;
use topics_server_providers::host::codex::Server as CodexServer;
use topics_server_providers::host::HostContext;
use topics_server_shared::services::project_path_resolver::{
    build_project_candidates, canonical_project_for, CanonicalProjectDeps, CanonicalProjectRow, ProjectCandidate,
};
use topics_server_shared::services::project_store;
use topics_server_tasks::pure::board_base::project_id_for_path;

use super::super::DispatcherHost;
use super::{machine, not_wired, wait};
use crate::wire::project_reads::ProjectReads;
use crate::App;

/// `DISPATCH_WORKSPACE_DIR`.
pub(super) fn workspace_dir(app: &App) -> PathBuf {
    crate::wire::capacity::peaks::app_data_dir(app).join("workspace")
}

/// The name of this reader in [`ProjectReads`].
const READER: &str = "dispatcher";

/// `None` when the registered projects cannot be read: an empty list would be kept as
/// "no project" for the whole beat and park every board asked meanwhile.
fn candidates(host: &DispatcherHost) -> Option<Vec<ProjectCandidate>> {
    let registered: Vec<(String, String)> = host
        .app
        .ctx
        .db
        .read_blocking(|c| Ok(project_store::list(c, None)))
        .ok()
        .and_then(|r| r.map_err(|e| eprintln!("[dispatcher] projects: {e}")).ok())?
        .into_iter()
        .filter(|p| !p.path.is_empty())
        .map(|p| (p.path, p.id))
        .collect();
    let mut extra = host.column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''");
    extra.extend(host.column("SELECT DISTINCT cwd FROM terminal_sessions"));
    Some(build_project_candidates(&registered, &workspace_dir(&host.app).to_string_lossy(), &extra))
}

fn find(host: &DispatcherHost, project_id: &str) -> Option<ProjectCandidate> {
    host.app.services.find::<ProjectReads>().unwrap_or_default().find(READER, project_id, &host.app.ctx.home, &|| candidates(host))
}

/// A folder with `.git` and no row gets one, so isolation works for it.
pub(super) fn register(host: &DispatcherHost, path: &str) -> Option<String> {
    // Asked with a reader: an archived project is not among the candidates, so this runs
    // again at every resolve and must not take the writer or log a birth.
    let asked = path.to_string();
    let known = host.app.ctx.db.read_blocking(move |c| Ok(project_store::get_by_path(c, &asked)));
    if let Ok(Ok(Some(existing))) = known {
        return Some(existing.id);
    }
    let folder = path.to_string();
    let created = wait(host.app.ctx.db.write(move |c| {
        // Born between the read and the writer: nothing to say about it.
        if let Ok(Some(existing)) = project_store::get_by_path(c, &folder) {
            return Ok(Ok((existing.id, false)));
        }
        let name = Path::new(&folder).file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let mut slug = project_store::slugify(&name);
        if matches!(project_store::get_by_slug(c, &slug), Ok(Some(_))) {
            let suffix = to_base36(topics_server_core::js::now_ms());
            slug = format!("{slug}-{suffix}").chars().take(64).collect();
        }
        let input = project_store::NewProject { name: Some(name), slug, path: Some(folder), ..Default::default() };
        Ok(project_store::create_keeping_policies(c, &input).map(|p| (p.id, true)).map_err(|e| e.to_string()))
    }));
    match created {
        Ok(Ok(Ok((id, born)))) => {
            if born {
                println!("{}", topics_server_dispatcher::support::dispatcher_log_line(&format!("auto-registered project for worktree dispatch: {path}")));
            }
            Some(id)
        }
        other => {
            eprintln!("[dispatcher] project auto-register failed for {path}: {}", match other {
                Ok(Ok(Err(e))) => e,
                Ok(Err(e)) => e.to_string(),
                Err(e) => e,
                Ok(Ok(Ok(_))) => String::new(),
            });
            None
        }
    }
}

fn to_base36(mut n: i64) -> String {
    let mut out = Vec::new();
    while n > 0 {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
    }
    out.into_iter().rev().collect()
}

impl DispatcherHost {
    /// The folder of a board, without the owner and registration steps.
    pub(super) fn project_folder(&self, project_id: &str) -> Option<String> {
        find(self, project_id).map(|c| c.path)
    }

    pub(super) fn resolve(&self, project_id: &str) -> Option<ResolvedProject> {
        let found = find(self, project_id)?;
        let rows: Vec<CanonicalProjectRow> = self
            .app
            .ctx
            .db
            .read_blocking(|c| Ok(project_store::list(c, None)))
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default()
            .into_iter()
            .map(|p| CanonicalProjectRow { id: p.id, path: p.path, slug: Some(p.slug), parent_id: p.parent_id })
            .collect();
        let owner_of = |path: &str| -> Option<String> {
            let path = path.to_string();
            self.app
                .ctx
                .db
                .read_blocking(move |c| c.query_row("SELECT project_id FROM worktrees WHERE abs_path = ?", [path], |r| r.get::<_, Option<String>>(0)))
                .ok()
                .flatten()
        };
        let root = machine::worktrees_root(&self.prefs()).to_string_lossy().into_owned();
        let deps = CanonicalProjectDeps { git_facts: None, worktree_owner: Some(&owner_of), worktree_root: Some(&root) };
        // A worktree is never a project: the card runs on the project that owns the repository.
        let (path, mut store_id) = match canonical_project_for(&found.path, &rows, &deps) {
            Some(owner) if Some(&owner.id) != found.project_store_id.as_ref() => (owner.path.clone(), Some(owner.id.clone())),
            _ => (found.path, found.project_store_id),
        };
        if store_id.as_deref().is_none_or(str::is_empty) && Path::new(&path).join(".git").exists() {
            store_id = register(self, &path);
            self.app.services.find::<ProjectReads>().unwrap_or_default().forget();
        }
        Some(ResolvedProject { path, project_store_id: store_id })
    }

    /// Active outside sessions at or under `path`.
    pub(super) fn outside_sessions(&self, path: &str) -> Vec<Value> {
        let Some(census) = self.census() else {
            // Without the census nobody knows whether a person works there: an
            // in-place board waits, and the card says why.
            return vec![json!({ "cwd": format!("{path} ({})", not_wired("server-chat::ExternalSessionsService (claude tracker)")), "branch": null })];
        };
        census.active_at(path).into_iter().map(|s| json!({ "cwd": s.cwd, "branch": s.branch })).collect()
    }

    pub(in crate::wire::dispatcher) fn census(&self) -> Option<Arc<ExternalSessionsService>> {
        if let Some(found) = self.app.services.find::<ExternalSessionsService>() {
            return Some(found);
        }
        // Without the roster our own sessions would read as strangers.
        self.app.services.find::<Tracker>()?;
        let opts = CensusOptions {
            projects_dir: self.app.ctx.home.join(".claude").join("projects"),
            worktree_root: machine::worktrees_root(&self.prefs()),
            ..Default::default()
        };
        let census = Arc::new(ExternalSessionsService::new(Box::new(Census::new(&self.app)), opts));
        self.app.services.put(census.clone());
        Some(census)
    }
}

struct Projects;

impl SessionProjects for Projects {
    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String> {
        claude::resolve_owning_project(cwd, candidates)
    }
    fn project_id(&self, path: &str) -> String {
        project_id_for_path(path)
    }
    fn is_alive(&self, pid: f64) -> bool {
        use topics_server_machine::heavy_slot::Machine;
        topics_server_machine::pressure::System::default().alive(pid as i64)
    }
}

/// Weak: the census lives in the registry of the app it reads.
struct Census {
    app: Weak<App>,
    providers: Vec<SessionProvider>,
}

impl Census {
    fn new(app: &Arc<App>) -> Self {
        let home = app.ctx.home.clone();
        let claude_scan = {
            let home = home.to_string_lossy().into_owned();
            SessionProvider {
                name: "claude-code",
                scan: Box::new(move |opts: &ScanOptions| {
                    let id_for = |p: &str| project_id_for_path(p);
                    let mut scan = claude::ScanOptions::new(&home, &opts.known_session_ids, &opts.candidate_paths, &id_for);
                    scan.worktree_root = opts.worktree_root.clone().unwrap_or_default();
                    scan.listing_max_age = opts.listing_max_age;
                    Ok(claude::scan_external_claude_sessions(&scan)
                        .into_iter()
                        .map(|s| ExternalSession {
                            session_id: s.session_id,
                            cwd: s.cwd,
                            project_path: s.project_path,
                            project_id: s.project_id,
                            branch: s.branch,
                            entrypoint: s.entrypoint,
                            last_activity_ms: s.last_activity_ms,
                            state: s.state.to_string(),
                            transcript_path: s.transcript_path,
                        })
                        .collect())
                }),
            }
        };
        let codex_scan = {
            let dir = codex::default_sessions_dir(&home);
            let context = HostContext {
                db: app.ctx.db.clone(),
                root: app.root.clone(),
                state_dir: dirs::state_dir(&app.root),
                data_dir: app.ctx.data_dir.clone(),
                home: home.clone(),
                topics_home: dirs::topics_home(),
                plugs: Arc::default(),
            };
            let server = CodexServer::new(context, Bins::new(app.ctx.db.clone()), Arc::new(|| None));
            SessionProvider {
                name: "codex",
                scan: Box::new(move |opts: &ScanOptions| {
                    let id_for = |p: &str| project_id_for_path(p);
                    let mut scan = codex::ScanOptions::new(dir.clone(), &id_for);
                    scan.known = opts.known_session_ids.clone();
                    scan.candidate_paths = opts.candidate_paths.clone();
                    Ok(codex::scan_sessions(&server, &scan)
                        .into_iter()
                        .map(|s| ExternalSession {
                            session_id: s.session_id,
                            cwd: s.cwd,
                            project_path: s.project_path,
                            project_id: s.project_id,
                            branch: s.branch,
                            entrypoint: s.entrypoint,
                            last_activity_ms: s.last_activity_ms,
                            state: s.state.to_string(),
                            transcript_path: s.transcript_path,
                        })
                        .collect())
                }),
            }
        };
        let providers = default_providers(claude_scan, codex_scan, home.join(".jcode").join("sessions"), Arc::new(Projects));
        Self { app: Arc::downgrade(app), providers }
    }

    fn app(&self) -> Result<Arc<App>, String> {
        self.app.upgrade().ok_or_else(|| "the server is stopping".to_string())
    }
}

impl CensusHost for Census {
    fn known_session_ids(&self) -> Result<Vec<String>, String> {
        let tracker = self.app()?.services.find::<Tracker>().ok_or("not wired: server-claude-code::Tracker")?;
        Ok(SessionTracker::list_sessions(&*tracker).into_iter().map(|s| s.claude_session_id).collect())
    }
    fn candidate_paths(&self) -> Result<Vec<String>, String> {
        let host = DispatcherHost { app: self.app()? };
        let known = host.app.services.find::<ProjectReads>().unwrap_or_default().candidates(READER, &|| candidates(&host)).unwrap_or_default();
        let paths: HashSet<String> = known.iter().map(|c| c.path.clone()).collect();
        Ok(paths.into_iter().collect())
    }
    fn project_id(&self, path: &str) -> String {
        project_id_for_path(path)
    }
    fn scan(&self, opts: &ScanOptions) -> Result<Vec<ExternalSession>, String> {
        Ok(scan_all_external_sessions(&self.providers, opts, &|line, error| eprintln!("[external-sessions] {line} {error}")))
    }
}

