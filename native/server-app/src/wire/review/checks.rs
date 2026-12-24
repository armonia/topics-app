//! `ports::checks` of `server-review`.

use topics_server_landing::api::LegRequest;
use topics_server_landing::ports::flow as landing_flow;
use topics_server_metering::machine::{fleet::proc_footprint_kb, governor};
use topics_server_prompt::memory_gate::CardPeaks;
use topics_server_prompt::ports::CardPeakPorts;
use topics_server_system_around::integrations::remote_check;
use topics_server_tasks::side::cards::live_weight::CardLiveWeights;

use super::*;

impl cp::CheckWords for ReviewHost {
    fn max_checks(&self) -> usize {
        board_contract::MAX_CHECKS
    }
    fn not_measured_exit(&self) -> i64 {
        i64::from(board_contract::NOT_MEASURED_EXIT)
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn gates_ci_cmd(&self) -> String {
        board_contract::GATES_CI_CHECK.1.to_string()
    }
    fn unit_ci_cmd(&self) -> String {
        board_contract::UNIT_CI_CHECK.1.to_string()
    }
    fn gates_steps(&self) -> Vec<String> {
        ci_api::GATES_STEPS.map(str::to_string).to_vec()
    }
    fn delivery_stopped_note(&self) -> String {
        rework_notes::DELIVERY_STOPPED_NOTE.to_string()
    }
    fn checks_summary_green(&self, skipped: &[(String, String)]) -> String {
        let skipped: Vec<_> = skipped
            .iter()
            .map(|(name, why)| if why.is_empty() { person_copy::Skipped::Name(name) } else { person_copy::Skipped::Why { name, why } })
            .collect();
        person_copy::checks_summary_green(&skipped)
    }
    fn stale_checks_note(&self, measured: bool) -> String {
        person_copy::stale_checks_note(measured)
    }
}

/// The run as the governor of `server-metering` keeps it: a photo, taken again at every change.
fn governed(run: &Arc<cp::FreezableRun>) -> governor::FreezableRun {
    let (frozen, thawed) = (Arc::downgrade(run), Arc::downgrade(run));
    governor::FreezableRun {
        id: run.id.clone(),
        pid: i32::try_from(run.pid).unwrap_or(0),
        name: run.name.clone(),
        task_id: run.task_id.clone(),
        started_at: run.started_at as f64,
        tree_kb: run.tree_kb(),
        queued: run.queued(),
        on_freeze: Some(Arc::new(move || {
            if let Some(run) = frozen.upgrade() {
                run.frozen();
            }
        })),
        on_thaw: Some(Arc::new(move || {
            if let Some(run) = thawed.upgrade() {
                run.thawed();
            }
        })),
    }
}

/// Two lists of the same runs: the brakes read this one, the governor its own.
impl cp::RunRegistry for ReviewHost {
    fn register_run(&self, run: Arc<cp::FreezableRun>) {
        let (host, live) = (Arc::downgrade(&self.0), Arc::downgrade(&run));
        run.on_change(move || {
            let (Some(host), Some(run)) = (host.upgrade(), live.upgrade()) else { return };
            // Under the lock: a change that lands after the end puts nothing back.
            let runs = lock(&host.runs);
            if runs.iter().any(|r| Arc::ptr_eq(r, &run)) {
                drop(governor::register_freezable_run(governed(&run)));
            }
        });
        let mut runs = lock(&self.0.runs);
        drop(governor::register_freezable_run(governed(&run)));
        match runs.iter_mut().find(|r| r.id == run.id) {
            Some(old) => *old = run,
            None => runs.push(run),
        }
    }
    fn unregister_run(&self, id: &str) {
        let mut runs = lock(&self.0.runs);
        runs.retain(|r| r.id != id);
        governor::register_freezable_run(governor::FreezableRun { id: id.to_string(), ..Default::default() })();
    }
    fn freezable_runs(&self) -> Vec<Arc<cp::FreezableRun>> {
        lock(&self.0.runs).clone()
    }
}

/// What the card price list reads. The live ledger belongs to `server-tasks`.
pub(super) struct PeakPorts(Weak<App>);

impl PeakPorts {
    fn ledger<T>(&self, ask: impl FnOnce(&mut CardLiveWeights) -> T) -> Option<T> {
        let Some(ledger) = self.0.upgrade().and_then(|app| app.services.find::<Mutex<CardLiveWeights>>()) else {
            static SAID: std::sync::Once = std::sync::Once::new();
            SAID.call_once(|| eprintln!("[review] live memory of the check trees not kept: {}", not_wired("server-tasks::side::cards::live_weight::CardLiveWeights")));
            return None;
        };
        let mut ledger = lock(&ledger);
        Some(ask(&mut ledger))
    }
}

impl CardPeakPorts for PeakPorts {
    fn total_mem_bytes(&self) -> f64 {
        // Unknown: no peak is above the machine, and none is refused for it.
        topics_server_fleet::machine::host::memory_bytes().map_or(f64::MAX, |(total, _)| total)
    }
    fn note_check_tree(&self, task_id: &str, mb: Option<f64>) {
        self.ledger(|l| l.note_check_tree(task_id, mb));
    }
    fn check_peak_mb(&self, task_id: &str) -> Option<f64> {
        self.ledger(|l| l.check_peak_mb(task_id)).flatten()
    }
    fn check_tree_mb(&self, task_id: &str) -> Option<f64> {
        self.ledger(|l| l.check_tree_mb(task_id)).flatten()
    }
    /// Asked by the async reading below, never from here.
    fn descendant_pids(&self, pid: i64) -> Vec<i64> {
        vec![pid]
    }
    fn proc_footprint_kb(&self, pid: i64) -> Option<f64> {
        proc_footprint_kb(pid)
    }
}

impl ReviewHost {
    /// `card-memory-peaks.json`, read at the first use.
    pub(super) fn peaks(&self) -> &CardPeaks<PeakPorts> {
        self.0.peaks.get_or_init(|| {
            let peaks = CardPeaks::new(PeakPorts(self.0.app.clone()));
            peaks.load_file(topics_server_core::dirs::app_data_dir().join("card-memory-peaks.json"), topics_server_core::js::now_ms());
            peaks
        })
    }
}

/// `slotCount` of `scripts/gate-slot.ts`.
pub(super) fn gate_slots(forced: Option<&str>, ci: bool, cores: usize) -> i64 {
    match forced.filter(|f| !f.is_empty()) {
        Some(raw) => raw.trim().parse::<f64>().ok().filter(|n| n.is_finite() && *n >= 0.0).map_or(0, |n| n as i64),
        None if ci => 0,
        None => i64::try_from(cores / 4).unwrap_or(2).max(2),
    }
}

impl cp::Processes for ReviewHost {
    fn kill_tree_and_group(&self, pid: u32) -> cp::BoxFuture<()> {
        Box::pin(topics_server_fleet::processes::tree::kill_process_tree(pid, KILL_GRACE, true))
    }
    fn low_priority_argv(&self, argv: Vec<String>) -> Vec<String> {
        low_priority::low_priority_argv(&argv, low_priority::platform(), low_priority::knobs())
    }
    fn pinned_bun_path(&self, cwd: &Path, base_path: Option<&str>) -> (Option<String>, Option<String>) {
        let pinned = topics_server_system_around::processes::probes::pinned_bun_path(&cwd.to_string_lossy(), base_path, &self.0.root.to_string_lossy());
        (pinned.path, pinned.note)
    }
    fn gate_slots(&self) -> i64 {
        let ci = std::env::var("CI").is_ok_and(|v| !v.is_empty());
        gate_slots(std::env::var("TOPICS_GATE_SLOTS").ok().as_deref(), ci, std::thread::available_parallelism().map_or(4, |n| n.get()))
    }
    fn process_state(&self, pid: i64) -> Option<String> {
        let pid = u32::try_from(pid).ok()?;
        let out = Command::new("ps").args(["-o", "pid=,state=", "-p", &pid.to_string()]).output().ok()?;
        topics_server_fleet::processes::liveness::parse_states(&String::from_utf8_lossy(&out.stdout)).remove(&pid)
    }
    /// `None` where the system keeps no footprint (everywhere but macOS), as in Bun.
    fn tree_footprint_kb(&self, pid: u32) -> cp::BoxFuture<Option<f64>> {
        Box::pin(async move {
            let mut pids = topics_server_fleet::processes::tree::descendant_pids(pid, false).await;
            pids.insert(pid);
            let read: Vec<f64> = pids.into_iter().filter_map(|p| proc_footprint_kb(i64::from(p))).collect();
            (!read.is_empty()).then(|| read.iter().sum())
        })
    }
    fn record_card_live_tree(&self, task_id: &str, mb: Option<f64>) {
        self.peaks().record_live_tree(task_id, mb);
    }
    fn record_card_mem_peak(&self, task_id: &str, gb: f64) {
        self.peaks().record(task_id, gb, topics_server_core::js::now_ms());
    }
}

/// Byte offset of a UTF-16 offset, as `server-capacity` counts.
pub(super) fn byte_at(text: &str, units: usize) -> usize {
    let mut seen = 0;
    for (at, c) in text.char_indices() {
        if seen >= units {
            return at;
        }
        seen += c.len_utf16();
    }
    text.len()
}

impl cp::SlotLines for ReviewHost {
    fn parse_slot_acquired(&self, text: &str) -> Option<i64> {
        topics_server_capacity::queues::slot_acquired::parse_slot_acquired(text).map(|ms| ms as i64)
    }
    fn parse_slot_run(&self, text: &str) -> Option<(String, usize)> {
        topics_server_capacity::queues::slot_acquired::parse_slot_run(text).map(|r| (r.run, byte_at(text, r.end)))
    }
    fn has_slot_waiting(&self, text: &str) -> bool {
        topics_server_capacity::queues::slot_acquired::has_slot_waiting(text)
    }
    fn find_slot_queued_again(&self, text: &str, run: &str) -> Option<(usize, i64, i64)> {
        topics_server_capacity::queues::slot_acquired::find_slot_queued_again(text, run).map(|q| (byte_at(text, q.end), q.pid as i64, q.group as i64))
    }
    fn find_slot_reacquired(&self, text: &str, run: &str) -> Option<usize> {
        topics_server_capacity::queues::slot_acquired::find_slot_reacquired(text, run).map(|end| byte_at(text, end))
    }
    fn parse_gate_slowdown(&self, text: &str) -> Option<f64> {
        gate_slowdown::parse_gate_slowdown(text)
    }
    fn time_slack(&self, load: f64, cores: usize, forced: Option<&str>) -> f64 {
        test_time_slack::time_slack(load, cores as f64, forced)
    }
    fn time_slack_note(&self, slack: f64, load: f64, cores: usize) -> String {
        test_time_slack::time_slack_note(slack, load, cores as f64)
    }
}

/// The queue and probe templates of the machine; empty: every check runs here.
fn remote_template(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

impl cp::RemoteChecks for ReviewHost {
    fn runs_remotely(&self, cmd: &str) -> bool {
        remote_check::runs_remotely(&remote_template(remote_check::HEAVY_QUEUE_ENV), cmd)
    }
    fn with_remote_fallback(&self, inner: cp::Exec) -> cp::Exec {
        let (queue, probe) = (remote_template(remote_check::HEAVY_QUEUE_ENV), remote_template(remote_check::HEAVY_PROBE_ENV));
        remote_or_here(inner, queue, probe, Duration::from_millis(remote_check::CONTACT_TIMEOUT_MS))
    }
}

/// `withRemoteFallback`. The port in `server-system-around` blocks a thread for
/// the whole check, so the race is written here on its public rules.
pub(super) fn remote_or_here(inner: cp::Exec, queue: String, probe: String, contact: Duration) -> cp::Exec {
    if queue.trim().is_empty() {
        return inner;
    }
    let probe = if probe.trim().is_empty() { queue.clone() } else { probe };
    Arc::new(move |check: cp::ReviewCheck, opts: cp::ExecOpts| {
        let (inner, queue, probe) = (inner.clone(), queue.clone(), probe.clone());
        Box::pin(async move {
            if !remote_check::is_heavy_check(&check.cmd) {
                return inner(check, opts).await;
            }
            let cwd = opts.cwd.to_string_lossy().into_owned();
            let asked = cp::ReviewCheck { name: format!("{} (contatto)", check.name), cmd: remote_check::remote_command(&probe, &cwd, "true") }; // allow-italian: check name Bun uses
            // Its own deadline kills it: the race only stops waiting for it.
            let short = cp::ExecOpts { timeout_ms: i64::try_from(contact.as_millis()).unwrap_or(i64::MAX), ..opts.clone() };
            let (reachable, why) = match tokio::time::timeout(contact, tokio::spawn(inner(asked, short))).await {
                Ok(Ok(run)) if run.timed_out => (run.ok, "nessuna risposta".to_string()), // allow-italian: text Bun shows
                Ok(Ok(run)) => (run.ok, format!("contatto uscito {}", run.code.map_or("null".into(), |c| c.to_string()))), // allow-italian: text Bun shows
                Ok(Err(error)) => (false, error.to_string()),
                Err(_) => (false, "nessuna risposta".to_string()), // allow-italian: text Bun shows
            };
            if opts.signal.as_ref().is_some_and(checks_api::Cancel::is_cancelled) {
                return inner(check, opts).await;
            }
            if !reachable {
                let held = match &opts.local_gate {
                    Some(gate) => Some(gate(check.name.clone()).await),
                    None => None,
                };
                let run = inner(check, opts).await;
                drop(held);
                let tail = format!("[nodo remoto non raggiunto: {why}; eseguito in locale]\n{}", run.tail); // allow-italian: text Bun shows
                return cp::CheckRun { tail, ran_on: Some("local".into()), ..run };
            }
            // The row keeps the declared command, not the transport.
            let sent = cp::ReviewCheck { name: check.name.clone(), cmd: remote_check::remote_command(&queue, &cwd, &check.cmd) };
            let run = inner(sent, opts).await;
            cp::CheckRun { cmd: check.cmd, ran_on: Some("remote".into()), ..run }
        })
    })
}

pub(super) fn fleet_verdict(v: &cp::SwapVerdict) -> topics_server_fleet::nodes::mem_signal::SwapVerdict {
    topics_server_fleet::nodes::mem_signal::SwapVerdict {
        sustained: v.sustained,
        pages_read_back_per_s: v.pages_read_back_per_s,
        debt_gb_per_min: v.debt_gb_per_min,
        swap_pct: v.swap_pct,
        covered_ms: v.covered_ms,
    }
}

impl cp::SwapWords for ReviewHost {
    fn swap_signs(&self, verdict: &cp::SwapVerdict) -> String {
        topics_server_fleet::nodes::mem_signal::swap_signs(&fleet_verdict(verdict))
    }
    fn swap_reason(&self, verdict: &cp::SwapVerdict) -> String {
        topics_server_fleet::nodes::mem_signal::swap_reason_it(&fleet_verdict(verdict))
    }
}

impl cp::ServerLog for ReviewHost {
    fn log(&self, level: cp::LogLevel, line: &str) {
        match level {
            cp::LogLevel::Log => println!("{line}"),
            cp::LogLevel::Warn | cp::LogLevel::Error => eprintln!("{line}"),
        }
    }
}

impl cp::ChecksLights for ReviewHost {
    fn clear_stale(&self, is_live: &dyn Fn(&str) -> bool) -> Result<Vec<String>, String> {
        let running = self.read_now(|db| {
            db.prepare("SELECT id FROM tasks WHERE checks_state = 'running'")?.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        // `is_live` cannot travel to the writer: only what it rejected here may
        // be switched off there, so a run that starts in between stays lit.
        let dead: Vec<String> = running.into_iter().filter(|id| !is_live(id)).collect();
        if dead.is_empty() {
            return Ok(dead);
        }
        self.change(move |svc| svc.clear_stale_checks_runs(&move |id| !dead.iter().any(|d| d == id)))
    }
    fn announce(&self, task_id: &str) {
        self.tell(task_id);
    }
    fn resume(&self, task_id: &str) {
        match self.find::<LandingDesk>() {
            Some(desk) => desk.flow().settle_delivery(task_id),
            None => eprintln!("[review] resume {task_id}: {}", not_wired("server-landing::LandingDesk")),
        }
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

impl cp::BounceDesk for ReviewHost {
    fn recorded_actor(&self, actor: &str, by: Option<&str>) -> String {
        comment_author::recorded_actor(actor, by).to_string()
    }
    fn reviewer_covers(&self, project_id: &str) -> Result<Vec<String>, String> {
        self.read_now(|db| Ok(topics_server_tasks::side::cards::workflow::read_workflow_rules(db, project_id).map(|r| r.reviewer_covers)))?
            .map_err(|e| e.to_string())
    }
    /// The first owner of the app settings, else a word that names nobody.
    fn owner_name(&self) -> String {
        let settings = self.read_now(topics_server_prefs::settings::app_settings).unwrap_or(Value::Null);
        let raw = &settings["settings"]["ownerNames"];
        let list = match raw {
            Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
            other => other.clone(),
        };
        list.as_array()
            .and_then(|names| names.iter().filter_map(Value::as_str).map(str::trim).find(|n| !n.is_empty()))
            .unwrap_or("owner")
            .to_string()
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: content.into(), kind: Some("service".into()), ..Default::default() };
        self.change(move |svc| svc.add_comment(&args).map(drop))
    }
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        records::set_land_intent(&self.board()?, task_id, None, false).map(drop)
    }
}

pub(super) fn sweep_task(db: &Connection, id: &str) -> rusqlite::Result<Option<cp::SweepTask>> {
    db.query_row(
        "SELECT id, project_id, delivery_commit, delivery_branch, human_ask, checks_state, checks_commit, created_at, land_intent FROM tasks WHERE id = ?1",
        [id],
        |r| {
            Ok(cp::SweepTask {
                id: r.get(0)?,
                project_id: r.get(1)?,
                delivery_commit: r.get(2)?,
                delivery_branch: r.get(3)?,
                human_ask: r.get(4)?,
                checks_state: r.get(5)?,
                checks_commit: r.get(6)?,
                created_at: r.get(7)?,
                land_intent: r.get(8)?,
            })
        },
    )
    .optional()
}

/// A leg of the land's gate as the sweep reads it.
fn checks_leg(leg: Option<landing_flow::ChecksLeg>) -> checks_api::ChecksLeg {
    use checks_api::{ChecksLeg, ChecksVerdict, InterruptReason};
    match leg {
        None | Some(landing_flow::ChecksLeg::Interrupted(None)) => ChecksLeg::Nothing,
        Some(landing_flow::ChecksLeg::Pending) => ChecksLeg::Pending,
        Some(landing_flow::ChecksLeg::Verdict(v)) => ChecksLeg::Verdict(ChecksVerdict { ok: v.ok, comment: v.comment }),
        Some(landing_flow::ChecksLeg::Interrupted(Some(why))) => ChecksLeg::Interrupted(match why {
            landing_flow::Interrupt::Shutdown => InterruptReason::Shutdown,
            landing_flow::Interrupt::Swap => InterruptReason::Swap,
            landing_flow::Interrupt::Cancelled => InterruptReason::Cancelled,
        }),
    }
}

impl ReviewHost {
    pub(super) fn ci_phase(&self) -> Result<Arc<ci_api::CiPhase>, String> {
        self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired("server-review::CiPhase"))
    }
}

impl cp::ReviewDesk for ReviewHost {
    fn run_checks_gate(&self, task_id: &str, project_id: &str, leg_ms: i64, first: bool) -> cp::BoxFuture<Result<checks_api::ChecksLeg, String>> {
        let mut leg = LegRequest::new(task_id, project_id, u64::try_from(leg_ms).unwrap_or(0));
        leg.fresh = first;
        let host = self.clone();
        Box::pin(async move { host.desk(move |desk| checks_leg(desk.flow().run_checks_gate(&leg))).await })
    }
    fn capture_delivery(&self, _task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        Box::pin(async { refuse("server-landing::LandingDesk::capture_delivery (history::task_delivery_capture has no DeliveryCaptureDeps)") })
    }
    fn node_measure(&self, task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        let (host, task) = (self.clone(), task_id.to_string());
        Box::pin(async move { host.desk(move |desk| desk.flow().node_meter().map(|meter| meter.measure(&task)).ok_or_else(|| not_wired("server-landing::Flow::node_meter"))).await? })
    }
    fn bounce_red(&self, project_id: &str, task_id: &str) -> cp::BoxFuture<Result<bool, String>> {
        let (host, project, task) = (self.clone(), project_id.to_string(), task_id.to_string());
        Box::pin(async move { host.ci_phase()?.bounce_red(&project, &task).await })
    }
    /// Through the land: it closes the orphan attempts before the phase takes the card.
    fn after_delivery(&self, project_id: &str, task_id: &str) -> cp::BoxFuture<Result<(), String>> {
        let (host, project, task) = (self.clone(), project_id.to_string(), task_id.to_string());
        Box::pin(async move { host.desk(move |desk| desk.flow().after_delivery(&project, &task)).await? })
    }
    fn bounce_with_reason(&self, project_id: &str, task_id: &str, why: &str, no_outcome: bool) -> Result<bool, String> {
        let phase = self.ci_phase()?;
        let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
        let how = if no_outcome { ci_api::BounceAs::NoOutcome } else { ci_api::BounceAs::Red };
        std::thread::scope(|scope| scope.spawn(|| runtime.block_on(phase.bounce_with_reason(project_id, task_id, why, how))).join()).map_err(|_| "the send-back stopped".into())
    }
    /// `None`: there is no repository to ask, or `gh` did not say.
    fn review_pr_mergeable(&self, task_id: &str, branch: &str) -> cp::BoxFuture<Option<String>> {
        let (host, task_id, branch) = (self.clone(), task_id.to_string(), branch.to_string());
        Box::pin(async move {
            host.desk(move |desk| {
                let repo = desk.delivery_ref(&task_id)?.repo_path;
                let argv = ["gh", "pr", "list", "--head", &branch, "--state", "open", "--json", "mergeable", "--limit", "1"];
                let out = desk.runner().run(&landing::Command { argv: &argv, cwd: Some(&repo), timeout: Duration::from_millis(CALL_TIMEOUT_MS), ..Default::default() });
                if out.code != 0 {
                    return None;
                }
                let listed: Value = serde_json::from_str(&out.stdout).ok()?;
                listed.get(0)?["mergeable"].as_str().filter(|s| !s.is_empty()).map(str::to_string)
            })
            .await
            .ok()
            .flatten()
        })
    }
    fn reviewer_covers(&self, project_id: &str) -> bool {
        cp::BounceDesk::reviewer_covers(self, project_id).is_ok_and(|covers| !covers.is_empty())
    }
    /// False without a repository or an answer: nothing is taken for green.
    fn github_ci_green(&self, task: &cp::SweepTask) -> cp::BoxFuture<bool> {
        let (host, task_id, commit) = (self.clone(), task.id.clone(), task.delivery_commit.clone().unwrap_or_default());
        Box::pin(async move {
            let Some(desk) = host.find::<LandingDesk>() else { return false };
            if commit.is_empty() {
                return false;
            }
            let found = desk.clone();
            let Ok(Some(found)) = tokio::task::spawn_blocking(move || found.delivery_ref(&task_id)).await else { return false };
            commit_ci_green(&RunnerSpawn(desk.runner().clone()), &found.repo_path, &commit).await
        })
    }
    fn ask_person(&self, task_id: &str, project_id: &str, question: &str) -> Result<(), String> {
        let args: UpdateArgs = reshape!(json!({
            "taskId": task_id, "actor": "human", "by": "system", "projectId": project_id, "patch": { "humanAsk": question },
        }))?;
        let asked = self.change(move |svc| svc.update(&args))?;
        self.0.ctx.events.publish(updated_frame(&asked));
        Ok(())
    }
    fn task(&self, task_id: &str) -> Option<cp::SweepTask> {
        self.read_now(|db| sweep_task(db, task_id)).unwrap_or_else(|e| {
            eprintln!("[review] card {task_id} unreadable: {e}");
            None
        })
    }
    fn broadcast_updated(&self, _project_id: &str, task_id: &str) {
        self.tell(task_id);
    }
    fn no_outcome_message(&self, commit: &str, tries: i64) -> String {
        red_bounce::no_outcome_message(commit, usize::try_from(tries).unwrap_or(0))
    }
    fn remeasure(&self, task_id: &str) -> Result<Option<cp::RemeasureRecord>, String> {
        let found = self.read_now(|db| retry_ceiling::get(db, &REMEASURE_COLUMNS, task_id))?;
        Ok(found.map(|r| cp::RemeasureRecord { commit: r.commit, at: r.at, tries: r.tries }))
    }
    fn set_remeasure(&self, task_id: &str, record: &cp::RemeasureRecord) -> Result<(), String> {
        let (id, record) = (task_id.to_string(), RetryRecord { commit: record.commit.clone(), at: record.at, tries: record.tries });
        self.write_now(move |db| retry_ceiling::set(db, &REMEASURE_COLUMNS, &id, &record))
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}
