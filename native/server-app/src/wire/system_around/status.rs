//! `server/routes/status.ts` and the two reads of the load screen
//! (`routes/screen.ts`): what the status bar, the user card and a paired screen
//! poll. Every figure is asked to the area that measures it; what nobody
//! installed is left out or zero, never made up.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::RawQuery;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_capacity::api::CapacityMeter;
use topics_server_core::js::{self, now_ms};
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_fleet::api::processes::server_spawn_counts;
use topics_server_fleet::machine::host::load_averages;
use topics_server_machine::stale::{Read, Stale};
use topics_server_metering::machine::fleet::Fleet;
use topics_server_metering::money::api::unknown_priced_models;
use topics_server_providers::registry::registry::Registry;
use topics_server_shared::services::profile_stats::PresenceCounts;
use topics_server_terminals::live::Terminals;

use crate::wire::fleet::processes::Readouts;
use crate::App;

/// How long the hub may take to say what its machines are doing.
const HUB_TIMEOUT: Duration = Duration::from_secs(5);

/// The summary is polled every few seconds: a 2 s old count is still the present.
const PRESENCE_TTL: Duration = Duration::from_secs(2);
const PRESENCE_TIMEOUT: Duration = Duration::from_secs(10);

/// `computePresenceCounts`, as the status bar and the Discord card read it:
/// the last count at once, refreshed behind, with its age when it is old.
async fn presence(app: Arc<App>, cache: Arc<Stale<PresenceCounts>>) -> Response {
    // The first count is waited for: off the threads that move bytes.
    let read = tokio::task::spawn_blocking(move || cache.get(move || super::jobs::presence_counts(&app))).await.ok().flatten();
    match read {
        Some(read) => Reply::json(presence_body(&read)),
        None => Reply::error(500, "the presence counts could not be read"),
    }
}

fn presence_body(read: &Read<PresenceCounts>) -> Value {
    let c = &read.value;
    let mut body = json!({
        "openSessions": c.open_sessions as i64,
        "externalSessions": c.external_sessions as i64,
        "externalWorking": c.external_working as i64,
        "workingSessions": c.working_sessions as i64,
        "activeTasks": c.active_tasks as i64,
        "focusProject": c.focus_project,
    });
    if read.stale {
        body["stale"] = json!(true);
        body["ageMs"] = json!(read.age.as_millis() as u64);
    }
    body
}

/// The figures that need a blocking read: the fleet's table and the machine.
struct Measured {
    fleet: Value,
    machine: Value,
    topics: (i64, i64),
}

fn measure(app: &App) -> Measured {
    let fleet = app.services.find::<Fleet>().map_or(Value::Null, |f| f.usage());
    let machine = app.services.find::<CapacityMeter>().and_then(|m| serde_json::to_value(m.machine_shares()).ok());
    let topics = app.ctx.db.read_blocking(|db| {
        Ok(db.query_row("SELECT COUNT(*), SUM(CASE WHEN archived = 1 THEN 0 ELSE 1 END) FROM topics", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0)))
        }))
    });
    Measured {
        fleet,
        machine: machine.unwrap_or_else(|| json!({ "machineCpuPct": null, "machineMemPct": null })),
        topics: topics.ok().and_then(Result::ok).unwrap_or((0, 0)),
    }
}

async fn status(app: Arc<App>, started_at: i64) -> Response {
    let measuring = app.clone();
    let Ok(measured) = tokio::task::spawn_blocking(move || measure(&measuring)).await else {
        return Reply::error(500, "the status could not be read");
    };
    let connected = app.services.find::<Registry>().and_then(|r| r.default_provider().ok()).is_some_and(|p| p.connected());
    let supported = !measured.fleet.is_null() && measured.fleet["supported"] != json!(false);
    let memory = measured.fleet["roots"].as_array().into_iter().flatten().find(|r| r["kind"] == "server").map_or(json!(0), |r| r["memoryMB"].clone());

    let mut server = Map::new();
    server.insert("uptimeMs".into(), json!(now_ms() - started_at));
    server.insert("startedAt".into(), json!(js::iso_time(started_at)));
    server.insert("memoryMB".into(), memory);
    // There is no JavaScript heap here: the two stay in the shape, at zero.
    server.insert("heapUsedMB".into(), json!(0));
    server.insert("heapTotalMB".into(), json!(0));
    if supported {
        server.insert("fleet".into(), measured.fleet);
    }
    server.insert("devReload".into(), json!(dirs::state_dir(&app.root).join("topics-dev.json").exists()));
    server.insert("unpricedModels".into(), json!(unknown_priced_models()));
    if let Some(terminals) = app.services.find::<Terminals>() {
        server.insert("ptyBridge".into(), terminals.bridge_status());
    }
    // This process is what answers on the public port.
    server.insert("rustFront".into(), json!("serving"));
    let (native_git, native_file_tree) = topics_server_files::native_snapshots();

    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let loads = load_averages();
    let loaded = loads.iter().any(|l| *l > 0.0);
    let [load1, load5, load15] = loads.map(|v| (v * 100.0).round() / 100.0);
    let stream_keys = super::jobs::route_sessions(&app);
    let (contexts, sockets) = app.services.find::<topics_server_browser::socket::PaneHub>().map_or((0, 0), |h| h.counts());
    let clients = app.services.find::<topics_server_hub::local::LocalHub>().map_or(0, |h| h.client_count());

    Reply::json(json!({
        "timestamp": js::iso_time(now_ms()),
        "machine": measured.machine,
        "gateway": {
            "online": connected,
            "status": if connected { "online" } else { "offline" },
            "latencyMs": 0,
            "lastCheckedAt": js::iso_time(now_ms()),
        },
        "server": server,
        "cpu": {
            "cores": cores,
            "loadAvg1": load1,
            "loadAvg5": load5,
            "loadAvg15": load15,
            "loadPercent": if loaded { json!((load1 / cores as f64 * 100.0).round() as i64) } else { Value::Null },
        },
        "connections": {
            "wsClients": clients,
            "browserWsContexts": contexts,
            "browserWsSockets": sockets,
            "activeStreams": stream_keys.len(),
            "streamKeys": stream_keys,
        },
        "topics": { "activeCount": measured.topics.1, "totalCount": measured.topics.0 },
        "cronJobs": { "enabled": 0, "disabled": 0, "total": 0 },
        "sessions": { "total": 0, "byType": {} },
        "processSpawns": server_spawn_counts(None),
        "nativeGit": native_git,
        "nativeFileTree": native_file_tree,
    }))
}

fn wanted_machine(raw: Option<String>) -> Option<String> {
    let raw = raw.unwrap_or_default();
    let value = raw.split('&').find_map(|pair| pair.strip_prefix("machine="))?;
    topics_server_usage::js::decode_uri_component(value).filter(|v| !v.is_empty())
}

/// `Response.json` with `no-store`, as the two screen routes answer.
fn screen_json(body: &Value) -> Response {
    ([(header::CONTENT_TYPE, "application/json;charset=utf-8"), (header::CACHE_CONTROL, "no-store")], js::stringify(body)).into_response()
}

/// `machinesForScreen`: a screen sits where no secret should be, so only each
/// machine's state and gauges leave this computer.
fn machines_for_screen(raw: &Value) -> Value {
    let Some(machines) = raw.as_array() else { return Value::Null };
    let text = |v: &Value| v.as_str().map_or(Value::Null, |s| json!(s));
    let gauge = |g: &Value| {
        json!({
            "key": g["key"].as_str().unwrap_or(""),
            "name": g["name"].as_str().unwrap_or(""),
            "pct": if g["pct"].is_number() { g["pct"].clone() } else { Value::Null },
            "note": text(&g["note"]),
            "history": if g["history"].is_array() { g["history"].clone() } else { json!([]) },
        })
    };
    let machine = |m: &Value| {
        let metrics: Vec<Value> = m["metrics"].as_array().into_iter().flatten().filter(|g| g.is_object()).map(gauge).collect();
        json!({ "local": m["local"] == json!(true), "state": text(&m["state"]), "metrics": metrics })
    };
    Value::Array(machines.iter().filter(|m| m.is_object()).map(machine).collect())
}

/// `null` when there is no hub or it does not answer, never an empty list.
async fn hub_machines() -> Value {
    let Some(base) = super::bridge::Upstream::Hub.base() else { return Value::Null };
    let answered = async {
        let response = super::bridge::client()?.get(format!("{base}/api/machines")).timeout(HUB_TIMEOUT).send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        serde_json::from_slice::<Value>(&response.bytes().await.ok()?).ok()
    };
    answered.await.map_or(Value::Null, |raw| machines_for_screen(&raw))
}

/// `remoteReportOf`: the jobs the paired machine lists and the load of the
/// processes it flags as sent work, one figure for all of them.
fn remote_report(answer: &Value) -> Value {
    let machine = answer["machine"]["name"].as_str().filter(|n| !n.is_empty());
    let readout = &answer["readout"];
    let jobs: Vec<Value> = readout["screen"]["jobs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|j| json!({ "project": j["project"], "repo": j["repo"], "what": j["what"].as_str().unwrap_or(""), "who": j["who"], "since": j["since"] }))
        .collect();
    if jobs.is_empty() {
        return json!({ "machine": machine, "jobs": [], "load": { "memMB": null, "cpuPct": null } });
    }
    let sent: Vec<&Value> = readout["procs"].as_array().into_iter().flatten().filter(|p| p["job"] == json!(true)).collect();
    let cores = readout["cores"].as_f64().filter(|c| *c > 0.0);
    let cpu: Option<f64> = sent.iter().any(|p| p["cpuPct"].is_number()).then(|| sent.iter().filter_map(|p| p["cpuPct"].as_f64()).sum());
    let memory: Option<f64> = (!sent.is_empty()).then(|| sent.iter().filter_map(|p| p["memMB"].as_f64()).sum());
    json!({
        "machine": machine,
        "jobs": jobs,
        // On the machine's own 0-100 scale, like every other CPU figure.
        "load": { "memMB": memory, "cpuPct": cpu.zip(cores).map(|(cpu, cores)| cpu / cores) },
    })
}

async fn screen_data(app: Arc<App>, wanted: Option<String>) -> Response {
    let Some(readouts) = app.services.find::<Readouts>() else { return Reply::error(501, "not wired: machine readout") };
    let (readout, machines) = tokio::join!(readouts.answer(wanted), hub_machines());
    screen_json(&json!({ "readout": readout, "machines": machines }))
}

async fn screen_sessions(app: Arc<App>, wanted: Option<String>) -> Response {
    let remote = match (wanted, app.services.find::<Readouts>()) {
        (Some(wanted), Some(readouts)) => Some(remote_report(&readouts.answer(Some(wanted)).await)),
        _ => None,
    };
    match tokio::task::spawn_blocking(move || crate::wire::usage::consumption_with(&app, remote.as_ref())).await {
        Ok(Ok(answer)) => screen_json(&answer),
        Ok(Err(error)) => {
            eprintln!("[screen] {error}");
            Reply::error(500, "the consumption could not be read")
        }
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    // The router is built once, at boot: the server's start.
    let started_at = now_ms();
    let (counting, reading, slow, live) = (app.clone(), app.clone(), app.clone(), app.clone());
    let counts = Arc::new(Stale::new(PRESENCE_TTL, PRESENCE_TIMEOUT));
    Router::new()
        .route("/api/system/presence", get(move || presence(counting.clone(), counts.clone())))
        .route("/api/system/status", get(move || status(reading.clone(), started_at)))
        .route("/api/system/screen-data", get(move |RawQuery(raw): RawQuery| screen_data(slow.clone(), wanted_machine(raw))))
        .route("/api/system/screen-sessions", get(move |RawQuery(raw): RawQuery| screen_sessions(live.clone(), wanted_machine(raw))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_old_presence_count_says_so_with_its_age() {
        let counts = PresenceCounts { open_sessions: 3.0, working_sessions: 1.0, active_tasks: 2.0, focus_project: json!("p"), external_sessions: 4.0, external_working: 1.0 };
        let read = |stale| presence_body(&Read { value: counts.clone(), stale, age: Duration::from_millis(2_500) });
        let fresh = json!({ "openSessions": 3, "externalSessions": 4, "externalWorking": 1, "workingSessions": 1, "activeTasks": 2, "focusProject": "p" });
        assert_eq!(read(false), fresh);
        let mut old = fresh;
        old["stale"] = json!(true);
        old["ageMs"] = json!(2_500);
        assert_eq!(read(true), old);
    }

    #[test]
    fn a_screen_gets_gauges_and_nothing_else_of_a_machine() {
        let raw = json!([{ "local": true, "state": "ok", "processes": ["x"], "metrics": [{ "key": "cpu", "name": "CPU", "pct": 3, "secret": 1 }] }, 7]);
        assert_eq!(
            machines_for_screen(&raw),
            json!([{ "local": true, "state": "ok", "metrics": [{ "key": "cpu", "name": "CPU", "pct": 3, "note": null, "history": [] }] }])
        );
        assert_eq!(machines_for_screen(&json!({})), Value::Null);
    }

    #[test]
    fn a_paired_machine_reports_its_jobs_and_the_load_sent_to_it() {
        let answer = json!({ "machine": { "name": "n" }, "readout": { "cores": 4, "screen": { "jobs": [{ "what": "tests" }] },
            "procs": [{ "job": true, "cpuPct": 100.0, "memMB": 10.0 }, { "job": false, "cpuPct": 50.0, "memMB": 99.0 }] } });
        let report = remote_report(&answer);
        assert_eq!(report["load"], json!({ "memMB": 10.0, "cpuPct": 25.0 }));
        assert_eq!(report["jobs"][0]["what"], "tests");
        assert_eq!(remote_report(&json!({ "readout": null }))["jobs"], json!([]));
    }
}
