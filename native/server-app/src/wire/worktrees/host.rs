//! What the worktree ports ask of this server: the projects, the worktree
//! settings, who is inside a folder, and the few git questions. Neighbours are
//! found in the registry when asked. An answer that protects work refuses
//! ("somebody is there", "dirt unknown") when it cannot tell.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_chat::external::external_sessions::{CensusHost, CensusOptions, ExternalSessionsService};
use topics_server_chat::external::external_sessions_registry::{default_providers, scan_all_external_sessions, SessionProvider};
use topics_server_chat::ports::{ExternalSession, ScanOptions, SessionProjects};
use topics_server_claude_code::session::external as claude_external;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_core::{dirs, js};
use topics_server_fleet::api::commands::Commands;
use topics_server_prompt::service::PromptService;
use topics_server_providers::codex::external as codex_external;
use topics_server_providers::host::bins::Bins;
use topics_server_providers::host::codex::Server as CodexServer;
use topics_server_providers::host::{HostContext, Plugs};
use topics_server_review::ci::api::{github_gate, Lane};
use topics_server_shared::services::app_settings::{get_app_settings, AppSettings};
use topics_server_system_around::integrations::change_undone;
use topics_server_system_around::integrations::ports::{Git, GitOut};
use topics_server_tasks::side::cards::worktree_discard;
use topics_server_terminals::api::TerminalsHandle;
use topics_server_worktrees::api::{
    self as wt, clamp_into, run_git, BranchState, ProjectRow, TaskStatus,
};
use topics_server_worktrees::cleanup::disk::{parse_date, process_env};
use topics_server_worktrees::ports::{BranchPorts, Dirt, KnownProject, OwnIgnored, OwnedScript, TaskRef, WorktreePorts};

use crate::App;

/// The Settings value as the root is stored; `None` when empty or refused.
fn root_setting_in(db: &topics_server_core::Db) -> Option<String> {
    let settings: AppSettings = db.read_blocking(|c| Ok(get_app_settings(c))).unwrap_or_default();
    let raw = settings.worktree_root.filter(|r| !r.trim().is_empty())?;
    wt::normalize_worktree_root(&raw, &wt::Machine::this()).map(|p| p.to_string_lossy().into_owned())
}

/// The environment, then the setting, then `<topics home>/worktrees`. Needs no
/// runtime, unlike [`Neighbours`]: a plain thread may ask.
pub(crate) fn worktree_root_in(db: &topics_server_core::Db) -> PathBuf {
    wt::worktree_root_dir(&process_env, root_setting_in(db).as_deref())
}

/// Most the worktrees may hold in blocks of their own, in GB.
/// `TOPICS_WORKTREES_MAX_GB` changes it, 0 switches it off.
const DISK_CAP_GB: u64 = 40;

fn disk_cap(written: Option<String>) -> Option<u64> {
    let gb = written.and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(DISK_CAP_GB);
    (gb > 0).then(|| gb.saturating_mul(1 << 30))
}

/// A chat that spoke within this window still holds its worktree.
const CHAT_QUIET_MS: f64 = 10.0 * 60_000.0;

pub struct Neighbours {
    app: Weak<App>,
    pub db: topics_server_core::Db,
    runtime: Handle,
    external: OnceLock<Option<ExternalSessionsService>>,
}

impl Neighbours {
    /// Call on a thread of the runtime.
    pub fn new(app: &Arc<App>) -> Arc<Self> {
        Arc::new(Self { app: Arc::downgrade(app), db: app.ctx.db.clone(), runtime: Handle::current(), external: OnceLock::new() })
    }

    pub fn app(&self) -> Option<Arc<App>> {
        self.app.upgrade()
    }

    pub fn find<T: std::any::Any + Send + Sync>(&self) -> Option<Arc<T>> {
        self.app()?.services.find::<T>()
    }

    /// Runs a future from a blocking thread (never from an async one).
    pub fn block_on<T>(&self, future: impl std::future::Future<Output = T>) -> T {
        self.runtime.block_on(future)
    }

    pub fn read<T>(&self, f: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Result<T, String> {
        self.db.read_blocking(f).map_err(|e| e.to_string())
    }

    // ---- projects ----

    /// Every project; an unreadable table reads as none, so nothing is judged.
    pub fn projects(&self) -> Vec<KnownProject> {
        self.read(|db| {
            db.prepare("SELECT id, slug, path FROM projects")?
                .query_map([], |r| {
                    let text = |i: usize| r.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
                    Ok(KnownProject { id: text(0)?, slug: text(1)?, path: text(2)? })
                })?
                .collect()
        })
        .unwrap_or_else(|error| {
            eprintln!("[worktrees] projects: {error}");
            Vec::new()
        })
    }

    pub fn project(&self, id: &str) -> Option<KnownProject> {
        self.projects().into_iter().find(|p| p.id == id)
    }

    pub fn slugs(&self) -> HashSet<String> {
        self.projects().into_iter().map(|p| p.slug).collect()
    }

    // ---- settings and roots ----

    pub fn settings(&self) -> AppSettings {
        self.db.read_blocking(|c| Ok(get_app_settings(c))).unwrap_or_default()
    }

    /// The Settings value as the root is stored; `None` when empty or refused.
    pub fn root_setting(&self) -> Option<String> {
        root_setting_in(&self.db)
    }

    /// The environment, then the setting, then `<topics home>/worktrees`.
    pub fn root(&self) -> PathBuf {
        worktree_root_in(&self.db)
    }

    pub fn default_root(&self) -> PathBuf {
        wt::default_worktree_root_dir(&process_env)
    }

    pub fn owned_roots(&self, rows: &[String]) -> wt::OwnedRoots {
        wt::owned_worktree_roots(rows, &self.slugs(), &process_env, self.root_setting().as_deref())
    }

    /// The setting, then `TOPICS_WORKTREE_ABANDON_DAYS`, then the default.
    pub fn abandon_days(&self) -> f64 {
        let stored = self.settings().worktree_abandon_days.as_ref().map(Value::as_f64);
        let n = stored.unwrap_or_else(|| process_env("TOPICS_WORKTREE_ABANDON_DAYS").and_then(|v| v.trim().parse::<f64>().ok()));
        clamp_into(n, wt::ABANDON_DAYS) as f64
    }

    pub fn gc_settings(&self) -> wt::GcSettings {
        let settings = self.settings();
        let foreign = settings.gc_foreign.as_deref().filter(|m| wt::GC_FOREIGN_MODES.contains(m)).unwrap_or(wt::DEFAULT_GC_FOREIGN_MODE);
        // `saved_only` is the rule that was chosen, also while a round may only
        // list: the preview judges by it.
        let cleanup = super::gate::cleanup_mode_now(&self.db);
        wt::GcSettings {
            list_only: cleanup.mode == wt::GcMode::List,
            saved_only: cleanup.chosen == wt::GcMode::Saved,
            held: cleanup.held,
            first_round: cleanup.first_round,
            abandon_days: self.abandon_days(),
            gc_foreign: if foreign == "off" { wt::GcForeign::Off } else { wt::GcForeign::Merged },
            max_bytes: disk_cap(process_env("TOPICS_WORKTREES_MAX_GB")),
            max_per_project: clamp_into(settings.worktree_max_per_project.as_ref().and_then(Value::as_f64), wt::MAX_PER_PROJECT) as usize,
            quarantine_days: clamp_into(settings.worktree_quarantine_days.as_ref().and_then(Value::as_f64), wt::QUARANTINE_DAYS),
        }
    }

    // ---- who is inside ----

    /// The folders of the live terminals; `None` when nobody can say.
    pub fn terminal_cwds(&self) -> Option<Vec<String>> {
        Some(self.find::<TerminalsHandle>()?.0.live_cwds())
    }

    /// The processes Topics started and still running; `None` when nobody can say.
    pub fn scripts(&self) -> Option<Vec<OwnedScript>> {
        let listed = self.find::<Commands>()?.list_owned_scripts();
        Some(
            listed
                .iter()
                .filter_map(|s| {
                    let pid = u32::try_from(s["pid"].as_u64()?).ok()?;
                    Some(OwnedScript { pid, project_path: s["projectPath"].as_str()?.to_owned() })
                })
                .collect(),
        )
    }

    /// A chat mid-turn, or with a message in the last ten minutes. Unknown is yes.
    pub fn chat_active(&self, session_key: &str) -> bool {
        let Some(prompt) = self.find::<PromptService>() else { return true };
        if prompt.streams().is_streaming(session_key).is_some() {
            return true;
        }
        let times = self.read(|db| {
            db.query_row(
                "SELECT timestamp, streamed_at FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1",
                [session_key],
                |r| Ok([r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?]),
            )
            .optional()
        });
        match times {
            Ok(times) => {
                let latest = times.into_iter().flatten().flatten().filter_map(|t| parse_date(&t)).max();
                latest.is_some_and(|at| ((js::now_ms() - at) as f64) < CHAT_QUIET_MS)
            }
            Err(_) => true,
        }
    }

    /// A session Topics did not start is working at or under `path`. Also yes
    /// when the terminals, the processes or the census cannot be asked: the
    /// collector reads this as "somebody is there".
    pub fn external_active(&self, path: &str) -> bool {
        if self.find::<TerminalsHandle>().is_none() || self.find::<Commands>().is_none() {
            return true;
        }
        match self.external.get_or_init(|| self.census()) {
            Some(census) => !census.active_inside(path).is_empty(),
            None => true,
        }
    }

    /// Claude Code, jcode and Codex. No session id is taken as Topics' own, so
    /// ours count as somebody too: more protective, never less.
    fn census(&self) -> Option<ExternalSessionsService> {
        let app = self.app()?;
        let plugs = app.services.find::<Plugs>()?;
        let home = app.ctx.home.clone();
        let host = HostContext {
            db: app.ctx.db.clone(),
            root: app.root.clone(),
            state_dir: dirs::state_dir(&app.root),
            data_dir: app.ctx.data_dir.clone(),
            home: home.clone(),
            topics_home: dirs::topics_home(),
            plugs,
        };
        let codex = CodexServer::new(host, Bins::new(app.ctx.db.clone()), Arc::new(|| None));
        let claude = SessionProvider { name: "claude-code", scan: Box::new(|opts| Ok(scan_claude(opts))) };
        let codex_dir = codex_external::default_sessions_dir(&home);
        let codex = SessionProvider { name: "codex", scan: Box::new(move |opts| Ok(scan_codex(&codex, &codex_dir, opts))) };
        let providers = default_providers(claude, codex, home.join(".jcode").join("sessions"), Arc::new(AnyProject));
        let opts = CensusOptions { projects_dir: home.join(".claude").join("projects"), ..CensusOptions::default() };
        Some(ExternalSessionsService::new(Box::new(Census(providers)), opts))
    }

    // ---- the folder itself ----

    /// `worktreeDirtProbe`.
    pub fn dirt(&self, path: &Path) -> Dirt {
        if wt::worktree_registration_lost(path) {
            return Dirt { unregistered: true, ..Dirt::default() };
        }
        if wt::worktree_has_no_git(path) {
            return Dirt { no_git: true, ..Dirt::default() };
        }
        let status = wt::git(path, &["status", "--porcelain"]);
        if status.ok() {
            Dirt { ok: true, paths: wt::real_dirt_paths(&status.stdout), ..Dirt::default() }
        } else {
            Dirt::default()
        }
    }

    // ---- the card of a worktree ----

    /// `taskOfWorktree`.
    pub fn task_of(&self, worktree: &str) -> Result<Option<TaskRef>, String> {
        let found = self.read(|c| card_row_of(c, worktree))?;
        let Some((task_id, status, archived)) = found else { return Ok(None) };
        let status = match status.as_deref().unwrap_or("todo") {
            "backlog" => TaskStatus::Backlog,
            "todo" => TaskStatus::Todo,
            "in_progress" => TaskStatus::InProgress,
            "review" => TaskStatus::Review,
            "done" => TaskStatus::Done,
            other => return Err(format!("unknown task status '{other}'")),
        };
        Ok(Some(TaskRef { task_id, status, archived }))
    }

    /// `headStatusOfCheckout` of a checkout with no branch of its own.
    pub fn head_is_merged(self: &Arc<Self>, path: &Path, repo: &Path) -> bool {
        wt::head_status_of_checkout(&Checkouts(self.clone()), path, None, wt::Mode::Detached, Some(repo)) == BranchState::Merged
    }
}

/// The scanners ask only the owner of a folder, which the guard does not use.
struct AnyProject;

impl SessionProjects for AnyProject {
    fn owning_project(&self, _cwd: &str, _candidates: &[String]) -> Option<String> {
        None
    }
    fn project_id(&self, path: &str) -> String {
        path.to_owned()
    }
    /// A process that may be gone still holds its folder.
    fn is_alive(&self, _pid: f64) -> bool {
        true
    }
}

struct Census(Vec<SessionProvider>);

impl CensusHost for Census {
    fn known_session_ids(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn candidate_paths(&self) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn project_id(&self, path: &str) -> String {
        path.to_owned()
    }
    fn scan(&self, opts: &ScanOptions) -> Result<Vec<ExternalSession>, String> {
        Ok(scan_all_external_sessions(&self.0, opts, &|message, error| eprintln!("[external-sessions] {message} {error}")))
    }
}

fn scan_claude(opts: &ScanOptions) -> Vec<ExternalSession> {
    let id_for = |path: &str| path.to_owned();
    let found = claude_external::scan_external_claude_sessions(&claude_external::ScanOptions {
        projects_dir: opts.projects_dir.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        known_session_ids: &opts.known_session_ids,
        candidate_paths: &opts.candidate_paths,
        project_id_for: &id_for,
        worktree_root: String::new(),
        window_ms: opts.window_ms.unwrap_or(claude_external::DEFAULT_WINDOW_MS),
        active_ms: opts.active_ms.unwrap_or(claude_external::DEFAULT_ACTIVE_MS),
        now_ms: opts.now_ms.unwrap_or_else(|| js::now_ms() as f64),
        listing_max_age: opts.listing_max_age,
        fs: &claude_external::RealFs,
    });
    found
        .into_iter()
        .map(|s| ExternalSession {
            session_id: s.session_id,
            cwd: s.cwd,
            project_path: s.project_path,
            project_id: s.project_id,
            branch: s.branch,
            entrypoint: s.entrypoint,
            last_activity_ms: s.last_activity_ms,
            state: s.state.to_owned(),
            transcript_path: s.transcript_path,
        })
        .collect()
}

fn scan_codex(host: &CodexServer, dir: &Path, opts: &ScanOptions) -> Vec<ExternalSession> {
    let id_for = |path: &str| path.to_owned();
    let mut asked = codex_external::ScanOptions::new(dir.to_path_buf(), &id_for);
    asked.now_ms = opts.now_ms.unwrap_or(asked.now_ms);
    asked.active_ms = opts.active_ms.unwrap_or(asked.active_ms);
    asked.window_ms = opts.window_ms.unwrap_or(asked.window_ms);
    codex_external::scan_sessions(host, &asked)
        .into_iter()
        .map(|s| ExternalSession {
            session_id: s.session_id,
            cwd: s.cwd,
            project_path: s.project_path,
            project_id: s.project_id,
            branch: s.branch,
            entrypoint: s.entrypoint,
            last_activity_ms: s.last_activity_ms,
            state: s.state.to_owned(),
            transcript_path: s.transcript_path,
        })
        .collect()
}

/// The branch questions of this crate, answered by their owners.
pub struct Branches(pub Arc<Neighbours>);

struct RunGit;

impl Git for RunGit {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<GitOut, String> {
        let env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let out = run_git(Path::new(cwd), args, env, wt::LONG);
        Ok(GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
}

impl BranchPorts for Branches {
    fn github_turn(&self) -> Result<(), String> {
        self.0.block_on(github_gate().acquire(Lane::High))
    }
    fn change_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        change_undone::change_undone_on(&RunGit, &repo.to_string_lossy(), base, tip, main_ref)
    }
    fn some_hunk_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool> {
        change_undone::some_hunk_undone_on(&RunGit, &repo.to_string_lossy(), base, tip, main_ref, paths)
    }
    fn install_deps(&self, checkout: &Path) -> Result<(), String> {
        let argv = install_command(checkout)?;
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let run = topics_server_files::exec::Run { cwd: Some(checkout.to_path_buf()), ..Default::default() };
        match topics_server_files::exec::run(&argv, run, wt::INSTALL_TIMEOUT) {
            Ok(out) if out.ok() => Ok(()),
            Ok(out) => Err(format!("exit {:?}", out.code)),
            Err(error) => Err(error.to_string()),
        }
    }
    fn discard_worktree(&self, repo: Option<&Path>, path: &Path) {
        discard(repo, path);
    }
    fn drop_registrations_of(&self, repo: &Path, path: &Path) {
        worktree_discard::drop_registrations_of(repo, path);
    }
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf> {
        worktree_discard::worktree_repo_of(path)
    }
    fn scratch_dir(&self, kind: &str) -> PathBuf {
        self.0.root().join("_scratch").join(kind)
    }
    fn projects_inside_worktrees(&self, rows: &[ProjectRow], worktree_root: Option<&Path>) -> Vec<String> {
        use topics_server_shared::services::project_path_resolver as resolver;
        let rows: Vec<resolver::CanonicalProjectRow> = rows
            .iter()
            .map(|r| resolver::CanonicalProjectRow { id: r.id.clone(), path: r.path.clone(), slug: Some(r.slug.clone()), parent_id: r.parent_id.clone() })
            .collect();
        let root = worktree_root.map(|r| r.to_string_lossy().into_owned());
        let deps = resolver::CanonicalProjectDeps { worktree_root: root.as_deref(), ..Default::default() };
        resolver::projects_inside_worktrees(&rows, &deps).into_iter().map(|p| p.id.clone()).collect()
    }
    fn log(&self, message: &str) {
        println!("{message}");
    }
}

pub fn install_command(dir: &Path) -> Result<Vec<String>, String> {
    use topics_server_shared::server::project_scripts as scripts;
    match scripts::missing_package_manager(&dir.to_string_lossy(), scripts::which) {
        Some(why) => Err(why),
        None => Ok(scripts::install_argv(dir)),
    }
}

fn discard(repo: Option<&Path>, path: &Path) {
    let git = |repo: &Path, args: &[&str]| {
        run_git(repo, args, Vec::new(), wt::LONG);
    };
    worktree_discard::discard_worktree(&git, repo, path, &worktree_discard::delete_tree);
}

/// `refs/topics/archive/` and the tags of the Claude Code hook.
const ARCHIVE_PREFIXES: [&str; 2] = ["refs/topics/archive/", "refs/tags/archive/wt-"];

pub fn find_own_ignored(worktree: &Path, main: Option<&Path>) -> OwnIgnored {
    use topics_server_system_around::housekeeping::own_ignored as found;
    match found::find_own_ignored_file(worktree, main) {
        found::OwnIgnored::Unreadable => OwnIgnored::Unreadable,
        found::OwnIgnored::Found(None) => OwnIgnored::None,
        found::OwnIgnored::Found(Some(file)) => OwnIgnored::File(file),
    }
}

/// What the cleanup asks about one checkout.
pub struct Checkouts(pub Arc<Neighbours>);

impl WorktreePorts for Checkouts {
    fn is_precious(&self, name: &str) -> bool {
        topics_server_system_around::housekeeping::own_ignored::is_precious(name)
    }
    fn own_ignored(&self, worktree: &Path, main: Option<&Path>) -> OwnIgnored {
        find_own_ignored(worktree, main)
    }
    /// False when git cannot tell.
    fn already_archived(&self, repo: &Path, sha: &str) -> bool {
        if !(7..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return false;
        }
        let out = wt::git(repo, &["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/topics/archive", "refs/tags/archive"]);
        out.ok() && out.stdout.lines().any(|r| ARCHIVE_PREFIXES.iter().any(|p| r.starts_with(p)))
    }
    /// True only when the ref reads back as the tip of the branch.
    fn archive_branch(&self, repo: &Path, branch: &str, id: &str) -> bool {
        let tip = wt::git(repo, &["rev-parse", "--verify", &format!("refs/heads/{branch}^{{commit}}")]);
        let tip = tip.stdout.trim();
        let reference = format!("{}{id}", ARCHIVE_PREFIXES[0]);
        !tip.is_empty()
            && wt::git(repo, &["update-ref", &reference, tip]).ok()
            && wt::git(repo, &["rev-parse", "--verify", &reference]).stdout.trim() == tip
    }
    fn discard(&self, repo: Option<&Path>, path: &Path) -> Result<(), String> {
        discard(repo, path);
        match path.try_exists() {
            Ok(false) => Ok(()),
            _ => Err(format!("still on disk: {}", path.display())),
        }
    }
    fn repo_of(&self, path: &Path) -> Option<PathBuf> {
        worktree_discard::worktree_repo_of(path)
    }
    fn task_of(&self, worktree_id: &str) -> Result<Option<TaskRef>, String> {
        self.0.task_of(worktree_id)
    }
}

/// Id, status and archived flag of the card of a worktree: through the topic, else
/// the latest attempt not discarded.
pub(super) fn card_row_of(c: &Connection, worktree: &str) -> rusqlite::Result<Option<(String, Option<String>, bool)>> {
    let read = |r: &rusqlite::Row<'_>| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0));
    let topic: Option<String> = c.query_row("SELECT id FROM topics WHERE worktree_id = ? LIMIT 1", [worktree], |r| r.get(0)).optional()?;
    if let Some(topic) = topic {
        let found = c.query_row("SELECT id, status, archived FROM tasks WHERE assigned_topic_id = ? LIMIT 1", [topic], read).optional()?;
        if found.is_some() {
            return Ok(found);
        }
    }
    c.query_row(
        "SELECT t.id, t.status, t.archived FROM task_attempts a JOIN tasks t ON t.id = a.task_id \
         WHERE a.worktree_id = ? AND a.state <> 'discarded' ORDER BY a.created_at DESC LIMIT 1",
        [worktree],
        read,
    )
    .optional()
}

/// `killProcessTree`: the whole group, after the grace.
pub fn kill_tree(neighbours: &Neighbours, pid: u32, grace: Duration) {
    neighbours.block_on(topics_server_fleet::processes::tree::kill_process_tree(pid, grace, true));
}
