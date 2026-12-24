//! The ports of the automatic merge, answered on [`LandingHost`].

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;

use topics_server_attention::notify::land as prepush;
use topics_server_attention::ports::{GitOutput, HookOutput, PrePushRunner};
use topics_server_landing::auto_merge::{declared_delivery_for, CrateSteps, DeclaredTask};
use topics_server_landing::ports::history::RepoReads;
use topics_server_landing::github::card_pull_request;
use topics_server_landing::github::merge_queue_graphql::{GithubQueue, QueuePort};
use topics_server_review::api::ci::{Gh, GithubPort, Spawn, Spawned};
use topics_server_shared::services::project_path_resolver::{build_project_candidates, resolve_project_path, AliasPathFinder};
use topics_server_shared::shared::migration_numbers;
use topics_server_system_around::integrations::ports::{CollisionRules, Git as CollisionGit, GitOut, SpecDoc};
use topics_server_system_around::integrations::realign_collisions;
use topics_server_worktrees::api as worktrees;

use super::*;

const INSTALL_LIMIT: Duration = Duration::from_secs(4 * 60);
const MIGRATIONS_DIR: &str = "server/db/migrations";

fn project_path(db: &Connection, project_id: &str) -> topics_server_core::rusqlite::Result<Option<String>> {
    db.query_row("SELECT path FROM projects WHERE id = ?1", [project_id], |r| r.get(0)).optional()
}

fn column(db: &Connection, sql: &str, id: &str) -> topics_server_core::rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([id], |r| r.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows.into_iter().flatten().filter(|v| !v.is_empty()).collect())
}

struct BoardHashes;

impl topics_server_shared::ports::BoardIds for BoardHashes {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
}

impl LandingHost {
    pub(super) fn read<T>(&self, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Answer<T> {
        self.ctx.db.read_blocking(query).map_err(|e| Thrown(e.to_string()))
    }

    /// `None` when the card is unknown or unreadable.
    pub(super) fn worktree_of(&self, task_id: &str) -> Answer<Option<topics_server_review::api::preview::PreviewWorktree>> {
        let host = super::super::review::hostname();
        self.read(|db| super::super::review::card_worktree(db, task_id, host.as_deref()))
    }

    /// Where the throwaway checkouts live: under the worktree root.
    fn worktree_root(&self) -> Answer<PathBuf> {
        let topics_home = topics_server_core::dirs::topics_home();
        let env = topics_server_projects::Env {
            home: self.ctx.home.clone(),
            worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok().filter(|d| !d.is_empty()),
            state_dir: topics_home.clone(),
            topics_home,
        };
        Ok(PathBuf::from(self.read(|db| Ok(topics_server_projects::worktree_root(&env, db)))?))
    }

    /// The checkout of a board: registered projects, the workspace, then the
    /// folders chats and terminals cite; an alias of one of them counts too.
    fn board_checkout(&self, board_project_id: &str) -> Answer<Option<String>> {
        let (registered, mut extra) = self.read(|db| {
            let registered = db
                .prepare("SELECT path, id FROM projects")?
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((registered, topics_server_system_around::product::projects::topic_project_paths_of(db)?))
        })?;
        // Best effort, as in Bun: a server without the table has no terminals.
        extra.extend(self.read(|db| column(db, "SELECT DISTINCT cwd FROM terminal_sessions WHERE cwd != ?1", "")).unwrap_or_default());
        let workspace = self.ctx.data_dir.join("workspace");
        let candidates = build_project_candidates(&registered, &workspace.to_string_lossy(), &extra);
        let mut aliases = AliasPathFinder::new(&self.ctx.home.to_string_lossy());
        Ok(resolve_project_path(&BoardHashes, board_project_id, &candidates, |path| aliases.alias_paths_of(path)).map(|c| c.path))
    }

    fn github_queue(&self) -> GithubQueue {
        let state = self.app.upgrade().map(|app| dirs::state_dir(&app.root)).unwrap_or_else(|| self.ctx.data_dir.clone());
        let file = Arc::new(QueueFile(state.join(".state").join("merge-queue.json")));
        GithubQueue { runner: self.runner.clone(), modes: Arc::new(MergeQueue::new(self.runner.clone(), file)) }
    }

    /// The steps the landing crate wrote, on git that signs what it commits.
    fn steps(&self) -> CrateSteps {
        let signing: Arc<dyn Runner> = Arc::new(SigningRunner { runner: self.runner.clone(), identity: Arc::new(self.clone()) });
        let gh = Gh { spawn: Arc::new(RunnerCalls(self.runner.clone())), home: self.app.upgrade().map(|a| a.root.to_string_lossy().into_owned()).unwrap_or_default() };
        CrateSteps {
            runner: signing,
            repos: Arc::new(GitRepos(self.clone())),
            github: Arc::new(Pulls { host: self.clone(), gh }),
            queue: Arc::new(self.github_queue()),
        }
    }
}

// ---- GitHub ----

/// The landing's runner behind review's `gh` calls.
struct RunnerCalls(Arc<BoundedRunner>);

impl Spawn for RunnerCalls {
    fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        Box::pin(async move {
            let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
            let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
            let out = self.0.run(&Command { argv: &argv, cwd: Some(cwd), env: &env, stdin: None, timeout: Duration::from_millis(cap_ms) });
            Spawned { code: i64::from(out.code), out: out.stdout, err: out.stderr }
        })
    }
}

struct Pulls {
    host: LandingHost,
    gh: Gh,
}

impl Pulls {
    fn ask<T: Send>(&self, call: impl Future<Output = Got<T>> + Send) -> Got<T> {
        self.host.wait(call)?
    }
}

fn number(pr: u64) -> Got<i64> {
    i64::try_from(pr).map_err(|_| format!("not a pull request number: {pr}"))
}

fn positive(pr: i64) -> Got<u64> {
    u64::try_from(pr).ok().filter(|n| *n > 0).ok_or_else(|| format!("not a pull request number: {pr}"))
}

impl GithubPulls for Pulls {
    fn repo(&self, cwd: &str) -> Got<String> {
        self.ask(self.gh.repo(cwd))
    }
    fn push(&self, cwd: &str, sha: &str, branch: &str, lease: Option<&str>) -> Got<Pushed> {
        self.ask(self.gh.push(cwd, sha, branch, lease)).map(|done| match done {
            topics_server_review::api::ci::Pushed::Done => Pushed::Pushed,
            topics_server_review::api::ci::Pushed::NonFastForward => Pushed::NonFastForward,
        })
    }
    fn remote_head(&self, cwd: &str, branch: &str) -> Got<Option<String>> {
        self.ask(self.gh.remote_head(cwd, branch))
    }
    fn contains(&self, cwd: &str, sha: &str, of: &str) -> Got<bool> {
        self.ask(self.gh.contains(cwd, sha, of))
    }
    fn open_pull_request(&self, cwd: &str, repo: &str, branch: &str) -> Got<Option<OpenPull>> {
        let Some(open) = self.ask(self.gh.open_pull_request(cwd, repo, branch))? else { return Ok(None) };
        Ok(Some(OpenPull { number: positive(open.number)?, head_ref_oid: open.head_ref_oid, base_ref_oid: open.base_ref_oid }))
    }
    fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Got<u64> {
        positive(self.ask(self.gh.draft_pull_request(cwd, repo, branch, title, body))?.number)
    }
    fn mark_ready(&self, cwd: &str, repo: &str, pr: u64) -> Got<()> {
        self.ask(self.gh.mark_ready(cwd, repo, number(pr)?))
    }
    fn enable_auto_merge(&self, cwd: &str, repo: &str, pr: u64, subject: &str, queue: bool) -> Got<()> {
        self.ask(self.gh.enable_auto_merge(cwd, repo, number(pr)?, subject, queue))
    }
    fn disable_auto_merge(&self, cwd: &str, repo: &str, pr: u64) -> Got<()> {
        self.ask(self.gh.disable_auto_merge(cwd, repo, number(pr)?))
    }
    fn pull_request_state(&self, cwd: &str, repo: &str, pr: u64) -> Got<PullStatus> {
        let state = self.ask(self.gh.pull_request_state(cwd, repo, number(pr)?))?;
        Ok(PullStatus {
            is_draft: state.is_draft,
            merged: state.merged,
            merge_commit: state.merge_commit,
            checks_pending: state.checks_pending,
            checks_green: state.checks_green,
        })
    }
}

// ---- what git says about a branch ----

/// `server-worktrees` behind the landing's question port. "Cannot tell" is never
/// answered as "on main".
struct GitRepos(LandingHost);

fn status_of(status: worktrees::CommitStatus) -> CommitStatus {
    match status {
        worktrees::CommitStatus::Gone => CommitStatus::Gone,
        worktrees::CommitStatus::Merged => CommitStatus::Merged,
        worktrees::CommitStatus::Unmerged => CommitStatus::Unmerged,
        worktrees::CommitStatus::Empty => CommitStatus::Empty,
        worktrees::CommitStatus::Reverted => CommitStatus::Reverted,
    }
}

fn against(main_ref: &str) -> worktrees::OwnCommitsOptions<'_> {
    worktrees::OwnCommitsOptions { main_ref, ..Default::default() }
}

impl RepoReads for GitRepos {
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        worktrees::list_own_commits(Path::new(repo), branch, &against(main_ref))
    }
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool> {
        worktrees::commit_is_ancestor(Path::new(repo), commit, main_ref)
    }
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus {
        // `Gone` reads as "cannot verify", which is what a failed git is.
        worktrees::commit_status_from_repo(Path::new(repo), Some(commit), main_ref).map_or(CommitStatus::Gone, status_of)
    }
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool {
        matches!(worktrees::branch_status_from_repo(Path::new(repo), Some(branch), "main"), Ok(worktrees::BranchState::Merged))
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        worktrees::branch_exists_in_repo(Path::new(repo), Some(branch)).unwrap_or(false)
    }
    fn published_main_ref(&self, repo: &str) -> String {
        // An empty ref makes every later question fail.
        worktrees::published_main_ref(Path::new(repo)).unwrap_or_default()
    }
    fn change_undone_on(&self, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        worktrees::change_undone_on(Path::new(repo), base, tip, main_ref).ok().flatten()
    }
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
        let board = self.0.app.upgrade()?.services.find::<Board>()?;
        topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main_ref)).map(|m| m.range)
    }
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool {
        worktrees::branch_content_is_on_main(Path::new(repo), branch, main_ref)
    }
    fn is_own_git_root(&self, dir: &str) -> bool {
        worktrees::is_own_git_root(Path::new(dir), false)
    }
    fn unique_source_files(&self, paths: &[String]) -> Vec<String> {
        worktrees::filter_unique_source_files(paths.iter().map(String::as_str))
    }
    fn exclude_stdin(&self, refs: &[String]) -> String {
        worktrees::exclude_stdin(refs)
    }
}

// ---- the card ----

impl MergeCard for LandingHost {
    fn resolve_task_merge(&self, task_id: &str) -> Answer<Option<TaskMergeTarget>> {
        let Some(worktree) = self.worktree_of(task_id)? else { return Ok(None) };
        let Some(branch) = worktree.branch_name.filter(|b| worktree.mode == "branch" && !b.is_empty()) else { return Ok(None) };
        let Some(repo_path) = self.read(|db| project_path(db, &worktree.project_id))?.filter(|p| !p.is_empty()) else { return Ok(None) };
        let default_branch = self.default_branch_of(&repo_path)?;
        Ok(Some(TaskMergeTarget { repo_path, branch, default_branch }))
    }
    fn default_branch_of(&self, repo: &str) -> Answer<String> {
        Ok(worktrees::integration_branch(Path::new(repo)))
    }
    fn declared_delivery(&self, task_id: &str) -> Answer<Option<DeclaredDelivery>> {
        let row = self.read(|db| {
            db.query_row("SELECT project_id, delivery_branch, prior_branch, past_delivery_branches FROM tasks WHERE id = ?1", [task_id], |r| {
                Ok(DeclaredTask {
                    project_id: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    delivery_branch: r.get(1)?,
                    prior_branch: r.get(2)?,
                    past_delivery_branches: r.get::<_, Option<String>>(3)?.map(|s| s.split_whitespace().map(str::to_owned).collect()),
                })
            })
            .optional()
        })?;
        let Some(task) = row else { return Ok(None) };
        // A checkout that cannot be looked up is "unresolved", which stops the land.
        let repo_path = self.board_checkout(&task.project_id).unwrap_or_else(|thrown| {
            eprintln!("[land] checkout non risolto per {task_id} {}", thrown.0); // allow-italian: the line Bun logs
            None
        });
        declared_delivery_for(self, &task, repo_path).map(Some)
    }
    /// Attempt branches, delivery pointers, the worktree's and those of the
    /// sub-agents of the card's chats: by registration, never by ancestry.
    fn own_branches(&self, task_id: &str) -> Answer<Vec<String>> {
        let worktree = self.worktree_of(task_id)?.and_then(|w| w.branch_name);
        let named = self.read(|db| {
            let mut named = column(db, "SELECT branch FROM task_attempts WHERE task_id = ?1 ORDER BY idx", task_id)?;
            for sql in ["SELECT delivery_branch FROM tasks WHERE id = ?1", "SELECT prior_branch FROM tasks WHERE id = ?1"] {
                named.extend(column(db, sql, task_id)?);
            }
            for past in column(db, "SELECT past_delivery_branches FROM tasks WHERE id = ?1", task_id)? {
                named.extend(past.split_whitespace().map(str::to_owned));
            }
            named.extend(worktree);
            let keys = column(db, "SELECT s.session_key FROM tasks t JOIN topics s ON s.id IN (t.assigned_topic_id, t.chat_id) WHERE t.id = ?1", task_id)?;
            for key in keys {
                named.extend(column(db, "SELECT branch FROM subagents WHERE parent_session_key = ?1", &key)?);
            }
            Ok(named)
        })?;
        let mut seen = HashSet::new();
        Ok(named.into_iter().filter(|b| !b.is_empty() && seen.insert(b.clone())).collect())
    }
    fn approved_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.read(|db| Ok(last_approval_at(db, task_id)))
    }
    fn forced_at(&self, task_id: &str) -> Answer<Option<String>> {
        self.read(|db| Ok(last_forced_approval_at(db, task_id)))
    }
}

impl GitIdentity for LandingHost {
    fn env_for(&self, cwd: &str) -> Vec<(String, String)> {
        topics_server_files::exec::identity_env(Path::new(cwd))
    }
}

impl Checkouts for LandingHost {
    fn landing_base(&self, repo: &str, main: &str) -> Answer<LandingBase> {
        let base = worktrees::resolve_landing_base_fresh(Path::new(repo), main);
        let fetch_error = Some(base.fetch_error).filter(|e| !e.is_empty());
        Ok(LandingBase { reference: base.reference, stale: base.stale, fetch_error })
    }
    fn scratch_dir(&self, kind: &str) -> Answer<String> {
        Ok(worktrees::scratch_dir(&self.worktree_root()?, kind).to_string_lossy().into_owned())
    }
    fn scratch_id(&self, parts: &[&str]) -> Answer<String> {
        Ok(worktrees::scratch_id(parts))
    }
    /// Refuses anything that is not a throwaway checkout under the worktree root.
    fn discard(&self, repo: &str, path: &str) -> Answer<()> {
        worktrees::discard_scratch(&self.worktree_root()?, Some(Path::new(repo)), Path::new(path)).map_err(Thrown)
    }
    fn registration_lost(&self, path: &str) -> Answer<bool> {
        Ok(worktrees::worktree_registration_lost(Path::new(path)))
    }
    fn has_no_git(&self, path: &str) -> Answer<bool> {
        Ok(worktrees::worktree_has_no_git(Path::new(path)))
    }
    fn is_own_git_root(&self, path: &str) -> Answer<bool> {
        Ok(worktrees::is_own_git_root(Path::new(path), false))
    }
    fn real_dirt_paths(&self, porcelain: &str) -> Answer<Vec<String>> {
        Ok(worktrees::real_dirt_paths(porcelain))
    }
}

// ---- commits ----

/// The id of a `### Requirement:` heading (`REQ_HEADING` of `scripts/pr-overlap-lib.ts`).
fn heading_id(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("### Requirement:")?.trim_start();
    let run = rest.find(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-')).unwrap_or(rest.len());
    (1..=run).rev().map(|n| &rest[..n]).find(|id| {
        let parts: Vec<&str> = id.split('-').collect();
        let digits = parts.last().is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
        let bounded = !rest[id.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_');
        parts.len() > 1 && digits && bounded && parts.iter().all(|p| !p.is_empty()) && id.starts_with(|c: char| c.is_ascii_uppercase())
    })
}

/// Only the `## ADDED Requirements` part of a delta spec.
fn added_section(text: &str) -> String {
    let mut inside = false;
    let mut out = Vec::new();
    for line in text.split('\n') {
        if let Some(title) = line.strip_prefix("## ") {
            let title = title.to_ascii_uppercase();
            inside = title.strip_prefix("ADDED").is_some_and(|r| !r.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'));
        } else if inside {
            out.push(line);
        }
    }
    out.join("\n")
}

/// The two rules of `scripts/pr-overlap-lib.ts` and `shared/migration-numbers.ts`.
struct Collisions;

impl CollisionRules for Collisions {
    fn req_id_collisions(&self, main_specs: &[SpecDoc], change_specs: &[SpecDoc]) -> Vec<String> {
        let mut errors = Vec::new();
        let mut on_main: Vec<(String, &str)> = Vec::new();
        for doc in main_specs {
            for id in doc.text.split('\n').filter_map(heading_id) {
                match on_main.iter().find(|(i, _)| i == id) {
                    Some((_, first)) => errors.push(format!("{id} definito due volte: {first} e {}", doc.path)), // allow-italian: refusal Bun writes
                    None => on_main.push((id.to_owned(), &doc.path)),
                }
            }
        }
        let mut added: Vec<(String, &str)> = Vec::new();
        for doc in change_specs {
            for id in added_section(&doc.text).split('\n').filter_map(heading_id) {
                if let Some((_, path)) = on_main.iter().find(|(i, _)| i == id) {
                    errors.push(format!("{id} aggiunto da {} ma esiste già in {path}", doc.path)); // allow-italian: refusal Bun writes
                }
                match added.iter_mut().find(|(i, _)| i == id) {
                    Some((_, prev)) if *prev != doc.path => errors.push(format!("{id} aggiunto sia da {prev} sia da {}", doc.path)), // allow-italian: refusal Bun writes
                    Some(_) => {}
                    None => added.push((id.to_owned(), &doc.path)),
                }
            }
        }
        errors
    }
    fn migrations_dir(&self) -> String {
        MIGRATIONS_DIR.into()
    }
    fn number_collisions(&self, mine: &[String], base: &[String]) -> Vec<(i64, Vec<String>)> {
        migration_numbers::find_number_collisions(mine, base).into_iter().map(|c| (c.version as i64, c.files)).collect()
    }
}

struct RunnerCollisionGit<'a>(&'a BoundedRunner);

impl CollisionGit for RunnerCollisionGit<'_> {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<GitOut, String> {
        let mut argv = vec!["git", "-C", cwd];
        argv.extend_from_slice(args);
        let out = self.0.run(&Command { argv: &argv, env, timeout: timeouts::QUERY, ..Command::default() });
        // A timeout or a git that did not start is no "no collision".
        match out.code {
            124 => Err("git timed out".into()),
            code => Ok(GitOut { code, stdout: out.stdout, stderr: out.stderr }),
        }
    }
}

impl CommitFacts for LandingHost {
    fn is_plain_branch(&self, name: &str) -> Answer<bool> {
        Ok(worktrees::is_plain_branch_name(name))
    }
    fn carried_branch(&self, delivery: Option<&str>, prior: Option<&str>) -> Answer<Option<String>> {
        Ok(worktrees::carried_branch(delivery, prior, &[]))
    }
    fn commit_is_in(&self, repo: &str, sha: &str, reference: &str) -> Answer<Option<bool>> {
        Ok(worktrees::commit_is_in(Path::new(repo), sha, reference))
    }
    fn commit_status(&self, repo: &str, sha: &str, main: &str) -> Answer<CommitStatus> {
        worktrees::commit_status_from_repo(Path::new(repo), Some(sha), main).map(status_of).map_err(Thrown)
    }
    fn content_is_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        Ok(worktrees::branch_content_is_on_main(Path::new(repo), reference, main))
    }
    fn content_was_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool> {
        Ok(worktrees::branch_content_was_on_main(Path::new(repo), reference, main))
    }
    fn other_local_branches(&self, repo: &str, branch: &str, main: &str, own_refs: &[String], own_prefixes: &[String]) -> Answer<Option<Vec<String>>> {
        let options = worktrees::OwnCommitsOptions { main_ref: main, others: None, own_refs, own_ref_prefixes: own_prefixes };
        Ok(worktrees::other_local_branches(Path::new(repo), branch, &options))
    }
    fn count_own_commits(&self, repo: &str, branch: &str, main: &str, others: &[String]) -> Answer<Option<i64>> {
        let options = worktrees::OwnCommitsOptions { others: Some(others), ..against(main) };
        Ok(worktrees::count_own_commits(Path::new(repo), branch, &options).and_then(|n| i64::try_from(n).ok()))
    }
    fn landed_merge_exists(&self, repo: &str, task_id: &str, main: &str) -> Answer<bool> {
        let Some(board) = self.app.upgrade().and_then(|app| app.services.find::<Board>()) else {
            return refuse("server-tasks::side::runs::landed_merge_range (no board)");
        };
        Ok(topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main)).is_some())
    }
    fn migration_collision(&self, repo: &str, branch: &str, main: &str) -> Answer<Option<String>> {
        let git = RunnerCollisionGit(&self.runner);
        realign_collisions::migration_number_collision(&git, &Collisions, repo, branch, main).map_err(Thrown)
    }
    fn spec_id_collision(&self, cwd: &str, reference: &str, main: &str) -> Answer<Option<String>> {
        let git = RunnerCollisionGit(&self.runner);
        realign_collisions::spec_id_collision(&git, &Collisions, cwd, reference, main).map_err(Thrown)
    }
    fn manifest_out_of_order(&self, manifest: &str) -> Answer<bool> {
        Ok(topics_server_system_around::housekeeping::manifest_order::manifest_out_of_order(manifest))
    }
}

fn occurrence_out(o: spec::RequirementOccurrence) -> RequirementOccurrence {
    RequirementOccurrence { id: o.id, title: o.title, id_start: o.id_start, id_end: o.id_end, heading_line: o.heading_line }
}

impl SpecIds for LandingHost {
    fn plan_duplicate_ids(&self, merged: &str, main: Option<&str>) -> Answer<Vec<DuplicatePlan>> {
        let plans = spec::plan_duplicate_ids(merged, main).into_iter().map(|plan| match plan {
            spec::DuplicatePlan::Renumber { id, new_id, branch_occurrence } => DuplicatePlan::Renumber { id, new_id, branch_occurrence: occurrence_out(branch_occurrence) },
            spec::DuplicatePlan::Ambiguous { id, free_id } => DuplicatePlan::Ambiguous { id, free_id },
        });
        Ok(plans.collect())
    }
    fn apply_renumber(&self, text: &str, o: &RequirementOccurrence, new_id: &str) -> Answer<String> {
        let o = spec::RequirementOccurrence { id: o.id.clone(), title: o.title.clone(), id_start: o.id_start, id_end: o.id_end, heading_line: o.heading_line.clone() };
        Ok(spec::apply_renumber(text, &o, new_id))
    }
    fn rewrite_references(&self, text: &str, old_id: &str, new_id: &str, owned: &[usize], collapsed: &[usize]) -> Answer<Option<String>> {
        let lines = |all: &[usize]| all.iter().filter_map(|n| i64::try_from(*n).ok()).collect();
        let done = spec::rewrite_id_references(text, old_id, new_id, &lines(owned), &lines(collapsed));
        Ok((!done.ambiguous).then_some(done.text))
    }
}

impl ProjectTools for LandingHost {
    fn missing_package_manager(&self, dir: &str) -> Answer<Option<String>> {
        Ok(project_scripts::missing_package_manager(dir, |bin| self.runner.which(bin)))
    }
    fn run_script_argv(&self, dir: &str, args: &[&str]) -> Answer<Vec<String>> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        Ok(project_scripts::run_script_argv(Path::new(dir), &args))
    }
    fn install_dependencies(&self, dir: &str) -> Answer<InstallOutcome> {
        let done = worktrees::install_worktree_deps(Path::new(dir), INSTALL_LIMIT, |folder| {
            match project_scripts::missing_package_manager(&folder.to_string_lossy(), |bin| self.runner.which(bin)) {
                Some(missing) => Err(missing),
                None => Ok(project_scripts::install_argv(folder)),
            }
        });
        Ok(InstallOutcome { timed_out: done.timed_out, ok: Some(done.ok.into()), attempted: Some(done.attempted.into()) })
    }
    fn bundle_breakage(&self, dir: &str) -> Answer<Option<String>> {
        Ok(topics_server_system_around::housekeeping::bundle::bundle_breakage_reason(Path::new(dir)))
    }
}

impl PrePushRunner for LandingHost {
    fn git(&self, cwd: &Path, args: &[&str], timeout: Duration, identity: bool) -> GitOutput {
        let cwd = cwd.to_string_lossy();
        let added = if identity { self.env_for(&cwd) } else { Vec::new() };
        let env: Vec<(&str, &str)> = added.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let mut argv = vec!["git", "-C", &cwd];
        argv.extend_from_slice(args);
        let out = self.runner.run(&Command { argv: &argv, env: &env, timeout, ..Command::default() });
        GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr }
    }
    /// Any exit but 0 is a refusal: a hook that did not start answers 1 here.
    fn hook(&self, cwd: &Path, argv: &[String], stdin: &str, timeout: Duration) -> HookOutput {
        let cwd = cwd.to_string_lossy();
        let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
        let out = self.runner.run(&Command { argv: &argv, cwd: Some(&cwd), env: &[], stdin: Some(stdin), timeout });
        HookOutput { spawn_failed: false, exit_code: Some(out.code), stderr: out.stderr, spawn_error: None }
    }
}

impl MergeMessages for LandingHost {
    fn neutralize_refused(&self, cwd: &str, neutral: &str) -> Answer<bool> {
        Ok(prepush::neutralize_refused_merge_message(self, Path::new(cwd), neutral))
    }
    fn refused(&self, cwd: &str, parent: &str, message: &str) -> Answer<bool> {
        Ok(prepush::merge_message_refused(self, Path::new(cwd), parent, message))
    }
}

impl LandingHost {
    /// `owner/name` of the checkout's origin.
    pub(super) fn repo(&self, cwd: &str) -> Answer<Got<String>> {
        let out = self.runner.git(cwd, &["remote", "get-url", "origin"], timeouts::QUERY);
        if out.code != 0 {
            return Ok(Err(out.stderr.trim().to_string()));
        }
        Ok(repo_from_remote(out.stdout.trim()).ok_or_else(|| "origin is not a GitHub repository".to_string()))
    }
}

impl QueueDoor for LandingHost {
    fn requeue_state(&self, cwd: &str, pr: u64) -> Answer<Option<Got<RequeueFacts>>> {
        let slug = self.repo(cwd)?.unwrap_or_default();
        Ok(Some(self.github_queue().requeue_state(cwd, &slug, pr)))
    }
    fn enqueue(&self, cwd: &str, id: &str, head: &str) -> Answer<Got<String>> {
        Ok(self.github_queue().enqueue(cwd, id, head).map(|()| String::new()))
    }
    fn merge_queue_hold(&self, repo: &str, branch: &str, tip: Option<&str>, rearm: &Rearm<'_>) -> Answer<Option<QueueHold>> {
        Ok(card_pull_request::merge_queue_hold(self.runner.as_ref(), repo, &self.repo(repo)?, branch, tip, rearm))
    }
    fn merged_of(&self, cwd: &str, branch: &str) -> Answer<Got<Vec<QueuedPullRequest>>> {
        let slug = match self.repo(cwd)? {
            Ok(slug) => slug,
            Err(why) => return Ok(Err(why)),
        };
        let got = fetch_merged_pull_requests(self.runner.as_ref(), cwd, &slug, branch, timeouts::QUERY);
        Ok(got.map(|pulls| {
            pulls
                .into_iter()
                .filter_map(|pr| {
                    Some(QueuedPullRequest {
                        number: u64::try_from(pr.number?).ok()?,
                        state: match pr.state {
                            PullRequestState::Merged => PullState::Merged,
                            PullRequestState::Closed => PullState::Closed,
                            PullRequestState::Open => PullState::Open,
                        },
                        merge_commit: pr.merge_commit,
                        head_ref_oid: pr.head_ref_oid,
                        armed: false,
                        dequeued: false,
                        dequeues: 0,
                        into_default: pr.into_default == Some(true),
                    })
                })
                .collect()
        }))
    }
}

impl LandingSteps for LandingHost {
    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>> {
        self.steps().undo_merge(merge)
    }
    fn attribution(&self, repo: &str, branch: &str, base: &str, exclude: &[String]) -> Answer<AttributionReading> {
        self.steps().attribution(repo, branch, base, exclude)
    }
    fn last_look(&self, look: LastLook<'_>) -> Answer<Option<LastLookStop>> {
        self.steps().last_look(look)
    }
    fn content_proof(&self, repo: &str, sha: &str, main: &str, task_id: &str) -> Answer<Option<OnMainProof>> {
        self.steps().content_proof(repo, sha, main, task_id)
    }
    fn merged_pull_request_carries(&self, got: &Got<Vec<QueuedPullRequest>>, sha: &str, is_ancestor: IsAncestor<'_>) -> Answer<bool> {
        self.steps().merged_pull_request_carries(got, sha, is_ancestor)
    }
    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr> {
        self.steps().land_via_pull_request(request)
    }
    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String> {
        self.steps().requeue_note(pr, requeued)
    }
    fn photograph_work(&self, cwd: &str, task_id: &str) -> Answer<Option<String>> {
        self.steps().photograph_work(cwd, task_id)
    }
    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance> {
        self.steps().precheck_live_checkout(cwd, theirs)
    }
    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance> {
        self.steps().advance_live_checkout(cwd, target)
    }
}

// ---- where a card's delivery is ----

impl DeliveryBranchDeps for LandingHost {
    fn worktree_of_task(&self, task_id: &str) -> Option<branch_ref::DeliveryWorktree> {
        let worktree = self.worktree_of(task_id).ok().flatten()?;
        let mode = match worktree.mode.as_str() {
            "branch" => branch_ref::WorktreeMode::Branch,
            "reuse" => branch_ref::WorktreeMode::Reuse,
            _ => branch_ref::WorktreeMode::Detached,
        };
        Some(branch_ref::DeliveryWorktree { mode, branch_name: worktree.branch_name, project_id: worktree.project_id, abs_path: worktree.abs_path })
    }
    fn store_repo_path(&self, project_id: &str) -> Option<String> {
        self.read(|db| project_path(db, project_id)).ok().flatten()
    }
    fn recorded_delivery(&self, task_id: &str) -> Option<branch_ref::RecordedDelivery> {
        let read = |db: &Connection| {
            db.query_row("SELECT project_id, delivery_branch FROM tasks WHERE id = ?1", [task_id], |r| {
                Ok(branch_ref::RecordedDelivery { project_id: r.get::<_, Option<String>>(0)?.unwrap_or_default(), delivery_branch: r.get(1)? })
            })
            .optional()
        };
        self.read(read).ok().flatten()
    }
    fn board_repo_path(&self, board_project_id: &str) -> Option<String> {
        self.board_checkout(board_project_id).ok().flatten()
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        self.runner.git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")], timeouts::QUERY).code == 0
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as Program;
    use std::sync::atomic::{AtomicU32, Ordering};

    use topics_server_landing::auto_merge::AutoMergeResult;

    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            // Not the temporary folder: a worktree root in there is refused, and the real one of the user would be used.
            let base = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let path = base.join(format!("wire-merge-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            std::fs::create_dir_all(&path).unwrap();
            Self(topics_server_core::paths::real(&path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn app(folder: &Folder) -> Arc<App> {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    }

    fn sql(app: &Arc<App>, statements: String) {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Program::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    fn commit(dir: &Path, file: &str, text: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-qm", file]);
    }

    /// `main` with one commit and `topics/card` adding `card.txt`, checked out on `main`;
    /// a delivered card of it, and throwaway checkouts inside the folder.
    fn delivered(folder: &Folder) -> (Arc<App>, PathBuf) {
        let app = app(folder);
        let repo = folder.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "core.autocrlf", "false"]);
        git(&repo, &["config", "user.name", "t"]);
        git(&repo, &["config", "user.email", "t@example.invalid"]);
        commit(&repo, "work.txt", "one\n");
        git(&repo, &["switch", "-qc", "topics/card"]);
        commit(&repo, "card.txt", "card\n");
        git(&repo, &["switch", "-q", "main"]);
        let path = repo.to_string_lossy();
        let board = topics_server_usage::projects::project_id_for_path(&path);
        let root = folder.0.join("worktrees");
        sql(
            &app,
            format!(
                "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
                 INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
                   VALUES ('t1','{board}','x','x','x','topics/card','{}','review');
                 INSERT OR IGNORE INTO app_settings (id) VALUES (1);
                 UPDATE app_settings SET worktree_root = '{}' WHERE id = 1;",
                git(&repo, &["rev-parse", "topics/card"]),
                root.display()
            ),
        );
        let used = app.services.get::<LandingDesk>().host.worktree_root().unwrap();
        assert!(used.starts_with(&root), "never the real root of the user: {}", used.display());
        (app, repo)
    }

    async fn land(app: &Arc<App>) -> Result<AutoMergeResult, String> {
        let desk = app.services.get::<LandingDesk>();
        tokio::task::spawn_blocking(move || desk.auto_merge.try_merge("t1", "A card", None).map_err(|t| t.0)).await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_delivered_branch_lands_on_main() {
        let folder = Folder::new("land");
        let (app, repo) = delivered(&folder);
        let card = git(&repo, &["rev-parse", "topics/card"]);
        let got = land(&app).await;
        assert!(Program::new("git").args(["merge-base", "--is-ancestor", &card, "main"]).current_dir(&repo).status().unwrap().success(), "{got:?}");
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "card\n");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_base_that_cannot_be_fetched_merges_nothing() {
        let folder = Folder::new("stale");
        let (app, repo) = delivered(&folder);
        let origin = folder.0.join("origin.git");
        git(&folder.0, &["clone", "-q", "--bare", repo.to_str().unwrap(), origin.to_str().unwrap()]);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["fetch", "-q", "origin"]);
        std::fs::remove_dir_all(&origin).unwrap();
        let main = git(&repo, &["rev-parse", "main"]);
        let got = land(&app).await;
        assert_eq!(git(&repo, &["rev-parse", "main"]), main, "{got:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_merge_a_person_is_resolving_is_left_alone() {
        let folder = Folder::new("merging");
        let (app, repo) = delivered(&folder);
        git(&repo, &["switch", "-qc", "theirs"]);
        commit(&repo, "work.txt", "theirs\n");
        git(&repo, &["switch", "-q", "main"]);
        commit(&repo, "work.txt", "ours\n");
        assert!(!Program::new("git").args(["merge", "theirs"]).current_dir(&repo).output().unwrap().status.success());
        std::fs::write(repo.join("work.txt"), "resolved by hand\n").unwrap();
        let main = git(&repo, &["rev-parse", "HEAD"]);
        let got = land(&app).await;
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), main, "{got:?}");
        assert_eq!(std::fs::read_to_string(repo.join("work.txt")).unwrap(), "resolved by hand\n");
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    #[tokio::test]
    async fn discard_reaches_only_throwaway_checkouts() {
        let folder = Folder::new("discard");
        let (app, repo) = delivered(&folder);
        let host = app.services.get::<LandingDesk>().host.clone();
        let outside = folder.0.join("worktrees").join("card-worktree");
        std::fs::create_dir_all(&outside).unwrap();
        let dir = repo.to_string_lossy();
        for path in [&repo, &outside] {
            assert!(host.discard(&dir, path.to_str().unwrap()).is_err());
            assert!(path.exists());
        }
        let scratch = PathBuf::from(host.scratch_dir("land").unwrap()).join("abc");
        assert!(scratch.starts_with(folder.0.join("worktrees")));
        std::fs::create_dir_all(&scratch).unwrap();
        host.discard(&dir, scratch.to_str().unwrap()).unwrap();
        assert!(!scratch.exists());
    }

    #[test]
    fn a_requirement_id_taken_twice_is_named() {
        let doc = |path: &str, text: &str| SpecDoc { path: path.into(), text: text.into() };
        let main = [doc("a", "### Requirement: AB-01 — x")];
        let change = [doc("c", "## ADDED Requirements\n### Requirement: AB-01 y\n## MODIFIED Requirements\n### Requirement: AB-01 z")];
        assert_eq!(Collisions.req_id_collisions(&main, &change), ["AB-01 aggiunto da c ma esiste già in a"]); // allow-italian: refusal Bun writes
    }
}
