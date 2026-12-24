//! Drives the bridge client and the pure functions from the parity test: one
//! JSON request per line on stdin, answers (`{"n":..}`) and events
//! (`{"event":..}`) per line on stdout. It listens on nothing.

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::oneshot;
use topics_server_claude_code::api::{AttachResult, SessionHandlers, SpawnOpts};
use topics_server_claude_code::bridge::client::socket_path;
use topics_server_claude_code::bridge::cursor::{self, BrokerCursor};
use topics_server_claude_code::bridge::daemon_argv::{ai_bridge_daemon_launch, Launch};
use topics_server_claude_code::bridge::errors::should_recycle_socket;
use topics_server_claude_code::bridge::{AiBridgeClient, BridgeError, ClientConfig};

fn out(value: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

struct Printer(String);

impl SessionHandlers for Printer {
    fn on_data(&self, chunk: &[u8], offset: u64) {
        out(json!({ "event": "data", "id": self.0, "offset": offset, "chunk": b64(chunk) }));
    }
    fn on_stderr(&self, chunk: &[u8]) {
        out(json!({ "event": "stderr", "id": self.0, "chunk": b64(chunk) }));
    }
    fn on_exit(&self, code: Option<i32>, end_offset: Option<u64>) {
        out(json!({ "event": "exit", "id": self.0, "code": code, "endOffset": end_offset }));
    }
}

fn text(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or_default().to_owned()
}

fn failure(e: &BridgeError) -> Value {
    let kind = match e {
        BridgeError::ConnectionLost(_) => "BridgeConnectionLost",
        BridgeError::AckStalled { .. } => "BridgeAckStalled",
        BridgeError::SpawnRefused(_) => "BridgeSpawnRefused",
        BridgeError::Other(_) => "Error",
    };
    json!({ "name": kind, "message": e.message(), "retryable": e.is_retryable() })
}

/// As Bun's client shapes it, `missing` included.
fn attached(r: &AttachResult) -> Value {
    let mut reply = json!({ "endOffset": r.end_offset, "alive": r.alive, "exitCode": r.exit_code, "missing": r.missing });
    if let Some(at) = r.last_data_at {
        reply["lastDataAt"] = at.into();
    }
    reply["protocol"] = r.protocol.into();
    reply
}

async fn client_op(client: &AiBridgeClient, request: &Value) -> Result<Value, BridgeError> {
    let id = text(request, "id");
    let attempts = request["attempts"].as_u64().map(|a| a as u32);
    let from = request["from"].as_u64().unwrap_or(0);
    Ok(match request["op"].as_str().unwrap_or_default() {
        "connect" => {
            client.ensure_connected().await?;
            Value::Null
        }
        "register" => {
            client.register_handlers(&id, Arc::new(Printer(id.clone())));
            Value::Null
        }
        "spawn" => {
            let opts: SpawnOpts = serde_json::from_value(request["opts"].clone()).map_err(|e| BridgeError::Other(e.to_string()))?;
            let ack = client.spawn(&id, opts).await?;
            match ack.pid {
                Some(pid) => json!({ "pid": pid, "resumed": ack.resumed }),
                None => json!({ "resumed": ack.resumed }),
            }
        }
        "attach" => attached(&client.attach(&id, from, attempts).await?),
        "attachWhole" => attached(&client.attach_whole(&id, from, attempts).await?),
        "attachLive" => {
            let (result, from) = client.attach_live(&id, attempts).await?;
            let mut reply = attached(&result);
            reply["fromOffset"] = from.into();
            reply
        }
        "write" => {
            client.write_stdin(&id, &text(request, "data"), request["mark"].as_str())?;
            Value::Null
        }
        "signal" => {
            client.send_signal(&id, &text(request, "signal"))?;
            Value::Null
        }
        "kill" => {
            client.kill_session(&id);
            Value::Null
        }
        "detach" => {
            client.detach(&id);
            Value::Null
        }
        "list" => serde_json::to_value(client.list_sessions().await?).unwrap_or_default(),
        "hasLive" => client.has_live_session(&id).await.into(),
        "daemonPid" => client.daemon_pid().into(),
        "dispose" => {
            client.dispose();
            Value::Null
        }
        other => return Err(BridgeError::Other(format!("unknown op {other}"))),
    })
}

type Fetch = oneshot::Sender<Result<bool, String>>;

/// A cursor and the fetches and rewinds it waits on, resolved by the test.
#[derive(Default)]
struct Cursor {
    cell: Arc<Mutex<BrokerCursor>>,
    fetches: Arc<Mutex<Vec<Fetch>>>,
    rewinds: Vec<Option<oneshot::Sender<()>>>,
    log: Arc<Mutex<Vec<Value>>>,
}

impl Cursor {
    async fn apply(&mut self, request: &Value) -> Value {
        let lock = |m: &Mutex<BrokerCursor>, f: &dyn Fn(&mut BrokerCursor)| {
            if let Ok(mut c) = m.lock() {
                f(&mut c);
            }
        };
        match request["op"].as_str().unwrap_or_default() {
            "cursor.new" => {
                *self = Self::default();
                lock(&self.cell, &|c| {
                    c.alive = true;
                    c.session_key = "topic:cursor".into();
                });
            }
            "cursor.set" => {
                let v = request["set"].clone();
                lock(&self.cell, &|c| {
                    let flag = |k: &str, was: bool| v[k].as_bool().unwrap_or(was);
                    c.session_key = "topic:cursor".into();
                    c.consumed_offset = v["consumedOffset"].as_u64().unwrap_or(c.consumed_offset);
                    c.alive = flag("alive", c.alive);
                    c.replay_mute = flag("replayMute", c.replay_mute);
                    c.aborting = flag("aborting", c.aborting);
                    c.stopped_exit = flag("stoppedExit", c.stopped_exit);
                    c.attach_pending = flag("attachPending", c.attach_pending);
                    c.reattach_live = flag("reattachLive", c.reattach_live);
                });
            }
            "cursor.frame" => {
                let chunk = text(request, "chunk");
                let offset = request["offset"].as_u64().unwrap_or(0);
                if let Ok(mut c) = self.cell.lock() {
                    let admitted = cursor::admit_frame(&mut c, chunk.as_bytes(), offset)
                        .map(|(chunk, offset)| (String::from_utf8_lossy(chunk).into_owned(), offset));
                    if let Some((chunk, offset)) = admitted {
                        // What the provider does with an admitted frame.
                        c.consumed_offset = offset + chunk.len() as u64;
                        if let Ok(mut log) = self.log.lock() {
                            log.push(json!(["fold", chunk, offset]));
                        }
                    }
                }
            }
            "cursor.rewind" => {
                let (tx, rx) = oneshot::channel::<()>();
                self.rewinds.push(Some(tx));
                let log = self.log.clone();
                let future = cursor::rewind(&self.cell, request["from"].as_u64().unwrap_or(0), move |from| {
                    if let Ok(mut log) = log.lock() {
                        log.push(json!(["attach", from]));
                    }
                    rx
                });
                tokio::spawn(async move {
                    let _ = future.await;
                });
            }
            "cursor.resolveRewind" => {
                if let Some(tx) = request["index"].as_u64().and_then(|i| self.rewinds.get_mut(i as usize)).and_then(Option::take) {
                    let _ = tx.send(());
                }
            }
            "cursor.abandon" => lock(&self.cell, &cursor::abandon_rewind),
            "cursor.exit" => {
                let (fetches, log, closed) = (self.fetches.clone(), self.log.clone(), self.log.clone());
                cursor::close_after_tail(
                    &self.cell,
                    request["endOffset"].as_u64(),
                    move |from| {
                        let (tx, rx) = oneshot::channel();
                        if let Ok(mut log) = log.lock() {
                            log.push(json!(["fetch", from]));
                        }
                        if let Ok(mut fetches) = fetches.lock() {
                            fetches.push(tx);
                        }
                        async move { rx.await.unwrap_or(Err("gone".into())) }
                    },
                    move |was_alive| {
                        if let Ok(mut log) = closed.lock() {
                            log.push(json!(["close", was_alive]));
                        }
                    },
                );
            }
            "cursor.resolveFetch" => {
                let tx = self.fetches.lock().ok().and_then(|mut f| (!f.is_empty()).then(|| f.remove(0)));
                if let Some(tx) = tx {
                    let _ = tx.send(match request["fail"].as_str() {
                        Some(e) => Err(e.to_owned()),
                        None => Ok(request["missing"].as_bool() == Some(true)),
                    });
                }
            }
            _ => {}
        }
        // Let every continuation run before reading the state.
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        let log = self.log.lock().map(|mut l| std::mem::take(&mut *l)).unwrap_or_default();
        let Ok(c) = self.cell.lock() else { return Value::Null };
        json!({
            "log": log, "consumedOffset": c.consumed_offset, "alive": c.alive, "rewindFrom": c.rewind_from,
            "rewindLost": c.rewind_lost, "reattachLive": c.reattach_live,
            "exitTail": c.exit_tail.is_some(), "rewinding": c.rewinding.is_some(),
        })
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut client: Option<AiBridgeClient> = None;
    let mut cursor = Cursor::default();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(request) = serde_json::from_str::<Value>(&line) else { continue };
        let n = request["n"].clone();
        let op = text(&request, "op");
        let reply = match op.as_str() {
            "new" => {
                let launch = Launch {
                    cmd: text(&request, "cmd"),
                    args: request["args"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
                };
                let mut config = ClientConfig::new(text(&request, "socket"), PathBuf::from(text(&request, "storeDir")), launch);
                for (key, slot) in [("ack", &mut config.ack), ("attachAck", &mut config.attach_ack), ("maxAck", &mut config.max_ack)] {
                    if let Some(ms) = request[key].as_u64() {
                        *slot = Duration::from_millis(ms);
                    }
                }
                let made = AiBridgeClient::new(config);
                drop(made.on_reconnect(|| out(json!({ "event": "reconnect" }))));
                client = Some(made);
                Ok(Value::Null)
            }
            "shouldRecycle" => {
                let at = |i: usize| request["args"][i].as_i64().unwrap_or(0);
                Ok(should_recycle_socket(at(0), at(1), at(2), at(3)).into())
            }
            "daemonLaunch" => {
                let found = request["exists"].as_bool() == Some(true);
                let asked = Mutex::new(String::new());
                let launch = ai_bridge_daemon_launch(&text(&request, "moduleDir"), &text(&request, "execPath"), |p| {
                    if let Ok(mut asked) = asked.lock() {
                        *asked = p.to_owned();
                    }
                    found
                });
                let asked = asked.lock().map(|a| a.clone()).unwrap_or_default();
                Ok(json!({ "cmd": launch.cmd, "args": launch.args, "asked": asked }))
            }
            "socketPath" => Ok(socket_path(&text(&request, "cwd"), request["dataDir"].as_str()).into()),
            o if o.starts_with("cursor.") => Ok(cursor.apply(&request).await),
            _ => match &client {
                Some(client) => client_op(client, &request).await,
                None => Err(BridgeError::Other("no client".into())),
            },
        };
        out(match reply {
            Ok(value) => json!({ "n": n, "ok": value }),
            Err(e) => json!({ "n": n, "error": failure(&e) }),
        });
    }
}
