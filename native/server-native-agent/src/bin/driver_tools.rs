//! JSON lines in, JSON lines out, for the parity test of the tools. Not a server.
//! Its guards and handlers are stand-ins: the real ones belong to other parts.

#[path = "../../tests/support/process_tree.rs"]
mod process_tree;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use async_trait::async_trait;
use base64::Engine;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

use topics_server_native_agent::api::{AbortSignal, AgentMessage, StreamHandler, ToolContext, ToolSpec, TurnEnd, TurnEndInfo};
use topics_server_native_agent::ports::*;
use topics_server_native_agent::tools::{self, deferral, deps, effects, glob_files, hosted, image_normalize, markdown, shape, topics, ToolDeps};

type Log = Arc<Mutex<Vec<Value>>>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Lets every command through unchanged and checks search roots by real path.
struct OpenGuards {
    roots: Vec<String>,
}

impl deps::Guards for OpenGuards {
    fn guarded_command(&self, command: &str, _: &Path) -> Option<String> {
        Some(command.into())
    }
    fn resolve_search_root(&self, workspace: &Path, root: &Path) -> deps::SearchRoot {
        let real = |p: &Path| std::fs::canonicalize(p);
        let (Ok(ws), found) = (real(workspace), real(root)) else {
            return deps::SearchRoot::Refused { reason: format!("no such folder: {}", root.display()), missing: true };
        };
        match found {
            Err(_) => deps::SearchRoot::Refused { reason: format!("no such folder: {}", root.display()), missing: true },
            Ok(p) if !p.starts_with(&ws) => deps::SearchRoot::Refused {
                reason: format!("outside the workspace once its links are followed: {}", root.display()),
                missing: false,
            },
            Ok(p) => deps::SearchRoot::Ok { root: p, home: std::env::var("HOME").unwrap_or_default() },
        }
    }
    fn write_roots(&self, _: &Path) -> Option<Vec<String>> {
        Some(self.roots.clone())
    }
}

/// Handlers scripted by the request: `script[name]` is `{ok}` or `{err}`.
struct Scripted {
    specs: Vec<ToolSpec>,
    names: Vec<String>,
    allowed: bool,
    script: Value,
    log: Log,
}

#[async_trait]
impl TopicsHandlers for Scripted {
    fn tools_for_profile(&self, _: Option<&str>, _: Option<&str>) -> Vec<ToolSpec> {
        self.specs.clone()
    }
    fn tool_names(&self) -> Vec<String> {
        self.names.clone()
    }
    fn is_allowed_for_profile(&self, _: Option<&str>, _: &str) -> bool {
        self.allowed
    }
    async fn call(&self, name: &str, args: topics::TopicsArgs, input: &Map<String, Value>) -> Result<String, String> {
        lock(&self.log).push(json!({ "name": name, "args": args.context, "signal": args.turn_signal.is_some(), "input": input }));
        let answer = &self.script[name];
        match answer["err"].as_str() {
            Some(e) => Err(e.into()),
            None => Ok(answer["ok"].as_str().unwrap_or_default().into()),
        }
    }
}

struct Memo {
    hold: Mutex<Option<ProviderHold>>,
    usage_at: Mutex<Option<i64>>,
    answered: Mutex<i64>,
    log: Log,
}

impl ProviderMemo for Memo {
    fn provider_hold(&self, now: i64) -> Option<ProviderHold> {
        lock(&self.hold).clone().filter(|h| h.until_ms > now)
    }
    fn set_provider_hold(&self, until_ms: i64, window: &str, reason: &str, now_ms: i64) {
        *lock(&self.hold) = Some(ProviderHold { until_ms, window: window.into(), reason: reason.into(), since_ms: now_ms, provider: None });
        lock(&self.log).push(json!(["set", until_ms, window, reason, now_ms]));
    }
    fn clear_provider_hold(&self) {
        *lock(&self.hold) = None;
        lock(&self.log).push(json!(["clear"]));
    }
    fn plan_usage_observed_at(&self) -> Option<i64> {
        *lock(&self.usage_at)
    }
    fn record_plan_usage(&self, usage: Value, at: i64) {
        *lock(&self.usage_at) = Some(at);
        lock(&self.log).push(json!(["usage", usage, at]));
    }
    fn last_api_answer_ms(&self) -> i64 {
        *lock(&self.answered)
    }
    fn lift_api_down_hold(&self, at: i64) {
        *lock(&self.answered) = at;
        let mut hold = lock(&self.hold);
        if hold.as_ref().is_some_and(|h| h.window == "api-down") {
            *hold = None;
        }
        lock(&self.log).push(json!(["lift", at]));
    }
}

struct Registry(Log, Arc<Mutex<Vec<NativeCommand>>>);

impl CommandRegistry for Registry {
    fn register(&self, command: NativeCommand) -> Box<dyn FnOnce() + Send> {
        lock(&self.0).push(json!(["register", command.session_key, command.pid, command.command, command.started_at]));
        let (log, live, pid) = (self.0.clone(), self.1.clone(), command.pid);
        // Keyed by pid, like the server's map.
        lock(&self.1).retain(|c| c.pid != pid);
        lock(&self.1).push(command);
        Box::new(move || {
            lock(&live).retain(|c| c.pid != pid);
            lock(&log).push(json!(["forget", pid]));
        })
    }
}

struct Address;

impl ServerAddress for Address {
    fn base_url(&self) -> String {
        "http://127.0.0.1:1".into()
    }
    fn topics_home(&self) -> String {
        "/topics-home".into()
    }
}

/// A turn host that plays the script of the request.
struct Host {
    script: Value,
    log: Log,
}

#[async_trait]
impl deps::TurnRunner for Host {
    async fn run_detached_turn(
        &self,
        spec: Value,
        handler: Arc<dyn StreamHandler>,
        _: Option<AbortSignal>,
        on_usage: deps::OnUsage,
    ) -> Result<deps::HostedTurnResult, String> {
        lock(&self.log).push(spec);
        for event in self.script["events"].as_array().cloned().unwrap_or_default() {
            let name = event[0].as_str().unwrap_or_default().to_string();
            if name == "usage" {
                on_usage(serde_json::from_value(event[1].clone()).unwrap_or_default());
            } else {
                handler.event(&name, event.as_array().map(|a| a.iter().skip(1).cloned().collect()).unwrap_or_default());
            }
        }
        if self.script["hang"] == true {
            std::future::pending::<()>().await;
        }
        Ok(deps::HostedTurnResult {
            terminal: self.script["terminal"].as_str().map(str::to_string),
            turn_end: serde_json::from_value(self.script["turnEnd"].clone())
                .unwrap_or(TurnEndInfo { end: TurnEnd::EndTurn, cause: None, detail: None, turn_id: None }),
        })
    }
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn bytes(v: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(v.as_str().unwrap_or_default()).unwrap_or_default()
}

fn specs(v: &Value) -> Vec<ToolSpec> {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

async fn answer(request: Value) -> Value {
    let log: Log = Arc::default();
    let registered: Arc<Mutex<Vec<NativeCommand>>> = Arc::default();
    let mut deps = ToolDeps {
        commands: Arc::new(Registry(log.clone(), registered.clone())),
        server: Arc::new(Address),
        processes: Arc::new(process_tree::KillDescendants),
        ..ToolDeps::default()
    };
    if request["closed"] != true {
        let roots = request["writeRoots"].as_array().map(|a| a.iter().map(text).collect()).unwrap_or_default();
        deps.guards = Arc::new(OpenGuards { roots });
    }
    let object = |v: &Value| v.as_object().cloned().unwrap_or_default();
    match request["op"].as_str().unwrap_or_default() {
        "coding_tools" => json!(tools::coding_tools()),
        "free_tools" => json!(tools::workspace_free_tools()),
        "exec" => {
            let tails: Log = Arc::default();
            let sink = tails.clone();
            let signal = AbortSignal::default();
            if request["aborted"] == true {
                signal.abort(None);
            }
            if let Some(ms) = request["abortAfterMs"].as_u64() {
                let signal = signal.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                    signal.abort(None);
                });
            }
            let ctx = ToolContext {
                workspace: text(&request["workspace"]),
                bash_timeout_ms: request["bashTimeoutMs"].as_u64(),
                signal: Some(signal),
                session_key: request["sessionKey"].as_str().map(str::to_string),
                on_output: Some(Arc::new(move |t: &str| lock(&sink).push(json!(t)))),
                image_views: None,
            };
            let result = tools::execute_tool_with(&deps, &text(&request["name"]), &object(&request["input"]), &ctx).await;
            let tails = lock(&tails).clone();
            json!({ "result": result, "tails": tails, "log": lock(&log).iter().map(|e| e[0].clone()).collect::<Vec<_>>() })
        }
        "skill" => json!(tools::load_skill(&text(&request["name"]), request["home"].as_str(), request["cwd"].as_str())),
        "blank" => json!(request["texts"].as_array().into_iter().flatten().map(|t| tools::is_blank_for_api(t.as_str().unwrap_or_default())).collect::<Vec<_>>()),
        "timeout" => json!(tools::bash_timeout::resolve_bash_timeout_ms(request.get("requested"), request["fallback"].as_u64().unwrap_or(0))),
        "headtail" => {
            let mut h = tools::HeadTail::new(request["head"].as_u64().unwrap_or(0) as usize, request["tail"].as_u64().unwrap_or(0) as usize);
            request["chunks"].as_array().into_iter().flatten().for_each(|c| h.append(c.as_str().unwrap_or_default()));
            json!(h.text())
        }
        "glob" => {
            let options = glob_files::GlobOptions {
                within: request["within"].as_str().map(PathBuf::from),
                max_results: request["maxResults"].as_u64().map(|n| n as usize),
                max_entries: request["maxEntries"].as_u64().map(|n| n as usize),
                signal: None,
            };
            let guards = OpenGuards { roots: Vec::new() };
            match glob_files::glob_files(&guards, Path::new(&text(&request["root"])), &text(&request["pattern"]), &options) {
                Ok(found) => json!({ "ok": true, "files": found.files, "truncated": found.truncated, "skipped": found.skipped, "answer": glob_files::glob_answer(&found) }),
                Err(reason) => json!({ "ok": false, "reason": reason }),
            }
        }
        "globmatch" => {
            let glob = glob_files::Glob::new(&text(&request["pattern"]));
            json!(request["paths"].as_array().into_iter().flatten().map(|p| glob.is_match(p.as_str().unwrap_or_default())).collect::<Vec<_>>())
        }
        "markdown" => {
            let page = markdown::html_to_markdown(&text(&request["html"]), request["base"].as_str());
            let mut out = json!({ "markdown": page.markdown });
            if let Some(title) = page.title {
                out["title"] = json!(title);
            }
            out
        }
        "shape" => json!(shape::shape_from_bytes(&bytes(&request["data"]))),
        "shape_file" => json!(shape::shape_of_file(Path::new(&text(&request["path"])))),
        "normalize" => json!(image_normalize::normalize_image(&bytes(&request["data"]), &text(&request["label"]), request["darwin"] == true).await),
        "caption" => json!(request["texts"].as_array().into_iter().flatten().map(|t| image_normalize::path_from_image_caption(t.as_str().unwrap_or_default())).collect::<Vec<_>>()),
        "defer" | "tool_search" | "topics_specs" | "topics_call" => {
            deps.topics = Arc::new(Scripted {
                // `catalog` is in the MCP shape, turned into specs as the server's host does.
                specs: match request["catalog"].as_array() {
                    Some(catalog) => catalog.iter().filter_map(topics_server_native_agent::host::tools::spec).collect(),
                    None => specs(&request["specs"]),
                },
                names: request["names"].as_array().into_iter().flatten().map(text).collect(),
                allowed: request["allowed"] != false,
                script: request["script"].clone(),
                log: log.clone(),
            });
            match request["op"].as_str().unwrap_or_default() {
                "defer" => {
                    let history: Vec<AgentMessage> = serde_json::from_value(request["history"].clone()).unwrap_or_default();
                    std::env::set_var("TOPICS_TOOL_SEARCH", if request["off"] == true { "off" } else { "on" });
                    json!(deferral::with_deferred_mcp(&deps, &specs(&request["tools"]), &history))
                }
                "tool_search" => json!(deferral::run_tool_search(&object(&request["input"]), &specs(&request["catalog"]))),
                "topics_specs" => json!(topics::topics_tool_specs(&deps, request["profile"].as_str(), request["hasProject"].as_bool(), None)),
                _ => {
                    let context: topics::TopicsToolContext = serde_json::from_value(request["context"].clone()).unwrap_or_default();
                    let result = topics::execute_topics_tool(&deps, &text(&request["name"]), &object(&request["input"]), &context, None).await;
                    json!({ "result": result, "calls": *lock(&log) })
                }
            }
        }
        "complete" | "ping" => {
            deps.turns = Arc::new(Host { script: request["script"].clone(), log: log.clone() });
            let a = &request["ask"];
            let history: Vec<AgentMessage> = serde_json::from_value(a["history"].clone()).unwrap_or_default();
            let rounds: Arc<Mutex<Vec<deps::RoundUsage>>> = Arc::default();
            let seen = rounds.clone();
            let outcome = if request["op"] == "complete" {
                let signal = request["deadlineMs"].as_u64().map(|ms| {
                    let signal = AbortSignal::default();
                    let later = signal.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                        later.abort(None);
                    });
                    signal
                });
                let ask = hosted::CompletionAsk {
                    purpose: a["purpose"].as_str().map(str::to_string),
                    history,
                    model: text(&a["model"]),
                    effort: a["effort"].as_str().map(str::to_string),
                    workspace: text(&a["workspace"]),
                    signal,
                };
                hosted::run_hosted_completion(&deps, ask, Arc::new(move |u| lock(&seen).push(u)))
                    .await
                    .map(|a| json!({ "text": a.text, "usage": a.usage, "turnEnd": a.turn_end }))
            } else {
                let ping = hosted::PingRequest {
                    model: text(&a["model"]),
                    effort: a["effort"].as_str().map(str::to_string),
                    system: a["system"].as_str().map(str::to_string),
                    history,
                    tools: a.get("tools").map(specs),
                };
                deps.topics = Arc::new(Scripted {
                    specs: Vec::new(),
                    names: request["names"].as_array().into_iter().flatten().map(text).collect(),
                    allowed: true,
                    script: Value::Null,
                    log: Arc::default(),
                });
                hosted::ping_from_host(&deps, ping, a["workspace"].as_str()).await.map(|u| json!(u))
            };
            let outcome = match outcome {
                Ok(v) => json!({ "ok": v }),
                Err(hosted::HostedError::Aborted(_)) => json!({ "aborted": true }),
                Err(e) => json!({ "error": e.to_string(), "timeout": matches!(e, hosted::HostedError::TimeoutError(_)) }),
            };
            let rounds = lock(&rounds).clone();
            json!({ "specs": *lock(&log), "outcome": outcome, "rounds": rounds })
        }
        "effects" => {
            let memo = Arc::new(Memo { hold: Mutex::new(None), usage_at: Mutex::new(None), answered: Mutex::new(0), log: log.clone() });
            if let Some(h) = request["hold"].as_object() {
                *lock(&memo.hold) = Some(ProviderHold {
                    until_ms: h["untilMs"].as_i64().unwrap_or(0),
                    window: text(&h["window"]),
                    reason: text(&h["reason"]),
                    since_ms: h["sinceMs"].as_i64().unwrap_or(0),
                    provider: None,
                });
            }
            deps.memo = memo.clone();
            let controls: Log = Arc::default();
            let sink = controls.clone();
            let fx = effects::apply_turn_effects(&deps, "topic:x", move |c| lock(&sink).push(json!(c)));
            for event in request["events"].as_array().into_iter().flatten() {
                fx.apply(event);
            }
            for command in lock(&registered).iter() {
                (command.on_freeze)();
                (command.on_thaw)(1500, topics_server_shared::server::freeze_cause::FreezeCause::Cpu);
            }
            fx.close();
            let hold = lock(&memo.hold).clone().map(|h| json!({ "untilMs": h.until_ms, "window": h.window }));
            let controls = lock(&controls).clone();
            json!({ "hold": hold, "usageAt": *lock(&memo.usage_at), "controls": controls, "log": *lock(&log) })
        }
        other => json!({ "unknown": other }),
    }
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Some(line) = lines.next_line().await? {
        let request: Value = serde_json::from_str(&line).unwrap_or_default();
        let mut reply = answer(request).await.to_string();
        reply.push('\n');
        out.write_all(reply.as_bytes()).await?;
        out.flush().await?;
    }
    Ok(())
}
