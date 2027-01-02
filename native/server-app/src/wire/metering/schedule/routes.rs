//! `routes/scheduled-jobs.ts` and `routes/cron.ts` on the wire.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use axum::extract::Request;
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, MethodRouter};
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::{Ctx, Reply};
use topics_server_metering::schedule::cron_cli::{sync_cron_runs, SpawnCronCli};
use topics_server_metering::schedule::jobs::Verdict;
use topics_server_metering::schedule::ports::{CronCli, CronCliError, ScheduleRouteHost};
use topics_server_metering::schedule::routes::{CronRouter, RouteRequest, ScheduledJobsRouter};
use topics_server_metering::schedule::store::job_row;

use super::channel_jobs::Channels;
use super::channel_settle::Change;
use super::ports::{connected_models, RouteHost};
use super::{lock, process_env, unsigned, Schedule};

const MAX_BODY: usize = 1024 * 1024;

pub type SyncAnswer = (u16, Value);

pub fn router(schedule: Arc<Schedule>) -> Router<Ctx> {
    let jobs = || -> MethodRouter<Ctx> {
        let schedule = schedule.clone();
        any(move |req: Request| answer(schedule, req))
    };
    Router::new()
        .route("/api/scheduled-jobs", jobs())
        .route("/api/scheduled-jobs/", jobs())
        .route("/api/scheduled-jobs/{*rest}", jobs())
        .route("/api/cron/{*rest}", jobs())
        .route("/api/system/power", power(schedule.clone()))
}

/// The wake half of `routes/system-health.ts`: any other method is Bun's plain 404.
fn power(schedule: Arc<Schedule>) -> MethodRouter<Ctx> {
    any(move |req: Request| {
        let status = lock(&schedule.wake_status).clone();
        async move {
            match *req.method() {
                Method::GET => Reply::json(json!({ "scheduleWake": status })),
                _ => (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain;charset=utf-8")], "Not Found").into_response(),
            }
        }
    })
}

/// `URLSearchParams`: `+` is a space and a broken escape stays as written.
fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let (mut out, mut at) = (Vec::with_capacity(bytes.len()), 0);
    while at < bytes.len() {
        let hex = |b: u8| char::from(b).to_digit(16);
        match bytes[at] {
            b'+' => out.push(b' '),
            b'%' => match (bytes.get(at + 1).copied().and_then(hex), bytes.get(at + 2).copied().and_then(hex)) {
                (Some(high), Some(low)) => {
                    out.push((high * 16 + low) as u8);
                    at += 2;
                }
                _ => out.push(b'%'),
            },
            other => out.push(other),
        }
        at += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_pairs(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(name), decode(value))
        })
        .collect()
}

/// `jarvis-channels`, looked up on the augmented PATH at every call.
pub struct Cli {
    home: std::path::PathBuf,
}

fn search_path(env: &std::collections::BTreeMap<String, String>, home: &Path) -> String {
    let pairs: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let platform = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
    topics_server_agents_around::terminals::pty_bridge_platform::augmented_path(&pairs, &home.to_string_lossy(), platform).value
}

fn program_on(path: &str) -> Option<String> {
    topics_server_agents_around::machine::cli_bin::which("jarvis-channels", &|name| (name == "PATH").then(|| path.to_string()))
}

/// The program of the channels service, where this server finds it.
pub(super) fn channels_program(home: &Path) -> Option<String> {
    program_on(&search_path(&process_env(), home))
}

impl CronCli for Cli {
    fn call(&self, args: &[&str]) -> Result<String, CronCliError> {
        let mut env = process_env();
        let path = search_path(&env, &self.home);
        let bin = program_on(&path);
        env.insert("PATH".into(), path);
        SpawnCronCli { bin, env }.call(args)
    }
}

/// One sync at a time; whoever waited for one gets its answer.
pub fn sync_once(schedule: &Schedule) -> SyncAnswer {
    let seen = lock(&schedule.cron_sync).0;
    static RUNNING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _running = lock(&RUNNING);
    if let (done, Some(answer)) = &*lock(&schedule.cron_sync) {
        if *done != seen {
            return answer.clone();
        }
    }
    let cli = Cli { home: schedule.db.ctx.home.clone() };
    // A connection of its own: the scheduler can take long to answer.
    let synced = schedule.db.open().and_then(|db| sync_cron_runs(&db, &cli));
    let answer = match synced {
        Ok(Ok((inserted, fetched))) => (200, json!({ "ok": true, "inserted": inserted, "jobsFetched": fetched })),
        Ok(Err(message)) => (502, json!({ "error": format!("Scheduler error: {message}") })),
        Err(error) => (500, json!({ "error": error })),
    };
    let mut last = lock(&schedule.cron_sync);
    *last = (last.0 + 1, Some(answer.clone()));
    answer
}

/// `conditionalJson`: an `ETag` of the body, a 304 when the caller already holds it. Exposed,
/// because the desktop shell reads the API cross-origin.
fn revalidated(body: &Value, if_none_match: Option<&str>) -> Response {
    let body = topics_server_core::js::stringify(body);
    let tag = topics_server_tasks_api::etag_of(body.as_bytes());
    let headers = [
        (header::CONTENT_TYPE, "application/json".to_string()),
        (header::CACHE_CONTROL, "no-store".to_string()),
        (header::ACCESS_CONTROL_EXPOSE_HEADERS, "ETag".to_string()),
        (header::ETAG, tag.clone()),
    ];
    let unchanged = if_none_match == Some(tag.as_str());
    let (status, body) = if unchanged { (StatusCode::NOT_MODIFIED, String::new()) } else { (StatusCode::OK, body) };
    (status, headers, body).into_response()
}

/// Where the person let agents start jobs (`agentJobs: auto`), what this
/// request would start without their signature is judged here. The second answer
/// is false when the reviewer was silent.
async fn judged(schedule: &Arc<Schedule>, host: RouteHost, path: &str, query: &[(String, String)]) -> (RouteHost, bool) {
    let (me, path, query) = (schedule.clone(), path.to_owned(), query.to_vec());
    let prepared = tokio::task::spawn_blocking(move || {
        if me.jobs.hooks.agent_job_mode() != "auto" || host.verified_person() {
            return (host, None);
        }
        let author = host.author();
        let Some(app) = me.app.upgrade() else { return (host, None) };
        let production = crate::wire::fleet::processes::refusal::production_root(&app.root);
        let channels = Channels::of(&app);
        let request = RouteRequest { method: &host.method, path: &path, query: &query, body: &host.body };
        let router = ScheduledJobsRouter { jobs: &me.jobs, starts: &me.engine, host: &host };
        let prepared = me.db.run(|db| {
            Ok(router.pending_start(db, &request).map(|subject| {
                let policy = author.as_deref().and_then(|a| unsigned::author_policy(db, a));
                unsigned::prepare(db, subject, policy, production.clone(), &channels)
            }))
        });
        let prepared = prepared.unwrap_or_else(|error| {
            eprintln!("[schedule] a start could not be judged: {error}");
            None
        });
        (host, prepared)
    })
    .await;
    let (mut host, prepared) = match prepared {
        Ok(done) => done,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    };
    let mut answered = true;
    if let (Some(prepared), Some(app)) = (prepared, schedule.app.upgrade()) {
        let (verdict, said) = unsigned::judge(prepared, |prompt| async move { crate::wire::chat_api::approvals::ask_reviewer(&app, prompt).await }).await;
        (host.start, answered) = (Some(verdict), said);
    }
    (host, answered)
}

/// A change nobody signed, made by this server as an agent would ask for it: judged,
/// then served. False when it was left for later and nothing was written.
pub(super) async fn change_unsigned(schedule: &Arc<Schedule>, change: &Change) -> bool {
    let path = format!("/api/scheduled-jobs/{}", change.job_id);
    let body = change.body.to_string().into_bytes();
    let host = RouteHost { app: schedule.app.clone(), method: "PATCH".into(), target: path.clone(), headers: HeaderMap::new(), body: body.clone(), verdict: OnceLock::new(), models: Vec::new(), start: None };
    let (mut host, answered) = judged(schedule, host, &path, &[]).await;
    if !answered {
        return false;
    }
    // A refused text stops the job as a doubtful one does: neither it nor the one before it runs.
    if let Some(start) = host.start.as_mut().filter(|start| start.verdict == Verdict::Deny) {
        start.verdict = Verdict::Flag;
    }
    let (me, job_id, updated_at) = (schedule.clone(), change.job_id.clone(), change.updated_at.clone());
    let served = tokio::task::spawn_blocking(move || {
        let request = RouteRequest { method: "PATCH", path: &path, query: &[], body: &body };
        let router = ScheduledJobsRouter { jobs: &me.jobs, starts: &me.engine, host: &host };
        me.db.run(|db| match job_row(db, &job_id)? {
            Some(row) if row.updated_at == updated_at => router.handle(db, &request).map(|_| true),
            _ => Ok(false),
        })
    })
    .await;
    schedule.after_tick();
    match served {
        Ok(Ok(done)) => done,
        Ok(Err(error)) => {
            eprintln!("[schedule] the job {} of the channels keeps what it had: {error}", change.job_id);
            false
        }
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

async fn answer(schedule: Arc<Schedule>, req: Request) -> Response {
    let method = req.method().as_str().to_owned();
    let path = req.uri().path().to_owned();
    let query = query_pairs(req.uri().query().unwrap_or_default());
    let target = req.uri().path_and_query().map_or_else(|| path.clone(), |p| p.as_str().to_owned());
    let headers = req.headers().clone();
    let Ok(body) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else { return Reply::error(413, "Payload Too Large") };
    let me = schedule.clone();
    let conditional = method == "GET" && path == "/api/scheduled-jobs";
    let if_none_match = headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let jobs = !path.starts_with("/api/cron/");
    // Asked only when a model is named.
    let named = serde_json::from_slice::<Value>(&body).is_ok_and(|b| b["action"]["model"].as_str().is_some_and(|m| !m.trim().is_empty()));
    let models_wanted = jobs && named && (method == "POST" || method == "PATCH");
    let mut host = RouteHost { app: me.app.clone(), method: method.clone(), target, headers, body: body.to_vec(), verdict: OnceLock::new(), models: Vec::new(), start: None };
    // The judgement of an unsigned start asks a model: before the database is taken.
    if jobs && method != "GET" {
        host = judged(&me, host, &path, &query).await.0;
    }
    let done = tokio::task::spawn_blocking(move || {
        let request = RouteRequest { method: &method, path: &path, query: &query, body: &body };
        if jobs {
            if models_wanted {
                host.models = connected_models(&me.app);
            }
            let router = ScheduledJobsRouter { jobs: &me.jobs, starts: &me.engine, host: &host };
            return me.db.run(|db| router.handle(db, &request));
        }
        if method == "POST" && path == "/api/cron/runs/sync" {
            return Ok(Some(sync_once(&me)));
        }
        // No shared lock: a slow `jarvis-channels` must not stop the engine.
        let db = me.db.open()?;
        let cli = Cli { home: me.db.ctx.home.clone() };
        let events = me.db.ctx.events.clone();
        let publish = move |frame: Value| events.publish(frame);
        CronRouter { cli: &cli, publish: &publish, host: &host }.handle(&db, &request)
    })
    .await;
    // What a route started or closed is pumped and delivered as after a tick.
    schedule.after_tick();
    match done {
        Ok(Ok(Some((200, body)))) if conditional => revalidated(&body, if_none_match.as_deref()),
        Ok(Ok(Some((status, body)))) => Reply::json_status(status, body),
        Ok(Ok(None)) => Reply::error(404, "Not found"),
        Ok(Err(error)) => Reply::error(500, &error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_is_read_as_url_search_params_read_it() {
        assert_eq!(
            query_pairs("job=a%20b+c&limit=5&x&bad=%zz"),
            [("job", "a b c"), ("limit", "5"), ("x", ""), ("bad", "%zz")].map(|(k, v)| (k.to_string(), v.to_string()))
        );
    }
}
