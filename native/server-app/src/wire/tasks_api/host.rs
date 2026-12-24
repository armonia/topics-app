//! The host options of the routes (`server/boot/tasks-router.ts`), land,
//! publish, diff and run leftovers.
//!
//! What is not translated yet answers `not_wired`, and `host_has` says no to
//! the doors behind it, so the routes skip them as they do in a Bun host that
//! does not wire them.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_tasks::pure::board_base::{is_agent_working, project_id_for_path};
use topics_server_tasks::pure::board_contract::{ci_verdict_missing, CheckRun};
use topics_server_tasks_api::{Answer, PortError};

use super::{arg, not_wired, Env};

mod card;
mod git;

/// Is this optional door really open? `hooks`, `preparePreview`,
/// `taskPublishBranch`, `taskReleasedDeliverySafe`, `taskBranchStatus`,
/// `deleteTaskWorktree`, `dispatcher` and `namingProvider` have nothing behind
/// them yet. The two kinds of waits are open once their area has built them.
fn host_has(env: &Env, door: &str) -> bool {
    match door {
        "workspaceDir" | "scheduledCards" | "hooks" | "taskPublishBranch" | "namingProvider" | "taskCheckoutRef" | "taskStrayBranches" | "taskWorkRef" | "taskWorktreeDirtProbe" | "integrationRepo" => true,
        "mailWaits" => env.app.services.find::<topics_server_attention::api::MailWaits>().is_some(),
        "prWaits" => env.app.services.find::<topics_server_review::api::ci::PrWaits>().is_some(),
        _ => false,
    }
}

/// Nothing here can run a hook yet (`server-shared::services::lifecycle_hooks`).
/// With no `task-deliver` hook declared Bun lets the delivery through; with one,
/// the delivery is refused rather than passed without running it.
fn deliver_hook_verdict() -> Value {
    let declared = std::fs::read_to_string(topics_server_core::dirs::topics_home().join("hooks.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|file| file["hooks"].as_array().map(|hooks| hooks.iter().any(|h| h["event"] == "task-deliver" && h["cmd"].as_str().is_some_and(|c| !c.trim().is_empty()))))
        .unwrap_or(false);
    if !declared {
        return json!({ "ok": true });
    }
    let reason = not_wired("server-shared::services::lifecycle_hooks (hooks.json declares a task-deliver hook)").message;
    json!({ "ok": false, "reason": reason })
}

/// `publishCardBranch`, as far as it goes without the push: `null` where Bun has
/// nothing to publish, a refusal where it would have pushed the branch.
fn publish_refusal(env: &Env, task_id: &str, timeout: &Value) -> Value {
    let row = read(env, |c| {
        c.query_row(
            "SELECT t.delivery_branch, t.delivery_commit FROM tasks t WHERE t.id = ?",
            [task_id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()
    })
    .flatten();
    let checkout = card::checkout_ref(env, task_id, timeout);
    let delivered = row.is_some_and(|(branch, commit)| branch.is_some() || commit.is_some());
    if !delivered && checkout.is_null() {
        return Value::Null;
    }
    let unpublished = checkout["cwd"].as_str().is_some_and(|cwd| {
        read(env, |c| c.query_row("SELECT publish_mode FROM projects WHERE path = ?", [cwd], |r| r.get::<_, Option<String>>(0)).optional())
            .flatten()
            .flatten()
            .is_some_and(|mode| mode == "none")
    });
    if unpublished {
        return Value::Null;
    }
    json!(not_wired("server-tasks::publish_delivery_branch").message)
}

/// `None`: not a port of this group.
pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    let text = |i: usize| arg(args, i).as_str().unwrap_or("").to_string();
    Some(match name {
        "host_has" => Ok(json!(host_has(env, &text(0)))),
        "list_project_dirs" => Ok(json!(selectable_project_dirs(env))),
        "workspace_dir" => Ok(json!(workspace_dir(env).to_string_lossy())),
        "worktree_ready" => Ok(worktree_ready(env, &text(0))),
        "stop_card_processes" => stop_processes(env, &text(0), false),
        "stop_topic_processes" => stop_processes(env, &text(0), true),
        "teardown_task_browser_state" => teardown_browser_state(env, text(0)),
        "teardown_preview" => Err(not_wired("server-review::PreviewManager::teardown")),
        // Bun never sets `stepTimeoutMs`: `null` is its own answer.
        "step_timeout_ms" => Ok(Value::Null),
        "prepare_preview" => Err(not_wired("server-review::PreviewManager::prepare_for_review")),
        // `opts.taskModelSnapshot?.() ?? null`: until the providers area registers a
        // snapshot there is no catalogue, and Bun then accepts any model name.
        "task_model_snapshot" => Ok(env.app.services.find::<topics_server_providers::registry::snapshot::SnapshotManager>().map_or(Value::Null, |m| m.snapshot())),
        "hooks_task_deliver" => Ok(deliver_hook_verdict()),
        "task_checkout_ref" => Ok(card::checkout_ref(env, &text(0), arg(args, 1))),
        "repo_root_for" => Ok(repo_root_for(env, arg(args, 0))),
        "task_stray_branches" => Ok(card::stray_branches(env, &text(0), arg(args, 1))),
        "task_work_ref" => Ok(card::work_ref(env, &text(0), arg(args, 1))),
        "task_publish_branch" => Ok(publish_refusal(env, &text(0), arg(args, 1))),
        "task_worktree_dirt_probe" => Ok(card::dirt_probe(env, &text(0), arg(args, 1))),
        "task_has_branch_attempt" => Ok(card::has_branch_attempt(env, &text(0))),
        "task_released_delivery_safe" => Err(not_wired("server-worktrees::branch_status_from_repo")),
        "task_branch_status" => Err(not_wired("server-worktrees::branch_status_from_repo")),
        "delete_task_worktree" => Err(not_wired("server-worktrees::delete_worktree")),
        "integration_repo" => Ok(card::delivery_ref(env, &text(0)).map_or(Value::Null, |r| json!(r.repo_path))),
        "read_pr_checks_now" => card::read_pr_checks_now(env, &text(0), &text(1)),
        "close_delivery" => card::close_delivery(env, arg(args, 0)),

        // ── Land, publish and diff ──
        "cut_live_turn" => cut_live_turn(env, arg(args, 0)),
        "enqueue_land" => Err(not_wired("server-landing::enqueue_land")),
        "land_direct" => Err(not_wired("server-landing::land_direct")),
        "enqueue_land_on_done" => Err(not_wired("server-landing::enqueue_land_on_done")),
        "hold_done_for_silent_ci" => hold_done_for_silent_ci(env, &text(0), &text(1)),
        "enter_ci_phase" => enter_ci_phase(env, &text(0), &text(1)),
        "after_delivery" => after_delivery(env, &text(0), &text(1)),
        // The land queue lives in memory and nothing here can put a card in it
        // (`enqueue_land` above): "no ticket" and "nothing pending" are what
        // Bun's empty queue answers.
        "land_when_settled" | "landing_status" => Ok(Value::Null),
        "landing_pending" => Ok(json!([])),
        "resolve_task_diff_range" => git::resolve_range(env, arg(args, 0)),
        "diff_file_patch" => Ok(git::file_patch(env, &text(0), &text(1), &text(2), arg(args, 3))),
        "diff_bundle" => Ok(git::diff_bundle(&text(0), &text(1), arg(args, 2).as_bool().unwrap_or(false))),
        "revs_of_range" => Ok(git::revs(env, &text(0), &text(1), arg(args, 2).as_bool().unwrap_or(false))),
        "serve_diff_blob" => git::serve_blob(env, arg(args, 0), &text(1), &text(2)),
        "run_git" => Ok(git::run_git_port(&text(0), arg(args, 1), arg(args, 2), arg(args, 3))),
        "list_own_commits" => Ok(json!(git::list_own_commits(&text(0), &text(1), arg(args, 2).as_str().unwrap_or("main")))),
        "merge_name_status" => Ok(git::merge_name_status(arg(args, 0))),
        "run_deploy_command" => run_deploy_command(&text(0), &text(1), arg(args, 2)),

        // ── Run leftovers ──
        "sweep_run_leftovers" => sweep_run_leftovers(&text(0), arg(args, 1)),
        "describe_leftovers" => describe_leftovers(arg(args, 0)),
        _ => return None,
    })
}

/// Waits for a future from a port (they run inside `spawn_blocking`).
fn block<F: Future>(future: F) -> Result<F::Output, PortError> {
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
    Ok(runtime.block_on(future))
}

/// One read; `None` (said in the log) when the database cannot answer.
fn read<T>(env: &Env, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
    env.app.ctx.db.read_blocking(query).map_err(|e| eprintln!("[tasks] database read: {e}")).ok()
}

fn column(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([], |r| r.get::<_, Option<String>>(0))?;
    Ok(rows.filter_map(Result::ok).flatten().filter(|s| !s.is_empty()).collect())
}

// ── Project folders (`services/project-path-resolver.ts`) ──

fn workspace_dir(env: &Env) -> PathBuf {
    env.app.ctx.data_dir.join("workspace")
}

/// `path.resolve` of an absolute path.
fn resolve_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `buildProjectCandidates`: registered projects, the workspace folders, then
/// the folders topics and terminals already name.
fn project_candidates(env: &Env) -> Vec<String> {
    let mut out = read(env, |c| column(c, "SELECT path FROM projects WHERE archived = 0 ORDER BY updated_at DESC")).unwrap_or_default();
    out.extend(topics_server_chat_api::topics::projects::workspace_projects(&workspace_dir(env)));
    // Two sources, each best effort on its own.
    let mut extra = read(env, |c| column(c, "SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''")).unwrap_or_default();
    extra.extend(read(env, |c| column(c, "SELECT DISTINCT cwd FROM terminal_sessions")).unwrap_or_default());
    out.extend(extra.iter().filter(|p| Path::new(p).is_absolute()).map(|p| resolve_path(Path::new(p)).to_string_lossy().into_owned()));
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

/// Config and tooling dot-dirs that are never projects (`NON_PROJECT_DOTDIR`,
/// `CLAUDE_HOME_NON_PROJECT`).
fn is_tooling_dir(path: &str) -> bool {
    const DOTDIRS: [&str; 12] = [".config", ".cache", ".local", ".npm", ".bun", ".cargo", ".rustup", ".ssh", ".vscode", ".cursor", ".git", ".Trash"];
    let parts: Vec<&str> = path.split('/').collect();
    parts.iter().enumerate().skip(1).any(|(i, part)| {
        DOTDIRS.contains(part)
            || *part == ".topics"
            || (*part == ".claude" && parts.get(i + 1).is_none_or(|next| ["", "worktrees", "projects", "plugins", "skills", "agents"].contains(next)))
    })
}

/// `listSelectableProjectDirs`.
fn selectable_project_dirs(env: &Env) -> Vec<String> {
    let workspace = resolve_path(&workspace_dir(env));
    let home = resolve_path(&env.app.ctx.home);
    project_candidates(env)
        .into_iter()
        .filter(|path| {
            if !Path::new(path).is_absolute() {
                return false;
            }
            let p = resolve_path(Path::new(path));
            if p == workspace.join("generale") || p.starts_with(workspace.join("tasks")) || p == home {
                return false;
            }
            if is_tooling_dir(&p.to_string_lossy()) || !p.exists() {
                return false;
            }
            // A folder inside the workspace must look like a project, not a husk of a run.
            p == workspace || !p.starts_with(&workspace) || topics_server_chat_api::topics::projects::looks_like_project(&p.to_string_lossy())
        })
        .collect()
}

/// The other addresses of one project: its real path and the symlinks left in
/// the two folders above it (`makeAliasPathFinder`).
fn alias_paths(path: &str, home: &Path, listings: &mut HashMap<PathBuf, Vec<(PathBuf, PathBuf)>>) -> Vec<PathBuf> {
    let Ok(real) = std::fs::canonicalize(path) else { return Vec::new() };
    let mut out = Vec::new();
    if real != Path::new(path) {
        out.push(real.clone());
    }
    let mut dir = real.parent().map(Path::to_path_buf);
    for _ in 0..2 {
        let Some(at) = dir.filter(|d| d != home && d.parent().is_some() && d.starts_with(home)) else { break };
        let links = listings.entry(at.clone()).or_insert_with(|| {
            std::fs::read_dir(&at)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_symlink()))
                .filter_map(|e| std::fs::canonicalize(e.path()).ok().map(|real| (e.path(), real)))
                .collect()
        });
        out.extend(links.iter().filter(|(_, target)| *target == real).map(|(link, _)| link.clone()));
        dir = at.parent().map(Path::to_path_buf);
    }
    out
}

/// `resolveProjectPath(boardId, buildProjectCandidates(…))`.
fn board_path(env: &Env, project_id: &str) -> Option<String> {
    let candidates = project_candidates(env);
    if let Some(found) = candidates.iter().find(|p| project_id_for_path(p) == project_id) {
        return Some(found.clone());
    }
    let mut listings = HashMap::new();
    candidates
        .iter()
        .find(|p| alias_paths(p, &env.app.ctx.home, &mut listings).iter().any(|a| project_id_for_path(&a.to_string_lossy()) == project_id))
        .cloned()
}

/// `worktreeReady` with `classifyWorktreeSource`.
fn worktree_ready(env: &Env, project_id: &str) -> Value {
    let Some(path) = board_path(env, project_id) else { return json!("no-git") };
    match std::fs::metadata(Path::new(&path).join(".git")) {
        Err(_) => json!("no-git"),
        Ok(git) if git.is_file() => json!("nested-worktree"),
        Ok(_) => json!(true),
    }
}

/// `repoRootForCard` of `boot/dispatch-prep.ts`.
fn repo_root_for(env: &Env, input: &Value) -> Value {
    if let Some(topic) = input["assignedTopicId"].as_str().filter(|t| !t.is_empty()) {
        let row = read(env, |c| {
            c.query_row(
                "SELECT w.abs_path, t.project_path FROM topics t LEFT JOIN worktrees w ON w.id = t.worktree_id WHERE t.id = ?",
                [topic],
                |r| Ok([r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?]),
            )
        });
        if let Some(found) = row.into_iter().flatten().flatten().find(|p| !p.is_empty() && Path::new(p).exists()) {
            return json!(found);
        }
    }
    let project = input["projectId"].as_str().filter(|p| !p.is_empty());
    json!(project.and_then(|p| board_path(env, p)).filter(|p| Path::new(p).exists()))
}

// ── Processes and browser state ──

/// `stopCardCommandProcesses` / `stopTopicProcessesAndPreview`: started, not awaited.
fn stop_processes(env: &Env, id: &str, topic: bool) -> Answer {
    let Some(commands) = env.app.services.find::<topics_server_fleet::api::commands::Commands>() else {
        return Err(not_wired("server-fleet::Commands::stop_command_processes"));
    };
    // TERM is out before the call returns; dropping the handles lets the rest run.
    drop(if topic { commands.stop_topic_command_processes(id) } else { commands.stop_card_command_processes(id) });
    if topic {
        eprintln!("[tasks] not wired: server-review::PreviewManager::teardown (preview of chat {id})");
    }
    Ok(Value::Null)
}

/// `teardownArchivedTaskBrowserState`.
fn teardown_browser_state(env: &Env, task_id: String) -> Answer {
    let ports = git::Run::new(env.app.clone());
    let report = block(env.app.ctx.db.write(move |c| Ok(topics_server_tasks::side::runs::tab_teardown::teardown_archived_task_browser_state(c, &ports, &task_id))))?
        .map_err(|e| PortError::new(e.to_string()))?
        .map_err(|e| PortError::new(e.to_string()))?;
    serde_json::to_value(report).map_err(|e| PortError::new(e.to_string()))
}

// ── Land ──

fn card_of(env: &Env, project_id: &str, task_id: &str) -> Result<Value, PortError> {
    let got = env.board().read(|svc| svc.get(task_id, Some(project_id))).map_err(|e| PortError::new(e.to_string()))?;
    serde_json::to_value(got).map(|v| v["task"].clone()).map_err(|e| PortError::new(e.to_string()))
}

/// `cutLiveTurn`. Only its "there is nothing to cut" answer can be given here:
/// a card with a live turn needs the abort, which is the land module's.
fn cut_live_turn(env: &Env, task: &Value) -> Answer {
    let id = task["id"].as_str().unwrap_or("").to_string();
    let running = read(env, |c| c.query_row("SELECT COUNT(*) FROM task_attempts WHERE task_id = ? AND state = 'running'", [&id], |r| r.get::<_, i64>(0)));
    let mut live = is_agent_working(task["dispatchState"].as_str()) || running.is_none_or(|n| n > 0);
    if let Some(topic) = task["assignedTopicId"].as_str().filter(|t| !t.is_empty() && !live) {
        let key = format!("topic:{}", topic.chars().take(8).collect::<String>());
        // The chat area knows the streams; when it cannot say, this cannot either.
        live = !super::call(env, "stream_of", vec![json!(key)])?.is_null();
    }
    if live {
        return Err(not_wired("server-landing::cut_live_turn"));
    }
    Ok(json!(false))
}

/// `createSilentDoneHold`: the cards it never holds are answered; the others
/// need the CI mode of the board and the landing proof.
fn hold_done_for_silent_ci(env: &Env, project_id: &str, task_id: &str) -> Answer {
    let task = card_of(env, project_id, task_id)?;
    if task["status"] != "review" || task["deliveryBranch"].as_str().is_none_or(str::is_empty) {
        return Ok(json!(false));
    }
    let checks: Option<Vec<CheckRun>> = serde_json::from_value(task["checks"].clone()).ok();
    if !ci_verdict_missing(task["checksState"].as_str(), checks.as_deref()) {
        return Ok(json!(false));
    }
    Err(not_wired("server-landing::hold_done_for_silent_ci"))
}

fn enter_ci_phase(env: &Env, project_id: &str, task_id: &str) -> Answer {
    let Some(phase) = env.app.services.find::<topics_server_review::api::ci::CiPhase>() else {
        return Err(not_wired("server-review::CiPhase::enter_ci_phase"));
    };
    let options = Default::default();
    Ok(json!(block(phase.enter_ci_phase(project_id, task_id, &options))?))
}

fn after_delivery(env: &Env, project_id: &str, task_id: &str) -> Answer {
    let Some(phase) = env.app.services.find::<topics_server_review::api::ci::CiPhase>() else {
        return Err(not_wired("server-review::CiPhase::after_delivery"));
    };
    let (project, task) = (project_id.to_string(), task_id.to_string());
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
    runtime.spawn(async move {
        if let Err(error) = phase.after_delivery(&project, &task).await {
            eprintln!("[ci-phase] after delivery of {task} failed: {error}");
        }
    });
    Ok(Value::Null)
}

/// The deploy command of a project, in a login shell. Bun has no quiet-mode or
/// e2e guard on this door: the gesture of a person asked for it.
fn run_deploy_command(command: &str, cwd: &str, timeout_ms: &Value) -> Answer {
    let mut env: HashMap<String, String> = topics_server_shared::api::process_env().into_iter().collect();
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    let argv = ["bash".to_string(), "-lc".to_string(), command.to_string()];
    let options = topics_server_fleet::api::processes::SpawnOptions {
        cwd: Some(PathBuf::from(cwd)),
        env: Some(env),
        stdin_data: None,
        timeout: Duration::from_millis(timeout_ms.as_u64().unwrap_or(600_000)),
        grace: None,
    };
    let run = block(topics_server_fleet::processes::spawn::run_bounded(&argv, options))?;
    Ok(json!({ "spawnFailed": run.spawn_failed, "spawnError": run.spawn_error, "exitCode": run.exit_code, "stdout": run.stdout, "stderr": run.stderr }))
}

// ── Run leftovers (`lib/run-leftovers.ts`) ──

/// Kills with the default grace of `killProcessTree`.
struct KillTree(tokio::runtime::Handle);

impl topics_server_system_around::processes::ports::ProcessTreePort for KillTree {
    fn kill_process_tree(&self, pid: i64) {
        if let Ok(pid) = u32::try_from(pid) {
            self.0.spawn(topics_server_fleet::processes::tree::kill_process_tree(pid, Duration::from_secs(5), false));
        }
    }
    /// Not asked by the sweep, which reads the table itself.
    fn read_proc_table_text(&self, _argv: &[&str], _timeout_ms: u64) -> Option<String> {
        None
    }
}

fn sweep_run_leftovers(path: &str, topic_key: &Value) -> Answer {
    use topics_server_system_around::processes::run_leftovers;
    let spare: Vec<i64> = topic_key.as_str().and_then(topics_server_providers::core::procs::session_cli_pid).map(i64::from).into_iter().collect();
    let mut own = vec![i64::from(std::process::id())];
    #[cfg(unix)]
    own.push(i64::from(std::os::unix::process::parent_id()));
    let kill = KillTree(tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?);
    let found = run_leftovers::sweep_run_leftovers(path, &spare, &own, &mut run_leftovers::SystemSweep(&kill));
    serde_json::to_value(found).map_err(|e| PortError::new(e.to_string()))
}

fn describe_leftovers(found: &Value) -> Answer {
    use topics_server_system_around::processes::run_leftovers::{describe_leftovers, Leftover};
    let found: Vec<Leftover> = serde_json::from_value(found.clone()).map_err(|e| PortError::new(e.to_string()))?;
    Ok(json!(describe_leftovers(&found)))
}
