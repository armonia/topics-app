//! `native/server-hub` in the server without Bun: the app sockets.
//!
//! `install` puts a [`LocalHub`] in the registry. Every area reaches the windows
//! through it (`app.services.find::<LocalHub>()`), and `ctx.events.publish`
//! ends in its `broadcast_to_all`.
//!
//! The hub reads by itself what is in the database. What another area holds in
//! memory it asks the registry for when it needs it. What nobody holds yet is
//! said once in the log (`not wired: <crate>::<function>`) and its frame is not
//! sent: an invented empty one would make a window drop what it knows.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_attention::api::{is_attention_subject, topic_subject};
use topics_server_attention::attention::store::{AttentionStore, Focus};
use topics_server_attention::notices::person_announce::announce_for_each_person;
use topics_server_browser::socket::PaneHub;
use topics_server_chat::checks::global_orchestrator_session::present_global_orchestrator_topic;
use topics_server_chat::api::TurnLedger;
use topics_server_chat::ports::AgentActions;
use topics_server_chat::turn::stream_action_feed::StreamActionFeed;
use topics_server_chat_around::utils::fanout::DEVICE_REVOKED;
use topics_server_core::rusqlite::{params_from_iter, Connection, OptionalExtension};
use topics_server_core::{js, Ctx};
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_hub::local::{Grantee, LocalHub, OwnFrame, Principals, World};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_shared::ports::BoardIds;
use topics_server_shared::server::{principals, project_identity};
use topics_server_shared::shared::agent_action::{is_tool_wait_name, stream_frame_action, AgentAction, StreamFrameLite};
use topics_server_shared::shared::project_keys::project_hash;
use topics_server_system_around::housekeeping::bundle::BundleReload;
use topics_server_system_around::integrations::provider_hold::provider_hold_frame;
use topics_server_system_around::security::{access, ports as security};
use topics_server_terminals::api::TerminalPort;
use topics_server_terminals::live::Terminals;

use crate::wire::chat::hub_ports::{self, ChatMedia};
use crate::wire::chat_around::card_wake::CardWake;
use crate::wire::chat_around::close_state::Closing;
use crate::wire::people::{DeviceSockets, DeviceSocketsPort};
use crate::wire::voice_call::VoiceCalls;
use crate::App;

// --- the world of the hub ------------------------------------------------------

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `shared/board-base.ts`: the board id of a project folder.
struct FolderIds;

impl BoardIds for FolderIds {
    fn project_id_for_path(&self, path: &str) -> String {
        let name = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).unwrap_or("project");
        let hash = project_hash(path);
        format!("{name}-{}", hash.get(..6).unwrap_or(&hash))
    }
}

/// The level of the strongest row on a resource: `deny` comes first.
fn level(db: &Connection, list: &[Grantee], resource_type: &str, ids: &[String]) -> topics_server_core::rusqlite::Result<Option<String>> {
    if list.is_empty() || ids.is_empty() {
        return Ok(None);
    }
    let subjects = vec!["(subject_type = ? AND subject_id = ?)"; list.len()].join(" OR ");
    let marks = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT level FROM grants WHERE resource_type = ? AND resource_id IN ({marks}) AND ({subjects})
          ORDER BY (level = 'deny') DESC, granted_at ASC"
    );
    let bound = std::iter::once(resource_type.to_string())
        .chain(ids.iter().cloned())
        .chain(list.iter().flat_map(|g| [g.kind.clone(), g.id.clone()]));
    db.query_row(&sql, params_from_iter(bound), |r| r.get::<_, String>(0)).optional()
}

/// `hasGrant`: a card may be reached through its project.
fn granted(db: &Connection, list: &[Grantee], resource_type: &str, id: &str) -> topics_server_core::rusqlite::Result<bool> {
    if let Some(found) = level(db, list, resource_type, &[id.to_string()])? {
        return Ok(found != "deny");
    }
    if resource_type != "task" {
        return Ok(false);
    }
    let project = db.query_row("SELECT project_id FROM tasks WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    let Some(project) = project.filter(|p| !p.is_empty()) else { return Ok(false) };
    let mut ids = project_identity::ProjectIdentityResolver::new(db, &FolderIds);
    let board = ids.resolve(&project).board_id;
    let aliases = ids.resolve(&board).aliases;
    Ok(level(db, list, "project", &aliases)?.is_some_and(|found| found != "deny"))
}

/// What is shared with the device of a guest: its answer to `(type, id)`.
pub(crate) fn shared_with_guest<'a>(db: &'a Connection, device: &str) -> impl Fn(&str, &str) -> bool + 'a {
    let list: Vec<Grantee> = principals::resolve_principals(db, device).map(|p| p.list).unwrap_or_default().iter().map(|one| Grantee { kind: one.kind.as_str().to_string(), id: one.id.clone() }).collect();
    move |kind, id| granted(db, &list, kind, id).unwrap_or(false)
}

/// `UI_STATE_INIT_EXCLUDED_PREFIXES` of `server/routes/ui-state.ts`.
const UI_STATE_NOT_IN_INIT: [&str; 6] = ["task-browser-tabs:", "task-browser-layout:", "topic-browser:", "dev-heap-probe-result", "dev-layout-probe-result", "dev-storage-probe-result"];

/// The `ui-state:init` out of every row of the table.
fn ui_state_frame(all: &Value) -> Value {
    let kept = |part: &str| -> Map<String, Value> {
        let mut map = all[part].as_object().cloned().unwrap_or_default();
        map.retain(|key, _| !UI_STATE_NOT_IN_INIT.iter().any(|p| key.starts_with(p)));
        map
    };
    json!({ "type": "ui-state:init", "data": kept("data"), "meta": kept("meta") })
}

/// `server/lib/stream-action-feed.ts` asks the rule of `shared/agent-action.ts`.
struct Actions;

impl AgentActions for Actions {
    fn stream_frame_action(&self, frame: &Value, last_tool: Option<&str>) -> Option<String> {
        let lite: StreamFrameLite = serde_json::from_value(frame.clone()).ok()?;
        stream_frame_action(&lite, last_tool.and_then(AgentAction::parse)).map(|a| a.as_str().to_string())
    }

    fn is_tool_wait_name(&self, name: &str) -> bool {
        is_tool_wait_name(Some(name))
    }
}

struct AppWorld {
    /// Weak: the app owns the registry that owns the hub.
    app: Weak<App>,
    feed: Mutex<StreamActionFeed>,
    said: Mutex<HashSet<&'static str>>,
}

impl AppWorld {
    fn not_wired(&self, what: &'static str) {
        if lock(&self.said).insert(what) {
            eprintln!("[hub] not wired: {what}");
        }
    }

    /// A neighbour of the registry; `missing` is said once when nobody put it.
    fn neighbour<T: std::any::Any + Send + Sync>(&self, missing: &'static str) -> Option<Arc<T>> {
        let found = self.app.upgrade()?.services.find::<T>();
        if found.is_none() {
            self.not_wired(missing);
        }
        found
    }

    fn attention(&self, missing: &'static str) -> Option<Arc<Mutex<AttentionStore>>> {
        self.neighbour(missing)
    }

    /// A read of the database; `None` when it fails, which the log says.
    fn read<T>(&self, what: &str, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Option<T> {
        let app = self.app.upgrade()?;
        app.ctx.db.read_blocking(query).map_err(|error| eprintln!("[hub] {what}: {error}")).ok()
    }
}

impl World for AppWorld {
    fn server_version(&self) -> String {
        if let Some(pinned) = std::env::var("TOPICS_PINNED_APP_VERSION").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
            return pinned;
        }
        let package = self.app.upgrade().and_then(|app| std::fs::read(app.root.join("package.json")).ok());
        package
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()?["version"].as_str().map(str::to_string))
            .unwrap_or_else(|| "0.0.0-unknown".into())
    }

    /// The notice preferences of the person behind each window (`announceForEachPerson`).
    fn own_frames(&self, message: &Value) -> Option<OwnFrame<'_>> {
        let mut announce = announce_for_each_person(message, js::now_ms())?;
        let env = topics_server_machine::Env::from_process();
        let zone = self.read("time zone", |db| Ok(topics_server_machine::time::device_zone(Some(db), &env)))?;
        let zone = zone.iana_name().unwrap_or("UTC").to_string();
        let message = message.clone();
        // A database that cannot be read leaves the frame as it is: everywhere, with the usual sound.
        Some(Box::new(move |device| self.read("notice preferences", |db| Ok(announce.of(db, device, &zone))).unwrap_or_else(|| message.clone())))
    }

    /// In Bun's order.
    fn banners(&self) -> Vec<Value> {
        let mut frames = Vec::new();
        if let Some(holds) = self.neighbour::<ProviderHolds>("server-shared::ProviderHolds::provider_hold") {
            let hold = holds.provider_hold(holds.now(), None).and_then(|h| serde_json::to_value(h).ok());
            let frame = provider_hold_frame(hold.as_ref());
            if !frame["window"].is_null() {
                frames.push(frame);
            }
        }
        if let Some(hold) = self.neighbour::<SwapFreezeHold>("server-shared::SwapFreezeHold::swap_freeze_views") {
            let views = hold.swap_freeze_views();
            if !views.is_empty() {
                frames.push(json!({ "type": "swap-freeze:state", "views": views }));
            }
        }
        if let Some(signal) = self.neighbour::<MemSignal>("server-fleet::nodes::mem_signal::MemSignal::swap") {
            frames.push(crate::wire::capacity::pressure_frame(signal.swap().sustained));
        }
        if let Some(holds) = self.neighbour::<ProviderHolds>("server-shared::ProviderHolds::plan_usage") {
            if let Some(usage) = holds.plan_usage(holds.now()) {
                frames.push(json!({ "type": "provider:usage", "fiveHour": usage.five_hour, "sevenDay": usage.seven_day, "observedAtMs": usage.observed_at_ms }));
            }
        }
        frames
    }

    fn bundle_rev(&self) -> Option<String> {
        // Without a watcher of the bundle there is no revision to say.
        let reload = self.app.upgrade()?.services.find::<Mutex<BundleReload>>()?;
        let rev = lock(&reload).rev().map(str::to_string);
        rev
    }

    fn state(&self) -> Vec<Value> {
        let mut frames = Vec::new();
        if let Some(store) = self.attention("server-attention::AttentionStore::init_frame") {
            frames.push(lock(&store).init_frame());
        }
        if let Some(app) = self.app.upgrade() {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
            let home = app.ctx.home.clone();
            match app.ctx.db.read_blocking(move |db| Ok(topics_server_prefs::ui_state::all(db, "", &home, now))) {
                Ok(Ok(all)) => frames.push(ui_state_frame(&all)),
                Ok(Err(_)) => eprintln!("[hub] ui-state:init: a stored row cannot be read, the frame is not sent"),
                Err(error) => eprintln!("[hub] ui-state:init: {error}"),
            }
        }
        if let Some(manager) = self.neighbour::<SnapshotManager>("server-providers::SnapshotManager::snapshot") {
            frames.push(json!({ "type": "providers:snapshot", "snapshot": manager.snapshot() }));
        }
        frames
    }

    fn catchup(&self, wanted: &dyn Fn(Option<&str>) -> bool) -> Vec<Value> {
        let Some(app) = self.app.upgrade() else { return Vec::new() };
        hub_ports::catchup_frames(&app, wanted)
    }

    fn tail(&self) -> Vec<Value> {
        let mut frames = Vec::new();
        if let Some(ledger) = self.neighbour::<Mutex<TurnLedger>>("server-chat::TurnLedger::snapshot") {
            if let Value::Object(snapshot) = lock(&ledger).snapshot().to_json() {
                let mut frame = Map::new();
                frame.insert("type".into(), "turn:snapshot".into());
                frame.extend(snapshot);
                frames.push(Value::Object(frame));
            }
        }
        if let Some(app) = self.app.upgrade() {
            frames.extend(crate::wire::turn_ceiling::queued_frames(&app));
            frames.extend(crate::wire::metering::heat::open_frame(&app));
        }
        // The feed has seen every stream frame of this process.
        for payload in lock(&self.feed).current() {
            if let Value::Object(payload) = payload {
                let mut frame = Map::new();
                frame.insert("type".into(), "stream:action".into());
                frame.extend(payload);
                frames.push(Value::Object(frame));
            }
        }
        frames
    }

    fn principals_rev(&self) -> f64 {
        self.read("principals", |db| Ok(principals::principals_rev(db))).unwrap_or(-1.0)
    }

    fn is_revoked(&self, device_id: &str) -> bool {
        let row = self.read("device", |db| db.query_row("SELECT revoked_at IS NOT NULL FROM devices WHERE id = ?", [device_id], |r| r.get::<_, bool>(0)).optional());
        // No row, or no answer: nothing says the device may stay.
        row.flatten().unwrap_or(true)
    }

    fn resolve_principals(&self, device_id: &str) -> Principals {
        match self.read("principals", |db| Ok(principals::resolve_principals(db, device_id))) {
            Some(Ok(p)) => Principals {
                list: p.list.iter().map(|one| Grantee { kind: one.kind.as_str().to_string(), id: one.id.clone() }).collect(),
                confined: p.confined,
                rev: p.rev,
            },
            // Nothing known: confined, and asked again next time.
            _ => Principals { list: Vec::new(), confined: true, rev: -1.0 },
        }
    }

    fn has_grant(&self, list: &[Grantee], resource_type: &str, resource_id: &str) -> bool {
        self.read("grants", |db| granted(db, list, resource_type, resource_id)).unwrap_or(false)
    }

    fn topic_id_of_session(&self, session_key: &str) -> Option<String> {
        self.read("topic of a session", |db| db.query_row("SELECT id FROM topics WHERE session_key = ? LIMIT 1", [session_key], |r| r.get::<_, String>(0)).optional())?
    }

    fn present_topic(&self, topic: &Value) -> Option<Value> {
        let presented = self.read("orchestrator topic", |db| Ok(present_global_orchestrator_topic(db, topic.clone())))?;
        (presented != *topic).then_some(presented)
    }

    fn with_media_sizes(&self, message: Value) -> Value {
        match self.neighbour::<ChatMedia>("server-chat-around::MediaSizer (ChatMedia)") {
            Some(media) => media.with_media_sizes(message),
            None => message,
        }
    }

    fn observe_card_frame(&self, card: &Value) {
        if let Some(wake) = self.neighbour::<CardWake>("server-tasks::CardOutcomeWake (chat_around/card_wake)") {
            wake.observe(card);
        }
    }

    fn note_external_wait_frame(&self, message: &Value) {
        if let Some(app) = self.app.upgrade() {
            crate::wire::attention::external_wait_frame(&app, message);
            crate::wire::attention::moved_frame(&app, message);
        }
    }

    fn note_close_state_frame(&self, message: &Value) {
        if let Some(closing) = self.app.upgrade().and_then(|app| app.services.find::<Closing>()) {
            closing.note_frame(message);
        }
    }

    fn observe_stream_action(&self, observation: &Value) -> Option<Value> {
        lock(&self.feed).observe(observation, &Actions)
    }

    fn observer_of_device(&self, device_id: Option<&str>) -> Value {
        let who = access::observer_from_device(self, device_id);
        json!({ "machine": who.machine, "personId": who.person_id, "orgIds": who.org_ids, "installationOwner": who.installation_owner })
    }

    fn project_envelope(&self, observer: &Value, frame_type: &str, project: &Value) -> Value {
        access::project_envelope_for(&observer_of(observer), frame_type, project)
    }

    fn sees_project(&self, observer: &Value, project: &Value) -> bool {
        access::sees_project(&observer_of(observer), &access::visibility_of(project))
    }

    fn set_focus(&self, socket_id: &str, frame: &Map<String, Value>, guest: bool) {
        let Some(store) = self.attention("server-attention::AttentionStore::set_socket_focus") else { return };
        // A window that says `subject` says it itself, `null` included.
        let subject = match frame.get("subject") {
            Some(said) => said.as_str().filter(|s| is_attention_subject(s)).map(str::to_string),
            None => frame.get("topicId").and_then(Value::as_str).filter(|t| !t.is_empty()).map(topic_subject),
        };
        let flag = |name: &str| frame.get(name).and_then(Value::as_bool);
        let focus = Focus { subject, awake: flag("awake").unwrap_or(true), chosen: flag("chosen") == Some(true) };
        lock(&store).set_socket_focus(socket_id, Some(focus), guest);
    }

    fn forget_socket(&self, socket_id: &str) {
        if let Some(store) = self.attention("server-attention::AttentionStore::forget_socket") {
            lock(&store).forget_socket(socket_id);
        }
    }
}

/// The observer back from the JSON the hub carries it as; a shape it is not sees nothing.
fn observer_of(value: &Value) -> access::Observer {
    access::Observer {
        machine: value["machine"].as_bool() == Some(true),
        person_id: value["personId"].as_str().map(str::to_string),
        org_ids: value["orgIds"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
        installation_owner: value["installationOwner"].as_bool() == Some(true),
    }
}

impl security::Grants for AppWorld {
    fn principals_rev(&self) -> i64 {
        World::principals_rev(self) as i64
    }

    fn resolve_principals(&self, device_id: &str) -> security::Principals {
        let found = self.read("principals", |db| Ok(principals::resolve_principals(db, device_id)));
        match found {
            Some(Ok(p)) => security::Principals {
                list: p.list.iter().map(|one| security::Principal { kind: one.kind.as_str().to_string(), id: one.id.clone() }).collect(),
                person_id: p.person_id,
                confined: p.confined,
                rev: p.rev as i64,
            },
            _ => security::Principals { confined: true, ..Default::default() },
        }
    }

    fn is_guest_safe_frame(&self, _: &str) -> bool {
        // Only the project rules are asked through this trait; frames are judged by the hub.
        false
    }

    fn has_grant(&self, list: &[security::Principal], resource: &str, id: &str) -> bool {
        let list: Vec<Grantee> = list.iter().map(|p| Grantee { kind: p.kind.clone(), id: p.id.clone() }).collect();
        World::has_grant(self, &list, resource, id)
    }
}

/// What the people area does to a paired device's sockets: a revoked one loses
/// them all at once, as with `closeDeviceSockets` of Bun.
struct HubDevices {
    hub: Arc<LocalHub>,
    /// Weak: the app owns the registry that owns this.
    app: Weak<App>,
}

impl DeviceSockets for HubDevices {
    fn connected(&self, device_id: &str) -> bool {
        self.hub.connected(device_id)
    }

    fn send(&self, device_id: &str, frame: &Value) {
        self.hub.send_to_device(device_id, frame);
    }

    fn close(&self, device_id: &str) {
        self.hub.close_device_sockets(device_id);
        // Asked at each close: these areas are installed after this one, or not at all.
        let Some(app) = self.app.upgrade() else { return };
        if let Some(terminals) = app.services.find::<Terminals>() {
            TerminalPort::close_device_sockets(&*terminals, device_id);
        }
        if let Some(panes) = app.services.find::<PaneHub>() {
            let (code, reason) = DEVICE_REVOKED;
            panes.close_device(device_id, code, reason);
        }
        if let Some(calls) = app.services.find::<VoiceCalls>() {
            calls.close_device(device_id);
        }
    }
}

pub fn install(app: &Arc<App>) {
    let world = AppWorld { app: Arc::downgrade(app), feed: Mutex::default(), said: Mutex::default() };
    let hub = Arc::new(LocalHub::new(Arc::new(world)));
    app.services.put(Arc::new(DeviceSocketsPort(Arc::new(HubDevices { hub: hub.clone(), app: Arc::downgrade(app) }))));
    app.services.put(hub);
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    // `/ws` needs the upgrade and the gate's verdict: `server-rs/src/solo_hub.rs` routes it.
    Router::new()
}

pub fn start(_app: &Arc<App>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_browser::socket::{Out, Upgrade};

    #[test]
    fn a_card_is_reached_through_its_project_and_a_deny_on_it_wins() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE grants (subject_type TEXT, subject_id TEXT, resource_type TEXT, resource_id TEXT, level TEXT, granted_at INTEGER);
             CREATE TABLE tasks (id TEXT, project_id TEXT);
             CREATE TABLE projects (id TEXT, path TEXT);
             INSERT INTO tasks VALUES ('c1', 'store'), ('c2', 'store');
             INSERT INTO projects VALUES ('store', '/w/app');
             INSERT INTO grants VALUES ('person', 'p', 'project', 'store', 'read', 1), ('device', 'd', 'task', 'c2', 'deny', 2);",
        )
        .unwrap();
        let who = [Grantee { kind: "device".into(), id: "d".into() }, Grantee { kind: "person".into(), id: "p".into() }];
        assert!(granted(&db, &who, "task", "c1").unwrap());
        assert!(!granted(&db, &who, "task", "c2").unwrap());
        assert!(!granted(&db, &who, "topic", "c1").unwrap());
        assert!(!granted(&db, &[], "task", "c1").unwrap());
    }

    /// A page socket looks at its device every two seconds: revoked in the people
    /// area it must not wait for that, so nothing here lets a timer run.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_close_reaches_the_page_sockets_of_the_device_at_once() {
        let app = crate::wire::nodes::test_app("revoke-panes");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('me', 'Me', 0, 0);
                     INSERT INTO installation_owners (person_id, added_at) VALUES ('me', 0);
                     INSERT INTO devices (id, name, token_hash, created_at, person_id) VALUES ('phone', 'Phone', 'h', 0, 'me');",
                )
            })
            .await
            .unwrap();
        let panes = app.services.get::<PaneHub>();
        let (tx, mut out) = tokio::sync::mpsc::unbounded_channel();
        let socket = panes.open(Upgrade { context: "c".into(), device_id: Some("phone".into()), ..Default::default() }, tx).expect("a socket");
        assert!(socket.is_open());
        app.services.get::<DeviceSocketsPort>().0.close("phone");
        assert!(!socket.is_open());
        let closed = std::iter::from_fn(|| out.try_recv().ok()).any(|o| matches!(o, Out::Close(4003, _)));
        assert!(closed);
    }

    /// @covers WIRE-06
    #[test]
    fn the_init_leaves_out_the_per_task_keys() {
        let all = json!({ "data": { "theme": 1, "topic-browser:x": 2 }, "meta": { "theme": 3, "topic-browser:x": 4 } });
        assert_eq!(ui_state_frame(&all).to_string(), r#"{"type":"ui-state:init","data":{"theme":1},"meta":{"theme":3}}"#);
    }

    /// A window that opened during a memory shortage must hear of it at once.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_window_that_opens_is_told_the_memory_pressure() {
        let app = crate::wire::nodes::test_app("banners-memory");
        let world = AppWorld { app: Arc::downgrade(&app), feed: Mutex::default(), said: Mutex::default() };
        let frames = world.banners();
        assert!(frames.iter().any(|f| f["type"] == "memory:pressure" && f["pressure"].is_boolean()), "{frames:?}");
    }
}
