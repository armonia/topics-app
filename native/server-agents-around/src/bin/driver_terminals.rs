//! Drives the terminals area from `parity-terminals.test.ts`: one JSON request
//! per line on stdin, one JSON answer per line on stdout. It listens on nothing.

use std::collections::HashMap;
use std::future::Future;
use std::io::{BufRead, Write};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_agents_around::api::*;
use topics_server_agents_around::ports::*;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn opt(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}
fn items(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

#[derive(Default)]
struct Events(Mutex<Vec<Value>>);
impl TerminalEvents for Events {
    fn broadcast(&self, frame: &Value) {
        if let Ok(mut frames) = self.0.lock() {
            frames.push(frame.clone());
        }
    }
    fn attention(&self, _: &str, _: &TerminalSession, _: bool) {}
    fn auto_name_codex(&self, _: &str) {}
    fn auto_name_opencode(&self, _: &str) {}
}

struct Projects(Vec<(String, i64)>, bool);
impl SessionProjects for Projects {
    fn session_cli_pids(&self) -> Vec<(String, i64)> {
        self.0.clone()
    }
    fn resolve_session_projects(&self, _: &[String]) -> Result<HashMap<String, SessionProject>, String> {
        if self.1 {
            Err("Database not initialized".into())
        } else {
            Ok(HashMap::new())
        }
    }
}

struct Host;
impl BridgeHost for Host {
    fn register_fleet_socket(&self, _: &str, _: &str) {}
    fn resolve_bridge_command(&self) -> BridgeCommand {
        BridgeCommand { cmd: "/no/such/bridge".into(), args: vec![], reason: "checkout".into(), path: None }
    }
    fn bridge_env(&self) -> Vec<(String, String)> {
        vec![]
    }
    fn identify_bridge(&self, _: &str) -> Option<(i64, String, String)> {
        None
    }
    fn on_bridge_message(&self, _: Value) {}
    fn reconcile(&self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {})
    }
    fn broadcast_sessions(&self) {}
    fn watchdog_step(&self, _: Instant, _: Instant, _: Instant, _: Option<Instant>) -> WatchdogStep {
        WatchdogStep::Ok
    }
    fn log_bridge_recycle_kills(&self, _: &str) {}
}

fn session(v: &Value) -> TerminalSession {
    TerminalSession {
        id: text(&v["id"]).into(),
        name: text(&v["name"]).into(),
        created_at: text(&v["createdAt"]).into(),
        cwd: text(&v["cwd"]).into(),
        cols: v["cols"].as_u64().unwrap_or(80) as u16,
        rows: v["rows"].as_u64().unwrap_or(24) as u16,
        topic_id: opt(&v["topicId"]),
        kind: text(&v["type"]).into(),
        claude_session_id: opt(&v["claudeSessionId"]),
        pty_pid: v["ptyPid"].as_i64(),
        parent_session_key: opt(&v["parentSessionKey"]),
        ..Default::default()
    }
}

fn state(v: &Value) -> TerminalState {
    let mut state = TerminalState::default();
    for s in items(&v["sessions"]) {
        state.sessions.insert(text(&s["id"]).into(), session(s));
    }
    for id in items(&v["attached"]) {
        state.session_sockets.insert(text(id).into(), [1].into());
    }
    for id in items(&v["busy"]) {
        state.activity.insert(text(id).into(), TerminalActivity { busy: true, idle_at: None, last_at: 1 });
    }
    state
}

struct MemoryLedger {
    text: std::cell::RefCell<Option<String>>,
    lines: std::cell::RefCell<Vec<String>>,
}
impl LedgerIo for &MemoryLedger {
    fn read(&self) -> Result<Option<String>, String> {
        Ok(self.text.borrow().clone())
    }
    fn write(&self, text: &str) -> Result<(), String> {
        *self.text.borrow_mut() = Some(text.into());
        Ok(())
    }
    fn log(&self, line: &str) {
        self.lines.borrow_mut().push(line.into());
    }
}

fn pid_ref(v: &Value) -> LedgerPidRef {
    LedgerPidRef { pid: v["pid"].as_i64().unwrap_or(0), lstart: text(&v["lstart"]).into() }
}

fn ledger(req: &Value) -> Value {
    let io = MemoryLedger { text: std::cell::RefCell::new(opt(&req["text"])), lines: Default::default() };
    let mut ledger = SwapFreezeLedger::new(&io);
    let mut out = Vec::new();
    for op in items(&req["ops"]) {
        let result = match text(&op[0]) {
            "begin" => {
                let t = &op[1];
                ledger.begin(LedgerTree {
                    tree_id: text(&t["treeId"]).into(),
                    session_key: text(&t["sessionKey"]).into(),
                    frozen_at: t["frozenAt"].as_f64().unwrap_or(0.0),
                    root: pid_ref(&t["root"]),
                });
                Value::Null
            }
            "addBatch" => {
                let batch = LedgerBatch {
                    groups: items(&op[2]["groups"]).map(|g| (g["pgid"].as_i64().unwrap_or(0), text(&g["leaderLstart"]).to_owned())).collect(),
                    pids: items(&op[2]["pids"]).map(pid_ref).collect(),
                };
                ledger.add_batch(text(&op[1]), &batch).map_or_else(Value::from, |()| Value::Null)
            }
            "release" => {
                ledger.release(text(&op[1]));
                Value::Null
            }
            "bump" => json!(ledger.bump_count(&pid_ref(&op[1]), op[2].as_f64().unwrap_or(0.0)) as i64),
            "count" => json!(ledger.freeze_count(&pid_ref(&op[1])) as i64),
            "prune" => {
                let alive: Vec<i64> = items(&op[1]).filter_map(Value::as_i64).collect();
                ledger.prune_counts(|r| alive.contains(&r.pid));
                Value::Null
            }
            "clear" => {
                ledger.clear_active();
                Value::Null
            }
            "thaw" => {
                let live: Option<HashMap<i64, String>> =
                    op[1].as_array().map(|rows| rows.iter().map(|r| (r[0].as_i64().unwrap_or(0), text(&r[1]).to_owned())).collect());
                let mut sent = Vec::new();
                let signal = |p| {
                    sent.push(p);
                    Ok(())
                };
                match ledger.thaw_at_boot(|_| live, signal, |l| io.lines.borrow_mut().push(l.into())) {
                    Ok((continued, skipped)) => json!({ "continued": continued, "skipped": skipped, "sent": sent }),
                    Err(_) => json!("threw"),
                }
            }
            _ => Value::Null,
        };
        out.push(result);
    }
    let written = io.text.borrow().clone();
    let lines = io.lines.borrow().clone();
    json!({ "results": out, "snapshot": ledger.snapshot(), "written": written, "lines": lines })
}

fn fleet(req: &Value) -> Value {
    let mut rows = parse_ps_rows(text(&req["ps"]));
    for r in &mut rows {
        r.footprint_kb = req["footprint"][r.pid.to_string()].as_f64();
    }
    let pid_of = |v: &Value| v["pid"].as_i64().unwrap_or(0);
    let roots: Vec<(String, i64)> = items(&req["roots"]).map(|r| (text(&r["kind"]).into(), pid_of(r))).collect();
    let sessions: Vec<FleetSessionRef> = items(&req["sessions"])
        .map(|s| FleetSessionRef {
            session_id: text(&s["sessionId"]).into(),
            name: text(&s["name"]).into(),
            pid: pid_of(s),
            topic_id: opt(&s["topicId"]),
            cwd: opt(&s["cwd"]),
            ..Default::default()
        })
        .collect();
    let scripts: Vec<FleetScriptRef> = items(&req["scripts"]).map(|s| FleetScriptRef { pid: pid_of(s), children_only: s["childrenOnly"] == true }).collect();
    let paths: Vec<String> = items(&req["projectPaths"]).filter_map(opt).collect();
    let responsible = |pid: i64| req["responsible"][pid.to_string()].as_i64();
    let cwd = |pid: i64| opt(&req["cwds"][pid.to_string()]);
    let instant = |row: &PsRow| req["instant"].get(row.pid.to_string()).map_or(Some(row.cpu), Value::as_f64);
    let options = FleetOptions {
        instant_cpu: req["instant"].is_object().then_some(&instant as &dyn Fn(&PsRow) -> Option<f64>),
        cpu_cores: req["cores"].as_f64().unwrap_or(1.0),
        sessions: &sessions,
        scripts: &scripts,
        responsible_of: req["responsible"].is_object().then_some(&responsible as &dyn Fn(i64) -> Option<i64>),
        attribution: req["cwds"].is_object().then_some(OtherAttribution { cwd_of: &cwd, project_paths: &paths }),
    };
    summarize_fleet(&rows, &roots, &options)
}

async fn bridge(req: &Value) -> Value {
    let config = BridgeConfig { socket: text(&req["socket"]).into(), platform: node_platform().into(), tmp_dir: "/tmp".into(), env: Box::new(|_| None) };
    let client = BridgeClient::new(config, Arc::new(Host));
    client.suppress_reconnect.store(true, std::sync::atomic::Ordering::SeqCst);
    let utf8 = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
    let before = client.request_buffer("a").await.map(utf8);
    if let Err(e) = client.ensure().await {
        return json!({ "error": e });
    }
    let state = state(req);
    let type_of = |i: &str| state.sessions.get(i).map(|s| s.kind.clone());
    let mut writes = Vec::new();
    let mut enters = Vec::new();
    for w in items(&req["writes"]) {
        let out = write_topics_terminal(&state, &*client, text(&w[0]), text(&w[1]));
        if out == Ok(TerminalWrite::SentEnterLater) {
            enters.push(text(&w[0]));
        }
        writes.push(out.map_or(Value::Null, |o| json!(o != TerminalWrite::SessionGone)));
    }
    tokio::time::sleep(Duration::from_millis(PASTE_ENTER_DELAY_MS)).await;
    for id in enters {
        let _ = send_to_bridge(&*client, type_of, json!({ "type": "write", "id": id, "data": "\r" }));
    }
    // The answer a real host delivers when the bridge replies.
    let deliver = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        client.buffers.deliver("a", Some(b"screen".to_vec()));
    };
    let (buffer, ()) = tokio::join!(client.request_buffer("a"), deliver);
    let silent = client.request_buffer("silent").await;
    let status = client.runtime_status();
    client.disconnect();
    json!({ "before": before, "writes": writes, "buffer": buffer.map(utf8), "silent": silent.is_some(), "status": status })
}

fn platform(req: &Value) -> Value {
    let platform = text(&req["platform"]);
    let (home, tmp) = (text(&req["home"]), text(&req["tmp"]));
    let trivial = trivial_spawn(platform, tmp);
    let vars: Vec<(String, String)> = items(&req["vars"]).map(|p| (text(&p[0]).into(), text(&p[1]).into())).collect();
    let path = augmented_path(&vars, home, platform);
    let (separator, extra) = path_augmentation(home, platform);
    json!({
        "trivial": { "shell": trivial.shell, "args": trivial.args, "cwd": trivial.cwd },
        "pid": pid_path_for(text(&req["socket"]), platform, tmp),
        "ai": ai_bridge_socket_path("abcd1234", platform),
        "isFile": socket_is_file(platform),
        "augmentation": { "separator": separator.to_string(), "extra": extra },
        "path": { "key": path.key, "value": path.value, "drop": path.drop },
        "gui": gui_session_name(platform, || opt(&req["manager"]).ok_or_else(|| "failed".into())),
        "outside": bridge_outside_gui_session(req["bridgeSession"].as_str(), || opt(&req["serverSession"])),
        "orphans": orphan_spawn_helper_pids(text(&req["psOutput"])),
        "probe": parse_probe_frame(text(&req["line"])),
    })
}

async fn answer(req: Value) -> Value {
    let env = |k: &str| opt(&req["env"][k]);
    match text(&req["op"]) {
        "screen" => {
            let side = |k: &str| req[k].as_u64().map(|v| v as usize);
            let s = render_screen(text(&req["stream"]), side("cols"), side("rows"), req["trim"] != false);
            json!({ "lines": s.lines, "cursor": { "row": s.cursor_row, "col": s.cursor_col }, "cols": s.cols, "rows": s.rows })
        }
        "suspend" => json!(bridge_write_for_session(req["type"].as_str(), text(&req["data"]))),
        "send" => {
            let s = resolve_terminal_send(req["type"].as_str(), text(&req["data"]));
            let mut out = json!({ "data": s.data, "sent": s.sent, "dropped": s.dropped, "pasted": s.pasted });
            if let Some(enter) = s.enter {
                out["enter"] = enter.into();
            }
            out
        }
        "comment" => {
            let bytes: Option<Vec<u8>> = req["bytes"].as_array().map(|a| a.iter().filter_map(|b| b.as_u64().map(|b| b as u8)).collect());
            json!(is_sse_comment_only(bytes.as_deref()))
        }
        "nudgeDelays" => json!({ "delays": SSE_NUDGE_DELAYS_MS, "ping": SSE_PING_MS }),
        "alarm" => {
            let mut brake = FseventsdSeatBrake::default();
            let mut steps = Vec::new();
            for step in items(&req["steps"]) {
                let _ = std::fs::write(text(&step["path"]), text(&step["text"]));
                let now = step["now"].as_f64().unwrap_or(0.0);
                let mut told = Vec::new();
                let seats = brake.apply(step["seats"].as_f64().unwrap_or(0.0), step["path"].as_str(), now, |t| told.push(t.to_owned()));
                steps.push(json!({ "active": fseventsd_alarm_active(step["path"].as_str(), now), "seats": seats as i64, "told": told }));
            }
            steps.into()
        }
        "ledger" => ledger(&req),
        "fleet" => fleet(&req),
        "ps" => parse_ps_rows(text(&req["text"]))
            .iter()
            .map(|r| json!({ "pid": r.pid, "ppid": r.ppid, "rssKB": r.rss_kb as i64, "cpu": number(r.cpu), "cpuSeconds": number(r.cpu_seconds), "command": r.command }))
            .collect::<Vec<_>>()
            .into(),
        "cpuTime" => number(parse_cpu_time_seconds(text(&req["text"]))),
        "platform" => platform(&req),
        "socket" => {
            let socket = socket_path(&env, text(&req["cwd"]), text(&req["platform"]));
            json!({ "pidPath": bridge_pid_path(&socket, text(&req["platform"]), "/tmp"), "disabled": is_pty_bridge_disabled(&env) })
        }
        "failure" => json!(bridge_failure_detail(req["spawnError"].as_str(), req["logLine"].as_str(), req["logOpenError"].as_str(), text(&req["logPath"]))),
        "unavailable" => {
            let (status, kind, body) = pty_bridge_unavailable();
            json!({ "status": status, "type": kind, "body": body })
        }
        "activity" => {
            let mut state = state(&req);
            let events = Events::default();
            let id = text(&req["id"]);
            mark_activity(&mut state, &events, id, 1000);
            mark_activity(&mut state, &events, id, 1100);
            let idle_busy = claude_session_pty_idle_ms(&state, text(&req["claude"]), 1100);
            tick(&mut state, &events, 2600);
            mark_activity(&mut state, &events, id, 3000);
            clear_activity(&mut state, &mut ActivityMarks::default(), &events, id);
            let frames = events.0.lock().map(|f| f.clone()).unwrap_or_default();
            json!({ "frames": frames, "idleWhileBusy": idle_busy })
        }
        "queries" => {
            let state = state(&req);
            let cli: Vec<(String, i64)> = items(&req["cli"]).map(|c| (text(&c[0]).into(), c[1].as_i64().unwrap_or(0))).collect();
            let refs: Vec<Value> = fleet_session_refs(&state, &Projects(cli, req["noDatabase"] == true))
                .into_iter()
                .map(|r| {
                    let mut out = json!({ "sessionId": r.session_id, "name": r.name, "pid": r.pid });
                    let optional = [("topicId", r.topic_id), ("cwd", r.cwd), ("projectPath", r.project_path), ("projectSource", r.project_source.map(str::to_owned))];
                    for (k, v) in optional {
                        if let Some(v) = v {
                            out[k] = v.into();
                        }
                    }
                    out
                })
                .collect();
            json!({
                "agents": agent_pty_cli_pids(&state), "owners": terminal_owners(&state), "fleet": refs,
                "detection": claude_sessions_for_detection(&state), "snapshot": terminal_session_snapshot(&state),
                "live": topics_live_terminals(&state), "attached": count_attached_sessions(&state), "busy": count_busy_agent_terminals(&state),
            })
        }
        "bridge" => bridge(&req).await,
        other => json!({ "unknown": other }),
    }
}

/// A float as `JSON.stringify` writes it.
fn number(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

fn main() {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let reply = serde_json::from_str(&line).map_or_else(|e| json!({ "error": e.to_string() }), |req| runtime.block_on(answer(req)));
        let mut out = stdout.lock();
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
}
