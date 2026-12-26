//! The Rust side of `parity/commands.test.ts`: one JSON request per line in, one
//! `@@`-prefixed JSON answer per line out. The twin of `parity/commands.ts`.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::api::commands::*;
use topics_server_fleet::ports::commands::fake::FakeHost;

struct Driver {
    host: Arc<FakeHost>,
    commands: Arc<Commands>,
    ends: Arc<Mutex<Vec<JobCommandEnd>>>,
    db: Connection,
    dir: PathBuf,
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}

fn words(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

fn group_of(v: &Value) -> Option<CommandProcessGroup> {
    serde_json::from_value(v.clone()).ok()
}

impl Driver {
    /// A row as both sides answer it.
    fn shown(&self, row: &ScriptProcess) -> Value {
        let mut out: Map<String, Value> = public_row(row);
        out.insert("output".into(), json!(row.output));
        out.insert("pendingLine".into(), json!(row.pending_line));
        if let Some(cmd) = &row.cmd {
            out.insert("wake".into(), json!(cmd.wake));
        }
        Value::Object(out)
    }

    fn lists(&self) -> Value {
        let running: Vec<Value> = self.commands.running_rows().iter().map(|r| self.shown(r)).collect();
        let recent: Vec<Value> = self.commands.recent_rows().iter().map(|r| self.shown(r)).collect();
        json!({ "running": running, "recent": recent })
    }

    fn answer(&mut self, request: &Value) -> Value {
        let a = &request["args"];
        let path = |key: &str| Path::new(text(a, key));
        let groups = self.commands.process_groups().clone();
        match text(request, "op") {
            "argv" => {
                let platform = Platform::from_node(text(a, "platform"));
                let cap = a["capSeconds"].as_f64().map(|seconds| WatchdogCap { mark_path: "/m/mark".into(), seconds });
                let argv = words(&a["argv"]);
                json!({
                    "has": has_command_shell(platform),
                    "command": command_argv(text(a, "command"), "/e/exit", "/s/stop", platform, cap.as_ref()),
                    "job": job_argv(&argv, "/e/exit", "/s/stop", "/t/timeout", a["timeout"].as_f64().unwrap_or(0.0), platform),
                    "group": command_group_argv(&argv, "/s/stop", platform),
                    "handler": WATCHDOG_TERM_HANDLER,
                })
            }
            "exitCode" => json!(read_exit_code(path("path"))),
            "endedWhileAway" => json!(ended_while_away(path("exit"), path("log"), text(a, "startedAt"))),
            "confine" => json!(confine_command_cwd(path("root"), a.get("cwd")).map(|p| p.to_string_lossy().into_owned())),
            "readopt" => {
                let live = a["live"].as_str().map(str::to_string);
                let adopt = readopt_verdict(a["pid"].as_i64(), a["pidLstart"].as_str(), |_| live.clone());
                json!(if adopt { "adopt" } else { "dead" })
            }
            "stopPath" => json!(groups.stop_path(text(a, "id")).to_string_lossy()),
            "listGroups" => json!(groups.list()),
            "register" => match group_of(a).map(|g| groups.register(g)) {
                Some(Ok(())) => json!("ok"),
                Some(Err(why)) => json!({ "error": why }),
                None => json!({ "error": "invalid command process group" }),
            },
            "forget" => {
                groups.forget(text(a, "id"));
                json!("ok")
            }
            "forgetIfGone" => json!(groups.forget_if_gone(text(a, "id"))),
            "capture" => match capture_process_group(a["pid"].as_i64().unwrap_or(0)) {
                Ok(id) => json!(id.map(|i| json!({ "pid": i.pid, "pgid": i.pgid, "startTime": i.start_time }))),
                Err(why) => json!({ "error": why }),
            },
            "alive" => json!(process_group_alive(a["pgid"].as_i64().unwrap_or(0))),
            "close" => match groups.get(text(a, "id")) {
                Some(group) => json!(groups.close(&group, &())),
                None => json!(null),
            },
            "load" => {
                self.commands.load_registry();
                self.lists()
            }
            "lists" => self.lists(),
            "flush" => {
                self.commands.flush_state();
                std::fs::read_to_string(self.commands.persist_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
            }
            "attach" => {
                self.commands.attach_router();
                json!("ok")
            }
            "save" => {
                self.commands.save_state();
                json!("ok")
            }
            "hook" => {
                let group = group_of(&a["group"]);
                let hooks = self.commands.hooks();
                if let Some(group) = group {
                    match a["stopped"].as_bool() {
                        Some(stopped) => hooks.on_settled(&group, stopped),
                        None => hooks.on_retiring(&group),
                    }
                }
                self.lists()
            }
            "append" => {
                self.commands.append_output(text(a, "id"), text(a, "text"), a["whole"].as_bool().unwrap_or(false));
                self.lists()
            }
            "toRecent" => {
                self.commands.add_to_recent(text(a, "id"));
                self.lists()
            }
            "forgotten" => json!(self.commands.forgotten_end(text(a, "id"))),
            "wakeState" => json!(self.commands.command_wake_state(text(a, "session"), a["own"].as_str()).as_str()),
            "awaiting" => json!(self.commands.sessions_awaiting_command_wake()),
            "live" => json!(self.commands.live_commands_of(text(a, "topic"))),
            "owned" => json!({
                "scripts": self.commands.list_owned_scripts(),
                "sessions": self.commands.list_session_owned_processes().iter().map(|(s, p)| json!({ "sessionKey": s, "pid": p })).collect::<Vec<_>>(),
                "running": self.commands.list_running_script_pids(),
                "unowned": self.commands.list_unowned_script_pids(),
            }),
            "settleDead" => json!(self.commands.settle_dead_stop_failed_commands()),
            "listenJobs" => {
                let ends = self.ends.clone();
                self.commands.set_job_command_end_listener(Some(Arc::new(move |end| {
                    ends.lock().unwrap_or_else(|p| p.into_inner()).push(end);
                })));
                json!("ok")
            }
            "jobEnds" => json!(*self.ends.lock().unwrap_or_else(|p| p.into_inner())),
            "run" => {
                self.host.state().max_minutes = a["maxMinutes"].as_u64().unwrap_or(0);
                let input = StartCommand {
                    project_path: text(a, "cwd").into(),
                    cwd: text(a, "cwd").into(),
                    command: text(a, "command").into(),
                    description: a["description"].as_str().map(str::to_string),
                    session_key: text(a, "session").into(),
                    topic_id: a["topic"].as_str().map(str::to_string),
                    wake: a["wake"].as_bool().unwrap_or(false),
                    origin: a["origin"].as_str().map(str::to_string),
                    extra_env: Vec::new(),
                    stdin: None,
                };
                match self.commands.start_command_process(&self.db, input) {
                    Ok(Some(started)) => json!({ "processId": started.process_id, "pid": started.pid, "wake": started.wake, "name": started.script_name }),
                    Ok(None) => json!(null),
                    Err(error) => json!({ "error": error.to_string() }),
                }
            }
            "job" => {
                let spec = JobCommandSpec {
                    job_id: text(a, "jobId").into(),
                    run_id: text(a, "runId").into(),
                    argv: words(&a["argv"]),
                    cwd: text(a, "cwd").into(),
                    stdin: a["stdin"].as_str().map(str::to_string),
                    env: a["env"].as_object().map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default(),
                    timeout_sec: a["timeoutSec"].as_f64().unwrap_or(0.0),
                };
                match self.commands.start_job_command_process(spec) {
                    Ok(started) => json!({ "processId": started.process_id, "pid": started.pid }),
                    Err(error) => json!({ "error": error.to_string() }),
                }
            }
            "stop" => {
                if let Some(closing) = self.commands.stop_command(text(a, "id")) {
                    let _ = closing.join();
                }
                json!("ok")
            }
            "wait" => {
                // Until the row left the running ones.
                for _ in 0..600 {
                    if !self.commands.running_rows().iter().any(|r| r.process_id == text(a, "id")) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                let row = self.commands.row(text(a, "id"));
                row.map_or(Value::Null, |r| self.shown(&r))
            }
            "stderr" => json!(std::fs::read_to_string(self.commands.stderr_path(text(a, "id"))).unwrap_or_default()),
            "dir" => json!(self.dir.to_string_lossy()),
            other => json!({ "error": format!("unknown op {other}") }),
        }
    }
}

fn main() {
    // `<DATA_DIR>/.state`, as `resolveStateDir` has it.
    let root = std::env::var_os("DATA_DIR").map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("commands-driver"));
    let dir = root.join(".state");
    let host = Arc::new(FakeHost::default());
    let Ok(db) = Connection::open_in_memory() else { return };
    let mut driver = Driver { commands: Commands::new(host.clone(), dir.clone()), host, ends: Arc::default(), db, dir };
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(request) = serde_json::from_str::<Value>(&line) else { continue };
        let answer = driver.answer(&request);
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "@@{}", json!({ "value": answer }));
        let _ = out.flush();
    }
}
