//! Drives the sub-agent code from `parity-subagent.test.ts`: one JSON command
//! per line on stdin, one JSON answer per line on stdout. It listens on nothing.
//!
//! First line: `{"db":..,"transcripts":..,"timings":{..},"newest":{family: id}}`.

#[path = "../../tests/subagent_support/mod.rs"]
mod support;

use std::io::{BufRead, Write};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use support::{lock, Rig, Route};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_native_agent::api::{StopCause, TurnEnd, TurnEndInfo};
use topics_server_native_agent::ports::{RuntimeHost, SubagentStore};
use topics_server_native_agent::subagent::types::*;
use topics_server_native_agent::subagent::*;

static NEWEST: OnceLock<Value> = OnceLock::new();

fn newest(family: &str) -> String {
    NEWEST.get().and_then(|m| m[family].as_str()).unwrap_or_default().to_string()
}

fn s(v: &Value) -> Option<&str> {
    v.as_str()
}

fn owned(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(owned).collect()
}

fn parse<T: serde::de::DeserializeOwned + Default>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

fn query(rig: &Rig, sql: &str) -> Value {
    let db = lock(&rig.fake.store.db);
    let Ok(mut statement) = db.prepare(sql) else { return Value::Null };
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let rows = statement.query_map([], |row| {
        let mut out = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            out.insert(
                name.clone(),
                match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!(n),
                    ValueRef::Real(n) => json!(n),
                    ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                    ValueRef::Blob(_) => Value::Null,
                },
            );
        }
        Ok(Value::Object(out))
    });
    rows.and_then(Iterator::collect::<Result<Vec<_>, _>>).map(Value::Array).unwrap_or(Value::Null)
}

fn world(rig: &Rig, patch: &Value) {
    let mut w = lock(&rig.fake.world);
    for (key, v) in patch.as_object().into_iter().flatten() {
        match key.as_str() {
            "route" => {
                w.route = Route { mode: owned(&v["mode"]).unwrap_or_default(), status: v["status"].as_u64().unwrap_or(0) as u16, error: owned(&v["error"]), cents: v["cents"].as_f64().unwrap_or(0.0) }
            }
            "engineDown" => w.engine_down = v == true,
            "busy" => w.busy = strings(v).into_iter().collect(),
            "background" => w.background = strings(v).into_iter().collect(),
            "resumable" => w.resumable = v == true,
            "handler" => w.handler = v == true,
            "parkOk" => w.park_ok = v == true,
            "live" => w.live = parse(v),
            "dormant" => w.dormant = v.as_array().into_iter().flatten().map(|r| (owned(&r["id"]).unwrap_or_default(), owned(&r["created_at"]))).collect(),
            "pointsPerUsd" => w.points_per_usd = v.as_f64(),
            "quota" => w.quota = v.as_array().map(|rows| rows.iter().map(|r| (r["points7d"].as_f64(), r["weighted7d"].as_f64().unwrap_or(0.0))).collect()),
            "topics" => {
                for t in v.as_array().into_iter().flatten() {
                    w.topics.insert(owned(&t["sessionKey"]).unwrap_or_default(), t.as_object().cloned().unwrap_or_default());
                }
            }
            "messages" => {
                for (k, rows) in v.as_object().into_iter().flatten() {
                    w.messages.insert(k.clone(), parse(rows));
                }
            }
            _ => {}
        }
    }
}

fn end_of(v: &Value) -> Option<TurnEndInfo> {
    serde_json::from_value(v.clone()).ok()
}

async fn call(rig: &Rig, op: &str, a: &Value) -> Value {
    let subagents = &rig.subagents;
    let runtime = &rig.runtime;
    let store = &rig.fake.store;
    let known = strings(&a["known"]);
    let is_known = |p: &str| known.iter().any(|k| k == p);
    let row = || store.get(s(&a["id"]).unwrap_or_default()).unwrap_or_default();
    let key = || s(&a["sessionKey"]).unwrap_or_default();
    let id = || s(&a["id"]).unwrap_or_default();
    let parent = || s(&a["parent"]).unwrap_or_default();
    let refused = |e: (u16, String)| json!({ "ok": false, "status": e.0, "error": e.1 });
    match op {
        "sql" => {
            let ran = lock(&store.db).execute_batch(s(&a["sql"]).unwrap_or_default());
            json!(ran.map_err(|e| e.to_string()).err())
        }
        "query" => query(rig, s(&a["sql"]).unwrap_or_default()),
        "world" => {
            world(rig, a);
            Value::Null
        }
        "env" => {
            *lock(&rig.env) = parse(a);
            Value::Null
        }
        "sleep" => {
            tokio::time::sleep(Duration::from_millis(a["ms"].as_u64().unwrap_or(0))).await;
            Value::Null
        }
        "dump" => {
            let w = lock(&rig.fake.world);
            json!({
                "notices": w.notices, "archived": w.archived, "aborts": w.aborts, "logs": w.logs, "chatCalls": w.chat_calls,
                "cliStopped": w.cli_stopped, "orphans": w.orphans_stopped, "topics": w.topics, "deletedRows": w.deleted_rows,
            })
        }
        "caps" => json!(rig.spend.caps().unwrap_or_default()),
        "verdict" => match rig.spend.verdict(key(), serde_json::from_value(a["caps"].clone()).ok()) {
            Ok(v) => json!(v),
            Err(e) => json!({ "error": e }),
        },
        "raise" => json!(rig.spend.raise(s(&a["owner"]).unwrap_or_default()).await.ok()),
        "record" => {
            let rows: Vec<StoredMessage> = parse(&a["rows"]);
            json!(rig.spend.record_child_turn_usage(key(), s(&a["cwd"]), s(&a["model"]), &rows).ok())
        }
        "outcome" => json!(native_turn_outcome(end_of(&a["end"]).as_ref(), s(&a["text"]).unwrap_or_default(), s(&a["routeError"]), a["stopped"] == true)),
        "engineModel" => json!(engine_model_of(s(&a["model"]), &newest)),
        "preamble" => json!(outside_cwd_preamble(s(&a["cwd"]).unwrap_or_default())),
        "placeable" => json!(placeable_under_known_project(s(&a["dir"]).unwrap_or_default(), &is_known, &read_git_common_dir)),
        "place" => {
            let mut place = json!(native_child_place(s(&a["explicitCwd"]), a["parentTopic"].as_object(), s(&a["parentCwd"]), &is_known));
            // The TypeScript one says `ok` too.
            place["ok"] = json!(true);
            place
        }
        "runtimeFor" => {
            let place = || native_child_place(s(&a["explicitCwd"]), a["parentTopic"].as_object(), s(&a["parentCwd"]), &is_known);
            match subagents.child_runtime_for(a.get("asked"), place) {
                ChildRuntime::Engine(place) => json!({ "ok": true, "runtime": "topics", "place": place }),
                ChildRuntime::Cli => json!({ "ok": true, "runtime": "claude-code", "note": null }),
                ChildRuntime::Refused { status, error } => json!({ "ok": false, "status": status, "error": error }),
            }
        }
        "spawn" => {
            let v = &a["spawn"];
            let spawn = NativeSpawn {
                id: owned(&v["id"]).unwrap_or_default(),
                parent_session_key: owned(&v["parentSessionKey"]).unwrap_or_default(),
                name: owned(&v["name"]).unwrap_or_default(),
                prompt: owned(&v["prompt"]).unwrap_or_default(),
                cwd: owned(&v["cwd"]).unwrap_or_default(),
                parent_topic: v["parentTopic"].as_object().cloned(),
                project_path: owned(&v["projectPath"]),
                worktree_id: owned(&v["worktreeId"]),
                branch: owned(&v["branch"]),
                model: owned(&v["model"]),
                effort: owned(&v["effort"]),
                agent_type: owned(&v["agentType"]),
                instructions: owned(&v["instructions"]),
                tools: v["tools"].as_array().map(|_| strings(&v["tools"])),
                prompt_snippet: owned(&v["promptSnippet"]),
                runtime_reason: owned(&v["runtimeReason"]),
                migrate: v["migrate"] == true,
                sender: None,
            };
            match subagents.spawn_native_child(&spawn) {
                Ok((session_key, topic)) => json!({ "sessionKey": session_key, "topic": topic }),
                Err(e) => json!({ "error": e.message }),
            }
        }
        "send" => match subagents.send_to_native_child(&row(), s(&a["input"]).unwrap_or_default(), None).await {
            Ok(sent) => json!({ "ok": true, "resumed": sent.resumed }),
            Err(e) => refused(e),
        },
        "move" => {
            let moved = subagents
                .move_cli_child_to_engine(&row(), s(&a["input"]).unwrap_or_default(), a["parentTopic"].as_object().cloned(), s(&a["parentCwd"]), &|p| known.iter().any(|k| k == p), &|_, _| None, None)
                .await;
            json!(moved.map(|k| json!({ "sessionKey": k })))
        }
        "stop" => {
            let _ = subagents.stop_native_child(&row(), a["archive"] == true).await;
            Value::Null
        }
        "stopOf" => json!(subagents.stop_native_children_of(parent()).await),
        "adopt" => {
            subagents.adopt_native_children_at_boot(a["waitMs"].as_u64(), a["pollMs"].as_u64()).await;
            Value::Null
        }
        "abandon" => {
            subagents.abandon_cut_turn(key(), s(&a["failure"]));
            Value::Null
        }
        "sweepEnded" => json!(subagents.archive_ended_child_chats(a["now"].as_i64())),
        "engineRemoved" => {
            subagents.engine_removed();
            Value::Null
        }
        "finish" => {
            let end: TurnEnd = serde_json::from_value(a["end"].clone()).unwrap_or(TurnEnd::EndTurn);
            let cause: Option<StopCause> = serde_json::from_value(a["cause"].clone()).ok();
            rig.fake.finish(key(), end, cause, owned(&a["detail"]));
            Value::Null
        }
        "turnStart" => {
            let _ = subagents.on_turn_start(key(), s(&a["turnId"]).unwrap_or_default(), a["byPerson"] == true, s(&a["key"]));
            Value::Null
        }
        "turnEnd" => {
            if let Some(info) = end_of(&a["info"]) {
                subagents.on_turn_end(key(), &info);
            }
            Value::Null
        }
        "live" => json!(subagents.live_native_children(parent())),
        "readNative" => json!(subagents.read_native_child_output(&row(), a["since"].as_f64().unwrap_or(f64::NAN))),
        "hold" => {
            runtime.hold_foreground(id(), parent(), a["ms"].as_u64().unwrap_or(0));
            Value::Null
        }
        "release" => {
            runtime.release_foreground(id());
            Value::Null
        }
        "awaits" => json!(runtime.awaits_foreground_child(parent())),
        "wait" => json!(runtime.wait_foreground_leg(id(), a["legMs"].as_u64().unwrap_or(0), None).await),
        "emit" => {
            runtime.emit_child_result(parent(), parse(&a["result"]), a["exitCode"].as_i64());
            Value::Null
        }
        "settle" => {
            runtime.settle_result(id(), a["turn"].as_i64().unwrap_or(0), s(&a["status"]).unwrap_or_default());
            Value::Null
        }
        "rowWritten" => {
            runtime.mark_row_written(id(), a["turn"].as_i64().unwrap_or(0), s(&a["status"]).unwrap_or_default());
            Value::Null
        }
        "wake" => json!(runtime.wake_state(parent())),
        "limit" => json!(runtime.limit_refusal(parent(), a["depth"].as_u64().unwrap_or(0) as u32, &strings(&a["childIds"]), a["skipMemory"] == true)),
        "childEnd" => {
            runtime.report_child_end(parse(&a["child"]), a["exitCode"].as_i64(), s(&a["ending"]).unwrap_or_default());
            Value::Null
        }
        "boot" => {
            runtime.boot_child_sweep();
            Value::Null
        }
        "forget" => {
            runtime.forget();
            Value::Null
        }
        "stopHook" => {
            runtime.note_stop_hook(s(&a["sessionId"]).unwrap_or_default());
            Value::Null
        }
        "retire" => {
            let now = a["now"].as_i64().unwrap_or_else(topics_server_core::js::now_ms);
            let idle = a["idleMs"].as_i64().unwrap_or(RETIRE_IDLE_MS);
            let live = rig.fake.live_children();
            json!(live.iter().filter(|c| runtime.retire_idle_child(c, now, idle)).map(|c| c.id.clone()).collect::<Vec<_>>())
        }
        "watch" => {
            runtime.start_child_watch();
            Value::Null
        }
        "seeded" => {
            runtime.note_child_seeded(id(), a["working"] == true);
            Value::Null
        }
        "steered" => {
            runtime.note_child_steered(id());
            Value::Null
        }
        "phase" => json!(runtime.child_phase(id())),
        "cliPhase" => json!(runtime.cli_child_phase_now(id(), s(&a["cwd"]).unwrap_or_default(), s(&a["sessionId"]), a["turnsReported"].as_i64().unwrap_or(0))),
        "parentModel" => json!(runtime.parent_transcript_model(s(&a["cwd"]).unwrap_or_default(), s(&a["sessionId"]))),
        "read" => {
            let buffer = owned(&a["buffer"]).unwrap_or_default();
            json!(runtime.read_agent_output(s(&a["cwd"]).unwrap_or_default(), s(&a["sessionId"]), a["since"].as_f64().unwrap_or(f64::NAN), async move { buffer }).await)
        }
        _ => json!({ "error": "unknown op" }),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let tokio = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
    let mut lines = std::io::stdin().lock().lines();
    let Some(first) = lines.next() else { return Ok(()) };
    let first: Value = serde_json::from_str(&first?)?;
    let _ = NEWEST.set(first["newest"].clone());
    let t = &first["timings"];
    let timings = Timings { wait_poll_ms: t["waitPollMs"].as_u64(), wait_deadline_ms: t["waitDeadlineMs"].as_u64(), spend_watch_ms: t["spendWatchMs"].as_u64() };
    let _entered = tokio.enter();
    let rig = support::rig_with(Path::new(first["db"].as_str().unwrap_or_default()), timings, Arc::new(TokioClock::default()), newest);
    let transcripts = std::path::PathBuf::from(first["transcripts"].as_str().unwrap_or_default());
    *lock(&rig.transcripts.dir) = transcripts.clone();
    lock(&rig.fake.world).transcripts = transcripts;
    let mut out = std::io::stdout().lock();
    for line in lines {
        let command: Value = serde_json::from_str(&line?)?;
        let answer = tokio.block_on(call(&rig, command["op"].as_str().unwrap_or_default(), &command["args"]));
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}
