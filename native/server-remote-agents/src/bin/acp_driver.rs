//! Drives the ACP library from the parity test: one JSON operation per line on
//! stdin, events and answers as JSON lines on stdout. The Bun code answers the
//! same operations in `parity/acp-driver.ts`. Not a server.

use std::collections::HashMap;
use std::future::poll_fn;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::Poll;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use topics_server_remote_agents::acp::agents::{known_agents, merge_agents, parse_agents_env, AgentSpec};
use topics_server_remote_agents::acp::config_options::{current_model_from, model_is_known, parse_model_options};
use topics_server_remote_agents::acp::diagnostic::{build_diagnostic, DiagnosticInput, VersionMismatch};
use topics_server_remote_agents::acp::helpers::{find_option, flatten_messages, ChatMessage};
use topics_server_remote_agents::acp::jsonrpc::{JsonRpcPeer, RpcError};
use topics_server_remote_agents::acp::process::{parse_version, Env, Probe};
use topics_server_remote_agents::acp::session_store::{self, session_matches_cwd, ProviderSession};
use topics_server_remote_agents::acp::translate::{content_text, translate_session_update, EngineCommand, TranslateState};
use topics_server_remote_agents::acp::{js, AcpHost, AcpProvider, Limits};
use topics_server_remote_agents::provider::{Event, Provider, SendOptions};

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn say(message: Value) {
    println!("{message}");
}

fn string(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(string).collect()
}

/// The database of the server, in memory.
#[derive(Default)]
struct Memory {
    topics: Mutex<HashMap<String, Value>>,
    sessions: Mutex<HashMap<(String, String), ProviderSession>>,
    commands: Mutex<HashMap<String, Value>>,
}

impl AcpHost for Memory {
    fn workspace(&self, session_key: &str) -> Option<String> {
        string(&lock(&self.topics).get(session_key)?["workspace"])
    }
    fn effort(&self, session_key: &str) -> Option<String> {
        string(&lock(&self.topics).get(session_key)?["effort"])
    }
    fn remembered_session(&self, provider: &str, session_key: &str) -> Option<ProviderSession> {
        lock(&self.sessions).get(&(provider.into(), session_key.into())).cloned()
    }
    fn remember_session(&self, provider: &str, session_key: &str, session: &ProviderSession) -> Result<(), String> {
        lock(&self.sessions).insert((provider.into(), session_key.into()), session.clone());
        Ok(())
    }
    fn forget_session(&self, provider: &str, session_key: &str) {
        lock(&self.sessions).remove(&(provider.into(), session_key.into()));
    }
    fn engine_commands(&self, session_key: &str, commands: &[EngineCommand], provider: &str, _project_path: &str) {
        lock(&self.commands).insert(format!("{provider}|{session_key}"), json!(commands));
    }
    fn warn(&self, message: &str) {
        say(json!({ "warn": message }));
    }
}

fn agent(config: &Value) -> AgentSpec {
    AgentSpec {
        name: string(&config["name"]).unwrap_or_default(),
        command: string(&config["command"]).unwrap_or_default(),
        args: strings(&config["args"]),
        env: config["env"]
            .as_object()
            .map(|env| env.iter().filter_map(|(k, v)| Some((k.clone(), string(v)?))).collect()),
    }
}

fn limits(given: &Value) -> Limits {
    let ms = |key: &str, default: Duration| given[key].as_u64().map_or(default, Duration::from_millis);
    let default = Limits::default();
    Limits {
        prompt: ms("prompt", default.prompt),
        previous_prompt: ms("previousPrompt", default.previous_prompt),
        set_option: ms("setOption", default.set_option),
        kill_grace: ms("killGrace", default.kill_grace),
    }
}

fn chat(value: &Value) -> Vec<ChatMessage> {
    let text = |v: &Value| string(v).unwrap_or_default();
    value.as_array().into_iter().flatten().map(|m| ChatMessage { role: text(&m["role"]), content: text(&m["content"]) }).collect()
}

fn agents((agents, skipped): (Vec<AgentSpec>, usize)) -> Value {
    json!({ "agents": agents, "skipped": skipped })
}

/// The pure functions, by the name they have in TypeScript.
fn pure(name: &str, args: &Value) -> Value {
    match name {
        "translateSessionUpdate" => {
            let mut state = TranslateState::default();
            let updates = args[0].as_array().into_iter().flatten();
            updates.map(|update| json!(translate_session_update(update, &mut state))).collect()
        }
        "contentText" => content_text(&args[0]).into(),
        "parseAcpAgentsEnv" => agents(parse_agents_env(args[0].as_str())),
        "mergeAcpAgents" => json!(merge_agents(&known_agents(), &parse_agents_env(args[0].as_str()).0)),
        "parseModelOptions" => json!(parse_model_options(&args[0])),
        "currentModelFrom" => json!(current_model_from(&args[0])),
        "modelIsKnown" => model_is_known(args[0].as_str().unwrap_or_default(), &strings(&args[1])).into(),
        "findOption" => {
            let options = args[0].as_array().cloned().unwrap_or_default();
            json!(find_option(&options, args[1].as_str().unwrap_or_default()))
        }
        "flattenMessages" => flatten_messages(&chat(&args[0])).into(),
        "sessionMatchesCwd" => {
            let row = ProviderSession { provider_session_id: "s".into(), cwd: string(&args[0]) };
            session_matches_cwd(&row, args[1].as_str()).into()
        }
        "buildDiagnostic" => {
            let given = &args[0];
            let text = |key: &str| given[key].as_str().unwrap_or_default();
            let mismatch = given["versionMismatch"].as_object().map(|m| VersionMismatch {
                agent_version: m.get("agentVersion").map(js::string).unwrap_or_default(),
                reason: m.get("reason").map(js::string).unwrap_or_default(),
            });
            build_diagnostic(DiagnosticInput {
                name: text("name"),
                command: text("command"),
                bin: given["bin"].as_str(),
                probe: Probe {
                    available: given["probe"]["available"] == true,
                    path: string(&given["probe"]["path"]),
                    version: string(&given["probe"]["version"]),
                },
                connected: given["connected"] == true,
                protocol_version: given["protocolVersion"].as_u64().unwrap_or(0) as u32,
                version_mismatch: mismatch.as_ref(),
            })
        }
        // `JSON.stringify(JSON.parse(text))` and `String(JSON.parse(text))`.
        "json" => match js::parse(args[0].as_str().unwrap_or_default()) {
            Some(value) => json!([js::stringify(&value), js::string(&value)]),
            None => Value::Null,
        },
        "parseVersion" => json!(parse_version(args[0].as_str().unwrap_or_default())),
        "sql" => json!([session_store::READ_SQL, session_store::WRITE_SQL, session_store::FORGET_SQL]),
        _ => json!({ "unknown": name }),
    }
}

/// Plays a list of steps on a peer with no process and returns all it did. In
/// one thread, as the provider uses it: the order of the answers is compared.
async fn play_peer(steps: &Value) -> Value {
    let log = Arc::new(Mutex::new(Vec::<Value>::new()));
    let note = |kind: &'static str| {
        let log = log.clone();
        move |value: Value| lock(&log).push(json!([kind, value]))
    };
    let (wrote, failed) = (note("write"), note("transport"));
    let peer = JsonRpcPeer::new(
        move |line| {
            wrote(js::parse(&line).unwrap_or_default());
            if line.contains("unwritable") { Err("boom".to_owned()) } else { Ok(()) }
        },
        move |message, raw| failed(json!([message, raw])),
    );
    let heard = note("notified");
    peer.on_notification("note", Arc::new(move |params| {
        heard(params.clone());
        Ok(())
    }));
    peer.on_notification("throw", Arc::new(|_| Err("boom".to_owned())));
    peer.on_request("echo", Arc::new(|params| Ok(params.clone())));
    peer.on_request("fail", Arc::new(|_| Err("boom".to_owned())));
    for step in steps.as_array().into_iter().flatten() {
        let text = step[1].as_str().unwrap_or_default();
        let params = (!step[2].is_null()).then(|| step[2].clone());
        match step[0].as_str() {
            Some("feed") => peer.feed(text.as_bytes()),
            Some("notify") => peer.notify(text, params),
            Some("close") => peer.close(text),
            Some("request") => {
                let (answer, settled) = (peer.request(text, params), note("settled"));
                let method = text.to_owned();
                tokio::task::spawn_local(async move {
                    settled(match answer.await {
                        Ok(value) => json!([method, "ok", value]),
                        Err(RpcError::Remote { code, message, data }) => json!([method, "remote", code, message, data]),
                        Err(RpcError::Local(message)) => json!([method, "local", message]),
                    })
                });
            }
            _ => {}
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
        note("state")(json!([peer.is_closed(), peer.in_flight()]));
    }
    let log = lock(&log).clone();
    log.into()
}

async fn answer(id: Value, work: impl std::future::Future<Output = Result<Value, String>>) {
    say(match work.await {
        Ok(value) => json!({ "id": id, "ok": value }),
        Err(error) => json!({ "id": id, "err": error }),
    });
}

/// Starts the work now, up to its first wait, and leaves the rest in the
/// background: what calling an async function does in JavaScript.
async fn launch(work: impl std::future::Future<Output = ()> + Send + 'static) {
    let mut work = Box::pin(work);
    if poll_fn(|cx| Poll::Ready(work.as_mut().poll(cx))).await.is_pending() {
        tokio::spawn(work);
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let memory = Arc::new(Memory::default());
    let mut provider: Option<Arc<AcpProvider>> = None;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let op: Value = serde_json::from_str(&line)?;
        let id = op["id"].clone();
        let key = string(&op["key"]).unwrap_or_default();
        let named = string(&op["name"]).unwrap_or_default();
        let done = |value: Value| say(json!({ "id": id, "ok": value }));
        match op["op"].as_str().unwrap_or_default() {
            "new" => {
                provider = Some(Arc::new(AcpProvider::new(
                    agent(&op["config"]),
                    string(&op["config"]["defaultWorkspace"]),
                    Env::new(std::env::vars()),
                    limits(&op["limits"]),
                    memory.clone(),
                )));
                done(Value::Null);
                continue;
            }
            "topic" => {
                lock(&memory.topics).insert(key, op.clone());
                done(Value::Null);
                continue;
            }
            "remember" => {
                let session = ProviderSession {
                    provider_session_id: string(&op["session"]).unwrap_or_default(),
                    cwd: string(&op["cwd"]),
                };
                let kept = memory.remember_session(&named, &key, &session);
                done(json!(kept.err()));
                continue;
            }
            "remembered" => {
                let row = memory.remembered_session(&named, &key);
                done(json!(row.map(|r| json!({ "providerSessionId": r.provider_session_id, "cwd": r.cwd }))));
                continue;
            }
            "commands" => {
                done(json!(lock(&memory.commands).get(&format!("{named}|{key}"))));
                continue;
            }
            "pure" => {
                done(pure(&named, &op["args"]));
                continue;
            }
            "peer" => {
                done(tokio::task::LocalSet::new().run_until(play_peer(&op["steps"])).await);
                continue;
            }
            _ => {}
        }
        let Some(provider) = provider.clone() else { continue };
        match op["op"].as_str().unwrap_or_default() {
            "start" => {
                provider.start();
                done(Value::Null);
            }
            "stop" => {
                launch(answer(id, async move {
                    provider.stop().await;
                    Ok(Value::Null)
                }))
                .await
            }
            "send" => {
                let turn = op["turn"].clone();
                let sink = Arc::new(move |event: Event| say(json!({ "turn": turn, "event": event })));
                launch(answer(id, async move {
                    let text = string(&op["text"]).unwrap_or_default();
                    let options = SendOptions { model: string(&op["model"]) };
                    provider.send_chat(&key, &text, sink, options).await.map(|receipt| json!(receipt))
                }))
                .await
            }
            "complete" => {
                launch(answer(id, async move {
                    let text = provider.complete(&chat(&op["messages"]), op["model"].as_str()).await?;
                    Ok(json!({ "content": text }))
                }))
                .await
            }
            "abort" => {
                provider.abort(&key, op["reason"].as_str().unwrap_or_default()).await;
                done(Value::Null);
            }
            "reset" => {
                provider.reset_session(&key);
                done(Value::Null);
            }
            "state" => done(json!({
                "name": provider.name(),
                "capabilities": provider.capabilities(),
                "connected": provider.connected(),
                "owns": provider.owns_session(&key),
                "pending": provider.has_pending_send(&key),
                "alive": provider.is_turn_process_alive(),
                "models": provider.list_models(),
                "defaultModel": provider.default_model(),
            })),
            "diagnose" => done(provider.diagnose().await),
            other => done(json!({ "unknown": other })),
        }
    }
    Ok(())
}
