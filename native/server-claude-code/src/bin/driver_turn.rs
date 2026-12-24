//! Drives the `turn` area from `parity-turn.test.ts`: one JSON request per line
//! on stdin, `{"ok":..}` or `{"error":..}` per line on stdout. A port is
//! answered by the test: `{"call":name,"args":[..]}` out, `{"ret":..}` back.

use std::cell::RefCell;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use topics_server_claude_code::api::{Error, Sink, StreamEvent, StreamSink};
use topics_server_claude_code::ports::turn::*;
use topics_server_claude_code::turn::persistent_process::*;
use topics_server_claude_code::turn::woken::*;
use topics_server_claude_code::turn::{background_shell, background_work as bw, partial_input, session, sidechain, wake_source};
use topics_server_core::rusqlite::Connection;

fn send(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn receive() -> Option<Value> {
    let mut line = String::new();
    match std::io::stdin().lock().read_line(&mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => Some(serde_json::from_str(&line).unwrap_or(Value::Null)),
    }
}

/// Every port, answered by the test.
struct Remote;

fn call(name: &str, args: Value) -> Value {
    send(&json!({ "call": name, "args": args }));
    receive().map_or(Value::Null, |mut r| r["ret"].take())
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

impl StreamEvents for Remote {
    fn read_background_tasks(&self, event: &Value) -> Option<Vec<BackgroundTaskEntry>> {
        serde_json::from_value(call("readBackgroundTasks", json!([event]))).ok()
    }
    fn read_parent_tool_use_id(&self, event: &Value) -> Option<String> {
        text(&call("readParentToolUseId", json!([event])))
    }
    fn decode_partial_stream_event(&self, event: &Value) -> Option<PartialToolEvent> {
        serde_json::from_value(call("decodePartialStreamEvent", json!([event]))).ok()
    }
    fn parse_tool_input_buffer(&self, buf: &str) -> Option<Map<String, Value>> {
        call("parseToolInputBuffer", json!([buf])).as_object().cloned()
    }
}

impl InputHost for Remote {
    fn partial_args_emit_ms(&self) -> i64 {
        50
    }
    fn extract_primary_tool_arg(&self, buf: &str) -> Option<(String, String)> {
        let found = call("extractPrimaryToolArg", json!([buf]));
        Some((text(&found["key"])?, text(&found["value"])?))
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        Some(call("detectUserInputRequest", json!([name, input]))).filter(|v| !v.is_null())
    }
    fn is_spawned_child_session(&self, key: &str) -> bool {
        call("isSpawnedChildSession", json!([key])) == true
    }
}

impl Transcripts for Remote {
    fn claude_transcript_path(&self, cwd: &str, id: &str) -> PathBuf {
        text(&call("claudeTranscriptPath", json!([cwd, id]))).unwrap_or_default().into()
    }
    fn find_claude_transcript(&self, cwd: &str, id: &str) -> Option<PathBuf> {
        text(&call("findClaudeTranscript", json!([cwd, id]))).map(PathBuf::from)
    }
}

impl StartHost for Remote {
    fn restore_swept_transcript(&self, workspace: &str, id: &str, who: &str) {
        call("restoreSweptTranscript", json!([workspace, id, who]));
    }
    fn fork_start(&self, key: &str, id: &str, exists: bool) -> Option<ForkFrom> {
        serde_json::from_value(call("forkStart", json!([key, id, exists]))).ok()
    }
    fn has_prior_messages(&self, key: &str) -> Result<bool, String> {
        Ok(call("hasPriorMessagesInDB", json!([key])) == true)
    }
}

impl Dispatch for Remote {
    fn is_dispatched(&self, key: &str) -> bool {
        call("isDispatched", json!([key])) == true
    }
}

impl McpHost for Remote {
    fn topics_home(&self) -> String {
        text(&call("topicsHome", json!([]))).unwrap_or_default()
    }
    fn issue_session_token_file(&self, home: &str, key: &str) -> Result<(), String> {
        call("issueSessionTokenFile", json!([home, key]));
        Ok(())
    }
    fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>) {
        let launch = call("topicsMcpBridgeLaunch", json!([flags]));
        let args = launch["args"].as_array().into_iter().flatten().filter_map(text).collect();
        (text(&launch["command"]).unwrap_or_default(), args)
    }
    fn resolve_inherited_mcp(&self) -> InheritedMcp {
        let fleet = call("resolveInheritedMcp", json!([]));
        InheritedMcp {
            servers: fleet["servers"].as_object().cloned(),
            excluded: serde_json::from_value(fleet["excluded"].clone()).unwrap_or_default(),
        }
    }
    fn gateway_server_spec(&self, base: &str, home: &str) -> Option<Value> {
        Some(call("gatewayServerSpec", json!([base, home]))).filter(|v| !v.is_null())
    }
}

impl HumanHold for Remote {
    fn released_at(&self, key: &str) -> Option<i64> {
        call("humanHoldReleasedAt", json!([key])).as_i64()
    }
}

impl StopReasons for Remote {
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        call("cancelled", json!([cause, detail]))
    }
}

#[derive(Default)]
struct Recorder(Mutex<Vec<Value>>);

impl StreamSink for Recorder {
    fn emit(&self, event: StreamEvent) {
        if let Ok(mut seen) = self.0.lock() {
            seen.push(json!([event.method, event.args]));
        }
    }
}

impl Recorder {
    fn take(&self) -> Vec<Value> {
        self.0.lock().map(|mut s| std::mem::take(&mut *s)).unwrap_or_default()
    }
}

fn dump_work(w: &bw::BackgroundWork) -> Value {
    let tasks: Vec<Value> = w.tasks.iter().map(|(id, t)| json!([id, t.kind, t.description, t.started_at])).collect();
    let facts: Vec<Value> = w
        .facts
        .iter()
        .map(|(id, f)| json!([id, f.tool_use_id, f.subagent, f.listed, f.monitor, f.started_at, f.description]))
        .collect();
    let crons: Vec<Value> = w.crons.iter().map(|(id, c)| json!([id, c.recurring, c.armed_at, c.schedule])).collect();
    let mut monitors: Vec<&String> = w.monitor_calls.iter().collect();
    let mut calls: Vec<&String> = w.cron_calls.iter().collect();
    monitors.sort();
    calls.sort();
    json!({
        "tasks": tasks, "facts": facts, "crons": crons, "lastSignalAt": w.last_signal_at,
        "wakeQueuedAt": w.wake_queued_at, "wakeDueBy": w.wake_due_by, "monitorCalls": monitors, "cronCalls": calls,
        "commands": w.commands.iter().collect::<Vec<_>>(), "fired": w.fired.iter().collect::<Vec<_>>(),
        "commandStarted": w.command_started,
        "lastReport": w.last_report.as_ref().map(|r| json!([r.description, r.monitor, r.end, r.at])),
        "turnEndedAt": w.turn_ended_at, "initAt": w.init_at, "cliCwd": w.cli_cwd, "cliSessionId": w.cli_session_id,
    })
}

fn answers(w: Option<&bw::BackgroundWork>, now: i64) -> Value {
    json!({
        "until": bw::wake_queued_until(w), "queued": bw::is_wake_queued(w, now), "live": bw::has_live_tasks(w, now),
        "task": bw::has_task_work(w, now), "cron": bw::has_armed_cron(w, now), "alive": bw::is_background_work_alive(w, now),
        "describe": bw::describe_background_work(w, now), "key": bw::background_work_key(w),
        "attention": bw::attention_background_of(w, now),
        "silent": bw::closed_work(w, "silent"), "stuck": bw::closed_work(w, "stuck-turn"),
    })
}

fn kind_of(v: &Value) -> StreamLineKind {
    serde_json::from_value(v.clone()).unwrap_or(StreamLineKind::Unknown)
}

struct State {
    work: bw::BackgroundWork,
    tracker: sidechain::SidechainTracker,
    pp: PersistentProcess,
    sink: Arc<Recorder>,
    db: Option<Connection>,
    tickets: Vec<WakeTicket>,
}

fn record(now: i64) -> PersistentProcess {
    PersistentProcess::new("topic:parity", Arc::new(NoIo), SpawnMeta::default(), now)
}

/// The fields a partial or a woken case changes.
fn dump_record(pp: &PersistentProcess) -> Value {
    let mut active: Vec<&String> = pp.active_tool_calls.iter().collect();
    let mut finalized: Vec<&String> = pp.args_finalized.iter().collect();
    active.sort();
    finalized.sort();
    json!({
        "fullText": pp.full_text, "streamedText": pp.streamed_text, "active": active, "finalized": finalized,
        "pending": pp.pending_inputs.iter().map(|(id, p)| json!([id, p.session_key, p.schema])).collect::<Vec<_>>(),
        "parents": pp.sidechain.list_pending_parents(),
        "held": pp.woken_buffer.as_ref().map(|b| b.iter().map(|h| json!([h.event, h.at])).collect::<Vec<_>>()),
        "declined": pp.declined_turn, "ended": pp.buffered_turn_ended, "wokenFrom": pp.woken_from,
    })
}

fn run(state: &mut State, req: &Value) -> Result<Value, String> {
    let s = |k: &str| req[k].as_str().unwrap_or_default();
    let now = req["now"].as_i64().unwrap_or(0);
    let flag = |k: &str| req[k] == true;
    Ok(match s("op") {
        "work.reset" => {
            state.work = bw::BackgroundWork::new();
            Value::Null
        }
        "work.line" => {
            bw::note_background_line(&mut state.work, &req["event"], now, flag("unattended"), &Remote);
            json!({ "work": dump_work(&state.work), "answers": answers(Some(&state.work), now) })
        }
        "work.date" => {
            bw::dated_by_last_write(&mut state.work, req["at"].as_i64().unwrap_or(0));
            dump_work(&state.work)
        }
        "work.answers" => answers((!flag("none")).then_some(&state.work), now),
        "work.wake" => json!(wake_source::resolve_wake_source(Some(&mut state.work), &Remote)),
        "monitorEnd" => json!(wake_source::read_monitor_end(s("summary")).map(|(label, end)| json!({ "label": label, "end": end }))),
        "chain" => {
            let t = &mut state.tracker;
            let (id, child) = (s("id"), s("child"));
            let out = match s("fn") {
                "reset" => {
                    *t = sidechain::SidechainTracker::new();
                    Value::Null
                }
                "register" => {
                    t.register_parent(id, &req["input"]);
                    Value::Null
                }
                "update" => {
                    t.update_parent_input(id, &req["input"]);
                    Value::Null
                }
                "text" => json!(t.record_child_text(id, s("text"))),
                "use" => json!(t.record_child_tool_use(id, child, s("name"), &req["input"])),
                "result" => json!(t.record_child_tool_result(child, s("text"), flag("isError"))),
                "finish" => json!(t.finish(id, s("text"))),
                "delete" => {
                    t.delete(id);
                    Value::Null
                }
                _ => return Err("unknown chain fn".into()),
            };
            json!({ "out": out, "snapshot": t.snapshot(id), "pending": t.list_pending_parents(), "has": t.has(id) })
        }
        "isSubAgent" => json!(sidechain::is_sub_agent_tool_name(s("name"))),
        "shell" => json!(background_shell::classify_shell_tool_result(
            Some(&req["detail"]).filter(|d| !d.is_null()),
            req["result"].as_str(),
            flag("isError")
        )),
        "shell.parse" => {
            let r = req["result"].as_str();
            let status = background_shell::parse_shell_status(r).map(|(status, code)| {
                let mut o = json!({ "status": status });
                if let Some(code) = code {
                    o["exitCode"] = json!(code);
                }
                o
            });
            json!([
                background_shell::parse_background_shell_id(r),
                background_shell::parse_background_shell_output_path(r),
                status,
                background_shell::parse_shell_output(r)
            ])
        }
        "pp.reset" => {
            state.pp = record(now);
            state.sink.take();
            state.tickets.clear();
            Value::Null
        }
        "pp.set" => {
            let pp = &mut state.pp;
            let sink: Sink = state.sink.clone();
            for (key, v) in req["set"].as_object().into_iter().flatten() {
                let on = *v == true;
                match key.as_str() {
                    "handler" => pp.stream_handler = on.then(|| sink.clone()),
                    "pendingSend" => pp.pending_send = on.then(|| tokio::sync::oneshot::channel().0),
                    "wokenBuffer" => pp.woken_buffer = on.then(Vec::new),
                    "declinedTurn" => pp.declined_turn = on,
                    "bufferedTurnEnded" => pp.buffered_turn_ended = on,
                    "cliTurnOpen" => pp.cli_turn_open = on,
                    "replaySilent" => pp.replay_silent = on,
                    "commandTurn" => pp.command_turn = text(v),
                    "lineStartOffset" => pp.line_start_offset = v.as_u64(),
                    "wakeQueuedAt" => {
                        let mut work = bw::BackgroundWork::new();
                        work.wake_queued_at = v.as_i64();
                        pp.background = Some(work);
                    }
                    "lastEventAt" => pp.last_event_at = v.as_i64().unwrap_or(0),
                    "apiRetryAt" => {
                        pp.last_api_retry = v.as_i64().map(|at| ApiRetryMark {
                            at,
                            outage: false,
                            attempt: 0.0,
                            max_attempts: 0.0,
                            delay_ms: 0.0,
                            status: String::new(),
                        })
                    }
                    _ => return Err(format!("unknown field {key}")),
                }
            }
            Value::Null
        }
        "pp.clocks" => {
            let same: Sink = state.pp.stream_handler.clone().unwrap_or_else(|| state.sink.clone());
            let other: Sink = Arc::new(Recorder::default());
            json!({
                "inFlight": turn_in_flight(&state.pp),
                "busySame": cli_busy_for_send(&state.pp, &same, now),
                "busyOther": cli_busy_for_send(&state.pp, &other, now),
                "own": cli_in_own_turn(&state.pp),
                "quiet": quiet_since(&state.pp, "topic:parity", &Remote),
            })
        }
        "partial" => {
            let sink: Sink = state.sink.clone();
            let handler = (!flag("noHandler")).then_some(&sink);
            let key = |_: &PersistentProcess| req["sessionKey"].as_str().map(str::to_owned);
            let ctx = partial_input::InputContext { events: &Remote, host: &Remote, session_key_of: &key, now };
            partial_input::handle_partial_stream_event(&mut state.pp, &req["event"], handler, ctx);
            json!({ "events": state.sink.take(), "record": dump_record(&state.pp) })
        }
        "finalize" => {
            let sink: Sink = state.sink.clone();
            let key = |_: &PersistentProcess| req["sessionKey"].as_str().map(str::to_owned);
            let ctx = partial_input::InputContext { events: &Remote, host: &Remote, session_key_of: &key, now };
            let args = req["args"].as_object().cloned().unwrap_or_default();
            partial_input::finalize_tool_args(&mut state.pp, Some(&sink), s("id"), s("name"), args, ctx);
            json!({ "events": state.sink.take(), "record": dump_record(&state.pp) })
        }
        "isWoken" => json!(is_woken_turn_line(WokenLine {
            has_handler: flag("hasHandler"),
            replay_mute: flag("replayMute"),
            replay_silent: flag("replaySilent"),
            kind: kind_of(&req["kind"]),
            subagent: flag("subagent"),
            wake_held: flag("wakeHeld"),
        })),
        "woken.buffer" => {
            let answer = s("answer").to_owned();
            let asked = RefCell::new(Vec::new());
            let sink: Sink = state.sink.clone();
            let tickets = &mut state.tickets;
            let mut observer = |pp: &mut PersistentProcess, events: Vec<wake_source::WakeEvent>, ticket| {
                asked.borrow_mut().push(json!([pp.session_key, events]));
                tickets.push(ticket);
                match answer.as_str() {
                    "no" => Ok(Some(false)),
                    "throw" => Err(Error("boom".into())),
                    "adopt" => {
                        pp.stream_handler = Some(sink.clone());
                        drain_woken(pp, |_, _| Ok(()));
                        Ok(None)
                    }
                    _ => Ok(Some(true)),
                }
            };
            let observer: Option<&mut WakeObserver<'_>> = if answer == "none" { None } else { Some(&mut observer) };
            let held = buffer_woken(&mut state.pp, &req["event"], observer, req["at"].as_u64(), |_| Ok(Vec::new()));
            json!({ "held": held, "asked": asked.into_inner(), "record": dump_record(&state.pp) })
        }
        "woken.abandon" => {
            if let Some(&ticket) = state.tickets.get(req["ticket"].as_u64().unwrap_or(0) as usize) {
                abandon_wake(&mut state.pp, ticket);
            }
            dump_record(&state.pp)
        }
        "woken.fate" => {
            let fate = unattended_line_fate(&mut state.pp, &req["event"], kind_of(&req["kind"]));
            let fate = match fate {
                LineFate::Drop => "drop",
                LineFate::Hold => "hold",
                LineFate::Pass => "pass",
            };
            json!({ "fate": fate, "record": dump_record(&state.pp) })
        }
        "woken.drain" => {
            let mut seen = Vec::new();
            drain_woken(&mut state.pp, |pp, event| {
                seen.push(json!([event, pp.line_start_offset]));
                Ok(())
            });
            json!({ "seen": seen, "offset": state.pp.line_start_offset, "record": dump_record(&state.pp) })
        }
        "banner" => json!(woken_banner(flag("woken"), &req["source"])),
        "commandBanner" => json!(command_wake_banner(&req["exit"])),
        "killed" => {
            let cause = [
                KillCause::Lifetime,
                KillCause::Idle,
                KillCause::Clear,
                KillCause::Config,
                KillCause::Watchdog,
                KillCause::StoppedChild,
                KillCause::Dead,
                KillCause::Shutdown,
            ]
            .into_iter()
            .find(|c| c.as_str() == s("cause"))
            .ok_or("unknown cause")?;
            let err = ProcessKilled { cause };
            let event = killed_turn_event(flag("hasOnAborted"), err, &Remote);
            json!([event.method, event.args, err.notice()])
        }
        "db.open" => {
            state.db = Some(Connection::open(Path::new(s("path"))).map_err(|e| e.to_string())?);
            Value::Null
        }
        "db.getOrCreate" => json!(session::get_or_create_claude_session_id(state.db.as_ref(), s("key")).map_err(|e| e.to_string())?),
        "db.peek" => json!(session::peek_claude_session_id(state.db.as_ref().ok_or("no db")?, s("key"))),
        "db.forget" => {
            session::forget_claude_session_id(state.db.as_ref().ok_or("no db")?, s("key")).map_err(|e| e.to_string())?;
            Value::Null
        }
        "db.plan" => json!(session::plan_claude_session_start(state.db.as_ref(), s("key"), s("workspace"), &Remote)?),
        "db.overrides" => json!(session::get_topic_spawn_overrides_for_session(state.db.as_ref().ok_or("no db")?, s("key"), &Remote)),
        "baseUrl" => json!(session::topics_app_base_url(Path::new(s("root")))),
        "mcp.path" => json!(session::mcp_config_path_for_session(s("key"))),
        "mcp.spec" => session::topics_mcp_bridge_spec(s("key"), req["profile"].as_str(), &Remote, Path::new(s("root")))?,
        "mcp.write" => {
            let opts = session::McpConfigOptions { mcp_policy: req["policy"].as_str(), global_orchestrator: flag("global") };
            let written = session::write_mcp_config_for_session(s("key"), opts, &Remote, Path::new(s("root")))?;
            json!({ "path": written.path, "strict": written.strict })
        }
        "mcp.cleanup" => {
            session::cleanup_mcp_config_for_session(s("key"));
            Value::Null
        }
        "failedStart" => {
            let fork = flag("fork").then(|| ForkFrom { session_id: "p".into(), at_uuid: "u".into() });
            let meta = SpawnMeta { fork_from: fork, ..SpawnMeta::default() };
            json!([session::looks_like_missing_session_error(s("text")), session::looks_like_failed_start(&meta, s("text"))])
        }
        other => return Err(format!("unknown op {other}")),
    })
}

fn main() {
    let mut state = State {
        work: bw::BackgroundWork::new(),
        tracker: sidechain::SidechainTracker::new(),
        pp: record(0),
        sink: Arc::default(),
        db: None,
        tickets: Vec::new(),
    };
    while let Some(request) = receive() {
        match run(&mut state, &request) {
            Ok(ok) => send(&json!({ "ok": ok })),
            Err(error) => send(&json!({ "error": error })),
        }
    }
}
