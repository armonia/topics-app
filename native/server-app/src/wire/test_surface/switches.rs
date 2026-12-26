//! The switches a test flips on the running server: each one calls what
//! production calls, only the reading that cannot be produced here is staged.

use std::process::{Command, Stdio};
use std::sync::Arc;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Router};
use serde_json::{json, Value};
use topics_server_capacity::api::DispatchHold;
use topics_server_chat::resume::stale_stream_sweep::{set_bench_stale_tick, set_bench_stale_timeout};
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_fleet::api::commands::{Commands, NewShell};
use topics_server_native_agent::access::usage_window::{Usage, Window};
use topics_server_native_agent::access::Access;
use topics_server_native_agent::subagent::types::Phase;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_providers::core::procs::{clear_session_cli_pid, set_session_cli_pid};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::registry::ports::Pricing;
use topics_server_providers::registry::small::{TurnUsage, NATIVE_USAGE};
use topics_server_providers::registry::Registry;
use topics_server_shared::server::provider_hold::{HoldRequest, ProviderHolds};
use topics_server_shared::server::swap_freeze_hold::SwapFreezeHold;
use topics_server_system_around::processes::live_work::set_bench_ended_ttl;
use topics_server_system_around::product::text::{set_route_fault, RouteFault};

use super::{body_of, refuse, lock, text, Left};
use crate::App;

type Wired = Extension<Arc<App>>;

pub(super) fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/test/system/pty-bridge", post(pty_bridge))
        .route("/api/test/route-fault", post(route_fault))
        .route("/api/test/swap-freeze", post(swap_freeze))
        .route("/api/test/mac-memory-pressure", post(mac_memory_pressure))
        .route("/api/test/stale-stream-clock", post(stale_stream_clock))
        .route("/api/test/live-work-ttl", post(live_work_ttl))
        .route("/api/test/subagent-phase", post(subagent_phase))
        .route("/api/test/sweep-ended-children", post(sweep_ended_children))
        .route("/api/test/dispatch-hold", post(dispatch_hold))
        .route("/api/test/native-runtime", post(native_runtime))
        .route("/api/test/reasoning-helper", post(reasoning_helper))
        .route("/api/test/plan-usage", post(plan_usage))
        .route("/api/test/provider-hold", post(provider_hold))
        .route("/api/test/background-shell", post(background_shell))
        .route("/api/test/session-usage", post(session_usage))
}

fn ok() -> Response {
    Reply::json(json!({ "ok": true }))
}

fn not_wired(what: &str) -> Response {
    refuse(500, &format!("not wired: {what}"))
}

async fn pty_bridge(Extension(app): Wired, body: Bytes) -> Response {
    let path = match body_of(&body).get("socketPath") {
        Some(Value::String(path)) => Some(path.clone()),
        Some(Value::Null) => None,
        _ => return refuse(400, "socketPath must be a string or null"),
    };
    crate::wire::system_around::set_pty_bridge_socket(&app, path.clone());
    Reply::json(json!({ "ok": true, "socketPath": path }))
}

async fn route_fault(body: Bytes) -> Response {
    let body = body_of(&body);
    let Some(delay_ms) = body["delayMs"].as_f64().filter(|ms| *ms > 0.0) else {
        set_route_fault(None);
        return Reply::json(json!({ "ok": true, "armed": null }));
    };
    let path_prefix = text(&body, "pathPrefix").unwrap_or_else(|| "/api/topics".into());
    set_route_fault(Some(RouteFault { delay_ms, path_prefix: path_prefix.clone() }));
    Reply::json(json!({ "ok": true, "armed": { "delayMs": body["delayMs"], "pathPrefix": path_prefix } }))
}

/// Frozen trees through the real publisher; `{ views: [] }` is a thaw.
async fn swap_freeze(Extension(app): Wired, body: Bytes) -> Response {
    let views = body_of(&body)["views"].as_array().cloned().unwrap_or_default();
    let count = views.len();
    let Some(hold) = app.services.find::<SwapFreezeHold>() else { return not_wired("SwapFreezeHold") };
    hold.set_injected_swap_freeze_views(views);
    hold.announce_swap_freeze();
    Reply::json(json!({ "ok": true, "views": count }))
}

async fn mac_memory_pressure(Extension(app): Wired, body: Bytes) -> Response {
    let reading = body_of(&body)["reading"].clone();
    Reply::json(crate::wire::capacity::stage_mac_reading(&app, reading.is_object().then_some(reading)))
}

async fn stale_stream_clock(body: Bytes) -> Response {
    let body = body_of(&body);
    let timeout = body["timeoutMs"].as_i64().filter(|ms| *ms > 0);
    let tick = body["tickMs"].as_i64().filter(|ms| *ms >= 100);
    set_bench_stale_timeout(timeout);
    set_bench_stale_tick(tick);
    Reply::json(json!({ "ok": true, "timeoutMs": timeout, "tickMs": tick }))
}

async fn live_work_ttl(body: Bytes) -> Response {
    let ttl = body_of(&body)["ttlMs"].as_i64().filter(|ms| *ms > 0);
    set_bench_ended_ttl(ttl);
    Reply::json(json!({ "ok": true, "ttlMs": ttl }))
}

async fn subagent_phase(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let phase = match body["phase"].as_str() {
        Some("waiting-prompt") => Some(Phase::WaitingPrompt),
        Some("working") => Some(Phase::Working),
        Some("waiting-results") => Some(Phase::WaitingResults),
        Some("finished") => Some(Phase::Finished),
        _ => None,
    };
    let (Some(id), Some(phase)) = (text(&body, "id"), phase) else {
        return refuse(400, "id and a known phase required");
    };
    if let Some(natives) = app.services.find::<NativeSubagents>() {
        natives.runtime().set_child_phase(&id, phase);
    }
    crate::wire::terminals::broadcast_roster(&app);
    ok()
}

async fn sweep_ended_children(Extension(app): Wired, body: Bytes) -> Response {
    let ahead = body_of(&body)["aheadMs"].as_i64().filter(|ms| *ms > 0).unwrap_or(0);
    let archived = tokio::task::spawn_blocking(move || {
        app.services.find::<NativeSubagents>().map(|natives| natives.archive_ended_child_chats(Some(now_ms() + ahead)))
    })
    .await;
    Reply::json(json!({ "ok": true, "archived": archived.ok().flatten().unwrap_or(0) }))
}

async fn dispatch_hold(Extension(app): Wired, body: Bytes) -> Response {
    let ms = body_of(&body)["ms"].as_f64().unwrap_or(0.0);
    let Some(hold) = app.services.find::<DispatchHold>() else { return not_wired("DispatchHold") };
    // Whole milliseconds, written without a fraction as JS writes them.
    let until = hold.hold(ms, now_ms() as f64) as i64;
    Reply::json(json!({ "ok": true, "until": until }))
}

/// Registers (or removes) the native runtime on a server that is already up.
async fn native_runtime(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let done = tokio::task::spawn_blocking(move || {
        let registry = app.services.find::<Registry>().ok_or("not wired: Registry".to_string())?;
        if body["on"].as_bool() != Some(true) {
            registry.remove("topics");
            return Ok(false);
        }
        let config = ProviderConfig::new("native").with("defaultWorkspace", text(&body, "workspace"));
        registry.register(&config).map(|provider| provider.connected())
    })
    .await;
    match done {
        Ok(Ok(connected)) => Reply::json(json!({ "ok": true, "connected": connected })),
        Ok(Err(error)) => refuse(500, &error),
        Err(error) => refuse(500, &error.to_string()),
    }
}

async fn reasoning_helper(Extension(app): Wired, body: Bytes) -> Response {
    let path = body_of(&body)["path"].as_str().map(str::to_string);
    let done = tokio::task::spawn_blocking(move || crate::wire::system_around::set_reasoning_helper(&app, path)).await;
    match done {
        Ok(()) => ok(),
        Err(error) => refuse(500, &error.to_string()),
    }
}

/// The plan's window as the CLI would have reported it.
async fn plan_usage(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let (Some(access), Some(holds)) = (app.services.find::<Access>(), app.services.find::<ProviderHolds>()) else {
        return not_wired("Access and ProviderHolds");
    };
    if body["clear"].as_bool() == Some(true) {
        holds.clear_plan_usage();
        holds.clear_provider_hold(None);
        holds.reset_claude_early_stop_lift();
        return Reply::json(json!({ "ok": true, "cleared": true }));
    }
    let window = |key: &str| Some(Window { utilization: body[key]["utilization"].as_f64()?, resets_at_ms: body[key]["resetsAtMs"].as_f64() });
    access.usage.observe_plan_usage(Some(&Usage { five_hour: window("fiveHour"), seven_day: window("sevenDay") }), now_ms());
    ok()
}

async fn provider_hold(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let provider = if body["provider"] == "codex" { "codex" } else { "claude" };
    let Some(holds) = app.services.find::<ProviderHolds>() else { return not_wired("ProviderHolds") };
    if body["clear"].as_bool() == Some(true) {
        holds.clear_provider_hold(Some(provider));
        return Reply::json(json!({ "ok": true, "cleared": true }));
    }
    let Some(until_ms) = body["untilMs"].as_f64() else { return refuse(400, "untilMs required") };
    let window = text(&body, "window").unwrap_or_else(|| "usage_limit".into());
    holds.set_provider_hold(HoldRequest { until_ms, window: &window, reason: "e2e", provider: Some(provider) }, now_ms() as f64);
    ok()
}

/// A shell the CLI left in the background: the start when `command` is there,
/// its output and end otherwise.
async fn background_shell(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let (Some(session), Some(shell)) = (text(&body, "sessionKey"), text(&body, "shellId")) else {
        return refuse(400, "sessionKey and shellId required");
    };
    let done = tokio::task::spawn_blocking(move || {
        let commands = app.services.find::<Commands>()?;
        if let Some(command) = text(&body, "command") {
            // A live parent, or the sweep closes the shell at its first round: this server.
            set_session_cli_pid(&session, Some(std::process::id()));
            if let Some(left) = app.services.find::<Left>() {
                lock(&left.cli_keys).insert(session.clone());
            }
            let cwd = text(&body, "cwd").unwrap_or_else(|| std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default());
            commands.register_background_shell(NewShell {
                session_key: session.clone(),
                topic_id: text(&body, "topicId"),
                shell_id: shell.clone(),
                command,
                cwd,
                owner_pid: None,
                output_path: None,
            });
        }
        let (output, status, exit) = (body["output"].as_str(), body["status"].as_str(), body["exitCode"].as_i64());
        if output.is_some() || status.is_some() || exit.is_some() {
            commands.note_background_shell_output(&session, &shell, output, status, exit);
        }
        Some(format!("shell:{session}:{shell}"))
    })
    .await;
    match done {
        Ok(Some(id)) => Reply::json(json!({ "ok": true, "processId": id })),
        _ => not_wired("server-fleet::Commands"),
    }
}

struct Prices;

impl Pricing for Prices {
    fn output_rates(&self, model: &str) -> Option<(f64, Option<f64>)> {
        topics_server_metering::money::pricing::model_price(model).map(|p| (p.output, p.fast.map(|r| r.output)))
    }

    fn api_call_cost_usd(&self, model: Option<&str>, turn: &TurnUsage) -> Option<f64> {
        let call = json!({ "input": turn.input, "output": turn.output, "cacheRead": turn.cache_read, "cacheWrite": turn.cache_write, "cacheWrite1h": turn.cache_write_1h });
        topics_server_metering::money::pricing::api_call_cost_usd(model, &call)
    }
}

/// The tokens of a model round and, with `spawn`, a real CLI process of the session's own.
async fn session_usage(Extension(app): Wired, body: Bytes) -> Response {
    let body = body_of(&body);
    let Some(session) = text(&body, "sessionKey") else { return refuse(400, "sessionKey required") };
    let Some(left) = app.services.find::<Left>() else { return not_wired("test surface") };
    if body["stop"].as_bool() == Some(true) {
        let child = lock(&left.children).remove(&session);
        let stopped = child.is_some();
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
        clear_session_cli_pid(&session);
        return Reply::json(json!({ "ok": true, "stopped": stopped }));
    }
    if body["spawn"].as_bool() == Some(true) && !lock(&left.children).contains_key(&session) {
        let hold = body["holdMB"].as_f64().unwrap_or(0.0).floor().clamp(0.0, 2048.0);
        let burn = body["burnPct"].as_f64().unwrap_or(0.0).floor().clamp(0.0, 90.0);
        let script = format!("const b=Buffer.alloc({hold}*1048576,1);setInterval(()=>{{const t=Date.now();while(Date.now()-t<{burn});}},100);void b;");
        match Command::new("bun").args(["-e", &script]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
            Ok(child) => {
                set_session_cli_pid(&session, Some(child.id()));
                lock(&left.cli_keys).insert(session.clone());
                lock(&left.children).insert(session.clone(), child);
            }
            Err(error) => return refuse(500, &error.to_string()),
        }
    }
    let count = |key: &str| body[key].as_f64().unwrap_or(0.0);
    let usage = TurnUsage { input: count("input"), output: count("output"), cache_read: count("cacheRead"), cache_write: 0.0, cache_write_1h: 0.0 };
    if usage.input != 0.0 || usage.output != 0.0 || usage.cache_read != 0.0 {
        NATIVE_USAGE.record(&session, usage, body["model"].as_str(), &Prices);
    }
    let pid = lock(&left.children).get(&session).map(std::process::Child::id);
    Reply::json(json!({ "ok": true, "pid": pid }))
}
