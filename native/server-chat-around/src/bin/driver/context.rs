//! `utils.rs` for the parity test: the collaborators are fakes that behave as
//! the real ones do on the fixture of `parity.context.test.ts`.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_chat_around::ports::{FanoutPorts, ProjectDirPorts, TopicPorts, TranscriptPorts};
use topics_server_chat_around::utils::{self, fanout, paths, store, topics};
use topics_server_core::rusqlite::{self, Connection};

struct Chat<'a>(&'a Connection);

impl TopicPorts for Chat<'_> {
    fn global_orchestrator_topic_ids(&self, _: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        let mut statement = db.prepare("SELECT session_key FROM chat_tool_limits")?;
        let found = statement.query_map([], |r| r.get(0))?.collect();
        found
    }
    fn chat_tools(&self, _: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        let found = self.0.query_row("SELECT tools FROM chat_tool_limits WHERE session_key = ?", [session_key], |r| r.get::<_, String>(0));
        match found {
            Ok(text) => Ok(Some(serde_json::from_str(&text).unwrap_or_default())),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

struct Files;

impl TranscriptPorts for Files {
    fn read_transcript_jsonl(&self, path: &Path) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }
}

struct Dirs(Vec<PathBuf>);

impl ProjectDirPorts for Dirs {
    fn known_project_dirs(&self) -> (Vec<PathBuf>, Vec<String>) {
        (self.0.clone(), Vec::new())
    }
    fn ready_worktree_path(&self, id: &str) -> Option<String> {
        (id == "ready").then(|| "/work/ready".to_owned())
    }
}

/// A socket is a guest with a device unless `confined` is false; a guest may
/// read the topics listed in `grants`, and receive the frames about them.
struct Sockets;

impl Sockets {
    fn granted(client: &fanout::Client, topic: &str) -> bool {
        client.data["grants"].as_array().is_some_and(|g| g.iter().any(|t| t == topic))
    }
}

impl FanoutPorts for Sockets {
    fn is_guest(&self, c: &fanout::Client) -> bool {
        c.device_id.as_deref().is_some_and(|d| !d.is_empty()) && c.data["principal"]["confined"] != Value::Bool(false)
    }
    fn may_receive_frame(&self, c: &fanout::Client, m: &Value) -> bool {
        m["type"].as_str().is_some_and(|t| !t.starts_with("auth:")) && m["topicId"].as_str().is_some_and(|t| Self::granted(c, t))
    }
    fn may_read_topic(&self, c: &fanout::Client, topic: &str) -> bool {
        Self::granted(c, topic)
    }
    fn receives_topic_delta(&self, c: &fanout::Client, topic: &str) -> bool {
        match c.data["openTopicIds"].as_array() {
            None => true,
            Some(open) => open.iter().any(|t| t == topic) || c.focused_topic_id.as_deref() == Some(topic),
        }
    }
    fn is_topic_frame(&self, kind: &str) -> bool {
        matches!(kind, "stream:content_chunk" | "message:media")
    }
    fn topic_id_of_session(&self, _: &str) -> Option<String> {
        None
    }
    fn present_topic(&self, _: &Value) -> Option<Value> {
        None
    }
    fn with_media_sizes(&self, message: Value) -> Value {
        message
    }
    fn observe_card_frame(&self, _: &Value) {}
    fn note_external_wait_frame(&self, _: &Value) {}
    fn observe_stream_action(&self, _: Value) {}
    fn observer_of_device(&self, device: Option<&str>) -> Value {
        json!(device)
    }
    fn project_envelope(&self, observer: &Value, kind: &str, project: &Value) -> Value {
        if self.sees_project(observer, project) {
            json!({ "type": kind, "project": project, "payload_version": 1 })
        } else {
            json!({ "type": "project:deleted", "project": { "id": project["id"] }, "payload_version": 1 })
        }
    }
    fn sees_project(&self, observer: &Value, _: &Value) -> bool {
        observer.as_str().is_none_or(str::is_empty)
    }
}

fn text(args: &[Value], i: usize) -> &str {
    args.get(i).and_then(Value::as_str).unwrap_or_default()
}

fn list(value: &Value) -> Vec<PathBuf> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(PathBuf::from).collect()
}

fn roots(value: &Value) -> utils::Roots {
    let path = |key: &str| PathBuf::from(value[key].as_str().unwrap_or_default());
    utils::Roots { uploads: path("uploads"), context: path("context"), app_data: list(&value["appData"]), sessions: path("sessions"), home: path("home") }
}

fn clients(value: &Value) -> Vec<fanout::Client> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| fanout::Client {
            open: c["open"].as_bool().unwrap_or(true),
            device_id: c["deviceId"].as_str().map(str::to_owned),
            focused_topic_id: c["focusedTopicId"].as_str().map(str::to_owned),
            data: c.clone(),
        })
        .collect()
}

fn sent(deliveries: Vec<fanout::Delivery>) -> Value {
    Value::Array(deliveries.into_iter().map(|d| json!([d.client, d.payload])).collect())
}

/// Every row of a table, for comparing what was written.
fn dump(db: &Connection, sql: &str) -> rusqlite::Result<Value> {
    let mut statement = db.prepare(sql)?;
    let columns = statement.column_count();
    let rows: rusqlite::Result<Vec<Value>> = statement
        .query_map([], |row| {
            (0..columns)
                .map(|i| {
                    use topics_server_core::rusqlite::types::ValueRef;
                    Ok(match row.get_ref(i)? {
                        ValueRef::Integer(n) => json!(n),
                        ValueRef::Real(n) => json!(n),
                        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                        _ => Value::Null,
                    })
                })
                .collect::<rusqlite::Result<Vec<Value>>>()
                .map(Value::Array)
        })?
        .collect();
    Ok(Value::Array(rows?))
}

fn with_db(args: &[Value], run: impl FnOnce(&Connection, &Chat<'_>) -> rusqlite::Result<Value>) -> Result<Value, String> {
    let db = Connection::open(text(args, 0)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    run(&db, &Chat(&db)).map_err(|e| e.to_string())
}

pub fn call(name: &str, args: &[Value]) -> Result<Value, String> {
    let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
    let path_of = |p: Option<PathBuf>| p.map_or(Value::Null, |p| json!(p.to_string_lossy()));
    Ok(match name {
        "timingSafeEqual" => json!(utils::timing_safe_equal(text(args, 0), text(args, 1))),
        "slugify" => json!(utils::slugify(text(args, 0))),
        "matchRoute" => utils::match_route(text(args, 0), text(args, 1)).map_err(|e| e.0)?.map_or(Value::Null, Value::Object),
        "uploadMimes" => json!(utils::ALLOWED_UPLOAD_MIMES),
        "errorBody" => json!(utils::error_body(text(args, 0), args.get(1).cloned())),
        "readJson" => utils::read_json(text(args, 0).as_bytes()),
        "mime" => json!(paths::mime_type(text(args, 0))),
        "projectPath" => path_of(paths::KnownDirs::default().resolve_project_path(&Dirs(list(&arg(1))), text(args, 0), Path::new(text(args, 2)), 1_000_000)),
        "topicCwd" => path_of(paths::KnownDirs::default().resolve_topic_cwd(&Dirs(list(&arg(1))), Some(&arg(0)), Path::new(text(args, 2)), 1_000_000)),
        "isPathAllowed" => json!(paths::is_path_allowed(text(args, 0), &roots(&arg(1)))),
        "newMedia" => json!(paths::find_new_media_files(arg(0).as_f64().unwrap_or(0.0), &roots(&arg(1)))),
        "loadTopics" => return with_db(args, |db, chat| topics::load_topics(db, chat, topics::Filter { archived: arg(1)["archived"].as_bool(), list_shape: arg(1)["listShape"] == true })),
        "topicById" => return with_db(args, |db, chat| Ok(topics::topic_by_id(db, chat, text(args, 1))?.unwrap_or(Value::Null))),
        "topicBySession" => return with_db(args, |db, chat| Ok(topics::topic_by_session_key(db, chat, text(args, 1))?.unwrap_or(Value::Null))),
        "countTopics" => return with_db(args, |db, _| Ok(json!(topics::count_topics(db)?))),
        "idsInProject" => return with_db(args, |db, _| Ok(json!(topics::topic_ids_in_project(db, text(args, 1))?))),
        "saveTopic" => return with_db(args, |db, _| topics::save_single_topic(db, &arg(1)).map(|()| Value::Null)),
        "browserState" => return with_db(args, |db, _| {
            topics::set_topic_browser_state(db, text(args, 1), args.get(2));
            Ok(Value::Null)
        }),
        "touch" => return with_db(args, |db, chat| Ok(topics::touch_topic_activity(db, chat, text(args, 1), text(args, 2))?.unwrap_or(Value::Null))),
        "heal" => return with_db(args, |db, _| Ok(json!(topics::heal_orphan_parents(db)?))),
        "loadUnread" => return with_db(args, |db, _| Ok(Value::Object(store::load_unread(db)?))),
        "saveUnread" => return with_db(args, |db, _| store::save_unread(db, &arg(1).as_object().cloned().unwrap_or_default()).map(|()| Value::Null)),
        "saveUnreadEntries" => return with_db(args, |db, _| store::save_unread_entries(db, &arg(1).as_object().cloned().unwrap_or_default()).map(|()| Value::Null)),
        "bumpUnread" => return with_db(args, |db, _| Ok(json!(store::bump_unread(db, text(args, 1), arg(2).as_i64().unwrap_or(0))?))),
        "lastMedia" => return with_db(args, |db, _| {
            let media: Vec<String> = arg(2).as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
            store::update_last_message_with_media(db, text(args, 1), &media, arg(3).as_str()).map(|()| Value::Null)
        }),
        "search" => return with_db(args, |db, chat| Ok(Value::Array(store::search_transcripts(db, chat, &Files, &roots(&arg(1)), text(args, 2), arg(3).as_f64().unwrap_or(50.0))?))),
        "dump" => return with_db(args, |db, _| dump(db, text(args, 1))),
        "broadcast" => sent(fanout::broadcast(&Sockets, &clients(&arg(0)), arg(1), arg(2).as_u64().map(|n| n as usize))),
        "broadcastToAll" => sent(fanout::broadcast_to_all(&Sockets, &clients(&arg(0)), arg(1))),
        "broadcastToTopic" => sent(fanout::broadcast_to_topic(&Sockets, &clients(&arg(0)), text(args, 1), &arg(2), arg(3).as_u64().map(|n| n as usize))),
        "broadcastToTopicSubscribers" => sent(fanout::broadcast_to_topic_subscribers(&Sockets, &clients(&arg(0)), text(args, 1), &arg(2), arg(3).as_u64().map(|n| n as usize))),
        "broadcastProject" => sent(fanout::broadcast_project(&Sockets, &clients(&arg(0)), text(args, 1), &arg(2))),
        "broadcastToProjectViewers" => sent(fanout::broadcast_to_project_viewers(&Sockets, &clients(&arg(0)), &arg(1), &arg(2))),
        "sendToDevice" => sent(fanout::send_to_device(&clients(&arg(0)), text(args, 1), &arg(2))),
        "deviceSockets" => json!(fanout::device_sockets(&clients(&arg(0)), text(args, 1))),
        other => return Err(format!("unknown function {other}")),
    })
}
