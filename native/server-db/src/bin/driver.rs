//! Drives the library from a test: one JSON request per line on stdin, one JSON
//! answer per line on stdout; the library's own messages go to stderr. It is not
//! a server and it listens on nothing.

use std::cell::Cell;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value as Json};
use topics_server_db::activity_log as activity;
use topics_server_db::compaction_markers as markers;
use topics_server_db::notification_log as notifications;
use topics_server_db::rusqlite::types::Value;
use topics_server_db::rusqlite::Connection;
use topics_server_db::session_context as context;
use topics_server_db::*;

/// A fixed clock and counted ids when a test asks for them.
#[derive(Default)]
struct TestEnv {
    now: Cell<Option<i64>>,
    ids: Cell<u64>,
}

impl Env for TestEnv {
    fn now_ms(&self) -> i64 {
        self.now.get().unwrap_or_else(|| SystemEnv.now_ms())
    }
    fn new_id(&self) -> Result<String> {
        self.ids.set(self.ids.get() + 1);
        Ok(format!("id-{}", self.ids.get()))
    }
    fn log(&self, message: &str) {
        eprintln!("{message}");
    }
}

fn text(v: &Json, key: &str) -> Option<String> {
    v[key].as_str().map(str::to_owned)
}

fn req(v: &Json, key: &str) -> String {
    text(v, key).unwrap_or_default()
}

fn number(v: &Json, key: &str) -> Option<f64> {
    v[key].as_f64()
}

fn value(v: &Value) -> Json {
    match v {
        Value::Null => Json::Null,
        Value::Integer(i) => json!(i),
        // As `JSON.stringify` writes a whole double.
        Value::Real(r) if r.fract() == 0.0 && r.abs() < 9e15 => json!(*r as i64),
        Value::Real(r) => json!(r),
        Value::Text(s) => json!(s),
        Value::Blob(b) => json!(b),
    }
}

fn whole(n: f64) -> Json {
    value(&Value::Real(n))
}

fn marker(m: &markers::Marker) -> Json {
    let mut out = json!({
        "id": m.id, "topicId": m.topic_id, "sessionKey": m.session_key,
        "afterMessageId": m.after_message_id, "trigger": m.trigger, "createdAt": m.created_at,
    });
    if let Some(n) = m.pre_tokens {
        out["preTokens"] = whole(n);
    }
    if let Some(n) = m.post_tokens {
        out["postTokens"] = whole(n);
    }
    out
}

fn session(s: &context::SessionContext) -> Json {
    json!({
        "sessionKey": s.session_key, "usedTokens": whole(s.used_tokens),
        "windowTokens": whole(s.window_tokens), "estimated": s.estimated,
        "model": s.model, "measuredAt": s.measured_at,
    })
}

fn notification(n: &notifications::Notification) -> Json {
    json!({
        "id": value(&n.id), "createdAt": value(&n.created_at), "kind": n.kind,
        "title": value(&n.title), "body": value(&n.body), "targetKind": n.target_kind,
        "targetId": value(&n.target_id), "targetUrl": value(&n.target_url), "source": n.source,
        "groupKey": value(&n.group_key), "seenAt": value(&n.seen_at),
    })
}

fn new_marker(a: &Json) -> markers::NewMarker {
    markers::NewMarker {
        session_key: req(a, "sessionKey"),
        topic_id: text(a, "topicId"),
        after_message_id: text(a, "afterMessageId"),
        trigger: req(&a["marker"], "trigger"),
        pre_tokens: number(&a["marker"], "preTokens"),
        post_tokens: number(&a["marker"], "postTokens"),
    }
}

fn stream(a: &Json) -> activity::StreamContext {
    activity::StreamContext {
        session_key: req(a, "sessionKey"),
        topic_id: text(a, "topicId"),
        duration_ms: number(a, "durationMs"),
        tool_call_count: number(a, "toolCallCount"),
        sub_agent_parent_count: number(a, "subAgentParentCount"),
        prompt_tokens: number(a, "promptTokens"),
        completion_tokens: number(a, "completionTokens"),
        cost_cents: number(a, "costCents"),
        error_message: text(a, "errorMessage"),
        extra: a["extra"].as_object().cloned().unwrap_or_default(),
    }
}

fn level(v: &Json) -> Option<activity::Level> {
    use activity::Level::*;
    [Debug, Info, Warn, Error]
        .into_iter()
        .find(|l| Some(l.as_str()) == v.as_str())
}

/// The function of the same name in TypeScript, on an open handle.
fn call(db: &Connection, env: &TestEnv, name: &str, a: &Json) -> Result<Json> {
    let session_key = req(a, "sessionKey");
    let topic = text(a, "topicId");
    let now = env.now_ms();
    Ok(match name {
        "logActivity" => {
            let entry = activity::Entry {
                category: req(a, "category"),
                level: level(&a["level"]),
                title: req(a, "title"),
                detail: text(a, "detail"),
                entity_type: text(a, "entityType"),
                entity_id: text(a, "entityId"),
                actor: text(a, "actor"),
                session_key: text(a, "sessionKey"),
                metadata: a["metadata"].as_object().cloned(),
            };
            activity::log_activity(db, env, &entry);
            Json::Null
        }
        "logStreamSoftTimeout" => {
            activity::log_stream_soft_timeout(db, env, &stream(a));
            Json::Null
        }
        "logStreamHardTimeout" => {
            activity::log_stream_hard_timeout(db, env, &stream(a));
            Json::Null
        }
        "logStreamError" => {
            activity::log_stream_error(db, env, &stream(a));
            Json::Null
        }
        "logStreamComplete" => {
            activity::log_stream_complete(db, env, &stream(a));
            Json::Null
        }
        "logStreamAborted" => {
            activity::log_stream_aborted(db, env, &stream(a), a["title"].as_str());
            Json::Null
        }
        "logStreamRecovered" => {
            activity::log_stream_recovered(db, env, &stream(a));
            Json::Null
        }
        "logStopPressed" => {
            activity::log_stop_pressed(db, env, &session_key, topic.as_deref());
            Json::Null
        }
        "logMachineStop" => {
            let (cause, message) = (req(a, "cause"), req(a, "messageId"));
            activity::log_machine_stop(db, env, &session_key, topic.as_deref(), &cause, &message);
            Json::Null
        }
        "listActivity" => {
            let options = activity::ListOptions {
                level: level(&a["level"]),
                category: text(a, "category"),
                session_key: text(a, "sessionKey"),
                since: text(a, "since"),
                limit: number(a, "limit"),
            };
            let rows = activity::list_activity(db, env, &options);
            rows.iter()
                .map(|r| {
                    Json::Object(
                        r.columns
                            .iter()
                            .map(|(k, v)| (k.clone(), value(v)))
                            .collect::<Map<_, _>>(),
                    )
                })
                .collect()
        }
        "recordNotification" => {
            let input = notifications::RecordInput {
                kind: req(a, "kind"),
                title: req(a, "title"),
                body: text(a, "body"),
                target_kind: text(a, "targetKind"),
                target_id: text(a, "targetId"),
                dedupe_key: req(a, "dedupeKey"),
                group_key: text(a, "groupKey"),
                source: text(a, "source"),
                seen: a["seen"] == json!(true),
            };
            notifications::record_notification(db, env, &input, now)
                .map_or(Json::Null, |n| notification(&n))
        }
        "listNotifications" => {
            notifications::list_notifications(db, env, number(a, "limit"), a["before"].as_str())
                .iter()
                .map(notification)
                .collect()
        }
        "markTargetNotificationsSeen" => json!(notifications::mark_target_notifications_seen(
            db,
            env,
            &req(a, "targetKind"),
            &req(a, "targetId"),
            now
        )),
        "markGroupNotificationsSeen" => json!(notifications::mark_group_notifications_seen(
            db,
            env,
            &req(a, "groupKey"),
            a["before"].as_str(),
            now
        )),
        "updateNotificationByDedupeKey" => {
            json!(notifications::update_notification_by_dedupe_key(
                db,
                env,
                &req(a, "dedupeKey"),
                &req(a, "title"),
                a["body"].as_str()
            ))
        }
        "unseenSnapshot" => {
            let keys: Vec<Json> = notifications::unseen_snapshot(db, env)
                .iter()
                .map(value)
                .collect();
            json!({ "unseen": keys.len(), "unseenKeys": keys })
        }
        "insertCompactionMarker" => {
            marker(&markers::insert_compaction_marker(db, env, &new_marker(a))?)
        }
        "insertCompactionMarkerIfNew" => marker(&markers::insert_compaction_marker_if_new(
            db,
            env,
            &new_marker(a),
        )?),
        "getCompactionMarkersBySession" => {
            markers::get_compaction_markers_by_session(db, &session_key)?
                .iter()
                .map(marker)
                .collect()
        }
        "backfillPostTokens" => markers::backfill_post_tokens(
            db,
            env,
            &session_key,
            number(a, "postTokens").unwrap_or(f64::NAN),
        )?
        .map_or(Json::Null, |m| marker(&m)),
        "truncateSessionAfter" => {
            let t =
                message_tree::truncate_session_after(db, &session_key, a["lastKeptId"].as_str())?;
            json!({
                "deletedMessages": t.deleted_messages, "deletedBranches": t.deleted_branches,
                "deletedMarkers": t.deleted_markers, "remainingMessages": t.remaining_messages,
            })
        }
        "recordSessionContext" => {
            let measure = context::Measure {
                session_key,
                used_tokens: number(a, "usedTokens").unwrap_or(f64::NAN),
                window_tokens: number(a, "windowTokens").unwrap_or(f64::NAN),
                estimated: a["estimated"] == json!(true),
                model: text(a, "model"),
            };
            context::record_session_context(db, env, &measure).map_or(Json::Null, |s| session(&s))
        }
        "getSessionContext" => {
            context::get_session_context(db, &session_key)?.map_or(Json::Null, |s| session(&s))
        }
        other => return Err(Error::Other(format!("unknown function {other}"))),
    })
}

fn source(v: &Json) -> MigrationSource {
    v["dir"].as_str().map_or(MigrationSource::Embedded, |d| {
        MigrationSource::Dir(d.into())
    })
}

#[derive(Default)]
struct State {
    env: TestEnv,
    handle: Option<Database>,
}

fn pragmas(db: &Connection) -> Result<Json> {
    let mut out = Map::new();
    for name in [
        "journal_mode",
        "auto_vacuum",
        "foreign_keys",
        "synchronous",
        "cache_size",
        "busy_timeout",
        "recursive_triggers",
        "query_only",
    ] {
        let v: Value = db.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))?;
        out.insert(name.into(), value(&v));
    }
    Ok(out.into())
}

fn handle(state: &mut State, line: &Json) -> Result<Json> {
    let env = &state.env;
    env.now.set(line["now"].as_i64());
    let no_handle = || Error::Other("no database open".into());
    Ok(match req(line, "op").as_str() {
        // `runMigrations` on a file, with the settings `runMigrations` tests use.
        "migrate" => {
            let db = Connection::open(req(line, "db"))?;
            if line["fast"] == json!(true) {
                db.execute_batch("PRAGMA synchronous = OFF;")?;
            }
            if let Some(pages) = line["extraPages"].as_i64() {
                let now: i64 = db.query_row("PRAGMA page_count", [], |r| r.get(0))?;
                db.query_row(
                    &format!("PRAGMA max_page_count = {}", now + pages),
                    [],
                    |_| Ok(()),
                )?;
            }
            run_migrations(&db, &source(line), env)?;
            Json::Null
        }
        // The baked migrations as files, for the cases that run them from a folder.
        "exportMigrations" => {
            let dir = PathBuf::from(req(line, "dir"));
            std::fs::create_dir_all(&dir)?;
            for (name, sql) in embedded_migrations() {
                std::fs::write(dir.join(name), sql)?;
            }
            Json::Null
        }
        "open" => {
            let options = OpenOptions {
                data_dir: req(line, "dataDir").into(),
                migrations: source(line),
                retired: line["retired"] == json!(true),
                fenced: line["fenced"] == json!(true),
            };
            let db = Database::open(&options, env)?;
            let out = json!({
                "isNew": db.opened().is_new,
                "path": db.opened().path.to_string_lossy(),
                "pragmas": pragmas(db.connection())?,
            });
            state.handle = Some(db);
            out
        }
        "reset" => {
            env.ids.set(0);
            Json::Null
        }
        "call" => {
            let db = state.handle.as_ref().ok_or_else(no_handle)?;
            call(db.connection(), env, &req(line, "fn"), &line["args"])?
        }
        "sql" => {
            let db = state.handle.as_ref().ok_or_else(no_handle)?;
            db.connection().execute_batch(&req(line, "sql"))?;
            Json::Null
        }
        "setReadOnly" => {
            let db = state.handle.as_mut().ok_or_else(no_handle)?;
            db.set_read_only(line["on"] == json!(true))?;
            pragmas(db.connection())?
        }
        "applyFencedReadOnly" => {
            let db = state.handle.as_mut().ok_or_else(no_handle)?;
            db.apply_fenced_read_only()?;
            pragmas(db.connection())?
        }
        // A write, and what the fence makes of its failure.
        "fencedWrite" => {
            let db = state.handle.as_ref().ok_or_else(no_handle)?;
            let sql = req(line, "sql");
            let write = |c: &Connection| -> Result<()> { Ok(c.execute_batch(&sql)?) };
            let fenced = write(db.connection())
                .err()
                .is_some_and(|e| db.is_fenced_write_error(&e));
            let raised = db.best_effort_write(write).err().map(|e| e.to_string());
            json!({ "fenced": fenced, "raised": raised })
        }
        "refreshPlannerStats" => {
            state
                .handle
                .as_ref()
                .ok_or_else(no_handle)?
                .refresh_planner_stats()?;
            Json::Null
        }
        "close" => {
            let mut db = state.handle.take().ok_or_else(no_handle)?;
            for sql in line["owed"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Json::as_str)
            {
                let sql = sql.to_owned();
                db.on_before_close(move |c| Ok(c.execute_batch(&sql)?));
            }
            if let Some(sql) = text(line, "unregistered") {
                let id = db.on_before_close(move |c| Ok(c.execute_batch(&sql)?));
                db.unregister(id);
            }
            db.close(env)?;
            Json::Null
        }
        "splitSql" => json!(split_sql(&req(line, "script"))),
        "decodeCol" => {
            let raw = match &line["value"] {
                Json::String(s) => Value::Text(s.clone()),
                Json::Array(bytes) => Value::Blob(
                    bytes
                        .iter()
                        .filter_map(|b| u8::try_from(b.as_u64()?).ok())
                        .collect(),
                ),
                Json::Number(n) => n
                    .as_i64()
                    .map_or(Value::Real(n.as_f64().unwrap_or(0.0)), Value::Integer),
                _ => Value::Null,
            };
            json!(decode_col(&raw)?)
        }
        "databaseFilePath" => {
            let retired = line["retired"] == json!(true);
            json!(database_file_path(Path::new(&req(line, "dataDir")), retired).to_string_lossy())
        }
        "resolveDataDir" => {
            let dir: PathBuf =
                resolve_data_dir(Path::new(&req(line, "stateDir")), line["env"].as_str());
            json!(dir.to_string_lossy())
        }
        other => return Err(Error::Other(format!("unknown op {other}"))),
    })
}

fn main() {
    let mut state = State::default();
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let answer = match serde_json::from_str::<Json>(&line) {
            Ok(line) => match handle(&mut state, &line) {
                Ok(v) => json!({ "ok": v }),
                Err(e) => json!({ "error": e.to_string() }),
            },
            Err(e) => json!({ "error": e.to_string() }),
        };
        let mut out = stdout.lock();
        if writeln!(out, "{answer}")
            .and_then(|()| out.flush())
            .is_err()
        {
            break;
        }
    }
}
