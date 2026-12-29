//! Parity driver of what moves: the receiving round, the rules, the adapter
//! commands and `read_mail`, each against the same scripted world as Bun.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

use super::abort::Abort;
use super::contract::{command_draft, command_read, command_watch, parse_list_response, AdapterError, CommandList, ListAdapter, ListRequest, ListResponse};
use super::inbox::{Inbox, InboxAlert, InboxWorld, RoundOutcome};
use super::js::str_of;
use super::mailboxes::{parse_mailboxes, Mailbox};
use super::read::handle_mail_read;
use super::rules::engine::{MailRules, RulesPorts, RulesWorld};
use super::rules::store as rules;
use crate::ports::inbox::{AdapterCall, AdapterResult, BoxFuture, BridgeThreads, Commands, InboxHooks, RuleEffects};
use crate::ports::WaitPorts;
use crate::post::waits::service::MailWaits;
use crate::post::waits::store::{MailWait, NewWait, WaitMailbox};
use crate::post::waits::wake::Wake;
use crate::wiring::{wait_mailbox, PostLedger, PostWords, RoundHooks};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

const OWNED: [&str; 6] = ["mail_messages", "mail_inbox_state", "mail_rules", "mail_rule_owed", "mail_rule_actions", "mail_waits"];

/// The scripted outside: queues of answers and the log of what was asked.
struct Script {
    boxes: Mutex<Vec<Mailbox>>,
    now: AtomicI64,
    path: PathBuf,
    queues: Mutex<HashMap<String, VecDeque<Value>>>,
    log: Mutex<Vec<Value>>,
    ids: AtomicUsize,
    hooks: Mutex<Option<Arc<dyn InboxHooks>>>,
}

impl Script {
    fn say(&self, event: Value) {
        lock(&self.log).push(event);
    }
    fn next(&self, queue: &str) -> Option<Value> {
        lock(&self.queues).get_mut(queue).and_then(VecDeque::pop_front)
    }
}

struct ScriptList(Arc<Script>, String);

impl ListAdapter for ScriptList {
    fn list(&self, request: ListRequest) -> BoxFuture<'_, Result<ListResponse, AdapterError>> {
        Box::pin(async move {
            let world = &self.0;
            world.say(json!(["list", self.1, { "cursor": request.cursor, "sinceMs": request.since_ms, "limit": request.limit }]));
            let answer = world.next(&format!("list:{}", self.1)).ok_or_else(|| AdapterError("no answer scripted".into()))?;
            // Another server takes the lease while this round is out.
            if let Some(owner) = answer["steal"].as_str() {
                Connection::open(&world.path)
                    .and_then(|db| db.execute("UPDATE mail_inbox_state SET lease_owner = ? WHERE mailbox = ?", [owner, &self.1]))
                    .map_err(|e| AdapterError(e.to_string()))?;
            }
            match answer["error"].as_str() {
                Some(error) => Err(AdapterError(error.into())),
                None => parse_list_response(str_of(answer.get("stdout"))),
            }
        })
    }
}

struct World(Arc<Script>);

impl InboxWorld for World {
    fn mailboxes(&self) -> Vec<Mailbox> {
        lock(&self.0.boxes).clone()
    }
    fn adapter_for(&self, mailbox: &Mailbox) -> Arc<dyn ListAdapter> {
        Arc::new(ScriptList(self.0.clone(), mailbox.name.clone()))
    }
    fn now_ms(&self) -> i64 {
        self.0.now.load(Ordering::SeqCst)
    }
    fn alert(&self, a: InboxAlert) {
        self.0.say(json!(["inboxAlert", { "subject": a.subject, "scope": a.scope, "title": a.title, "body": a.body }]));
    }
    fn hooks(&self) -> Option<Arc<dyn InboxHooks>> {
        lock(&self.0.hooks).clone()
    }
}

impl RulesWorld for World {
    fn mailboxes(&self) -> Vec<Mailbox> {
        lock(&self.0.boxes).clone()
    }
    fn now_ms(&self) -> i64 {
        self.0.now.load(Ordering::SeqCst)
    }
}

impl WaitPorts for World {
    fn now_ms(&self) -> i64 {
        self.0.now.load(Ordering::SeqCst)
    }
    fn new_id(&self) -> String {
        format!("w{}", self.0.ids.fetch_add(1, Ordering::SeqCst) + 1)
    }
    fn mailboxes(&self) -> Vec<WaitMailbox> {
        lock(&self.0.boxes).iter().map(wait_mailbox).collect()
    }
    fn changed(&self, wait_id: &str) {
        self.0.say(json!(["changed", wait_id]));
    }
    fn is_open(&self, _: crate::api::WaitOwnerKind, _: &str) -> bool {
        true
    }
    fn wake_card(&self, _: &MailWait) -> Wake {
        Wake::Done
    }
    fn wake_chat<'a>(&'a self, _: &'a MailWait) -> crate::ports::BoxFuture<'a, Wake> {
        Box::pin(async { Wake::Done })
    }
}

/// The model and the draft commands, scripted.
struct ScriptedCommands(Arc<Script>);

impl Commands for ScriptedCommands {
    fn base_env(&self) -> Vec<(String, String)> {
        Vec::new()
    }
    fn which(&self, _: &str) -> Option<String> {
        None
    }
    fn run(&self, call: AdapterCall, _: u64) -> BoxFuture<'_, Result<AdapterResult, String>> {
        Box::pin(async move {
            let mailbox = call.env.iter().find(|(k, _)| k == "TOPICS_MAILBOX").map(|(_, v)| v.clone());
            self.0.say(json!(["cmd", call.argv, call.stdin, mailbox]));
            let answer = self.0.next("cmd").ok_or("no answer scripted")?;
            match answer["error"].as_str() {
                Some(error) => Err(error.to_string()),
                None => Ok(AdapterResult {
                    exit_code: answer["exitCode"].as_i64().unwrap_or(0),
                    timed_out: answer["timedOut"] == Value::Bool(true),
                    stdout: str_of(answer.get("stdout")).to_string(),
                }),
            }
        })
    }
}

struct Effects(Arc<Script>);

impl RuleEffects for Effects {
    fn create_card(&self, input: Value) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async move {
            self.0.say(json!(["card", input]));
            let answer = self.0.next("card").unwrap_or_default();
            match answer["error"].as_str() {
                Some(error) => Err(error.to_string()),
                None => Ok(str_of(answer.get("id")).to_string()),
            }
        })
    }
    fn card_created(&self, task_id: &str, project_id: &str) {
        self.0.say(json!(["created", task_id, project_id]));
    }
    fn alert(&self, subject: &str, scope: &str, title: &str, body: &str) -> BoxFuture<'_, String> {
        self.0.say(json!(["alert", { "subject": subject, "scope": scope, "title": title, "body": body }]));
        let verdict = self.0.next("alert").and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "sent".into());
        Box::pin(async move { verdict })
    }
    fn wake_chat(&self, id: &str, session_key: &str, text: &str) -> BoxFuture<'_, Result<Option<String>, String>> {
        // A `null` in the queue: the boot has no route yet, nothing goes out.
        let answer = self.0.next("wake").unwrap_or_else(|| json!("done"));
        if !answer.is_null() {
            self.0.say(json!(["wake", id, session_key, text]));
        }
        Box::pin(async move {
            match answer["error"].as_str() {
                Some(error) => Err(error.to_string()),
                None => Ok(answer.as_str().map(str::to_string)),
            }
        })
    }
}

struct NoBridge;
impl BridgeThreads for NoBridge {
    fn session_key_of_bridge_thread(&self, _: &str) -> Option<String> {
        None
    }
}

fn outcome(o: RoundOutcome) -> &'static str {
    match o {
        RoundOutcome::Read => "read",
        RoundOutcome::Failed => "failed",
        RoundOutcome::NotDue => "not_due",
        RoundOutcome::Busy => "busy",
        RoundOutcome::Skipped => "skipped",
    }
}

/// `{db, mailboxes, now, queues, steps}` -> `{results, log}`.
pub async fn scenario(input: &Value) -> Result<Value, String> {
    let path = PathBuf::from(str_of(input.get("db")));
    let queues = input["queues"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(k, v)| (k.clone(), v.as_array().cloned().unwrap_or_default().into()))
        .collect();
    let script = Arc::new(Script {
        boxes: Mutex::new(parse_mailboxes(input["mailboxes"].as_str())),
        now: AtomicI64::new(input["now"].as_i64().unwrap_or(0)),
        path: path.clone(),
        queues: Mutex::new(queues),
        log: Mutex::default(),
        ids: AtomicUsize::new(0),
        hooks: Mutex::new(None),
    });
    let db = Db::new(Some(path.clone()), OWNED.map(str::to_string));
    let second = Connection::open(&path).map_err(|e| e.to_string())?;
    second.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    let waits = MailWaits { db: Arc::new(Mutex::new(second)), ports: Arc::new(World(script.clone())), delivering: Default::default() };
    *lock(&script.hooks) = Some(Arc::new(RoundHooks { waits: waits.clone() }));
    let inbox = Inbox::new(db.clone(), Arc::new(World(script.clone())), Some("me".into()));
    let engine = MailRules::new(
        db.clone(),
        RulesPorts {
            world: Arc::new(World(script.clone())),
            commands: Arc::new(ScriptedCommands(script.clone())),
            words: Arc::new(PostWords),
            sent: Arc::new(PostLedger),
            effects: Arc::new(Effects(script.clone())),
        },
    );
    let mut results = Vec::new();
    for step in input["steps"].as_array().into_iter().flatten() {
        if let Some(at) = step["at"].as_i64() {
            script.now.store(at, Ordering::SeqCst);
        }
        let named = str_of(step.get("mailbox"));
        let find = || lock(&script.boxes).iter().find(|b| b.name == named).cloned().ok_or_else(|| "no mailbox".to_string());
        let result: Result<Value, String> = match str_of(step.get("op")) {
            "tick" => inbox.tick().await.map_err(|e| e.to_string()).map(|m| Value::Object(m.into_iter().map(|(k, v)| (k, json!(outcome(v)))).collect())),
            "read" => match find() {
                Ok(b) => inbox.read_mailbox(&b, step["force"] == Value::Bool(true)).await.map_err(|e| e.to_string()).map(|o| json!(outcome(o))),
                Err(e) => Err(e),
            },
            "ring" => match find() {
                Ok(b) => {
                    inbox.ring(&b).await;
                    Ok(Value::Null)
                }
                Err(e) => Err(e),
            },
            "sweep" => engine.sweep().await.map(|s| json!({ "looked": s.looked, "planned": s.planned, "done": s.done, "failed": s.failed })),
            "setMailboxes" => {
                *lock(&script.boxes) = parse_mailboxes(step["raw"].as_str());
                Ok(Value::Null)
            }
            "sql" => Connection::open(&path).and_then(|c| c.execute_batch(str_of(step.get("sql")))).map(|()| Value::Null).map_err(|e| e.to_string()),
            "rule" => {
                let (id, rule, boxes, now) = (str_of(step.get("id")).to_string(), step["input"].clone(), lock(&script.boxes).clone(), script.now.load(Ordering::SeqCst));
                db.write(move |c| Ok(rules::create_rule(c, &id, &rule, &boxes, &NoBridge, now)))
                    .await
                    .map_err(|e| e.to_string())
                    .and_then(|r| r.map_err(|e| e.0))
                    .map(|r| json!(r.id))
            }
            "wait" => serde_json::from_value::<NewWait>(step["input"].clone())
                .map_err(|e| e.to_string())
                .and_then(|w| waits.create(w).map_err(|e| format!("{e:?}")))
                .map(|c| json!({ "id": c.wait.id, "matched": c.matched })),
            other => Err(format!("unknown step {other}")),
        };
        results.push(match result {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "err": error }),
        });
    }
    let log = lock(&script.log).clone();
    // The script holds the hooks and the hooks hold the script.
    *lock(&script.hooks) = None;
    Ok(json!({ "results": results, "log": log }))
}

/// A real child process, with the limit the test asks for.
struct Spawned {
    limit_ms: u64,
}

impl Commands for Spawned {
    fn base_env(&self) -> Vec<(String, String)> {
        std::env::vars().filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY").collect()
    }
    fn which(&self, name: &str) -> Option<String> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path).map(|dir| dir.join(name)).find(|p| p.is_file()).map(|p| p.display().to_string())
    }
    fn run(&self, call: AdapterCall, _: u64) -> BoxFuture<'_, Result<AdapterResult, String>> {
        let limit = Duration::from_millis(self.limit_ms);
        Box::pin(async move {
            let (program, args) = call.argv.split_first().ok_or("no command")?;
            let mut child = tokio::process::Command::new(program)
                .args(args)
                .env_clear()
                .envs(call.env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| e.to_string())?;
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(call.stdin.as_bytes()).await;
            }
            match tokio::time::timeout(limit, child.wait_with_output()).await {
                Ok(Ok(out)) => Ok(AdapterResult { exit_code: out.status.code().map_or(-1, i64::from), timed_out: false, stdout: String::from_utf8_lossy(&out.stdout).into_owned() }),
                Ok(Err(e)) => Err(e.to_string()),
                Err(_) => Ok(AdapterResult { exit_code: -1, timed_out: true, stdout: String::new() }),
            }
        })
    }
}

/// `{kind, mailboxes, name, …}`: one command of `contract.ts`.
pub async fn adapter(input: &Value) -> Result<Value, String> {
    let commands = Arc::new(Spawned { limit_ms: input["timeoutMs"].as_u64().unwrap_or(5_000) });
    let mailbox = parse_mailboxes(input["mailboxes"].as_str()).into_iter().find(|b| b.name == str_of(input.get("name"))).ok_or("no mailbox")?;
    let said = |e: AdapterError| e.0;
    match str_of(input.get("kind")) {
        "list" => {
            let list = CommandList { commands, mailbox };
            let request = ListRequest { cursor: input["request"]["cursor"].as_str().map(str::to_string), since_ms: input["request"]["sinceMs"].as_i64().unwrap_or(0), limit: input["request"]["limit"].as_u64().unwrap_or(0) as usize };
            serde_json::to_value(list.list(request).await.map_err(said)?).map_err(|e| e.to_string())
        }
        "read" => command_read(&*commands, &mailbox, str_of(input.get("id"))).await.map(Value::from).map_err(said),
        "draft" => command_draft(&*commands, &mailbox, str_of(input.get("key")), str_of(input.get("replyTo"))).await.map(Value::from).map_err(said),
        "watch" => {
            let mut bells = 0;
            command_watch(&*commands, &mailbox, || bells += 1, Abort::default()).await.map_err(said)?;
            Ok(json!(bells))
        }
        other => Err(format!("unknown command {other}")),
    }
}

/// `handleMailRead`: `{status, body}`.
pub async fn mail_read(input: &Value) -> Result<Value, String> {
    let commands = Spawned { limit_ms: input["timeoutMs"].as_u64().unwrap_or(5_000) };
    let boxes = parse_mailboxes(input["mailboxes"].as_str());
    let db = Db::new(Some(PathBuf::from(str_of(input.get("db")))), []);
    let body = input.get("body").filter(|b| !b.is_null());
    let (status, body) = handle_mail_read(&db, &boxes, &commands, str_of(input.get("op")), body).await?;
    Ok(json!({ "status": status, "body": body }))
}

