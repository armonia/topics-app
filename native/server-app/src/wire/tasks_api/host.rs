//! The host options of the routes (`server/boot/tasks-router.ts`), land,
//! publish, diff and run leftovers.
//!
//! Neighbours are looked up in the registry when used. What none of them offers
//! yet answers `not_wired`.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::js;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_landing::api::LandingTicket;
use topics_server_review::api::preview::PrepareOptions;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;
use topics_server_worktrees::api::WorktreeManager;
use topics_server_tasks::pure::board_base::{is_agent_working, project_id_for_path};
use topics_server_tasks_api::{Answer, PortError};

use super::super::landing::LandingDesk;
use super::super::review::{ChatWiring, Previews};
use super::{arg, not_wired, Env};

mod card;
mod git;
mod pr_waits;
pub(super) use pr_waits::arm as arm_pr_waits;

/// Is this optional door really open? `taskPublishBranch` only refuses (nothing
/// here can push). The doors that need a neighbour are open once it is built.
fn host_has(env: &Env, door: &str) -> bool {
    pr_waits::arm(&env.app);
    let services = &env.app.services;
    match door {
        "workspaceDir" | "scheduledCards" | "hooks" | "taskPublishBranch" | "namingProvider" | "taskCheckoutRef" | "taskStrayBranches" | "taskWorkRef" | "taskWorktreeDirtProbe" | "integrationRepo" | "taskReleasedDeliverySafe" | "taskBranchStatus" => true,
        "dispatcher" => services.find::<topics_server_dispatcher::engine::Handle>().is_some(),
        "preparePreview" => services.find::<Previews>().is_some(),
        "deleteTaskWorktree" => services.find::<WorktreeManager>().is_some(),
        "mailWaits" => services.find::<topics_server_attention::api::MailWaits>().is_some(),
        "prWaits" => services.find::<topics_server_review::api::ci::PrWaits>().is_some(),
        _ => false,
    }
}

/// The user's `task-deliver` hook: `{ok, reason?}`, or `"timeout"` while it
/// goes on by itself (`withinDeadline` does not stop it).
fn deliver_hook(env: &Env, payload: &Value, timeout_ms: &Value) -> Answer {
    let Some(hooks) = env.app.services.find::<LifecycleHooks>() else {
        return Err(not_wired("server-shared::services::lifecycle_hooks::LifecycleHooks"));
    };
    let payload = payload.as_object().cloned().unwrap_or_default();
    let ceiling = timeout_ms.as_u64();
    let outcome = block(async move {
        let run = tokio::spawn(async move { hooks.run("task-deliver", &payload).await });
        match ceiling {
            Some(ms) => tokio::time::timeout(Duration::from_millis(ms), run).await.ok(),
            None => Some(run.await),
        }
    })?;
    let Some(outcome) = outcome else { return Ok(json!("timeout")) };
    let outcome = outcome.map_err(|e| PortError::new(e.to_string()))?;
    let mut verdict = json!({ "ok": outcome.ok });
    if let Some(reason) = outcome.reason {
        verdict["reason"] = json!(reason);
    }
    Ok(verdict)
}

// ── Previews (`services/preview-manager.ts`) ──

/// Started, not awaited. Without a preview manager Bun does nothing.
fn teardown_preview(env: &Env, task_id: String) -> Answer {
    let Some(previews) = env.app.services.find::<Previews>() else { return Ok(Value::Null) };
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
    runtime.spawn(async move { previews.teardown(&task_id).await });
    Ok(Value::Null)
}

/// Waited for, except for the fan-out pick, which says `background`.
fn prepare_preview(env: &Env, task_id: String, options: &Value) -> Answer {
    let Some(previews) = env.app.services.find::<Previews>() else {
        return Err(not_wired("server-review::PreviewManager::prepare_for_review"));
    };
    let prepare = PrepareOptions { explain: options["explain"] == json!(true), signal: None };
    if options["background"] == json!(true) {
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| PortError::new(e.to_string()))?;
        runtime.spawn(async move { previews.prepare_for_review(&task_id, prepare).await });
    } else {
        block(previews.prepare_for_review(&task_id, prepare))?;
    }
    Ok(Value::Null)
}

/// `publishCardBranch`: the card's own branch on origin before it goes to review,
/// with the link of its pull request in the thread. `null`: nothing to refuse.
fn publish_refusal(env: &Env, task_id: &str) -> Answer {
    let row = read(env, |c| {
        c.query_row(
            "SELECT t.delivery_branch, t.delivery_commit, t.claude_task_id FROM tasks t WHERE t.id = ?",
            [task_id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
        )
        .optional()
    })
    .flatten();
    let Some((delivery_branch, commit, claude_task_id)) = row else { return Ok(Value::Null) };
    // A node holds no GitHub credential: the origin publishes its mirror.
    if topics_server_fleet::nodes::run_rules::is_node_mirror(claude_task_id.as_deref()) {
        return Ok(Value::Null);
    }
    let Some(desk) = env.app.services.find::<LandingDesk>() else { return Err(not_wired("server-landing::LandingDesk")) };
    let Some(found) = desk.delivery_ref(task_id) else {
        let delivered = [delivery_branch, commit].into_iter().flatten().any(|v| !v.is_empty());
        return Ok(if delivered {
            json!("the branch of this delivery cannot be found in any checkout: publish the work under the card's own branch name, THEN set status='review'")
        } else {
            Value::Null
        });
    };
    let mode = read(env, |c| c.query_row("SELECT publish_mode FROM projects WHERE path = ?", [&found.repo_path], |r| r.get::<_, Option<String>>(0)).optional())
        .flatten()
        .flatten()
        .unwrap_or_else(|| "github".into());
    // The recorded commit belongs to the recorded branch: a card resumed on a new
    // one still carries the earlier round's, and would be refused on it.
    let other_round = delivery_branch.as_deref().is_some_and(|b| !b.is_empty() && b != found.branch);
    let commit = commit.filter(|_| !other_round);
    let outcome = desk.publish_delivery(&found.repo_path, &found.branch, &mode, commit.as_deref(), task_id);
    if let Some(url) = outcome.pull_request_url {
        let note = topics_server_tasks::AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            kind: Some("service".into()),
            replaces: Some("Pull request:".into()),
            content: format!("Pull request: {url}"),
            ..Default::default()
        };
        // The link is a courtesy: the branch is published.
        if let Err(error) = crate::wire::review::on_board(env.board(), move |svc| svc.add_comment(&note).map(drop)) {
            eprintln!("[publish-delivery] {task_id}: {error}");
        }
    }
    Ok(json!(outcome.refusal))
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
        "teardown_preview" => teardown_preview(env, text(0)),
        "machine_payment" => Ok(json!(crate::wire::providers::machine_payment(&env.app))),
        // Bun never sets `stepTimeoutMs`: `null` is its own answer.
        "step_timeout_ms" => Ok(Value::Null),
        "prepare_preview" => prepare_preview(env, text(0), arg(args, 1)),
        // `opts.taskModelSnapshot?.() ?? null`: until the providers area registers a
        // snapshot there is no catalogue, and Bun then accepts any model name.
        "task_model_snapshot" => Ok(env.app.services.find::<topics_server_providers::registry::snapshot::SnapshotManager>().map_or(Value::Null, |m| m.snapshot())),
        "hooks_task_deliver" => deliver_hook(env, arg(args, 0), arg(args, 1)),
        "task_checkout_ref" => Ok(card::checkout_ref(env, &text(0), arg(args, 1))),
        "repo_root_for" => Ok(repo_root_for(env, arg(args, 0))),
        "task_stray_branches" => Ok(card::stray_branches(env, &text(0), arg(args, 1))),
        "task_work_ref" => Ok(card::work_ref(env, &text(0), arg(args, 1))),
        "task_publish_branch" => publish_refusal(env, &text(0)),
        "task_worktree_dirt_probe" => Ok(card::dirt_probe(env, &text(0), arg(args, 1))),
        "task_has_branch_attempt" => Ok(card::has_branch_attempt(env, &text(0))),
        "task_released_delivery_safe" => Ok(card::released_delivery(env, &text(0), &text(1), arg(args, 2))),
        "task_branch_status" => Ok(card::branch_status(env, &text(0))),
        "task_merged_pr_note" => Ok(card::merged_pr_note(env, &text(0))),
        "delete_task_worktree" => card::delete_worktree(env, &text(0)),
        "integration_repo" => Ok(card::delivery_ref(env, &text(0)).map_or(Value::Null, |r| json!(r.repo_path))),
        "read_pr_checks_now" => card::read_pr_checks_now(env, &text(0), &text(1)),
        "close_delivery" => card::close_delivery(env, arg(args, 0)),

        // ── Land, publish and diff ──
        "cut_live_turn" => cut_live_turn(env, arg(args, 0), &text(1), &text(2)),
        "enqueue_land" => enqueue_land(env, &text(0), &text(1), arg(args, 2)),
        "land_direct" => land_direct(env, &text(0), &text(1), arg(args, 2)),
        "enqueue_land_on_done" => enqueue_land_on_done(env, &text(0), &text(1), &text(2)),
        "hold_done_for_silent_ci" => hold_done_for_silent_ci(env, &text(0), &text(1)),
        "enter_ci_phase" => enter_ci_phase(env, &text(0), &text(1)),
        "after_delivery" => after_delivery(env, &text(0), &text(1)),
        // The queue of the landing desk; without a desk no land was ever queued.
        "land_when_settled" => Ok(ticket(env, |desk| desk.queue.when_settled(&text(0)))),
        "landing_status" => Ok(ticket(env, |desk| desk.status(&text(0)))),
        // The lane of a project is its id; Bun answers how many lands wait in it.
        "landing_pending" => Ok(json!(env.app.services.find::<LandingDesk>().map_or(0, |desk| desk.queue.pending(&text(0))))),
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
    if topic {
        // The chat wiring stops the commands and the preview together.
        let Some(chats) = env.app.services.find::<ChatWiring>() else {
            return Err(not_wired("server-review::ChatPreviewWiring::stop_topic_processes_and_preview"));
        };
        chats.stop_topic_processes_and_preview(id);
        return Ok(Value::Null);
    }
    let Some(commands) = env.app.services.find::<topics_server_fleet::api::commands::Commands>() else {
        return Err(not_wired("server-fleet::Commands::stop_card_command_processes"));
    };
    // TERM is out before the call returns; dropping the handle lets the rest run.
    drop(commands.stop_card_command_processes(id));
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

fn enqueue_land(env: &Env, project_id: &str, task_id: &str, options: &Value) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else {
        return Err(not_wired("server-landing::enqueue_land"));
    };
    let queued = desk.enqueue_land(project_id, task_id, options["force"] == json!(true), options["signer"].as_str().unwrap_or(""));
    serde_json::to_value(queued.map_err(PortError::new)?).map_err(|e| PortError::new(e.to_string()))
}

fn land_direct(env: &Env, project_id: &str, task_id: &str, options: &Value) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else {
        return Err(not_wired("server-landing::land_direct"));
    };
    let queued = desk.land_direct(project_id, task_id, options["force"] == json!(true), options["signer"].as_str().unwrap_or(""));
    serde_json::to_value(queued.map_err(PortError::new)?).map_err(|e| PortError::new(e.to_string()))
}

fn enqueue_land_on_done(env: &Env, project_id: &str, task_id: &str, branch: &str) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else {
        return Err(not_wired("server-landing::enqueue_land_on_done"));
    };
    let queued = desk.enqueue_land_on_done(project_id, task_id, branch).map_err(PortError::new)?;
    serde_json::to_value(queued).map_err(|e| PortError::new(e.to_string()))
}

/// A ticket of the desk's queue, `null` when the card has none.
fn ticket(env: &Env, ask: impl FnOnce(&LandingDesk) -> Option<LandingTicket>) -> Value {
    json!(env.app.services.find::<LandingDesk>().and_then(|desk| ask(&desk)))
}

/// `cutLiveTurn`: the card's turns are aborted and its running attempts closed.
/// The processes an agent left are not killed here: nothing does that yet.
fn cut_live_turn(env: &Env, task: &Value, reason: &str, cause: &str) -> Answer {
    let id = task["id"].as_str().unwrap_or("").to_string();
    let running = read(env, |c| {
        let mut query = c.prepare("SELECT id, topic_id FROM task_attempts WHERE task_id = ? AND state = 'running'")?;
        let rows = query.query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    });
    let topic_key = |topic: &str| format!("topic:{}", topic.chars().take(8).collect::<String>());
    let assigned = task["assignedTopicId"].as_str().filter(|t| !t.is_empty());
    // An unreadable table reads as live: stopping nothing is the worse answer.
    let mut live = is_agent_working(task["dispatchState"].as_str()) || running.as_ref().is_none_or(|r| !r.is_empty());
    if let Some(topic) = assigned.filter(|_| !live) {
        // The chat area knows the streams; when it cannot say, this cannot either.
        live = !super::call(env, "stream_of", vec![json!(topic_key(topic))])?.is_null();
    }
    if !live {
        return Ok(json!(false));
    }
    use topics_server_chat::ports::HeadlessHost;
    use topics_server_dispatcher::api::Dispatch;
    let Some(headless) = env.app.services.find::<crate::wire::chat::Headless>() else {
        return Err(not_wired("server-app::wire::chat::Headless"));
    };
    let running = running.unwrap_or_default();
    if let Some(dispatcher) = env.app.services.find::<topics_server_dispatcher::engine::Handle>() {
        dispatcher.on_leave_todo(&id);
    }
    let ended = js::iso_time(js::now_ms());
    for (attempt, _) in &running {
        let done = env.app.ctx.db.write_blocking(|c| c.execute("UPDATE task_attempts SET state = 'failed', error = ?, ended_at = ? WHERE id = ?", [reason, &ended, attempt]));
        if let Err(error) = done {
            eprintln!("[tasks] attempt {attempt} not closed: {error}");
        }
    }
    let mut keys: Vec<String> = assigned.into_iter().chain(running.iter().filter_map(|(_, t)| t.as_deref())).map(topic_key).collect();
    keys.sort();
    keys.dedup();
    for key in keys {
        let (headless, cause) = (headless.clone(), cause.to_string());
        std::thread::spawn(move || {
            if let Err(error) = headless.abort(&key, &cause) {
                eprintln!("[tasks] turn of {key} not aborted: {error}");
            }
        });
    }
    Ok(json!(true))
}

/// `createSilentDoneHold`: a card closed over a CI that never spoke goes back.
fn hold_done_for_silent_ci(env: &Env, project_id: &str, task_id: &str) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else { return Err(not_wired("server-landing::hold_done_for_silent_ci")) };
    Ok(json!(desk.hold_done_for_silent_ci(project_id, task_id)))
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

#[cfg(test)]
mod tests;
