//! The port traits of `schedule/ports.rs` over what the neighbours offer.

use std::sync::atomic::{AtomicI64, Ordering};
use topics_server_native_agent::guard::review;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use axum::http::HeaderMap;
use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection, OptionalExtension};
use topics_server_core::Ctx;
use topics_server_fleet::api::commands::{process_group_alive, read_process_group_identity, Commands, JobCommandSpec};
use topics_server_attention::api::TurnEnd;
use topics_server_metering::schedule::agent::AgentAction;
use topics_server_metering::schedule::attention_sync::AutomationBell;
use topics_server_metering::schedule::command::CommandAction;
use topics_server_metering::schedule::deliver::send::Sender;
use topics_server_metering::schedule::engine::{Executor, StartResult};
use topics_server_metering::schedule::jobs::StartVerdict;
use topics_server_metering::schedule::jobs::JobsHooks;
use topics_server_metering::schedule::ports::{self, CommandSpec, GroupIdentity, NewCard, ProcessGroup, ProcessRegistry};
use topics_server_metering::schedule::store::{Fail, Job, RunRow};
use topics_server_providers::registry::Registry;
use topics_server_shared::ports::BoardIds;
use topics_server_tasks::api::CreateTaskInput;
use topics_server_tasks::TaskService;

use crate::wire::chat_around::person::Person;
use crate::App;

const NO_PROCESSES: &str = "not wired: server-fleet::Commands";

/// `isQuietMode` and `quietSkip` of `scripts/lib/db/quiet-mode.ts`.
pub fn quiet(what: &str) -> bool {
    let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let what = what.to_lowercase();
    let kept = std::env::var("TOPICS_QUIET_KEEP")
        .is_ok_and(|v| v.split(',').any(|f| !f.trim().is_empty() && what.contains(&f.trim().to_lowercase())));
    on && !kept
}

/// One column of the settings row; `None` when unset or unreadable.
pub fn setting<T: topics_server_core::rusqlite::types::FromSql + Send + 'static>(ctx: &Ctx, column: &'static str) -> Option<T> {
    ctx.db
        .read_blocking(move |db| db.query_row(&format!("SELECT {column} FROM app_settings WHERE id = 1"), [], |r| r.get::<_, Option<T>>(0)).optional())
        .ok()
        .flatten()
        .flatten()
}

/// No instant pinned: the scheduler reads the system clock.
pub const NO_CLOCK: i64 = i64::MIN;

pub struct Host {
    pub ctx: Ctx,
    pub test_now: Arc<AtomicI64>,
}

impl ports::ScheduleHost for Host {
    fn now_ms(&self) -> i64 {
        match self.test_now.load(Ordering::SeqCst) {
            NO_CLOCK => topics_server_core::js::now_ms(),
            pinned => pinned,
        }
    }
    fn device_zone(&self) -> String {
        topics_server_prefs::zone::device(setting::<String>(&self.ctx, "time_zone").as_deref()).name().to_string()
    }
    fn delivery_setting(&self) -> Option<String> {
        setting(&self.ctx, "scheduled_delivery_json")
    }
    fn quiet(&self, what: &str) -> bool {
        quiet(what)
    }
}

/// The checkout of a project under either of its two names.
pub fn project_path(db: &Connection, project_id: Option<&str>) -> Option<String> {
    let id = project_id.filter(|p| !p.is_empty())?;
    topics_server_shared::server::project_identity::project_path_of_any_id(
        db,
        &Ids,
        |store_id| db.query_row("SELECT path FROM projects WHERE id = ?", [store_id], |r| r.get(0)).ok(),
        id,
    )
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

/// The codecs of a topic row.
pub(super) struct Topics;

impl topics_server_chat_around::ports::TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> topics_server_core::rusqlite::Result<Vec<String>> {
        Ok(topics_server_chat::checks::global_orchestrator_session::list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &Connection) -> topics_server_core::rusqlite::Result<Vec<String>> {
        Ok(topics_server_chat::external::chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> topics_server_core::rusqlite::Result<Option<Vec<String>>> {
        topics_server_chat::external::chat_tools::read_chat_tools(Some(db), session_key)
    }
}

/// The board of `server-tasks`, on the connection of the run's own transaction.
pub struct Board {
    pub app: Weak<App>,
}

impl ports::Board for Board {
    fn create_scheduled_card(&self, db: &Connection, card: &NewCard) -> Result<String, String> {
        let board = self.app.upgrade().and_then(|app| app.services.find::<crate::wire::tasks::Board>()).ok_or("not wired: server-tasks::TaskService::create")?;
        let input = CreateTaskInput {
            project_id: card.project_id.clone(),
            text: card.text.clone(),
            status: Some(card.status.clone()).filter(|s| !s.is_empty()),
            description: card.description.clone(),
            model: card.model.clone(),
            agent_id: card.agent_id.clone(),
            created_by: Some(card.created_by.to_string()),
            ..Default::default()
        };
        let task = TaskService::new(db, &*board).create(&input).map_err(|e| e.message)?;
        for label in &card.labels {
            db.execute("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'human', ?)", params![task.id, label, card.label_created_at])
                .map_err(|e| e.to_string())?;
        }
        Ok(task.id)
    }
    fn project_id_for_path(&self, path: &str) -> String {
        Ids.project_id_for_path(path)
    }
}

/// The registry of processes of `server-fleet`, when its wiring installed it.
pub struct Processes {
    pub app: Weak<App>,
}

fn commands(app: &Weak<App>) -> Option<Arc<Commands>> {
    app.upgrade().and_then(|app| app.services.find::<Commands>())
}

/// The last `max_bytes` of a log; empty when there is none.
fn tail(path: &Path, max_bytes: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(max_bytes as u64)))?;
        let mut bytes = Vec::new();
        file.take(max_bytes as u64).read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    read().map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}

impl ProcessRegistry for Processes {
    fn start(&self, spec: &CommandSpec) -> Result<String, String> {
        let app = self.app.upgrade().ok_or(NO_PROCESSES)?;
        // Judged at every start, on the command that is about to run, whoever switched the job on.
        let production = crate::wire::fleet::processes::refusal::production_root(&app.root);
        if let Some(refusal) = review::scheduled_command_refusal(&spec.argv, spec.stdin.as_deref(), &spec.cwd, production.as_deref()) {
            return Err(format!("Not started, refused by a fixed rule: {refusal}"));
        }
        let commands = commands(&self.app).ok_or(NO_PROCESSES)?;
        let spec = JobCommandSpec {
            job_id: spec.job_id.clone(),
            run_id: spec.run_id.clone(),
            argv: spec.argv.clone(),
            cwd: spec.cwd.clone(),
            stdin: spec.stdin.clone(),
            env: spec.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            timeout_sec: spec.timeout_sec,
        };
        commands.start_job_command_process(spec).map(|s| s.process_id).map_err(|e| e.to_string())
    }

    fn stop(&self, process_id: &str) {
        match commands(&self.app) {
            // The handle only says when the group is gone; the next sweep reads that.
            Some(commands) => drop(commands.stop_job_command(process_id)),
            None => eprintln!("[schedule] {NO_PROCESSES}::stop_job_command ({process_id})"),
        }
    }

    fn groups(&self) -> Vec<ProcessGroup> {
        let Some(commands) = commands(&self.app) else { return Vec::new() };
        commands
            .process_groups()
            .list()
            .into_iter()
            .map(|g| ProcessGroup { process_id: g.process_id, owner_key: g.owner_key, pgid: g.pgid, leader_pid: g.leader_pid, leader_start_time: g.leader_start_time })
            .collect()
    }

    fn group_alive(&self, pgid: i64) -> Result<bool, ()> {
        Ok(process_group_alive(pgid))
    }

    fn identity(&self, pid: i64) -> Result<Option<GroupIdentity>, ()> {
        Ok(read_process_group_identity(pid).map(|i| GroupIdentity { pid: i.pid, pgid: i.pgid, start_time: i.start_time }))
    }

    fn exit_code(&self, process_id: &str) -> Option<i64> {
        let commands = commands(&self.app)?;
        topics_server_fleet::api::commands::read_exit_code(&commands.exit_path(process_id))
    }

    fn timed_out(&self, process_id: &str) -> bool {
        commands(&self.app).is_some_and(|c| c.timeout_mark_path(process_id).exists())
    }

    fn tails(&self, process_id: &str, max_bytes: usize) -> (String, String) {
        let Some(commands) = commands(&self.app) else { return Default::default() };
        (tail(&commands.log_path(process_id), max_bytes), tail(&commands.stderr_path(process_id), max_bytes))
    }
}

/// The command action, held back from judging runs while nobody can see them:
/// without the registry every open run would read as dead and start again.
pub struct CommandExecutor {
    pub app: Weak<App>,
    pub action: Arc<CommandAction>,
}

impl Executor for CommandExecutor {
    fn start(&self, db: &Connection, job: &Job, run: &RunRow, now: i64) -> Result<StartResult, Fail> {
        self.action.start(db, job, run, now)
    }
    fn stop(&self, db: &Connection, job: &Job, run: &RunRow) -> Result<(), Fail> {
        self.action.stop(db, job, run)
    }
    fn sweep(&self, db: &Connection, now: i64) -> Result<(), Fail> {
        if commands(&self.app).is_none() {
            let sql = "SELECT 1 FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id WHERE r.status = 'running' AND COALESCE(json_extract(r.action_json, '$.kind'), json_extract(j.action_json, '$.kind')) = 'command' LIMIT 1";
            // Said only when there is a run to judge.
            return match topics_server_metering::schedule::store::exists(db, sql, [])? {
                true => Err(NO_PROCESSES.into()),
                false => Ok(()),
            };
        }
        self.action.sweep(db, now)
    }
}

pub struct Bell {
    pub app: Weak<App>,
}

impl Bell {
    fn attention(&self, work: impl FnOnce(&mut topics_server_attention::api::AttentionStore)) {
        type Store = Mutex<topics_server_attention::api::AttentionStore>;
        match self.app.upgrade().and_then(|app| app.services.find::<Store>()) {
            Some(store) => work(&mut store.lock().unwrap_or_else(|p| p.into_inner())),
            None => eprintln!("[schedule] not wired: server-attention::AttentionStore"),
        }
    }
}

impl AutomationBell for Bell {
    fn waits(&self, job_id: &str, wait_id: &str, words: &str) {
        let subject = topics_server_attention::api::job_subject(job_id);
        self.attention(|store| {
            store.open_hold(&subject, "automation", "permission", wait_id, Some(words), None);
        });
    }
    fn clear(&self, job_id: &str) {
        let subject = topics_server_attention::api::job_subject(job_id);
        self.attention(|store| {
            store.close_hold(&subject, "automation");
        });
    }
    fn recovered(&self, job_id: &str) {
        let subject = topics_server_attention::api::job_subject(job_id);
        self.attention(|store| {
            let now = store.get_attention(&subject);
            if now["lit"] == true && now["outcome"] == "error" {
                store.mark_seen(&[serde_json::json!({ "subject": subject, "epoch": now["epoch"], "turnAt": now["lastTurnAt"] })], false);
            }
        });
    }
    fn failed(&self, job_id: &str, turn_id: &str, words: &str) {
        let subject = topics_server_attention::api::job_subject(job_id);
        let end = TurnEnd { turn_id: Some(turn_id.to_string()), outcome: Some("error".into()), detail: Some(words.to_string()), ..Default::default() };
        self.attention(|store| {
            store.turn_ended(&subject, end);
        });
    }
}

impl Bell {
    /// Something that happened and asks nothing: it lights as finished, with the
    /// words as its title, and stays in the log.
    fn tell(&self, subject: &str, title: &str, dedupe_key: &str) {
        self.record(subject, title, "You can switch it off.", dedupe_key, false);
        let end = TurnEnd { turn_id: Some(dedupe_key.to_string()), outcome: Some("done".into()), detail: Some(title.to_string()), ..Default::default() };
        self.attention(|store| {
            store.turn_ended(subject, end);
        });
    }
    /// `lights`: false is a row for the log only.
    fn record(&self, subject: &str, title: &str, body: &str, dedupe_key: &str, lights: bool) {
        type Store = Mutex<topics_server_attention::api::AttentionStore>;
        match self.app.upgrade().and_then(|app| app.services.find::<Store>()) {
            Some(store) => {
                let mut store = store.lock().unwrap_or_else(|p| p.into_inner());
                topics_server_attention::api::record_subject_notice(&mut store, subject, title, Some(body), dedupe_key, lights);
            }
            None => eprintln!("[schedule] not wired: server-attention::record_subject_notice ({subject}: {title})"),
        }
    }
}

impl ports::Bell for Bell {
    fn notice(&self, _db: &Connection, subject: &str, title: &str, body: &str, dedupe_key: &str) {
        self.record(subject, title, body, dedupe_key, true);
    }
    fn job_subject(&self, job_id: &str) -> String {
        topics_server_attention::api::job_subject(job_id)
    }
}

pub struct Hooks {
    pub app: Weak<App>,
    pub sender: Arc<Sender>,
    pub agent: Arc<AgentAction>,
    pub bell: Arc<Bell>,
}

/// `registryHome`.
pub(super) fn registry_home(home: &Path) -> std::path::PathBuf {
    match std::env::var("JARVIS_CHANNELS_HOME").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        Some(set) => set.into(),
        None => home.join("Library/Application Support/jarvis-channels"),
    }
}

impl JobsHooks for Hooks {
    fn paused_by_agent(&self, id: &str, name: &str) {
        let title = format!("An agent created the job \"{name}\"");
        self.bell.record(&topics_server_attention::api::job_subject(id), &title, "It is paused until you turn it on.", &format!("agent-job:{id}"), false);
    }
    fn started_flagged(&self, id: &str, name: &str, by: &str, reason: &str) {
        let who = by.strip_prefix("agent:").map_or_else(|| by.to_string(), |chat| format!("agent {}", chat.chars().take(8).collect::<String>()));
        let title = format!("\"{name}\" was started by {who}. The reviewer: {reason}");
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
        self.bell.tell(&topics_server_attention::api::job_subject(id), &title, &format!("agent-job-flagged:{id}:{now}"));
    }
    fn turned_off(&self, db: &Connection, job: &Job) {
        if let Err(error) = self.agent.turned_off(db, job) {
            eprintln!("[schedule] turned-off hook failed: {error}");
        }
    }
    fn project_path(&self, db: &Connection, project_id: &str) -> Option<String> {
        project_path(db, Some(project_id))
    }
    fn agent_limit_reached(&self, limit: i64) {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
        let day = topics_server_metering::schedule::time::iso(now).unwrap_or_default();
        let title = format!("{limit} jobs started by agents are on: the limit");
        let body = "The next one an agent creates or switches on waits for you. Switch off the ones you do not need.";
        let key = format!("agent-jobs-limit:{}", day.get(..10).unwrap_or_default());
        self.bell.record(&topics_server_attention::api::job_subject("agent-jobs-limit"), &title, body, &key, false);
    }
    fn agent_job_mode(&self) -> String {
        self.sender.settings().agent_jobs.to_string()
    }
    fn known_agents(&self) -> Option<Vec<String>> {
        let home = self.app.upgrade()?.ctx.home.clone();
        let expand = |path: &str| match path.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", home.display()),
            _ => path.to_string(),
        };
        match topics_server_prompt::agents::read_agents(&registry_home(&home), expand) {
            Ok(agents) => Some(agents.into_iter().map(|a| a.id).collect()),
            Err(error) => {
                eprintln!("[schedule] the agent registry cannot be read: {error}");
                Some(Vec::new())
            }
        }
    }
}

/// One request of the scheduled jobs: who is asking and what the providers list.
pub struct RouteHost {
    pub app: Weak<App>,
    pub method: String,
    /// Path and query as they came: what the person's signature covers.
    pub target: String,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
    /// `isVerifiedPerson`, judged once: a signature's nonce is usable once.
    pub verdict: OnceLock<bool>,
    /// The models of the connected providers, read before the database is taken.
    pub models: Vec<String>,
    /// What the request would start without the signature, judged (PERMPOL-08).
    pub start: Option<StartVerdict>,
}

impl RouteHost {
    /// `isVerifiedPerson`: the signature, judged once.
    fn strictly_verified_person(&self) -> bool {
        *self.verdict.get_or_init(|| {
            self.app.upgrade().is_some_and(|app| {
                tokio::task::block_in_place(|| Person::new(&app, &app.ctx).verified(&self.method, &self.target, &self.headers, &self.body))
            })
        })
    }
}

impl ports::ScheduleRouteHost for RouteHost {
    /// SECURITY, inherited from Bun: off macOS, with no enrolled key and
    /// `TOPICS_REQUIRE_PERSON_SIGNATURE` other than `1`, the header
    /// `X-Topics-Action-Origin: interface` without an agent credential passes,
    /// except where the administrator has yet to install a key (PERSON-SIG-18).
    fn verified_person(&self) -> bool {
        self.strictly_verified_person()
            || self.app.upgrade().is_some_and(|app| tokio::task::block_in_place(|| Person::new(&app, &app.ctx).interface_alone(&self.headers)))
    }
    fn needs_key(&self) -> bool {
        // Only a registered key can answer the refusal.
        self.app.upgrade().is_some_and(|app| {
            let person = Person::new(&app, &app.ctx);
            person.by_interface(&self.headers) && tokio::task::block_in_place(|| person.keys().read()).is_some()
        })
    }
    fn author(&self) -> Option<String> {
        self.app.upgrade().map(|app| crate::wire::tasks_api::request_author(&app, &self.headers))
    }
    fn person_only_body(&self, what: &str) -> Value {
        Person::only_body(what)
    }
    fn carries_signature(&self) -> bool {
        ["x-topics-person-signature", "x-topics-passkey"].iter().any(|name| self.headers.get(*name).and_then(|v| v.to_str().ok()).is_some_and(|v| !v.trim().is_empty()))
    }
    fn known_models(&self) -> Vec<String> {
        self.models.clone()
    }
    fn start_verdict(&self) -> Option<StartVerdict> {
        self.start.clone()
    }
}

/// Every model id of the connected providers (`boot/routers-second.ts`); empty
/// means nothing can be checked. Blocks: call it from a blocking thread.
pub fn connected_models(app: &Weak<App>) -> Vec<String> {
    let Some(registry) = app.upgrade().and_then(|app| app.services.find::<Registry>()) else {
        eprintln!("[schedule] not wired: server-providers::Registry, the model of an agent job is not checked");
        return Vec::new();
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return Vec::new() };
    let mut models: Vec<String> = Vec::new();
    for listed in registry.list().into_iter().filter(|p| p.connected) {
        let Some(provider) = registry.try_get(Some(&listed.name)) else { continue };
        for model in runtime.block_on(provider.list_models()).and_then(Result::ok).unwrap_or_default() {
            if !models.contains(&model) {
                models.push(model);
            }
        }
    }
    models
}
