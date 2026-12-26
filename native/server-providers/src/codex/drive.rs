//! The parity driver's operations of this group (`codex.*`).

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::Db;

use super::args::ExecOptions;
use super::events::{self, RouteContext, TurnState};
use super::external::{self, ScanOptions};
use super::fake::FakeHost;
use super::fork::PendingFork;
use super::ports::McpBridge;
use super::provider::{self, Invocation};
use super::{args, import, login_watch, models, session, title, usage_limit, usage_watch};
use super::{CodexConfig, CodexProvider, OWNED_TABLES};
use crate::api::*;

fn to_value(v: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

type Events = Arc<Mutex<Vec<StreamEvent>>>;

fn recorder() -> (Events, Handler) {
    let events: Events = Arc::default();
    let seen = events.clone();
    let handler: Handler = Arc::new(move |e: StreamEvent| seen.lock().unwrap_or_else(|p| p.into_inner()).push(e));
    (events, handler)
}

fn is_final(event: &StreamEvent) -> bool {
    match event {
        StreamEvent::Done { .. } | StreamEvent::Aborted { .. } => true,
        StreamEvent::Error { error } => error.starts_with("Codex exited"),
        _ => false,
    }
}

async fn finished(events: &Events) -> bool {
    for _ in 0..1500 {
        if events.lock().unwrap_or_else(|p| p.into_inner()).iter().any(is_final) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

fn taken(events: &Events) -> Result<Value, String> {
    to_value(&*events.lock().unwrap_or_else(|p| p.into_inner()))
}

fn provider_of(input: &Value, host: &FakeHost) -> CodexProvider {
    let config = &input["config"];
    let config = CodexConfig { model: text(&config["model"]), approval_mode: text(&config["approvalMode"]), default_workspace: text(&config["defaultWorkspace"]) };
    let db = Db::new(text(&input["db"]).map(Into::into), OWNED_TABLES.iter().map(|t| t.to_string()));
    CodexProvider::new(config, Arc::new(host.clone()), db, text(&input["dataDir"]).unwrap_or_default().into())
}

/// Sends the turns of `input.sends` in order on one provider.
async fn turns(input: Value) -> Result<Value, String> {
    let host = FakeHost::new(input["host"].clone());
    let provider = Arc::new(provider_of(&input, &host));
    let mut out = Vec::new();
    for send in input["sends"].as_array().into_iter().flatten() {
        let session = send["sessionKey"].as_str().unwrap_or("").to_string();
        let message = send["message"].as_str().unwrap_or("").to_string();
        let options: SendOptions = serde_json::from_value(send["options"].clone()).unwrap_or_default();
        let (events, handler) = recorder();
        let outcome = provider.send_chat(&session, &message, handler, options.clone()).await.map_err(|e| e.0)?;
        let mut second = Value::Null;
        if let Some(ms) = send["stopAfterMs"].as_u64() {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let alive = provider.is_turn_process_alive(&session);
            provider.abort(&session, None, AbortReason::User).await.map_err(|e| e.0)?;
            // A send right after the Stop waits for the dying child.
            if let Some(next) = send["thenSend"].as_str() {
                let (next_events, next_handler) = recorder();
                let next_outcome = provider.send_chat(&session, next, next_handler, options).await.map_err(|e| e.0)?;
                finished(&next_events).await;
                second = json!({ "sent": next_outcome.run_id.is_some(), "events": taken(&next_events)?, "aliveBefore": alive });
            }
        }
        if outcome.run_id.is_some() && !finished(&events).await {
            return Err("turn did not end".into());
        }
        let mut turn = json!({ "sent": outcome.run_id.is_some(), "events": taken(&events)? });
        if !second.is_null() {
            turn["second"] = second;
        }
        out.push(turn);
    }
    Ok(json!({ "turns": out, "calls": host.called().into_iter().filter(|c| !c.starts_with("demote")).collect::<Vec<_>>() }))
}

fn route(input: Value) -> Result<Value, String> {
    let host = FakeHost::new(input["host"].clone());
    let model = text(&input["model"]);
    let context = RouteContext { host: &host, session_key: "s1", config_model: model.as_deref() };
    let (seen, handler) = recorder();
    let mut state = TurnState { id_prefix: text(&input["idPrefix"]).unwrap_or_default(), ..Default::default() };
    let mut steps = Vec::new();
    for event in input["events"].as_array().into_iter().flatten() {
        if event["abortNow"] == true {
            state.aborted = true;
            continue;
        }
        let full = input["fullText"].as_str().unwrap_or("");
        let routed = events::route_event(&context, Some(&mut state), event, handler.as_ref(), full);
        steps.push(json!(routed.surfaced));
    }
    let usage = state.usage.as_ref().map(to_value).transpose()?;
    Ok(json!({ "surfaced": steps, "events": taken(&seen)?, "usage": usage, "threadId": state.thread_id }))
}

fn exec_options(v: &Value) -> Result<ExecOptions, String> {
    let mut options: ExecOptions = serde_json::from_value(v.clone()).map_err(|e| e.to_string())?;
    let bridge = &v["bridge"];
    options.bridge = bridge["command"].as_str().map(|command| McpBridge {
        command: command.to_string(),
        args: bridge["args"].as_array().into_iter().flatten().filter_map(text).collect(),
    });
    Ok(options)
}

pub async fn drive(op: &str, input: Value) -> Result<Value, String> {
    let env = |k: &str| input["env"][k].as_str().map(str::to_string);
    let path = |key: &str| Path::new(input[key].as_str().unwrap_or("")).to_path_buf();
    let number = |key: &str| input[key].as_f64().unwrap_or(0.0);
    let string = |key: &str| input[key].as_str().unwrap_or("").to_string();
    Ok(match op {
        "codex.extractUsage" => to_value(events::extract_usage(&input))?,
        "codex.extractContext" => match events::extract_context(&input) {
            Some((usage, Some(window))) => json!({ "usage": usage, "windowTokens": window }),
            Some((usage, None)) => json!({ "usage": usage }),
            None => Value::Null,
        },
        "codex.errorMessage" => events::extract_error_message(&input).into(),
        "codex.oneShot" => to_value(events::parse_oneshot(input.as_str().unwrap_or("")))?,
        "codex.route" => route(input)?,
        "codex.invocation" => {
            let fork = input["fork"].as_object().map(|f| PendingFork {
                parent_thread_id: f.get("parentThreadId").and_then(text).unwrap_or_default(),
                parent_rollout_exists: f.get("parentRolloutExists") == Some(&Value::Bool(true)),
                parent_unchanged: f.get("parentUnchanged") == Some(&Value::Bool(true)),
            });
            match provider::resolve_invocation(input["storedThreadId"].as_str(), input["rolloutExists"] == true, fork.as_ref()) {
                Invocation::Resume(id) => json!({ "mode": "resume", "threadId": id }),
                Invocation::Fork(id) => json!({ "mode": "fork", "parentThreadId": id }),
                Invocation::Fresh => json!({ "mode": "fresh" }),
            }
        }
        "codex.mcpProfile" => to_value(provider::topics_mcp_profile(input["global"] == true, input["policy"].as_str()))?,
        "codex.args" => {
            let opts = exec_options(&input["opts"])?;
            let thread = string("threadId");
            to_value(match input["kind"].as_str().unwrap_or("") {
                "resume" => args::resume_args(&opts, &thread),
                "fork" => args::fork_args(&opts, &thread),
                "oneshot" => args::oneshot_args(opts.model.as_deref(), opts.reasoning_effort.as_deref(), opts.isolated),
                _ => args::exec_args(&opts),
            })?
        }
        "codex.models" => {
            let list = models::read_models(&path("cache"));
            let catalog: Vec<String> = list.iter().map(|m| m.slug.clone()).collect();
            let configured = models::read_configured_model(&path("config"));
            json!({
                "models": list,
                "upgrades": models::read_upgrades(&path("cache")),
                "configured": configured,
                "fallback": models::fallback_model(configured.as_deref(), &catalog),
                "info": models::model_info(&list),
                "windows": models::context_windows(&list),
            })
        }
        "codex.usageLimit" => {
            let host = FakeHost::default();
            to_value(usage_limit::parse_usage_limit(&host, &string("message"), number("nowMs") as i64))?
        }
        "codex.title" => to_value(title::derive_session_title(&FakeHost::default(), &string("path")))?,
        "codex.import" => Value::Array(import::parse_rollout(&string("text"), input["parentId"].as_str())),
        "codex.discover" => to_value(session::discover_session_id(&path("root"), &string("cwd"), number("sinceMs"), input["skewMs"].as_f64().unwrap_or(5000.0)))?,
        "codex.rolloutPath" => to_value(session::rollout_path(&path("root"), &string("id")).map(|p| p.to_string_lossy().into_owned()))?,
        "codex.subagentChanges" => to_value(session::read_subagent_file_changes(&path("root"), &string("sessionId"), number("sinceMs")))?,
        "codex.scan" => {
            let host = FakeHost::default();
            let project_id = |p: &str| format!("id:{p}");
            let mut opts = ScanOptions::new(path("sessionsDir"), &project_id);
            opts.now_ms = number("now");
            opts.active_ms = input["activeMs"].as_f64().unwrap_or(external::DEFAULT_ACTIVE_MS);
            opts.window_ms = input["windowMs"].as_f64().unwrap_or(external::DEFAULT_WINDOW_MS);
            opts.limit = input["limit"].as_u64().map_or(200, |l| l as usize);
            opts.known = input["known"].as_array().into_iter().flatten().filter_map(text).collect();
            opts.candidate_paths = input["candidates"].as_array().into_iter().flatten().filter_map(text).collect();
            to_value(external::scan_sessions(&host, &opts))?
        }
        "codex.loginIdentity" => to_value(login_watch::login_identity(&path("path")))?,
        "codex.authPath" => login_watch::auth_path(env).to_string_lossy().into_owned().into(),
        // Each step writes the file, then remembers or checks.
        "codex.loginWatch" => {
            let host = FakeHost::new(json!({ "hold": { "window": null } }));
            let watch = login_watch::LoginWatch::default();
            let file = path("path");
            let mut out = Vec::new();
            for step in input["steps"].as_array().into_iter().flatten() {
                match step["write"].as_str() {
                    Some(body) => std::fs::write(&file, body).map_err(|e| e.to_string())?,
                    None => {
                        let _ = std::fs::remove_file(&file);
                    }
                }
                out.push(if step["do"] == "remember" {
                    watch.remember(&file);
                    Value::Null
                } else {
                    Value::Bool(watch.release_if_changed(&host, 1, &file))
                });
            }
            Value::Array(out)
        }
        "codex.usageWatch" => {
            let host = FakeHost::new(input.clone());
            json!(usage_watch::release_if_usage_freed(&host, number("nowMs") as i64))
        }
        "codex.turns" => turns(input).await?,
        "codex.complete" => {
            let host = FakeHost::new(input["host"].clone());
            let provider = provider_of(&input, &host);
            let messages: Vec<ChatMessage> = serde_json::from_value(input["messages"].clone()).map_err(|e| e.to_string())?;
            let options: CompletionOptions = serde_json::from_value(input["options"].clone()).unwrap_or_default();
            to_value(provider.complete(messages, options).await.map_err(|e| e.0)?)?
        }
        "codex.status" => {
            let host = FakeHost::new(input["host"].clone());
            let provider = provider_of(&input, &host);
            let diagnostic = provider.diagnose().await;
            json!({
                "diagnostic": diagnostic,
                "models": provider.list_models().await.and_then(Result::ok),
                "windows": provider.model_context_windows(),
                "info": Value::Object(provider.model_info()),
                "completionModel": provider.completion_model(&CompletionOptions::default()),
                "capabilities": provider.capabilities(),
                "strategy": provider.context_strategy(),
            })
        }
        _ => return Err(format!("unknown op {op}")),
    })
}
