//! The routes over a real schema and fake terminals.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::{Db, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_native_agent::subagent::types::ExitInfo;
use topics_server_native_agent::subagent::NativeSubagents;

use super::*;

#[derive(Default)]
struct Fake {
    roster: Mutex<Vec<Term>>,
    written: Mutex<Vec<(String, String)>>,
    requests: Mutex<Vec<Value>>,
}

impl Terminals for Fake {
    fn list(&self) -> Result<Vec<Term>, Refusal> {
        Ok(lock(&self.roster).clone())
    }
    fn create(&self, request: Value) -> Pending<'_, Result<Term, Refusal>> {
        let text = |key: &str| request[key].as_str().map(str::to_string);
        let term = Term {
            id: text("id").unwrap_or_default(),
            name: text("name").unwrap_or_default(),
            cwd: text("cwd").unwrap_or_default(),
            session_type: text("sessionType").unwrap_or_default(),
            parent_session_key: text("parentSessionKey"),
            claude_session_id: text("claudeSessionId").or_else(|| Some("00000000-0000-4000-8000-00000000aaaa".into())),
            created_at: "2026-01-01T00:00:00.000Z".into(),
            ..Term::default()
        };
        lock(&self.requests).push(request);
        lock(&self.roster).push(term.clone());
        Box::pin(async move { Ok(term) })
    }
    fn write(&self, id: &str, data: String) -> Pending<'_, Result<(), Refusal>> {
        lock(&self.written).push((id.into(), data));
        Box::pin(async { Ok(()) })
    }
    fn buffer(&self, _id: &str) -> Pending<'_, Option<String>> {
        Box::pin(async { Some("screen".into()) })
    }
    fn screen(&self, _id: &str) -> Pending<'_, Option<String>> {
        Box::pin(async { Some("screen".into()) })
    }
    fn close(&self, id: &str) -> Pending<'_, bool> {
        lock(&self.roster).retain(|t| t.id != id);
        Box::pin(async { true })
    }
    fn broadcast_sessions(&self) {}
    fn adopt_session_id(&self, _: &str, _: &str) {}
    fn park(&self, _: &str, _: i64, _: &dyn Fn()) -> bool {
        false
    }
}

/// Knows one folder as a project's: a child born from there gets `checkout`.
#[derive(Default)]
struct Plain {
    project: Mutex<Option<String>>,
    asked: Mutex<Vec<Vec<String>>>,
    delivered: Mutex<Vec<ExitInfo>>,
    /// The project of every folder is paused.
    paused: Mutex<bool>,
    parked: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
    /// What the machine's meter does while it is asked for its room.
    on_room: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// What parents were told.
    told: Mutex<Vec<(String, String)>>,
}

const CHECKOUT: &str = "/worktrees/p/calm-fjord";

/// The children held for load.
static HELD: Mutex<Vec<String>> = Mutex::new(Vec::new());

impl Server for Plain {
    fn isolated_checkout(&self, candidates: Vec<String>) -> Pending<'_, Result<Checkout, Refusal>> {
        let known = lock(&self.project).clone().is_some_and(|project| candidates.contains(&project));
        lock(&self.asked).push(candidates);
        Box::pin(async move {
            if !known {
                return Err((400, "isolation 'worktree': no project owns it".into()));
            }
            Ok(Checkout { worktree_id: "w".into(), path: CHECKOUT.into(), branch: Some("topics/calm-fjord".into()), project_path: None })
        })
    }
    fn launch_gate(&self, _: &str, _: &Launcher<'_>, _: Option<&str>) -> Gate {
        Gate { allowed: true, reason: None, message: None }
    }
    fn folder_allowed(&self, _: &str) -> bool {
        true
    }
    fn project_of_folder(&self, _: &str) -> Option<String> {
        Some("p".into())
    }
    fn pause_stops_send(&self, project_id: Option<&str>) -> bool {
        project_id.is_some() && *lock(&self.paused)
    }
    fn hold_until_resumed(&self, _: &str, _: &str, again: Box<dyn FnOnce() + Send>) -> bool {
        let mut parked = lock(&self.parked);
        parked.clear();
        parked.push(again);
        true
    }
    fn task_subagent_model(&self, _: &str, _: &Launcher<'_>) -> Option<String> {
        None
    }
    fn default_model(&self, _: Option<&str>) -> Option<String> {
        Some("claude-opus-4-8".into())
    }
    fn board_refusal(&self, _: &str) -> Result<Option<(u16, String)>, Refusal> {
        Ok(None)
    }
    fn machine_room(&self) -> Option<topics_server_agents_around::agents::subagent_births::ChildRoom> {
        let on_room = lock(&self.on_room).take();
        if let Some(on_room) = on_room {
            on_room();
        }
        None
    }
    fn natives(&self) -> Option<Arc<NativeSubagents>> {
        None
    }
    fn load_wait(&self, session_key: &str) -> Option<String> {
        lock(&HELD).iter().any(|held| held == session_key).then(|| "waiting its turn".into())
    }
    fn deliver_result(&self, info: ExitInfo) -> Result<(), String> {
        lock(&self.delivered).push(info);
        Ok(())
    }
    fn wait_changed(&self, _: &str) {}
    fn tell_parent(&self, session_key: &str, text: String) {
        lock(&self.told).push((session_key.into(), text));
    }
}

struct World {
    subagents: Arc<Subagents>,
    ptys: Arc<Fake>,
    server: Arc<Plain>,
    home: Scratch,
    db: PathBuf,
}

fn world(name: &str) -> World {
    let home = Scratch::new(name);
    let data_dir = home.0.join("data");
    std::fs::create_dir_all(&data_dir).expect("data folder");
    let options = OpenOptions { data_dir, migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("schema");
    let path = database.opened().path.clone();
    database.close(&SystemEnv).expect("close");
    let (ptys, server) = (Arc::new(Fake::default()), Arc::new(Plain::default()));
    let db = Db::new(Some(path.clone()), [SOLE_WRITER.to_string()]);
    let subagents = Subagents::new(db, home.0.clone(), ptys.clone(), server.clone(), Handle::current());
    World { subagents, ptys, server, home, db: path }
}

const PARENT: &str = "contract-parent";

impl World {
    async fn ask(&self, verb: Verb, parent: &str, agent: &str, body: Value) -> Answer {
        let call = Call { verb, parent_key: parent.into(), agent_id: agent.into(), query: HashMap::new(), body: Some(body), authorized: true, sender: None };
        self.subagents.answer(call).await
    }

    async fn spawn(&self) -> String {
        let body = json!({ "prompt": "Say nothing.", "name": "child", "cwd": self.home.0.to_string_lossy(), "runtime": "claude-code" });
        let answer = self.ask(Verb::Spawn, PARENT, "", body).await;
        assert_eq!(answer.status, 200, "{}", answer.body);
        answer.body["agentId"].as_str().expect("id").to_string()
    }
}

/// The dispatcher prices a child, and to finish what it is doing it may first ask
/// whether a chat is owed a wake: a spawn that asks it while holding the turn
/// waits for a thread that waits for the turn. The question gives up after five
/// seconds, so the old cycle fails here instead of hanging.
#[tokio::test(flavor = "multi_thread")]
async fn a_spawn_asks_for_the_machine_room_without_holding_the_turn() {
    let w = world("subagents-room");
    let (runtime, (said, heard)) = (w.subagents.runtime(), std::sync::mpsc::channel());
    *lock(&w.server.on_room) = Some(Box::new(move || {
        let (answer, wait) = std::sync::mpsc::channel();
        std::thread::spawn(move || answer.send(runtime.wake_owed(PARENT)));
        let _ = said.send(wait.recv_timeout(std::time::Duration::from_secs(5)));
    }));
    w.spawn().await;
    assert_eq!(heard.recv().expect("the room was asked"), Ok(false), "whoever measures the machine waited for the turn");
}

/// A message to a child of a paused project waits, whoever sends it, and goes
/// out on «Continue» as one send.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_to_a_child_of_a_paused_project_is_held_until_it_goes_on() {
    let w = world("subagents-paused");
    let id = w.spawn().await;
    *lock(&w.server.paused) = true;
    for input in ["one", "two"] {
        let sent = w.ask(Verb::Send, PARENT, &id, json!({ "input": input })).await;
        assert_eq!((sent.status, &sent.body), (202, &json!({ "ok": true, "held": true, "code": "project_paused", "sent": 0 })));
    }
    let listed = w.ask(Verb::List, PARENT, "", Value::Null).await;
    assert!(listed.body["agents"][0]["waiting"].as_str().is_some_and(|said| said.contains("do not send it again")), "{}", listed.body);
    let sent = |w: &World| lock(&w.ptys.written).iter().filter(|(_, d)| d.contains("one")).map(|(_, d)| d.clone()).collect::<Vec<_>>();
    assert!(sent(&w).is_empty());

    *lock(&w.server.paused) = false;
    let again = lock(&w.server.parked).pop().expect("parked");
    again();
    for _ in 0..200 {
        if !sent(&w).is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(sent(&w), ["\x1b[200~one\n\ntwo\x1b[201~"]);
}

/// A held message meets a child that stays busy for many times the old count of
/// tries: it waits for it. Once the child is free the send is answered, here by
/// a server with no engine, and the answer reaches the parent with the words.
#[tokio::test(flavor = "multi_thread")]
async fn a_held_message_waits_for_a_busy_child_however_long() {
    const CHILD: &str = "topic:busy-for-long";
    let w = world("subagents-paused-busy");
    let id = w.spawn().await;
    w.subagents.inner.db.write(|db| db.execute("UPDATE subagents SET runtime = 'topics', session_key = 'topic:busy-for-long'", [])).await.expect("native");
    *lock(&w.server.paused) = true;
    assert_eq!(w.ask(Verb::Send, PARENT, &id, json!({ "input": "patient" })).await.status, 202);
    lock(&HELD).push(CHILD.into());
    *lock(&w.server.paused) = false;
    let again = lock(&w.server.parked).pop().expect("parked");
    again();
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert!(lock(&w.server.told).is_empty(), "still waiting: {:?}", lock(&w.server.told));
    lock(&HELD).retain(|held| held != CHILD);
    for _ in 0..200 {
        if !lock(&w.server.told).is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(lock(&w.server.told).len(), 1);
}

/// A refusal that will not end is told to the parent, with the words.
#[tokio::test(flavor = "multi_thread")]
async fn a_held_message_that_cannot_be_delivered_is_told_to_the_parent() {
    let w = world("subagents-paused-refused");
    let id = w.spawn().await;
    *lock(&w.server.paused) = true;
    assert_eq!(w.ask(Verb::Send, PARENT, &id, json!({ "input": "lost words" })).await.status, 202);
    assert_eq!(w.ask(Verb::Stop, PARENT, &id, Value::Null).await.status, 200);
    // Another parent's child: the resume answers it is not there.
    w.subagents.inner.db.write(|db| db.execute("UPDATE subagents SET parent_session_key = 'someone-else'", [])).await.expect("moved");
    *lock(&w.server.paused) = false;
    let again = lock(&w.server.parked).pop().expect("parked");
    again();
    for _ in 0..200 {
        if !lock(&w.server.told).is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let told = lock(&w.server.told).clone();
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].0, PARENT);
    assert!(told[0].1.contains("lost words"), "{}", told[0].1);
}

/// @covers TURN-CEILING-05
#[tokio::test(flavor = "multi_thread")]
async fn a_child_held_for_load_is_said_as_held() {
    let w = world("subagents-held");
    let (held, free) = (w.spawn().await, w.spawn().await);
    lock(&HELD).push(held.clone());
    let listed = w.ask(Verb::List, PARENT, "", Value::Null).await;
    let waiting = |id: &str| listed.body["agents"].as_array().unwrap().iter().find(|a| a["agentId"] == id).unwrap()["waiting"].clone();
    assert_eq!((waiting(&held), waiting(&free)), (json!("waiting its turn"), Value::Null));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cli_child_is_spawned_listed_driven_and_stopped() {
    let w = world("subagents-life");
    let body = json!({ "prompt": "Say nothing.", "name": "child", "cwd": w.home.0.to_string_lossy(), "runtime": "claude-code" });
    let spawned = w.ask(Verb::Spawn, PARENT, "", body).await;
    let id = spawned.body["agentId"].as_str().expect("id").to_string();
    assert_eq!(spawned.body["model"], "claude-sonnet-5-6");
    assert_eq!(spawned.body["modelSource"], "plain");
    // The value depends on the environment (`CLAUDE_EFFORT`).
    assert!(spawned.body["effort"].is_string());
    assert_eq!(spawned.body["notify"], "read_agent");
    assert_eq!(spawned.body["runInBackground"], true);
    assert_eq!(spawned.body["agentType"], Value::Null);
    let request = lock(&w.ptys.requests)[0].clone();
    assert_eq!(request["launch"]["model"], "claude-sonnet-5-6");
    assert_eq!(request["nameSource"], "user");

    let listed = w.ask(Verb::List, PARENT, "", Value::Null).await;
    let child = &listed.body["agents"][0];
    assert_eq!((child["state"].as_str(), child["phase"].as_str(), child["machine"].as_str()), (Some("running"), Some("waiting-prompt"), Some("local")));

    let read = w.ask(Verb::Read, PARENT, &id, Value::Null).await;
    assert_eq!(read.body, json!({ "events": [], "nextOffset": 0, "source": "buffer", "buffer": "screen" }));

    let waited = w.ask(Verb::Wait, PARENT, &id, Value::Null).await;
    assert_eq!(waited.body, json!({ "agentId": id, "status": "released" }));

    let sent = w.ask(Verb::Send, PARENT, &id, json!({ "input": "go on" })).await;
    assert_eq!(sent.body, json!({ "ok": true, "sent": 5 }));
    assert!(lock(&w.ptys.written).iter().any(|(_, d)| d == "\x1b[200~go on\x1b[201~"));
    assert_eq!(w.ask(Verb::Send, PARENT, &id, json!({})).await.status, 400);

    let other = w.ask(Verb::Stop, "contract-other", &id, json!({})).await;
    assert_eq!(other.status, 404);
    assert!(other.body["error"].as_str().is_some_and(|e| e.contains("was spawned by another session (contract-parent)")));

    let stopped = w.ask(Verb::Stop, PARENT, &id, json!({})).await;
    assert_eq!(stopped.body, json!({ "ok": true, "branch": null }));
    let after = w.ask(Verb::List, PARENT, "", Value::Null).await;
    let child = &after.body["agents"][0];
    assert_eq!((child["state"].as_str(), &child["phase"], child["busy"].as_bool()), (Some("stopped"), &Value::Null, Some(false)));
    assert!(child["claudeSessionId"].is_string());
}

/// WORKTREE-14: the child gets the folder and the branch of a worktree of its own, or an error, never the parent's.
/// A profile that names no model follows the mother chat, also when she pins none and runs on the default one: it
/// fell back to Sonnet. Without a profile «inherit» is no choice, and stays on Sonnet.
/// @covers SUBAGENT-08
#[tokio::test(flavor = "multi_thread")]
async fn a_profile_without_a_model_follows_a_chat_that_pins_none() {
    let w = world("subagents-inherit");
    let topic = "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('mother00', 'm', 'm', 'topic:mother00', 'x', 'x')";
    w.subagents.inner.db.write(move |db| db.execute(topic, [])).await.expect("mother");
    let profiles = w.home.0.join(".claude/agents");
    std::fs::create_dir_all(&profiles).expect("profiles");
    std::fs::write(profiles.join("weigher.md"), "---\nname: weigher\ndescription: weighs two answers\n---\nWeigh them.\n").expect("profile");
    for (profile, model, source) in [(Some("weigher"), "claude-opus-4-8", "parent"), (None, "claude-sonnet-5-6", "plain")] {
        let mut body = json!({ "prompt": "Say nothing.", "name": "child", "cwd": w.home.0.to_string_lossy(), "runtime": "claude-code", "model": "inherit" });
        if let Some(profile) = profile {
            body["agent_type"] = profile.into();
        }
        let answer = w.ask(Verb::Spawn, "topic:mother00", "", body).await;
        assert_eq!((answer.status, &answer.body["model"], &answer.body["modelSource"]), (200, &json!(model), &json!(source)), "{}", answer.body);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_isolated_child_works_in_a_worktree_of_its_own() {
    let w = world("subagents-isolated");
    let folder = w.home.0.to_string_lossy().into_owned();
    let body = json!({ "prompt": "Say nothing.", "cwd": folder, "runtime": "claude-code", "isolation": "worktree" });
    let refused = w.ask(Verb::Spawn, PARENT, "", body.clone()).await;
    assert_eq!((refused.status, refused.body["error"].as_str()), (400, Some("isolation 'worktree': no project owns it")));
    assert!(lock(&w.ptys.requests).is_empty(), "no terminal is opened for a refused child");

    *lock(&w.server.project) = Some(folder.clone());
    let spawned = w.ask(Verb::Spawn, PARENT, "", body).await;
    assert_eq!((spawned.status, spawned.body["cwd"].as_str(), spawned.body["branch"].as_str()), (200, Some(CHECKOUT), Some("topics/calm-fjord")), "{}", spawned.body);
    assert_eq!(lock(&w.ptys.requests)[0]["cwd"], CHECKOUT);
    assert_eq!(lock(&w.server.asked).last(), Some(&vec![folder]));
    let open = rusqlite::Connection::open(&w.db).expect("database");
    let row = open.query_row("SELECT cwd, branch FROM subagents WHERE id = ?", [spawned.body["agentId"].as_str()], |r| Ok((r.get(0)?, r.get(1)?)));
    assert_eq!(row, Ok((CHECKOUT.to_string(), "topics/calm-fjord".to_string())));
}

/// @covers SUBAGENT-36
#[tokio::test(flavor = "multi_thread")]
async fn the_refusals_of_the_routes() {
    let w = world("subagents-refusals");
    let mut call = Call { verb: Verb::List, parent_key: PARENT.into(), agent_id: String::new(), query: HashMap::new(), body: None, authorized: false, sender: None };
    assert_eq!(w.subagents.answer(call).await, Answer { status: 401, body: json!({ "error": "unauthorized" }) });
    assert_eq!(w.ask(Verb::Spawn, PARENT, "", json!({})).await.body["error"], "prompt (string) is required");
    let missing = w.ask(Verb::Spawn, PARENT, "", json!({ "prompt": "x", "cwd": "/no/such/folder" })).await;
    assert_eq!(missing.body["error"], "working directory does not exist: /no/such/folder");
    let unknown = "00000000-0000-4000-8000-000000000000";
    for verb in [Verb::Read, Verb::Wait, Verb::Send, Verb::Stop] {
        let answer = w.ask(verb, PARENT, unknown, json!({ "input": "x" })).await;
        assert_eq!((answer.status, answer.body["error"].as_str()), (404, Some("sub-agent not found")), "{verb:?}");
    }
    let engine = w.ask(Verb::Spawn, PARENT, "", json!({ "prompt": "x", "cwd": w.home.0.to_string_lossy() })).await;
    assert_eq!(engine.status, 501);
    assert!(engine.body["error"].as_str().is_some_and(|e| e.starts_with("not wired: server-native-agent")));
    call = Call { verb: Verb::Spawn, parent_key: PARENT.into(), agent_id: String::new(), query: HashMap::new(), body: None, authorized: true, sender: None };
    assert_eq!(w.subagents.answer(call).await.status, 500);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_child_comes_back_and_an_exit_of_a_stopped_one_is_no_news() {
    let w = world("subagents-resume");
    let id = w.spawn().await;
    w.ask(Verb::Stop, PARENT, &id, json!({})).await;
    let back = w.ask(Verb::Send, PARENT, &id, json!({ "input": "again" })).await;
    assert_eq!(back.body, json!({ "ok": true, "sent": 5, "resumed": true }));
    let resumed = lock(&w.ptys.requests)[1].clone();
    assert_eq!(resumed["claudeSessionId"], "00000000-0000-4000-8000-00000000aaaa");
    let open = rusqlite::Connection::open(&w.db).expect("database");
    let runtime: String = open.query_row("SELECT runtime_reason FROM subagents WHERE id = ?", [&id], |r| r.get(0)).expect("row");
    assert_eq!(runtime, "asked");
}

/// @covers SUBAGENT-05
#[test]
fn a_prompt_is_recognised_in_a_transcript_and_its_file_found() {
    let home = Scratch::new("discovery");
    let dir = home.0.join(".claude/projects/-work-there");
    std::fs::create_dir_all(&dir).expect("folder");
    let line = json!({ "type": "user", "cwd": "/work/there", "message": { "content": "Do   the THING now" } }).to_string();
    std::fs::write(dir.join("minted.jsonl"), format!("{line}\n")).expect("transcript");
    let snippet = discovery::normalize_prompt_snippet("do the thing");
    let found = discovery::discover_subagent_session_id(&home.0, "/work/there", &snippet, 0.0, &Default::default());
    assert_eq!(found.as_deref(), Some("minted"));
    let held = ["minted".to_string()].into();
    assert_eq!(discovery::discover_subagent_session_id(&home.0, "/work/there", &snippet, 0.0, &held), None);
    assert!(discovery::transcript_has_prompt(&[line], &snippet));
}

/// A folder of its own, removed at the end of the test.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("subagents-{name}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("scratch");
        Self(std::fs::canonicalize(&dir).expect("scratch"))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_child_asked_on_a_node_is_refused_and_never_started_here() {
    let w = world("subagents-node");
    let cwd = w.home.0.to_string_lossy().into_owned();
    for (extra, status, why) in [
        (json!({ "isolation": "worktree" }), 502, "cwd is not a git repository"),
        (json!({ "runtime": "claude-code" }), 502, "runtime \"claude-code\""),
        (json!({}), 502, "cwd is not a git repository"),
    ] {
        let mut body = json!({ "prompt": "x", "cwd": cwd, "machine": "node" });
        body.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
        let answer = w.ask(Verb::Spawn, PARENT, "", body).await;
        assert_eq!(answer.status, status, "{}", answer.body);
        assert!(answer.body["error"].as_str().is_some_and(|e| e.contains("machine \"node\"") && e.contains(why)), "{}", answer.body);
    }
    assert!(lock(&w.ptys.requests).is_empty());
}

fn remote_result(id: &str) -> topics_server_native_agent::subagent::types::SubAgentResult {
    use topics_server_native_agent::subagent::types::{Outcome, SubAgentResult};
    let outcome = Outcome { status: "completed".into(), text: "done".into(), ..Default::default() };
    SubAgentResult { outcome, agent_id: id.into(), name: "far".into(), turn: 1, cwd: "/work".into(), ..Default::default() }
}

/// Two readers of the same report, a stop, and a restart before the parent took it.
#[tokio::test(flavor = "multi_thread")]
async fn the_end_of_a_node_child_is_told_once_and_a_restart_does_not_lose_it() {
    use topics_server_shared::server::subagent_store::NewSubagent;
    let w = world("subagents-remote-end");
    let row = |id: &str| NewSubagent { id: id.into(), parent_session_key: "topic:p".into(), name: "far".into(), cwd: "/work".into(), created_at: "2026-01-01T00:00:00.000Z".into(), ..Default::default() };
    w.subagents.insert_remote_child(row("one"), "pc", "run-1").await.expect("row");
    w.subagents.insert_remote_child(row("two"), "pc", "run-2").await.expect("row");
    let end = |id: &'static str| w.subagents.end_remote_child("topic:p", "retired", if id == "one" { "run-1" } else { "run-2" }, None, remote_result(id));
    // The close of a run the row has moved on from is no news.
    assert_eq!(w.subagents.end_remote_child("topic:p", "retired", "run-0", None, remote_result("one")).await, Ok(false));
    let (first, second) = tokio::join!(end("one"), end("one"));
    assert_eq!([first, second].iter().filter(|e| **e == Ok(true)).count(), 1);
    assert_eq!(lock(&w.server.delivered).len(), 1);
    // Stopped by its parent meanwhile: its end is no news.
    w.subagents.mark_stopped("two");
    assert_eq!(end("two").await, Ok(false));
    assert_eq!(lock(&w.server.delivered).len(), 1);

    // Nobody settled it: the next server finds it owed on the row, and sends it once.
    let again = Arc::new(Plain::default());
    let db = Db::new(Some(w.db.clone()), [SOLE_WRITER.to_string()]);
    let next = Subagents::new(db, w.home.0.clone(), w.ptys.clone(), again.clone(), Handle::current());
    next.boot_child_sweep();
    assert_eq!(next.end_remote_child("topic:p", "retired", "run-1", None, remote_result("one")).await, Ok(false));
    let told: Vec<String> = lock(&again.delivered).iter().map(|i| format!("{}:{}", i.child_id, i.outcome.text)).collect();
    assert_eq!(told, ["one:done"]);
}

/// @covers SUBAGENT-PERSON-WORDS-01
#[tokio::test(flavor = "multi_thread")]
async fn a_child_reads_the_persons_message_under_its_mandate() {
    let w = world("subagents-words");
    let open = rusqlite::Connection::open(&w.db).expect("database");
    open.execute(
        "INSERT INTO messages (id, session_key, role, content, sort_order, timestamp, client_message_id) VALUES ('m1', 'topic:p', 'user', 'export the csv and keep the banner', 1, ?, '00000000-0000-4000-8000-000000000001')",
        [topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 60_000)],
    )
    .expect("message");
    // Only a chat has a person to quote.
    let body = json!({ "prompt": "Say nothing.", "name": "child", "cwd": w.home.0.to_string_lossy(), "runtime": "claude-code" });
    let answer = w.ask(Verb::Spawn, "topic:p", "", body).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    let seeded = || lock(&w.ptys.written).iter().map(|(_, d)| d.clone()).collect::<String>();
    for _ in 0..500 {
        if seeded().contains("export the csv") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(seeded().contains("Say nothing."), "{}", seeded());
    assert!(seeded().contains("export the csv and keep the banner"), "{}", seeded());
}
