//! What the ports of the turn ask of the other areas: attention, projects, the
//! project gate, checkpoints, the control tools, media and hooks.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_shared::services::retirement;
use topics_server_attention::api::{classify_turn_end, plan_approval_opened, topic_subject, AttentionStore, TurnEnd, TurnEndFacts};
use topics_server_attention::ports::{SessionSubjects, TurnWords};
use topics_server_chat::api::{turn_gate, GateScope, HeldTurns, TurnOrigin};
use topics_server_chat::checks::permission_policy;
use topics_server_chat::checks::session_control_core::{self, SwitchTopicResult};
use topics_server_chat::ports::{QuotaBrake, SessionControlHost, TurnMedia};
use topics_server_chat_api::ports::TopicsPorts;
use topics_server_chat_api::topics::projects;
use topics_server_chat_around::control_tools::{self, ControlToolError};
use topics_server_chat_around::goal_continuation::{continuation_body, Resend};
use topics_server_chat_around::media_ownership::{attribute_media, TurnToolTrace};
use topics_server_chat_around::ports::{ControlHost, HookResend, PortFuture};
use topics_server_chat_around::utils::paths::find_new_media_files;
use topics_server_chat_around::utils::Roots;
use topics_server_chat_around::utils::topics as topic_rows;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::dirs;
use topics_server_shared::ports::BoardIds;
use topics_server_chat_around::saving_hold::{Intercept, SavingHold};
use topics_server_shared::server::turn_ceiling_door::{HeldTurn, PAUSED};

use super::ports::{lock, skipped, Ports};
use crate::wire::chat_api::sessions::register_chat_project;
use crate::App;

/// A port method may call a neighbour that blocks on the runtime (the one
/// writer of the database): the turn runs inside `block_on`, which allows this.
pub(super) fn blocking<T>(work: impl FnOnce() -> T) -> T {
    tokio::task::block_in_place(work)
}

// ---- attention ----

struct Words;

impl TurnWords for Words {
    fn notice_promises_resume(&self, text: &str) -> bool {
        topics_server_shared::server::cancelled_notice::notice_promises_resume(text)
    }

    /// Only the classification of a turn's end uses these words: it reads no question.
    fn question_asks_human(&self, _question: Option<&topics_server_attention::api::Question>) -> bool {
        false
    }
}

fn with_attention(app: &App, what: &str, work: impl FnOnce(&mut AttentionStore)) {
    match app.services.find::<Mutex<AttentionStore>>() {
        Some(store) => work(&mut lock(&store)),
        None => skipped(what),
    }
}

/// `classifyTurnEnd`: the verdict on a turn's end, as `{outcome, resumes, detail}`.
pub(super) fn verdict(frame: &Value) -> Value {
    let facts: TurnEndFacts = serde_json::from_str(&frame.to_string()).unwrap_or_default();
    serde_json::to_value(classify_turn_end(&Words, &facts)).unwrap_or(Value::Null)
}

pub(super) fn turn_started(app: &App, topic_id: &str, dispatched: bool, archived: bool) {
    with_attention(app, "server-attention::turn_started", |store| {
        store.turn_started(&topic_subject(topic_id), Some(dispatched), Some(archived));
    });
}

pub(super) fn turn_ended(app: &App, topic_id: &str, end: &Value) {
    with_attention(app, "server-attention::turn_ended", |store| {
        store.turn_ended(&topic_subject(topic_id), TurnEnd::from_value(end));
    });
}

/// The chat of a session, and the card a board agent's session works for.
struct Subjects<'a>(&'a Ports);

impl SessionSubjects for Subjects<'_> {
    fn subject_for_session_key(&self, session_key: &str) -> Option<String> {
        self.0.topic_by_session_key(session_key).and_then(|t| t["id"].as_str().map(topic_subject))
    }

    fn card_for_session(&self, session_key: &str) -> Option<String> {
        self.0.db("card of session", |db| Ok(crate::wire::attention::card_at_work(db, session_key))).flatten()
    }
}

/// The plan panel of a plan-mode turn is a wait on the person.
pub(super) fn plan_opened(ports: &Ports, session_key: &str, tool_call_id: &str, text: &str) {
    with_attention(&ports.app, "server-attention::plan_approval_opened", |store| {
        plan_approval_opened(store, &Subjects(ports), session_key, tool_call_id, Some(text));
    });
}

/// A topic the automatic archive closed, open again (`reopenTopicFully`); `None`
/// for one closed any other way.
pub(super) fn reopen_auto_archived(ports: &Ports, topic_id: &str) -> Option<Value> {
    let reason = ports.db("why it was closed", |db| Ok(retirement::retirement_reason(db, "topic", topic_id))).flatten();
    if reason.as_deref() != Some("finished-session") {
        return None;
    }
    with_topics(ports, |topics, _| topics.reopen_topic_fully(topic_id)).flatten()
}

// ---- projects ----

/// Runs `work` on the topic ports of `wire/chat_api/topics`, with a reader.
fn with_topics<T>(ports: &Ports, work: impl FnOnce(&dyn TopicsPorts, &Connection) -> T) -> Option<T> {
    blocking(|| {
        let host = ports.host();
        let db = host.open_reader()?;
        let topics = super::super::topics::ports(&host);
        Some(work(&topics, &db))
    })
}

pub(super) fn auto_bind(ports: &Ports, topic: &Value) {
    let done = with_topics(ports, |topics, db| projects::auto_bind_project(topics, db, topic));
    if let Some(Err(error)) = done {
        eprintln!("[AutoBind] failed: {error}");
    }
}

/// `bindTopicToProject` as the person's own gesture.
pub(super) fn bind(ports: &Ports, topic_id: &str, dir: &str) -> bool {
    with_topics(ports, |topics, _| projects::bind_topic_to_project(topics, topic_id, dir, true, true)).unwrap_or(false)
}

pub(super) fn resolve_ref(ports: &Ports, reference: &str, trust_raw_paths: bool) -> Option<String> {
    with_topics(ports, |topics, db| projects::resolve_project_ref(topics, db, reference, trust_raw_paths))?.unwrap_or_else(|error| {
        eprintln!("[chat] project {reference}: {error}");
        None
    })
}

pub(super) fn workspace_projects(ports: &Ports) -> Vec<String> {
    with_topics(ports, |topics, _| projects::workspace_projects(&projects::workspace_dir(topics))).unwrap_or_default()
}

/// `knownProjectPaths`: the store, the topics and the workspace.
fn known_projects(ports: &Ports) -> Vec<String> {
    with_topics(ports, |topics, db| {
        let mut known: Vec<String> = topics.projects().into_iter().map(|p| p.path).collect();
        known.extend(projects::topic_project_paths(db, false).unwrap_or_default());
        known.extend(projects::workspace_projects(&projects::workspace_dir(topics)));
        known
    })
    .unwrap_or_default()
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
}

/// `scaffoldNewProject`: `(dir, already_exists)`; nothing is overwritten.
pub(super) fn scaffold(ports: &Ports, name: &str, known: Option<&[String]>) -> Result<(String, bool), String> {
    // The callers hand a sanitised name; a separator would leave the parent folder.
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err("invalid project name".into());
    }
    let known = known.map_or_else(|| known_projects(ports), <[String]>::to_vec);
    let workspace = with_topics(ports, |topics, _| projects::workspace_dir(topics)).ok_or("the database cannot be read")?;
    let home = ports.app.ctx.home.to_string_lossy().into_owned();
    ports
        .db("scaffold a project", |db| {
            // A registration nobody signs: a chat it would loosen is pinned to the policy it had.
            Ok(permission_policy::write_keeping_policies(db, || {
                topics_server_shared::services::project_path_resolver::scaffold_new_project(&Ids, Some(db), name, &workspace.to_string_lossy(), &home, &known)
            }))
        })
        .ok_or("the database cannot be written")?
        .map(|made| (made.dir, made.exists))
}

// ---- the project gate ----

struct Brake;

impl QuotaBrake for Brake {
    fn project_is_paused(&self, db: &Connection, project_id: &str, now_ms: i64) -> bool {
        topics_server_shared::services::project_pause::project_is_paused(db, Some(project_id), now_ms)
    }

    fn budget_folder_for_launch(&self, _db: &Connection, _session_key: Option<&str>, folder: Option<&str>, _target: Option<&str>) -> Option<String> {
        folder.map(str::to_string)
    }

    /// Never asked: the gate puts the hub's weekly budget to `agent-spawn` and
    /// `child-send` alone, as in Bun, and those two pass through `agents_around.rs`.
    fn weekly_budget_overrun(&self, _db: &Connection, _folder: Option<&str>, _now_ms: i64) -> Option<(String, String)> {
        None
    }

    fn take_pass(&self, _db: &Connection, _project_name: &str, _now_ms: i64) -> bool {
        false
    }

    fn project_id_of_folder(&self, _db: &Connection, folder: &str) -> Result<Option<String>, String> {
        Ok(Some(topics_server_usage::projects::project_id_for_path(folder)))
    }
}

/// `turnGate` of a turn that is not a person's. Fail open.
pub(super) fn gate_allows(ports: &Ports, origin: &Value, project_id: &str) -> bool {
    // The origins are a closed list of static names.
    let source = origin["source"].as_str().unwrap_or("channel-turn").to_string();
    ports
        .db("project gate", |db| Ok(turn_gate(db, &Brake, &TurnOrigin::Automation(source), Some(project_id), now_ms(), &GateScope::default()).allowed))
        .unwrap_or(true)
}

/// Parks a turn until the project goes on: then it goes through the route again.
/// On disk before the answer says it is held: `Err` when the disk did not take it.
pub(super) fn hold(app: &Arc<App>, project_id: &str, hold_key: &str, session_key: &str, payload: String, sender: &Value) -> Result<(), String> {
    let Some(held) = app.services.find::<HeldTurns>() else {
        eprintln!("[solo] not wired: server-chat::HeldTurns, the turn of {session_key} (project {project_id}) is not held");
        return Ok(());
    };
    let turn = HeldTurn { id: format!("{PAUSED}{hold_key}"), session_key: session_key.to_string(), payload, sender: Some(sender.clone()) };
    if let Some(door) = crate::wire::turn_ceiling::door(app) {
        door.keep(&turn)?;
    }
    let db = app.ctx.db.clone();
    let (app, runtime) = (Arc::downgrade(app), tokio::runtime::Handle::current());
    held.hold_until_resumed(project_id, hold_key, move || {
        let app = app.upgrade().ok_or("the server is closing")?;
        runtime.spawn(crate::wire::turn_ceiling::send_paused(app, turn));
        Ok(())
    });
    // "Continue" can land between the gate reading the pause and the line above:
    // it released nothing then, and nothing else would until the next start.
    let project = project_id.to_string();
    let gone_on = blocking(|| db.read_blocking(|c| Ok(!Brake.project_is_paused(c, &project, now_ms()))));
    if gone_on.unwrap_or(false) {
        held.release(project_id);
    }
    Ok(())
}

/// The door of the saving phase (`server-chat-around`).
pub(super) fn saving_intercept(app: &App, key: &str, text: &str, body: &Value, author: Option<&Value>) -> Option<Value> {
    let Some(hold) = app.services.find::<SavingHold>() else {
        skipped("server-chat-around::SavingHold (no message is held in a saving phase)");
        return None;
    };
    let (verdict, release) = blocking(|| hold.intercept(key, text, body, author));
    if let Some(release) = release {
        tokio::spawn(async move { hold.deliver(release).await });
    }
    match verdict {
        Intercept::Nothing => None,
        Intercept::Held { until } => Some(json!({ "held": true, "until": until })),
        Intercept::Pass { stored_row } => Some(json!({ "pass": true, "storedRow": stored_row })),
        Intercept::Released => Some(json!({ "released": true })),
    }
}

// ---- checkpoints ----

pub(super) fn checkpoints_enabled(ports: &Ports) -> bool {
    use topics_server_shared::services::app_settings::{get_app_settings, resolve_turn_checkpoints_enabled};
    ports.db("checkpoint setting", |db| Ok(resolve_turn_checkpoints_enabled(&get_app_settings(db)))).unwrap_or(false)
}

/// Starts `captureTurnCheckpoint` on a blocking thread.
pub(super) fn checkpoint(app: &App, project: &str, session_key: &str, label: &str, kind: &'static str) -> Result<tokio::task::JoinHandle<Result<(), String>>, String> {
    let env = app.services.find::<topics_server_projects::Env>().ok_or("not wired: server-projects::Env")?;
    let (project, session, label) = (project.to_string(), session_key.to_string(), label.to_string());
    Ok(tokio::task::spawn_blocking(move || {
        topics_server_projects::capture_turn_checkpoint(&env, &project, &session, &label, kind).map(drop)
    }))
}

// ---- the control tools of the SDK providers ----

struct Control<'a>(&'a Ports);

impl SessionControlHost for Control<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.0.topic_by_id(id)
    }

    fn count_topics(&self) -> i64 {
        self.0.db("count topics", topic_rows::count_topics).unwrap_or(0)
    }

    fn child_policy_pin(&self, parent_policy: Option<&str>, parent_project: Option<&str>, child_project: Option<&str>) -> Option<&'static str> {
        self.0.db("child policy", |db| Ok::<_, topics_server_core::rusqlite::Error>(permission_policy::child_policy_pin(db, parent_policy, parent_project, child_project))).flatten()
    }

    fn live_topics(&self) -> Vec<Value> {
        let filter = topic_rows::Filter { archived: Some(false), list_shape: false };
        let data = self.0.db("live topics", |db| topic_rows::load_topics(db, &super::Codec, filter)).unwrap_or(Value::Null);
        data["topics"].as_object().into_iter().flatten().map(|(_, t)| t.clone()).collect()
    }

    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        self.0.db("save topic", |db| topic_rows::save_single_topic(db, topic)).ok_or_else(|| "the topic was not saved".to_string())
    }

    fn slugify(&self, name: &str) -> String {
        topics_server_chat_around::utils::slugify(name)
    }

    fn broadcast(&self, frame: Value) {
        self.0.publish(frame);
    }

    fn new_id(&self) -> String {
        super::super::topics::host::uuid_v4()
    }

    fn now_iso(&self) -> String {
        iso_time(now_ms())
    }
}

fn failed(message: String) -> ControlToolError {
    ControlToolError { message, code: None }
}

impl ControlHost for Control<'_> {
    fn switch_topic(&self, from: &Value, target: &str) -> Result<String, ControlToolError> {
        match session_control_core::switch_topic_core(from, target, self) {
            SwitchTopicResult::Ok { to_topic_id } => Ok(to_topic_id),
            SwitchTopicResult::Err { code, message } => Err(ControlToolError { message, code: Some(code.to_string()) }),
        }
    }

    fn create_topic(&self, from: &Value, title: &str) -> Result<String, ControlToolError> {
        let topic = session_control_core::create_topic_core(from, title, self).map_err(failed)?;
        Ok(topic["id"].as_str().unwrap_or_default().to_string())
    }

    fn resolve_project_ref(&self, reference: &str) -> Option<String> {
        resolve_ref(self.0, reference, false)
    }

    fn bind_topic_to_project(&self, topic_id: &str, dir: &str) -> Result<(), ControlToolError> {
        bind(self.0, topic_id, dir);
        Ok(())
    }

    fn list_project_dirs(&self) -> Option<Vec<String>> {
        Some(known_projects(self.0))
    }

    fn scaffold_project(&self, name: &str, known: &[String]) -> Result<(String, bool), ControlToolError> {
        scaffold(self.0, name, Some(known)).map_err(failed)
    }

    fn project_created(&self, topic: &Value, dir: &str) -> Result<(), ControlToolError> {
        let name = std::path::Path::new(dir).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !register_chat_project(&self.0.app, topic["sessionKey"].as_str().unwrap_or_default(), &name) {
            skipped("server-metering::HubBudget");
        }
        Ok(())
    }

    fn resolve_tab(&self, reference: &str) -> Option<Option<Value>> {
        let resolved = crate::wire::shared::resolve_tab(&self.0.app, reference).map_err(|e| eprintln!("[tabs] {e}")).ok()?;
        Some(resolved.map(|tab| serde_json::json!(tab)))
    }
}

/// `dispatchControlToolCall`; `Err` is the message the tool's row carries.
pub(super) fn control_tool(ports: &Ports, name: &str, args: &Value, topic: &Value) -> Result<String, String> {
    control_tools::dispatch_control_tool_call(name, args, topic, &Control(ports)).map_err(|e| e.message)
}

// ---- media of a turn ----

struct Media<'a>(&'a Ports);

impl TurnMedia for Media<'_> {
    fn find_new_media_files(&self, since_ms: i64) -> Result<Vec<String>, String> {
        let state = dirs::state_dir(&self.0.app.root);
        let context: PathBuf = state.join("context-files");
        let roots = Roots::new(&state, context, dirs::app_data_dir(), dirs::topics_home(), dirs::home(), None);
        Ok(find_new_media_files(since_ms as f64, &roots))
    }

    fn attribute(&self, candidates: &[String], tools: &[Value]) -> (Vec<String>, Vec<String>) {
        let traces: Vec<TurnToolTrace> = tools
            .iter()
            .map(|t| TurnToolTrace {
                name: t["name"].as_str().map(str::to_string),
                args: Some(t["args"].clone()).filter(|a| !a.is_null()),
                result: t["result"].as_str().map(str::to_string),
            })
            .collect();
        let found = attribute_media(candidates, &traces);
        (found.own, found.others)
    }

    fn update_last_message_with_media(&self, session_key: &str, media: &[String], row_id: &str) -> Result<(), String> {
        self.0
            .db("media of a turn", |db| topics_server_chat_around::utils::store::update_last_message_with_media(db, session_key, media, Some(row_id)))
            .ok_or_else(|| "the row was not written".to_string())
    }

    fn broadcast(&self, frame: Value) -> Result<(), String> {
        self.0.publish(frame);
        Ok(())
    }
}

pub(super) fn attach_media(ports: &Ports, request: &Value) {
    let text = |name: &str| request[name].as_str().unwrap_or_default();
    topics_server_chat::turn::attach_media_of_turn::attach_media_of_turn(
        text("sessionKey"),
        request["topicId"].as_str(),
        request["requestStartMs"].as_i64().unwrap_or_default(),
        request["toolsOfTurn"].as_array().map_or(&[][..], Vec::as_slice),
        text("rowId"),
        &Media(ports),
    );
}

// ---- the continuation a turn-end hook asked for ----

pub(super) struct Resender {
    pub app: Arc<App>,
    /// The row the hook's verdict is about: a nudge that waits at the machine
    /// ceiling is only good while this is still the chat's last one.
    pub decided_on: Option<String>,
}

impl HookResend for Resender {
    fn resend<'a>(&'a self, session_key: &'a str, text: &'a str, attempt: usize, mark: &'a str, asked_by: Option<Value>) -> PortFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let resend = Resend { session_key: session_key.to_string(), text: text.to_string(), attempt: attempt as i64, mark: Some(mark.to_string()), asked_by, goal_id: None };
            let mut body = continuation_body(&resend);
            if let Some(row) = &self.decided_on {
                body[crate::wire::turn_ceiling::HOOK_NUDGE_AFTER] = row.as_str().into();
            }
            let response = crate::wire::chat::route::post(&self.app, "/api/chat", body.to_string()).await?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                return Err(format!("the chat route answered {status}"));
            }
            // The turn runs as long as somebody reads it.
            tokio::spawn(crate::wire::chat::route::drain(response.into_body()));
            Ok(())
        })
    }

    fn log(&self, line: &str) {
        println!("{line}");
    }
}

/// The working folder of a native turn and what `memrecall` answers for it.
pub(super) async fn recall(app: &App, prompt: &str, working_dir: Option<&str>) -> Option<String> {
    use topics_server_shared::server::native_parity;
    let Some(run) = app.services.find::<crate::wire::shared::SharedPorts>() else {
        skipped("server-shared::SharedPorts (memory recall)");
        return None;
    };
    let env = topics_server_shared::api::process_env();
    let home = app.ctx.home.to_string_lossy().into_owned();
    let cwd = native_parity::native_working_dir(working_dir, &env, &home);
    let prompt = prompt.to_string();
    tokio::task::spawn_blocking(move || native_parity::recall_memory_context(&*run, &prompt, &cwd, &home, &env)).await.ok().flatten()
}

/// One usage record of the HTTP fallback (`appendUsageRecord`).
pub(super) fn record_usage(app: &App, session_key: &str, topic_id: Option<&str>, model: &str, input: f64, output: f64) {
    let Some(store) = app.services.find::<topics_server_metering::money::api::UsageStore>() else {
        return skipped("server-metering::UsageStore");
    };
    let mut record = json!({
        "timestamp": now_ms(), "sessionKey": session_key, "model": model,
        "inputTokens": input, "outputTokens": output, "totalTokens": input + output,
        "costUsd": topics_server_metering::money::pricing::calculate_cost(model, input, output, false),
    });
    if let Some(id) = topic_id {
        record["topicId"] = id.into();
    }
    if let Err(error) = store.append(&record) {
        eprintln!("[Usage] Failed to record usage: {error}");
    }
}

/// `rusqlite` reads of the hook chain of a session.
pub(super) fn hook_chain(ports: &Ports, session_key: &str) -> Value {
    use topics_server_chat_around::hook_continuation::{hook_chain_length, last_row_id_of};
    ports
        .db("hook chain", |db| -> rusqlite::Result<Value> {
            Ok(json!({
                "chainLength": hook_chain_length(db, &super::stream::Columns, session_key),
                "turnLastRowId": last_row_id_of(db, &super::stream::Columns, session_key),
            }))
        })
        .unwrap_or_else(|| json!({ "chainLength": 0, "turnLastRowId": null }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// "Continue" can land between the gate reading the pause and the message
    /// being registered for it: it then released nothing.
    ///
    /// @covers USAGE-32
    #[tokio::test(flavor = "multi_thread")]
    async fn a_message_held_after_the_project_went_on_does_not_wait_for_another_continue() {
        let app = crate::wire::nodes::test_app("held-after-continue");
        app.ctx
            .db
            .write(|db| db.execute_batch("INSERT INTO project_quota (project_id, hold_until, updated_at) VALUES ('still', 9999999999999, 'x')"))
            .await
            .expect("quota");
        let held = app.services.find::<HeldTurns>().expect("held turns");
        for project in ["still", "gone-on"] {
            let payload = json!({ "sessionKey": "topic:a", "messages": [{ "role": "user", "content": "words" }], "clientMessageId": project }).to_string();
            hold(&app, project, project, "topic:a", payload, &json!({})).expect("kept");
        }
        assert_eq!(held.held_count("still"), 1);
        assert_eq!(held.held_count("gone-on"), 0);
    }

    /// The share of a new project is asked of a hub that only writes down what it hears.
    #[derive(Default)]
    struct Hub(std::sync::Mutex<Vec<String>>);

    impl topics_server_metering::money::ports::HubSource for Hub {
        fn base(&self) -> Option<String> {
            Some("http://hub".into())
        }
        fn get_json(&self, _: &str) -> Result<Value, String> {
            Ok(json!({ "projects": {} }))
        }
        fn post_json(&self, _: &str, body: &str) -> Result<bool, String> {
            self.0.lock().unwrap().push(serde_json::from_str::<Value>(body).unwrap()["name"].as_str().unwrap_or_default().to_string());
            Ok(true)
        }
    }

    /// A turn with a key of its own makes its projects here and not through the route: the hub never heard of them.
    /// A card's project stays out, as it does there.
    ///
    /// @covers USAGE-33
    #[tokio::test(flavor = "multi_thread")]
    async fn a_project_made_by_a_turn_with_its_own_key_gets_its_share_on_the_hub() {
        let app = crate::wire::nodes::test_app("own-key-project");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('workcard', 'n', 'n', 'topic:workcard', 'x', 'x');
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('1', 'p', 'x', 'in_progress', 'workcard', 'x', 'x');",
                )
            })
            .await
            .expect("card");
        let hub = Arc::new(Hub::default());
        app.services.get::<topics_server_metering::money::api::HubBudget>().configure(Some(hub.clone()));
        let ports = Ports::new(app.clone(), axum::http::HeaderMap::new(), None, false, false).expect("ports");
        for (key, dir) in [("topic:workcard", "/work/of-a-card"), ("topic:a", "/work/new-thing")] {
            Control(&ports).project_created(&json!({ "sessionKey": key }), dir).map_err(|e| e.message).expect("told");
        }
        for _ in 0..200 {
            if !hub.0.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(*hub.0.lock().unwrap(), ["new-thing"]);
    }
}
