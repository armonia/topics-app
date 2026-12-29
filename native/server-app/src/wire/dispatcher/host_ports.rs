//! `HostPorts` and `TaskStore` for [`DispatcherHost`]: what `server/boot/dispatcher.ts`
//! wires. Neighbours are asked at use time. A port whose neighbour has no public
//! door answers an error or nothing and says so once.
//!
//! The engine thread is inside a current-thread runtime: nothing here calls
//! `block_on` on it. Writes and blocking turns run on threads of their own, and
//! futures of other areas run on the server's runtime ([`set_main_runtime`]).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat::ports::HeadlessHost;
use topics_server_chat::turn::headless_turns::{run_headless_reattach, run_headless_turn};
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_dispatcher::ports::{CreatedTopic, HostPorts, LiveWorktree, PortError, PortFuture, PortResult, ResolvedProject};
use topics_server_dispatcher::ports_remote::RemoteNodePorts;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;
use topics_server_tasks::ports::CardPorts;
use topics_server_tasks::pure::task_coding_models as models;
use topics_server_worktrees::api::{self as worktrees, FolderOrigin, TrashDoor, WorktreeError, WorktreeManager};

use super::remote;
use super::DispatcherHost;
use crate::wire::tasks_api::host::card::to_trash;

mod auto_model;
mod chats;
mod delivery;
mod machine;
mod projects;
mod runtime;
mod store;
#[cfg(test)]
mod tests;

pub(super) use runtime::{not_wired, on_main, on_thread, set_main_runtime, wait};
use runtime::{headless, headless_options, live_turn_owner, missing_headless, ready_timeout};

fn refused(message: String) -> PortError {
    PortError::new(message)
}

/// The name of a refusal is kept: the engine parks the card on it, and retries any other error.
fn worktree_failed(error: WorktreeError) -> PortError {
    let mut port = PortError::new(error.to_string());
    if matches!(error, WorktreeError::Refused(_)) {
        port.name = Some("WorktreeRefusalError".into());
    }
    port
}

/// `WorktreeRefusalError`: the card parks with the reason instead of retrying.
fn no_worktrees() -> PortError {
    PortError { message: not_wired("server-worktrees::WorktreeManager"), code: None, name: Some("WorktreeRefusalError".into()) }
}

/// `worktreeManager.delete(id, { toTrash })`: the manager takes branch and row,
/// and the folder goes to the Trash (the system's, or Topics' own).
fn delete_to_trash(manager: &WorktreeManager, id: &str, row: Option<(String, Option<String>, Option<String>)>, trash: &TrashDoor) -> PortResult<()> {
    let refused = std::cell::RefCell::new(None);
    let door = row.and_then(|(folder, branch, repo)| Some((folder, FolderOrigin { repo: Some(repo?), branch, task: None, worktree_id: Some(id.to_string()) })));
    let take = || {
        let (folder, origin) = door.as_ref()?;
        refused.replace(to_trash(trash, origin, folder));
        refused.borrow().clone()
    };
    let take = door.is_some().then_some(&take as &dyn Fn() -> Option<String>);
    manager.delete_unless_held(id, Default::default(), &|| None, take).map_err(|e| PortError::new(e.to_string()))?;
    match refused.into_inner() {
        Some(why) => Err(PortError::new(why)),
        None => Ok(()),
    }
}

impl DispatcherHost {
    fn snapshot(&self) -> Option<(Value, models::ProvidersSnapshot)> {
        let Some(manager) = self.app.services.find::<SnapshotManager>() else {
            not_wired("server-providers::SnapshotManager");
            return None;
        };
        let raw = manager.snapshot();
        let read = serde_json::from_value(raw.clone()).map_err(|e| eprintln!("[dispatcher] providers snapshot: {e}")).ok()?;
        Some((raw, read))
    }

    fn worktree_manager(&self) -> Option<Arc<WorktreeManager>> {
        let found = self.app.services.find::<WorktreeManager>();
        if found.is_none() {
            not_wired("server-worktrees::WorktreeManager");
        }
        found
    }

    /// One row of the first text column; `None` also when it cannot be read.
    fn cell(&self, sql: &str, key: &str) -> Option<String> {
        use topics_server_core::rusqlite::OptionalExtension;
        let read = self.app.ctx.db.read_blocking(|c| c.query_row(sql, [key], |r| r.get::<_, Option<String>>(0)).optional());
        read.map_err(|e| eprintln!("[dispatcher] database read: {e}")).ok().flatten().flatten().filter(|s| !s.is_empty())
    }

    /// The folder of the card's chat worktree.
    fn worktree_path_of(&self, task_id: &str) -> Option<String> {
        self.cell(
            "SELECT w.abs_path FROM tasks k JOIN topics t ON t.id = k.assigned_topic_id JOIN worktrees w ON w.id = t.worktree_id WHERE k.id = ?",
            task_id,
        )
    }

    fn landing(&self) -> Option<Arc<crate::wire::landing::LandingDesk>> {
        let desk = self.app.services.find::<crate::wire::landing::LandingDesk>();
        if desk.is_none() {
            not_wired("server-landing::LandingDesk");
        }
        desk
    }

    fn board_of_task(&self, task_id: &str) -> Option<String> {
        self.cell("SELECT project_id FROM tasks WHERE id = ?", task_id)
    }
}

impl HostPorts for DispatcherHost {
    fn log(&self, message: &str, error: Option<&str>) {
        match error {
            Some(error) => eprintln!("{message} {error}"),
            None => eprintln!("{message}"),
        }
    }

    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn machine_turns_hold(&self, session_key: &str) -> Option<String> {
        (!crate::wire::turn_ceiling::has_place(&self.app, session_key)).then(topics_server_tasks::machine_turns_full_reason)
    }

    fn machine_hot(&self) -> Option<String> {
        (crate::wire::metering::heat::level(&self.app) >= 2).then(topics_server_tasks::machine_hot_reason)
    }

    fn release_place(&self, session_key: &str) {
        if let Some(ceiling) = crate::wire::turn_ceiling::door(&self.app).and_then(|d| d.ceiling().cloned()) {
            ceiling.release(session_key);
        }
    }

    fn machine_turns_full(&self) -> Option<String> {
        crate::wire::turn_ceiling::door(&self.app)?.ceiling()?.full()?;
        Some(topics_server_tasks::machine_turns_full_reason())
    }

    /// `isThisServerPrimary`: the role, the fence, the boot wait and quiet mode.
    fn is_active(&self) -> bool {
        use topics_server_fleet::primary::fence::Fence;
        use topics_server_fleet::primary::role::PrimaryRole;
        if self.is_quiet() {
            return false;
        }
        if self.app.services.find::<Fence>().is_some_and(|fence| fence.state().is_some()) {
            return false;
        }
        match self.app.services.find::<PrimaryRole>() {
            Some(role) => !role.is_boot_hold_active() && role.is_primary(),
            // Without the role, only a computer with no chosen primary is known to be one.
            None => {
                not_wired("server-fleet::PrimaryRole");
                let chosen = self.app.ctx.db.read_blocking(|db| {
                    db.query_row("SELECT EXISTS (SELECT 1 FROM primary_state WHERE id = 1 AND primary_machine_id IS NOT NULL)", [], |r| r.get::<_, bool>(0))
                });
                matches!(chosen, Ok(false))
            }
        }
    }

    fn is_quiet(&self) -> bool {
        topics_server_shared::server::quiet_mode::is_quiet_mode(&topics_server_shared::api::process_env())
    }

    fn resolve_project(&self, project_id: &str) -> Option<ResolvedProject> {
        self.resolve(project_id)
    }

    fn create_topic(&self, opts: Value) -> PortResult<CreatedTopic> {
        self.create_dispatch_topic(&opts)
    }

    fn run_turn(&self, session_key: &str, content: &str, opts: Value) -> PortFuture<PortResult<Option<Value>>> {
        let Some(headless) = headless(&self.app) else { return Box::pin(async { Err(missing_headless()) }) };
        let (key, content) = (session_key.to_string(), content.to_string());
        on_thread(move || {
            let comments: Vec<String> = opts["dispatchedFor"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
            run_headless_turn(&*headless, &key, &content, headless_options(&opts), opts["contextMode"].as_str(), &comments).map(Some).map_err(refused)
        })
    }

    fn record_activity(&self, entry: Value) {
        match self.card_board() {
            Ok(board) => CardPorts::record_activity(&*board, entry),
            Err(e) => eprintln!("[dispatcher] activity log: {e}"),
        }
    }

    fn stop_card_processes(&self, card_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let Some(commands) = self.app.services.find::<topics_server_fleet::api::commands::Commands>() else {
            not_wired("server-fleet::Commands");
            return None;
        };
        let card = card_id.to_string();
        // TERM is out before this returns; the future waits for the groups to close.
        let stopping = commands.stop_card_command_processes(&card);
        Some(on_thread(move || {
            for group in stopping {
                let _ = group.join();
            }
            Ok(())
        }))
    }

    fn catch_all_project_path(&self) -> Option<String> {
        Some(projects::workspace_dir(&self.app).join("generale").to_string_lossy().into_owned())
    }

    fn catch_all_task_dir(&self, task_id: &str) -> Option<PortResult<String>> {
        let short: String = task_id.chars().take(8).collect();
        let dir = projects::workspace_dir(&self.app).join("tasks").join(short);
        Some(std::fs::create_dir_all(&dir).map(|()| dir.to_string_lossy().into_owned()).map_err(|e| PortError::new(e.to_string())))
    }

    fn agent_workspace(&self, agent_id: &str) -> Option<String> {
        use topics_server_prompt::agents::{read_agents, registry_home};
        let home = self.app.ctx.home.clone();
        let channels = std::env::var("JARVIS_CHANNELS_HOME").ok();
        let folder = registry_home(channels.as_deref(), &home);
        let expand = |p: &str| match p.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", home.to_string_lossy()),
            _ => p.to_string(),
        };
        let agents = read_agents(&folder, expand).map_err(|e| eprintln!("[dispatcher] agent registry: {e}")).ok()?;
        agents.into_iter().find(|a| a.id == agent_id).map(|a| a.workspace)
    }

    // Worktrees.

    fn create_worktree(&self, project_store_id: &str, opts: Value) -> Option<PortFuture<PortResult<String>>> {
        let Some(manager) = self.worktree_manager() else { return Some(Box::pin(async { Err(no_worktrees()) })) };
        let project = project_store_id.to_string();
        Some(on_thread(move || {
            let base = opts["baseBranch"].as_str();
            let published = opts["publishedOnly"] == true;
            let warn = |line: &str| eprintln!("[dispatcher] {line}");
            worktrees::create_agent_worktree(&manager, &project, ready_timeout(), base, published, &warn).map_err(worktree_failed)
        }))
    }

    /// Always: without the manager the creation refuses, naming it, instead of
    /// the park note that would blame the project.
    fn has_worktrees(&self) -> bool {
        true
    }

    fn delete_worktree(&self, worktree_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let manager = self.worktree_manager()?;
        let id = worktree_id.to_string();
        let row = self.app.ctx.db.read_blocking(|c| {
            c.query_row(
                "SELECT w.abs_path, w.branch_name, p.path FROM worktrees w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = ?",
                [worktree_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)),
            )
        });
        let trash = crate::wire::worktrees::trash_door(&self.app.ctx.db);
        Some(on_thread(move || delete_to_trash(&manager, &id, row.ok(), &trash)))
    }

    /// In doubt, yes: not knowing does not allow destroying.
    fn worktree_has_work(&self, worktree_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        use topics_server_core::rusqlite::OptionalExtension;
        let row = self.app.ctx.db.read_blocking(|c| {
            c.query_row(
                "SELECT w.mode, w.abs_path, w.branch_name, p.path FROM worktrees w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = ?",
                [worktree_id],
                |r| {
                    let text = |i| r.get::<_, Option<String>>(i);
                    Ok([text(0)?, text(1)?, text(2)?, text(3)?])
                },
            )
            .optional()
        });
        Some(on_thread(move || {
            let Ok(row) = row else { return Ok(true) };
            let Some([mode, folder, branch, repo]) = row else { return Ok(false) };
            if mode.as_deref() != Some("branch") {
                return Ok(false);
            }
            let folder = folder.filter(|f| Path::new(f).exists());
            if folder.is_some_and(|f| worktrees::probe_live_worktree(Path::new(&f)).dirty != Some(false)) {
                return Ok(true);
            }
            let Some(branch) = branch.filter(|b| !b.is_empty()) else { return Ok(false) };
            let Some(repo) = repo.filter(|r| !r.is_empty()) else { return Ok(true) };
            // Anything but a proven merge counts as work.
            Ok(worktrees::branch_status_from_repo(Path::new(&repo), Some(&branch), "main") != worktrees::BranchStatus::Merged)
        }))
    }

    fn attempt_stats(&self, worktree_id: &str) -> Option<PortFuture<PortResult<Option<Value>>>> {
        let ours = self.cell("SELECT mode FROM worktrees WHERE id = ?", worktree_id).as_deref() == Some("branch");
        let folder = self.cell("SELECT abs_path FROM worktrees WHERE id = ?", worktree_id).filter(|_| ours);
        let branch = self.worktree_branch(worktree_id);
        Some(on_thread(move || {
            let read = folder.filter(|f| Path::new(f).exists()).and_then(|f| worktrees::worktree_diff_stat(Path::new(&f), branch.as_deref(), "main"));
            read.map(|stat| serde_json::to_value(stat).map_err(|e| PortError::new(e.to_string()))).transpose()
        }))
    }

    fn worktree_branch(&self, worktree_id: &str) -> Option<String> {
        self.cell("SELECT branch_name FROM worktrees WHERE id = ?", worktree_id)
    }

    fn worktree_setup_result(&self, worktree_id: &str) -> Option<Value> {
        serde_json::to_value(self.worktree_manager()?.setup_result(worktree_id)?).ok()
    }

    fn revive_worktree(&self, project_store_id: &str, branch: &str, base_branch: &str) -> Option<PortFuture<PortResult<Value>>> {
        let manager = self.worktree_manager()?;
        let (project, branch, base) = (project_store_id.to_string(), branch.to_string(), base_branch.to_string());
        Some(on_thread(move || {
            let revived = worktrees::revive_agent_worktree(&manager, &project, &branch, ready_timeout(), &base).map_err(worktree_failed)?;
            Ok(json!({ "worktreeId": revived.worktree_id, "mergeConflict": revived.merge_conflict }))
        }))
    }

    fn live_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<LiveWorktree>>>> {
        let folder = self.worktree_path_of(task_id);
        Some(on_thread(move || {
            Ok(folder.map(|folder| {
                let read = worktrees::probe_live_worktree(Path::new(&folder));
                LiveWorktree { dirty: read.dirty, branch: read.branch }
            }))
        }))
    }

    fn uncommitted_in_worktree(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<Vec<String>>>>> {
        let folder = self.worktree_path_of(task_id);
        Some(on_thread(move || {
            let Some(folder) = folder.filter(|f| Path::new(f).join(".git").exists()) else { return Ok(None) };
            let ran = std::process::Command::new("git").arg("-C").arg(&folder).args(["status", "--porcelain"]).stdin(std::process::Stdio::null()).output();
            // `None`: git could not tell, which is not "clean".
            Ok(ran.ok().filter(|out| out.status.success()).map(|out| {
                String::from_utf8_lossy(&out.stdout).lines().filter_map(|line| line.get(3..)).map(str::to_string).collect()
            }))
        }))
    }

    fn slim_worktree(&self, _task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        not_wired("server-worktrees::cleanup::slim_worktree_of_task (no collector is installed)");
        None
    }

    // Delivery.

    fn capture_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        let Some(desk) = self.app.services.find::<super::super::landing::LandingDesk>() else {
            not_wired("server-landing::LandingDesk (capture_delivery)");
            return None;
        };
        let task = task_id.to_string();
        Some(on_thread(move || Ok(desk.capture_delivery_for_edge(&task))))
    }

    fn measure_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let (desk, task) = (self.landing()?, task_id.to_string());
        Some(on_thread(move || desk.measure_node_delivery(&task).map_err(refused)))
    }

    fn prove_delivery(&self, task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        remote::delivery::prove_delivery(&self.app, task_id, branch)
    }

    fn has_work_ref_check(&self) -> bool {
        self.landing().is_some()
    }

    fn work_ref_before_review(&self, task_id: &str, branch: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        let (desk, task, branch) = (self.landing()?, task_id.to_string(), branch.to_string());
        Some(on_thread(move || desk.work_ref_before_review(&task, &branch).map_err(refused)))
    }

    fn has_publish_delivery(&self) -> bool {
        self.landing().is_some()
    }

    fn publish_delivery(&self, task_id: &str) -> Option<PortFuture<PortResult<Option<String>>>> {
        let (desk, task) = (self.landing()?, task_id.to_string());
        Some(on_thread(move || desk.publish_node_branch(&task).map_err(refused)))
    }

    fn has_measure_red(&self) -> bool {
        self.landing().is_some()
    }

    fn measure_delivery_red(&self, task_id: &str, wait_ceiling_ms: i64, on_slot: Box<dyn FnOnce() + Send>) -> PortFuture<PortResult<Value>> {
        use topics_server_landing::github::node_delivery_meter::BeforeReview;
        let Some(desk) = self.landing() else { return Box::pin(async { Ok(Value::Null) }) };
        let (task, ceiling) = (task_id.to_string(), std::time::Duration::from_millis(u64::try_from(wait_ceiling_ms).unwrap_or(0)));
        let asked = desk.clone();
        let measured = on_thread(move || asked.measure_before_review(&task, ceiling, on_slot).map_err(refused));
        Box::pin(async move {
            let answer = measured.await;
            // A verdict cut by the shutdown would move the card: the next process measures it.
            if desk.measures_are_stopping() {
                std::future::pending::<()>().await;
            }
            Ok(match answer? {
                BeforeReview::Pass => Value::Null,
                BeforeReview::Red(red) => Value::String(red),
                BeforeReview::NotMeasured => Value::Bool(false),
            })
        })
    }

    fn prepare_preview(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let Some(previews) = self.app.services.find::<super::super::review::Previews>() else {
            not_wired("server-review::PreviewManager");
            return None;
        };
        let task = task_id.to_string();
        Some(on_main(async move {
            previews.prepare_for_review(&task, Default::default()).await;
            Ok(())
        }))
    }

    fn teardown_preview(&self, task_id: &str) -> Option<PortFuture<PortResult<()>>> {
        let previews = self.app.services.find::<super::super::review::Previews>()?;
        let task = task_id.to_string();
        Some(on_main(async move {
            previews.teardown(&task).await;
            Ok(())
        }))
    }

    /// Only a commit that main contains is a proof; anything else is unknown.
    fn delivery_landed(&self, repo_path: &str, commit: &str) -> Option<PortFuture<PortResult<Option<bool>>>> {
        let (repo, commit) = (PathBuf::from(repo_path), commit.to_string());
        Some(on_thread(move || {
            let landed = ["main", "origin/main"].iter().any(|main| worktrees::commit_is_ancestor(&repo, &commit, main) == Some(true));
            if !landed {
                not_wired("server-worktrees::commit_status_from_repo (squash lands are not recognised)");
            }
            Ok(landed.then_some(true))
        }))
    }

    fn repo_path_of_task(&self, task_id: &str) -> Option<String> {
        self.project_folder(&self.board_of_task(task_id)?)
    }

    fn main_is_red(&self, _repo_path: &str) -> Option<PortFuture<PortResult<bool>>> {
        not_wired("server-review::ci::main_red_stop (no MainCiPort)");
        None
    }

    // Machine readings.

    fn resource_block(&self, hold: Value) -> Option<Value> {
        self.floor_verdict(&hold)
    }

    fn held_memory(&self) -> Option<Value> {
        use topics_server_fleet::nodes::mem_signal::MemSignal;
        let signal = self.app.services.find::<MemSignal>()?;
        serde_json::to_value(signal.held()).ok()
    }

    fn memory_reading(&self) -> Option<Value> {
        use topics_server_fleet::nodes::mem_signal::MemSignal;
        let last = self.app.services.find::<MemSignal>()?.samples().pop();
        Some(json!({ "freeGB": last.as_ref().and_then(|s| s.avail_gb), "at": last.as_ref().map(|s| s.at) }))
    }

    fn memory_history(&self) -> Option<Value> {
        let history = self.app.services.find::<crate::wire::capacity::DispatchHistory>()?;
        let points = history.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).read(topics_server_core::js::now_ms() as f64);
        serde_json::to_value(points).ok()
    }

    fn memory_consumers(&self) -> Option<Value> {
        not_wired("server-prompt::memory_gate owners sampler");
        None
    }

    fn live_local_subagents(&self) -> Option<u32> {
        let read = self.app.ctx.db.read_blocking(|c| Ok(topics_server_shared::server::subagent_store::count_running_local_children(c)));
        read.ok().map(|n| u32::try_from(n.max(0)).unwrap_or(u32::MAX))
    }

    fn recent_subagents(&self) -> Option<u32> {
        not_wired("server-subagents::count_child_births");
        None
    }

    fn is_cli_runtime(&self) -> bool {
        self.is_cli()
    }

    fn budget_sample(&self) -> Option<Value> {
        self.machine_budget_sample()
    }

    fn agent_cost_samples(&self) -> Option<Vec<f64>> {
        Some(self.fleet()?.session_core_units())
    }

    fn agent_mem_samples(&self) -> Option<Vec<f64>> {
        Some(self.peaks().recent_gb())
    }
    fn card_check_peak_gb(&self, task_id: &str) -> Option<f64> {
        self.peaks().peak_gb(task_id)
    }
    fn card_check_burst_gb(&self, task_id: &str) -> Option<f64> {
        self.peaks().peak_gb(task_id)
    }
    fn card_observed_peak_gb(&self, task_id: &str) -> Option<f64> {
        self.peaks().observed_peak_gb(task_id)
    }
    fn measured_card_peaks_gb(&self) -> Option<Vec<f64>> {
        Some(self.peaks().measured_gb(topics_server_core::js::now_ms()))
    }

    fn card_live_tree_gb(&self, task_id: &str) -> Option<f64> {
        self.check_tree_gb(task_id)
    }

    fn card_live_gb(&self, task_id: &str) -> Option<Value> {
        self.live_weight(task_id)
    }

    fn card_last_peak_gb(&self, task_id: &str, min_readings: Option<u32>) -> Option<f64> {
        self.last_peak(task_id, min_readings)
    }

    fn capacity(&self) -> Option<Value> {
        let read = self.machine_capacity(self.is_cli())?;
        let read = serde_json::to_value(read).ok()?;
        Some(json!({ "load1": read["load1"], "cores": read["cores"], "reason": read["reason"] }))
    }

    fn own_load(&self) -> Option<Value> {
        let load = self.fleet()?.load()?;
        Some(json!({ "coreUnits": load.core_units, "cores": load.cores }))
    }

    fn human_sessions_live(&self) -> Option<u32> {
        use topics_server_terminals::api::TerminalPort;
        let Some(terminals) = self.app.services.find::<topics_server_terminals::live::Terminals>() else {
            not_wired("server-terminals::Terminals");
            return None;
        };
        u32::try_from(terminals.attached_count()).ok()
    }

    fn recommended_cap(&self) -> Option<f64> {
        let seats = self.machine_capacity(true)?.recommended;
        let alarm = machine::fseventsd_alarm(topics_server_core::js::now_ms() as f64);
        Some(if alarm { (seats / 2.0).floor().max(1.0) } else { seats })
    }

    fn checks_running(&self) -> Option<PortResult<u32>> {
        let gate = self.app.services.find::<super::super::review::ChecksGate>();
        Some(Ok(gate.map_or(0, |gate| u32::try_from(gate.running_count()).unwrap_or(u32::MAX))))
    }

    fn delivery_in_flight(&self, task_id: &str) -> bool {
        let api = self.app.services.find::<topics_server_tasks_api::TasksApi>();
        api.is_some_and(|api| api.delivering(task_id)) || self.app.services.find::<crate::wire::landing::LandingDesk>().is_some_and(|desk| desk.is_delivering(task_id))
    }

    fn checks_off_lane(&self, task_id: &str) -> bool {
        self.app.services.find::<super::super::review::ChecksGate>().is_some_and(|gate| gate.is_off_lane(task_id))
    }

    // Models and providers.

    fn pick_auto_model(&self, task: &Value, selection: Option<&str>, options: Value) -> Option<PortFuture<PortResult<Value>>> {
        Some(self.auto_model(task, selection, options))
    }

    fn automatic_model_available(&self) -> Option<bool> {
        self.auto_model_available()
    }

    fn resolve_task_provider(&self, model: Option<&str>, topics_routing: Option<bool>) -> Option<PortResult<String>> {
        self.task_provider(model, topics_routing)
    }

    fn pinned_model_missing(&self, provider: &str, model: &str) -> Option<bool> {
        self.pinned_missing(provider, model)
    }

    fn topic_model_selection(&self, topic_id: &str) -> Option<Value> {
        self.topic_binding(topic_id)
    }

    fn set_topic_routing(&self, topic_id: &str, topics_routing: bool) {
        self.bind_routing(topic_id, topics_routing);
    }

    fn is_client_card(&self, task: &Value) -> Option<bool> {
        let project = task["projectId"].as_str()?.to_string();
        let settings = self.read_card(|svc| svc.get_board_settings(&project)).ok()?;
        settings["dispatchClientBoard"].as_bool()
    }

    fn fallback_order(&self, task: &Value) -> Option<Vec<String>> {
        let project = task["projectId"].as_str()?.to_string();
        let settings = self.read_card(|svc| svc.get_board_settings(&project)).ok()?;
        let order = settings["dispatchFallbackOrder"].as_array()?;
        Some(order.iter().filter_map(Value::as_str).map(str::to_string).collect())
    }

    // Sessions and turns.

    fn has_live_session(&self, session_key: &str) -> Option<PortFuture<PortResult<bool>>> {
        let (app, key) = (self.app.clone(), session_key.to_string());
        Some(on_main(async move { Ok(live_turn_owner(app, key).await.is_some()) }))
    }

    fn has_open_question(&self, session_key: &str) -> bool {
        self.open_question(session_key)
    }

    fn reattach(&self, session_key: &str, opts: Value) -> Option<PortFuture<PortResult<Option<Value>>>> {
        let headless = headless(&self.app)?;
        let (app, key) = (self.app.clone(), session_key.to_string());
        let owner = on_main(async move { Ok(live_turn_owner(app, key).await) });
        let key = session_key.to_string();
        Some(Box::pin(async move {
            let owner = owner.await?;
            on_thread(move || run_headless_reattach(&*headless, &key, headless_options(&opts), owner, true).map(Some).map_err(refused)).await
        }))
    }

    /// `resolveTurnAlive`: the first owner's answer, unless another is running it.
    fn is_turn_alive(&self, session_key: &str) -> Option<Option<bool>> {
        let registry = self.app.services.find::<Registry>()?;
        let mut answer = None;
        for provider in registry.registered() {
            if provider.owns_session(session_key) != Some(true) {
                continue;
            }
            match provider.is_turn_process_alive(session_key) {
                Some(true) => return Some(Some(true)),
                alive => answer = answer.or(alive),
            }
        }
        Some(answer)
    }

    fn get_session_usage(&self, session_key: &str) -> Option<PortResult<Value>> {
        self.session_usage(session_key)
    }

    fn session_activity(&self, session_key: &str) -> Option<Value> {
        let tracker = self.app.services.find::<Tracker>()?;
        let tool = SessionTracker::get_session_by_key(&*tracker, session_key)?.last_tool?;
        Some(json!({ "name": tool["name"], "input": tool["input"], "since": tool["startedAt"] }))
    }

    fn get_last_agent_text(&self, session_key: &str) -> Option<(String, String)> {
        self.last_agent_text(session_key)
    }

    fn topic_exists(&self, topic_id: &str) -> Option<bool> {
        self.topic_archived(topic_id).map(|row| row == Some(false))
    }

    fn topic_present(&self, topic_id: &str) -> Option<bool> {
        self.topic_archived(topic_id).map(|row| row.is_some())
    }

    fn archive_topic(&self, _topic_id: &str) -> PortResult<()> {
        Err(PortError::new(not_wired("server-chat::archive_topic_fully")))
    }

    fn awaits_command_wake(&self, session_key: &str) -> bool {
        use topics_server_fleet::api::commands::{CommandWakeState, Commands};
        let Some(commands) = self.app.services.find::<Commands>() else {
            not_wired("server-fleet::Commands");
            return false;
        };
        !matches!(commands.command_wake_state(session_key, None), CommandWakeState::None)
    }

    fn awaits_subagent_wake(&self, session_key: &str) -> bool {
        let Some(subagents) = self.app.services.find::<topics_server_subagents::Subagents>() else {
            not_wired("server-subagents::Subagents");
            return false;
        };
        subagents.runtime().wake_owed(session_key)
    }

    fn is_session_busy(&self, session_key: &str) -> bool {
        self.busy_sessions().iter().any(|key| key == session_key)
    }

    fn live_client_turn(&self) -> bool {
        self.client_turn_running()
    }

    fn is_client_project(&self, project_id: &str) -> bool {
        self.client_folder(self.project_folder(project_id).as_deref())
    }

    fn last_session_row_at(&self, session_key: &str) -> Option<i64> {
        self.last_row_at(session_key)
    }

    fn external_sessions_at(&self, path: &str) -> Option<Vec<Value>> {
        Some(self.outside_sessions(path))
    }

    // Delegated runs.

    fn delegated_policy_for_task(&self, task_id: &str) -> Option<Value> {
        self.delegated_policy(task_id)
    }

    fn is_delegated_task(&self, task_id: &str) -> Option<PortResult<bool>> {
        let read = self.app.ctx.db.read_blocking(|c| c.query_row("SELECT EXISTS (SELECT 1 FROM delegated_node_runs WHERE run_id = ?)", [task_id], |r| r.get(0)));
        // An unreadable table reads as delegated: the launch then fails closed.
        Some(read.map_err(|e| PortError::new(e.to_string())))
    }

    fn record_delegated_phase(&self, input: Value) -> Option<PortResult<Value>> {
        Some(self.delegated_phase(input))
    }

    fn abort_turn(&self, session_key: &str, cause: Value) -> Option<PortFuture<PortResult<()>>> {
        let headless = headless(&self.app)?;
        let key = session_key.to_string();
        Some(on_thread(move || headless.abort(&key, cause.as_str().unwrap_or("watchdog")).map_err(refused)))
    }

    // The remote lane: `dispatcher/remote*`.
    fn node_ports(&self) -> Option<Arc<dyn RemoteNodePorts>> {
        #[cfg(test)]
        if let Some(node) = self.app.services.find::<super::FakeNode>() {
            return Some(Arc::new(node.0.clone()));
        }
        Some(Arc::new(remote::RemoteNodes { app: self.app.clone() }))
    }
    fn overflow_machines(&self) -> Option<PortResult<Vec<Value>>> {
        remote::machines::overflow_machines(&self.app)
    }
    fn local_capabilities(&self) -> Option<Value> {
        remote::machines::local_capabilities(&self.app)
    }
    fn mac_bridge_covers(&self, task: &Value, roots: &[String]) -> Option<bool> {
        remote::machines::mac_bridge_covers(&self.app, task, roots)
    }
    fn cloud_credit(&self) -> Option<bool> {
        remote::machines::cloud_credit(&self.app)
    }
    fn cloud_paced(&self, task: &Value) -> Option<bool> {
        remote::machines::cloud_paced(&self.app, task)
    }
    fn cloud_pace_reason(&self, task: &Value) -> Option<String> {
        remote::machines::cloud_pace_reason(&self.app, task)
    }
    fn cloud_quota(&self) -> Option<Value> {
        remote::machines::cloud_quota(&self.app)
    }
    fn github_origin_of(&self, project_id: &str) -> Option<PortFuture<PortResult<bool>>> {
        remote::machines::github_origin_of(&self.app, project_id)
    }
    fn cloud_refuses_project(&self, project_id: &str) -> Option<Value> {
        remote::machines::cloud_refuses_project(&self.app, project_id)
    }

    fn has_media_save(&self) -> bool {
        true
    }

    fn save_node_media(&self, task_id: &str, comment_id: &str, node_path: &str, bytes: &[u8]) -> Option<String> {
        let dir = self.app.ctx.data_dir.join("media").join("node-delivery");
        let short = |id: &str| id.chars().take(8).collect::<String>();
        // The base name only: the node's path never chooses where this writes.
        let name = Path::new(node_path).file_name()?.to_string_lossy().into_owned();
        let safe = |id: &str| short(id).chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>();
        let local = dir.join(format!("{}-{}-{name}", safe(task_id), safe(comment_id)));
        let written = std::fs::create_dir_all(&dir).and_then(|()| std::fs::write(&local, bytes));
        written.map_err(|e| eprintln!("[node-media] not saved on {task_id}: {e}")).ok()?;
        Some(local.to_string_lossy().into_owned())
    }

    fn has_pending_question(&self, comments: &[Value]) -> bool {
        use topics_server_tasks::pure::board_questions::{pending_question_comment, ThreadRow};
        let rows: Vec<ThreadRow> = comments.iter().map(|c| serde_json::from_value(c.clone()).unwrap_or_default()).collect();
        pending_question_comment(&rows).is_some()
    }

    fn reopened_by_main_red(&self, comments: &[Value]) -> bool {
        use topics_server_shared::services::red_bounce::{reopened_by_main_red, RedBounceComment};
        let Some(board) = self.app.services.find::<super::super::shared::SharedPorts>() else {
            not_wired("server-app::wire::shared::SharedPorts");
            return false;
        };
        let rows: Vec<RedBounceComment> = comments.iter().filter_map(|c| serde_json::from_value(c.clone()).ok()).collect();
        reopened_by_main_red(&*board, &rows)
    }

    fn names_mac_only_paths(&self, text: Option<&str>, description: Option<&str>) -> bool {
        chats::mac_only_paths(text, description)
    }

    fn lacks_capabilities(&self, capabilities: &Value, reported: &[String]) -> bool {
        use topics_server_fleet::machine::capabilities::{missing_capabilities, MachineCapabilities};
        let caps: Option<MachineCapabilities> = serde_json::from_value(capabilities.clone()).ok();
        !missing_capabilities(caps.as_ref(), reported).is_empty()
    }
}
