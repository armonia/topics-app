//! Operations of this area reachable from the parity test: the pure decisions,
//! and one step of the engine or of the jobs door on a database Bun prepared.
//! Every step builds its objects anew, as after a restart.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::agent::{normalize_agent_action, AgentAction, Store};
use crate::schedule::chat_door::ChatDoor;
use crate::schedule::command::{CommandAction, CommandEnd};
use crate::schedule::command_runner::CommandRunner;
use crate::schedule::deliver::adapter::SpawnAdapter;
use crate::schedule::deliver::owner_alert::OwnerAlert;
use crate::schedule::deliver::registry::recover_at_boot;
use crate::schedule::deliver::run_delivery::RunDelivery;
use crate::schedule::deliver::send::Sender;
use crate::schedule::api::JobSchedule;
use crate::schedule::card_action::{normalize_labels, report_closes_itself, CardAction};
use crate::schedule::cards::CardsService;
use crate::schedule::command::normalize_command_action;
use crate::schedule::cron::{first_occurrence, is_repeated_wall_time, next_cron_occurrence, next_occurrence, validate_schedule, ValidateOptions};
use crate::schedule::cron_cli::{judge, list_cron_runs, read_job_list, sync_cron_runs};
use crate::schedule::deliver::adapter::{expand_argv, AdapterValues};
use crate::schedule::deliver::run_delivery::text_to_send;
use crate::schedule::deliver::settings::{is_quiet_now, parse_delivery_settings, Destination};
use crate::schedule::digest::{due_now, DigestAsk, DigestState};
use crate::schedule::engine::{close_if_open, Closing, Engine, Executor, StartResult};
use crate::schedule::jobs::{JobsEngine, JobsService, NoHooks};
use crate::schedule::ports::{Bell, Board, ChatReply, ChatRuntime, CommandSpec, CronCli, CronCliError, GroupIdentity, NewCard, ProcessGroup, ProcessRegistry, ScheduleHost, ScheduleRouteHost};
use crate::schedule::power::{next_due_instant, normalize_pre_job_awake_minutes, pmset_date, should_hold_for_job, wake_instant_for};
use crate::schedule::routes::{CronRouter, RouteRequest, ScheduledJobsRouter};
use crate::schedule::store::{all, Fail, Job, RunRow};
use crate::schedule::workflow::{normalize_workflow_action, WorkflowAction};
use crate::schedule::time::{iso_time, parse_date};

struct Host {
    now: i64,
    zone: String,
    ids: AtomicUsize,
    /// Keeps the ids of one step apart from the others.
    salt: String,
    delivery: Option<String>,
}

impl ScheduleHost for Host {
    fn now_ms(&self) -> i64 {
        self.now
    }
    fn device_zone(&self) -> String {
        self.zone.clone()
    }
    fn new_id(&self) -> String {
        format!("id-{}-{}", self.salt, self.ids.fetch_add(1, Ordering::SeqCst))
    }
    fn delivery_setting(&self) -> Option<String> {
        self.delivery.clone()
    }
    fn warn(&self, _line: &str) {}
}

/// The fake of the other side: a launch stays `running` under a ref made of the
/// occurrence, and fails for a job whose name starts with `fail`.
struct Running;

impl Executor for Running {
    fn start(&self, _db: &Connection, job: &Job, run: &RunRow, _now: i64) -> Result<StartResult, Fail> {
        if job.name.starts_with("fail") {
            return Err("spawn failed".into());
        }
        Ok(StartResult { ok: false, task_id: None, process_ref: Some(format!("p:{}", run.occurrence_key)) })
    }
}

/// The fake board: inserts in the `tasks` table of the test schema.
struct FakeBoard(Arc<Host>);

impl Board for FakeBoard {
    fn create_scheduled_card(&self, db: &Connection, card: &NewCard) -> Result<String, String> {
        if card.text.starts_with("fail") {
            return Err("no card".into());
        }
        let id = self.0.new_id();
        db.execute("INSERT INTO tasks (id, status, archived) VALUES (?, ?, 0)", [&id, &card.status]).map_err(|e| e.to_string())?;
        Ok(id)
    }
    fn project_id_for_path(&self, path: &str) -> String {
        format!("board:{path}")
    }
}

struct Person(bool);

impl ScheduleRouteHost for Person {
    fn verified_person(&self) -> bool {
        self.0
    }
    fn person_by_interface(&self) -> bool {
        self.0
    }
    // Bun's side mocks the signer the same way.
    fn author(&self) -> Option<String> {
        Some(if self.0 { "user" } else { "agent:unknown" }.into())
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({ "error": what })
    }
    fn known_models(&self) -> Vec<String> {
        vec!["known".into()]
    }
}

struct Scripted(BTreeMap<String, String>);

impl CronCli for Scripted {
    fn call(&self, args: &[&str]) -> Result<String, CronCliError> {
        self.0.get(&args.join(" ")).cloned().ok_or_else(|| CronCliError { status: 502, message: "unscripted".into() })
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

fn instant(value: &Value) -> i64 {
    parse_date(text(value), "UTC").unwrap_or(0)
}

fn result<T>(outcome: Result<T, impl ToString>, map: impl FnOnce(T) -> Value) -> Value {
    match outcome {
        Ok(value) => json!({ "value": map(value) }),
        Err(error) => json!({ "error": error.to_string() }),
    }
}

fn iso_or_null(at: Option<i64>) -> Value {
    at.map_or(Value::Null, |at| json!(iso_time(at)))
}

fn pure(op: &str, a: &Value) -> Option<Value> {
    let zone = a["zone"].as_str().unwrap_or("UTC").to_string();
    let local = || zone.clone();
    let now = instant(&a["now"]);
    let schedule = || serde_json::from_value::<JobSchedule>(a["schedule"].clone());
    Some(match op {
        "schedule.cron" => result(next_cron_occurrence(text(&a["expr"]), text(&a["tz"]), now, &local), |at| json!(iso_time(at))),
        "schedule.next" => match schedule() {
            Ok(s) => result(next_occurrence(&s, now, &local), iso_or_null),
            Err(e) => json!({ "error": e.to_string() }),
        },
        "schedule.first" => match schedule() {
            Ok(s) => result(first_occurrence(&s, now, &local), iso_or_null),
            Err(e) => json!({ "error": e.to_string() }),
        },
        "schedule.repeated" => result(is_repeated_wall_time(text(&a["tz"]), now, &local), |b| json!(b)),
        "schedule.validate" => {
            let options = ValidateOptions { now, reject_past: a["rejectPast"] == true, require_zone: a["requireZone"] == true, local: &local };
            result(validate_schedule(&a["schedule"], &options), |s| match s {
                JobSchedule::Every { minutes } => json!({ "kind": "every", "minutes": minutes }),
                other => serde_json::to_value(other).unwrap_or(Value::Null),
            })
        }
        "schedule.command_spec" => result(normalize_command_action(&a["input"]), |v| v),
        "schedule.agent_spec" => result(normalize_agent_action(&a["input"], None), |v| v),
        "schedule.workflow_spec" => result(normalize_workflow_action(&a["input"], None), |v| v),
        "schedule.labels" => json!(normalize_labels(&a["input"])),
        "schedule.settings" => serde_json::to_value(parse_delivery_settings(a["raw"].as_str(), a["env"].as_str())).unwrap_or(Value::Null),
        "schedule.quiet" => {
            let settings = parse_delivery_settings(a["raw"].as_str(), None);
            result(is_quiet_now(settings.quiet_hours.as_ref(), now, &zone), |b| json!(b))
        }
        "schedule.argv" => {
            let v = &a["values"];
            let s = |k: &str| text(&v[k]).to_string();
            let values = AdapterValues {
                destination: Destination { channel: s("channel"), chat: s("chat"), thread: s("thread") },
                title: s("title"),
                job_id: s("jobId"),
                run_id: s("runId"),
                key: s("key"),
            };
            let argv: Vec<String> = a["argv"].as_array().into_iter().flatten().map(|i| text(i).to_string()).collect();
            json!(expand_argv(&argv, &values))
        }
        "schedule.text_to_send" => json!(text_to_send(text(&a["status"]), a["stdout"].as_str(), a["exit"].as_i64(), text(&a["name"]), a["previousOk"] == true)),
        "schedule.job_list" => json!(read_job_list(text(&a["stdout"]))),
        "schedule.cli" => match judge(a["code"].as_i64().unwrap_or(0) as i32, text(&a["stdout"]), text(&a["stderr"])) {
            Ok(out) => json!({ "ok": true, "stdout": out }),
            Err(e) => json!({ "ok": false, "status": e.status, "message": e.message }),
        },
        "schedule.digest" => {
            let pairs = |v: &Value| v.as_array().into_iter().flatten().map(|i| (text(&i["key"]).to_string(), text(&i["signature"]).to_string())).collect::<Vec<_>>();
            let settings = parse_delivery_settings(a["raw"].as_str(), None);
            let hours: Vec<u32> = a["hours"].as_array().into_iter().flatten().filter_map(|h| h.as_u64().map(|h| h as u32)).collect();
            let state = a["state"].is_object().then(|| DigestState { at: instant(&a["state"]["at"]), map: pairs(&a["state"]["map"]) });
            let items = pairs(&a["items"]);
            let ask = DigestAsk { now, tz: a["tz"].as_str(), hours: &hours, quiet: settings.quiet_hours.as_ref(), state: state.as_ref(), items: &items, device_zone: &zone };
            result(due_now(&ask), |slot| slot.map_or(Value::Null, |slot| json!({ "slot": slot })))
        }
        "schedule.power" => {
            let next = a["next"].as_str().map(|_| instant(&a["next"]));
            let lead = a["lead"].as_f64().unwrap_or(f64::NAN);
            json!({
                "lead": normalize_pre_job_awake_minutes(a["lead"].as_f64()),
                "hold": should_hold_for_job(next, now, lead),
                "wake": iso_or_null(wake_instant_for(next, now, lead)),
                "pmset": next.map(|n| pmset_date(n, &zone)),
            })
        }
        _ => return None,
    })
}

struct OpenStore(std::sync::Mutex<Connection>);

impl Store for OpenStore {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&self.0.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

/// The bell of the test writes on a table of its own.
struct TableBell;

impl Bell for TableBell {
    fn notice(&self, db: &Connection, subject: &str, title: &str, body: &str, dedupe_key: &str) {
        let _ = db.execute("INSERT INTO notices (subject, title, body, key) VALUES (?, ?, ?, ?)", [subject, title, body, dedupe_key]);
    }
    fn job_subject(&self, job_id: &str) -> String {
        format!("job:{job_id}")
    }
}

/// Processes as the test describes them.
struct Processes {
    world: Value,
    stopped: std::sync::Mutex<Vec<String>>,
}

impl ProcessRegistry for Processes {
    fn start(&self, spec: &CommandSpec) -> Result<String, String> {
        Ok(format!("proc:{}", spec.job_id))
    }
    fn stop(&self, process_id: &str) {
        self.stopped.lock().unwrap_or_else(|p| p.into_inner()).push(process_id.into());
    }
    fn groups(&self) -> Vec<ProcessGroup> {
        let group = |g: &Value| ProcessGroup {
            process_id: text(&g["processId"]).into(),
            owner_key: text(&g["ownerKey"]).into(),
            pgid: g["pgid"].as_i64().unwrap_or(0),
            leader_pid: g["pgid"].as_i64().unwrap_or(0),
            leader_start_time: "s".into(),
        };
        self.world["groups"].as_array().into_iter().flatten().map(group).collect()
    }
    fn group_alive(&self, pgid: i64) -> Result<bool, ()> {
        match self.world["alive"][pgid.to_string()].as_str() {
            Some("yes") => Ok(true),
            Some("fail") => Err(()),
            _ => Ok(false),
        }
    }
    fn identity(&self, pid: i64) -> Result<Option<GroupIdentity>, ()> {
        match self.world["identity"][pid.to_string()].as_str() {
            Some("fail") => Err(()),
            Some("none") => Ok(None),
            start => Ok(Some(GroupIdentity { pid, pgid: pid, start_time: start.unwrap_or("s").into() })),
        }
    }
    fn exit_code(&self, process_id: &str) -> Option<i64> {
        self.world["exit"][process_id].as_i64()
    }
    fn timed_out(&self, process_id: &str) -> bool {
        self.world["timedOut"][process_id] == true
    }
    fn tails(&self, process_id: &str, _max: usize) -> (String, String) {
        (format!("out of {process_id}"), "err".into())
    }
}

/// The chat of the test: the route answers as told, nothing streams.
struct Chat {
    reply: Value,
    posted: std::sync::Mutex<Vec<Value>>,
    archived: std::sync::Mutex<Vec<String>>,
}

impl ChatRuntime for Chat {
    fn post(&self, body: &Value, _sender: &Value) -> Result<ChatReply, String> {
        self.posted.lock().unwrap_or_else(|p| p.into_inner()).push(body.clone());
        Ok(ChatReply { status: self.reply["status"].as_u64().unwrap_or(200) as u16, code: self.reply["code"].as_str().map(str::to_string), stream: None })
    }
    fn abort(&self, _session_key: &str) {}
    fn turn_live(&self, _session_key: &str) -> bool {
        false
    }
    fn create_chat(&self, name: &str, _project_id: Option<&str>, _agent_id: Option<&str>) -> Result<String, String> {
        Ok(format!("chat:{name}"))
    }
    fn archive_chat(&self, session_key: &str) {
        self.archived.lock().unwrap_or_else(|p| p.into_inner()).push(session_key.into());
    }
    fn has_open_question(&self, _db: &Connection, _session_key: &str) -> bool {
        false
    }
    fn resend_attempts(&self, db: &Connection, session_key: &str, message_id: &str) -> Option<i64> {
        db.query_row("SELECT attempts FROM resend_counts WHERE session_key = ? AND message_id = ?", [session_key, message_id], |r| r.get(0)).ok()
    }
    fn decode_column(&self, column: &topics_server_core::rusqlite::types::Value) -> Option<String> {
        match column {
            topics_server_core::rusqlite::types::Value::Text(text) => Some(text.clone()),
            _ => None,
        }
    }
    fn brake_window(&self, _provider_key: &str) -> Option<String> {
        None
    }
    fn resume_limits(&self) -> (i64, i64) {
        (24 * 3_600_000, 4)
    }
}

fn open(path: &str) -> Result<Connection, Fail> {
    let db = Connection::open(path).map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA foreign_keys = ON").map_err(|e| e.to_string())?;
    Ok(db)
}

fn step(op: &str, a: &Value) -> Result<Value, Fail> {
    let db = open(text(&a["db"]))?;
    let host = Arc::new(Host { now: instant(&a["now"]), zone: a["zone"].as_str().unwrap_or("UTC").into(), ids: AtomicUsize::new(0), salt: text(&a["salt"]).into(), delivery: a["delivery"].as_str().map(str::to_string) });
    let board = Arc::new(FakeBoard(host.clone()));
    let cap = a["cap"].as_i64().unwrap_or(crate::schedule::engine::DEFAULT_MAX_CONCURRENT);
    let engine = Arc::new(
        Engine::new(host.clone(), vec![("command", Arc::new(Running) as Arc<dyn Executor>), ("agent", Arc::new(Running)), ("card", Arc::new(CardAction { board: board.clone() })), ("workflow", Arc::new(WorkflowAction { host: host.clone(), command: Arc::new(Running), agent: Some(Arc::new(Running)) }))])
            .with_max_concurrent(move || cap),
    );
    let jobs = JobsService { host: host.clone(), hooks: Arc::new(NoHooks), engine: engine.clone() as Arc<dyn JobsEngine> };
    let cards = CardsService { host: host.clone() };
    let input = &a["input"];
    let cards_result = |r: Result<Value, crate::schedule::jobs::JobsError>| match r {
        Ok(value) => json!({ "value": value }),
        Err(e) => json!({ "error": e.message, "status": e.status }),
    };
    Ok(match op {
        "schedule.tick" => serde_json::to_value(engine.tick(&db)?).unwrap_or(Value::Null),
        "schedule.finish" => {
            let open_runs: Vec<String> = all(&db, "SELECT id FROM scheduled_job_runs WHERE status = 'running' ORDER BY scheduled_for, occurrence_key", [], |r| r.get(0))?;
            for id in &open_runs {
                engine.finish_run(&db, id, text(input), None)?;
            }
            json!(open_runs.len())
        }
        // What a command or agent action does when a step ends: the run is closed only if nothing follows.
        "schedule.close" => {
            let open_runs: Vec<String> = all(&db, "SELECT id FROM scheduled_job_runs WHERE status = 'running' ORDER BY scheduled_for, occurrence_key", [], |r| r.get(0))?;
            for id in &open_runs {
                let extra = Closing { stdout_tail: Some("said".into()), ..Default::default() };
                close_if_open(&db, id, text(input), None, extra, host.now)?;
            }
            json!(open_runs.len())
        }
        "schedule.route" => {
            let router = ScheduledJobsRouter { jobs: &jobs, starts: &engine, host: &Person(a["verified"] != false) };
            let query: Vec<(String, String)> = a["query"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).to_string())).collect();
            let body = a["body"].as_str().map(str::to_string).unwrap_or_else(|| if a["body"].is_null() { String::new() } else { topics_server_core::js::stringify(&a["body"]) });
            let request = RouteRequest { method: text(&a["method"]), path: text(&a["path"]), query: &query, body: body.as_bytes() };
            match router.handle(&db, &request)? {
                Some((status, body)) => json!({ "status": status, "body": body }),
                None => Value::Null,
            }
        }
        "schedule.cards.create" => cards_result(cards.create(&db, input)),
        "schedule.cards.update" => cards_result(cards.update(&db, text(&a["id"]), text(&a["project"]), input)),
        "schedule.cards.enable" => cards_result(cards.set_enabled(&db, text(&a["id"]), text(&a["project"]), input == true)),
        "schedule.cards.remove" => cards_result(cards.remove(&db, text(&a["id"]), text(&a["project"])).map(|()| Value::Null)),
        "schedule.cards.list" => cards_result(cards.list(&db, text(&a["project"]))),
        "schedule.next_due" => iso_or_null(next_due_instant(&db, host.now)?),
        "schedule.report_closes" => json!(report_closes_itself(&db, text(&a["id"]), a["question"] == true, a["summary"].as_str())?),
        "schedule.cron_sync" => {
            let cli = Scripted(a["script"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).to_string())).collect());
            match sync_cron_runs(&db, &cli)? {
                Ok((inserted, fetched)) => json!({ "ok": true, "inserted": inserted, "jobsFetched": fetched }),
                Err(message) => json!({ "ok": false, "message": message }),
            }
        }
        "schedule.cron_route" => {
            let cli = Scripted(a["script"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).to_string())).collect());
            let frames = std::cell::RefCell::new(Vec::new());
            let publish = |frame: Value| frames.borrow_mut().push(frame);
            let query: Vec<(String, String)> = a["query"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), text(v).to_string())).collect();
            let body = a["body"].as_str().unwrap_or("");
            let request = RouteRequest { method: text(&a["method"]), path: text(&a["path"]), query: &query, body: body.as_bytes() };
            let answer = CronRouter { cli: &cli, publish: &publish, host: &Person(a["verified"] != false) }.handle(&db, &request)?;
            let answer = answer.map_or(Value::Null, |(status, body)| json!({ "status": status, "body": body }));
            json!({ "answer": answer, "frames": frames.into_inner() })
        }
        "schedule.cron_list" => Value::Array(list_cron_runs(&db, a["job"].as_str(), a["limit"].as_f64().unwrap_or(100.0))?),
        "schedule.delivery" => {
            let env: BTreeMap<String, String> = [("PATH".to_string(), std::env::var("PATH").unwrap_or_default())].into();
            let sender = Arc::new(Sender { host: host.clone(), runner: Arc::new(SpawnAdapter::default()), env, wait: Box::new(|_| {}) });
            if a["boot"] == true {
                recover_at_boot(&db, host.now)?;
            }
            let delivery = RunDelivery::new(OwnerAlert { sender, bell: Arc::new(TableBell) });
            delivery.sweep(&OpenStore(std::sync::Mutex::new(db)))?;
            Value::Null
        }
        "schedule.command" => {
            let processes = Arc::new(Processes { world: a["world"].clone(), stopped: Default::default() });
            let closed = Arc::new(AtomicUsize::new(0));
            let counter = closed.clone();
            let action = CommandAction {
                host: host.clone(),
                runner: Arc::new(CommandRunner { registry: processes.clone() }),
                project_path: Box::new(|_, _| None),
                start_refusal: Box::new(|_, _, _, _| None),
                on_closed: Box::new(move || {
                    counter.fetch_add(1, Ordering::SeqCst);
                }),
            };
            if a["end"].is_object() {
                let e = &a["end"];
                let end = CommandEnd { process_id: text(&e["processId"]), run_id: text(&e["runId"]), exit_code: e["exitCode"].as_i64(), stopped: e["stopped"] == true, timed_out: e["timedOut"] == true };
                action.ended(&db, &end)?;
            } else {
                action.sweep(&db, host.now)?;
            }
            let stopped = processes.stopped.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "stopped": stopped, "closed": closed.load(Ordering::SeqCst) })
        }
        "schedule.agent" => {
            // One engine tick, then every queued pump.
            let chat = Arc::new(Chat { reply: a["reply"].clone(), posted: Default::default(), archived: Default::default() });
            let action = Arc::new(AgentAction::new(ChatDoor { runtime: chat.clone(), host: host.clone() }));
            let workflow = WorkflowAction { host: host.clone(), command: Arc::new(Running), agent: Some(action.clone() as Arc<dyn Executor>) };
            let engine = Engine::new(host.clone(), vec![("agent", action.clone() as Arc<dyn Executor>), ("workflow", Arc::new(workflow))]);
            engine.tick(&db)?;
            let store = OpenStore(std::sync::Mutex::new(db));
            for pump in action.take_pumps() {
                action.pump(&store, &pump);
            }
            let posted = chat.posted.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let archived = chat.archived.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "posted": posted, "archived": archived })
        }
        _ => Value::Null,
    })
}

/// `None`: the operation is not one of this area.
pub fn call(op: &str, args: &Value) -> Option<Value> {
    if !op.starts_with("schedule.") {
        return None;
    }
    if args["db"].is_string() {
        return Some(step(op, args).unwrap_or_else(|error| json!({ "threw": error })));
    }
    pure(op, args)
}
