//! `routes/scheduled-jobs.ts` and `routes/cron.ts` with no transport: the answer
//! is `(status, body)`; `None` leaves the request to whoever is next.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::cron_cli::{list_cron_runs, read_job_list, sync_cron_runs, LIST_ARGS};
use crate::schedule::engine::{in_flight, Engine};
use crate::schedule::jobs::{self, convert_agent_job_to_card, owned_by_topics, owned_by_topics_message, JobsError, JobsService};
use crate::schedule::ports::{Board, CronCli, ScheduleRouteHost};
use crate::schedule::store::{one, job_row, parse_job, Fail, Job};
use crate::schedule::time::js_trim;

pub type Answer = Option<(u16, Value)>;

pub struct RouteRequest<'a> {
    pub method: &'a str,
    pub path: &'a str,
    /// Decoded pairs, in order.
    pub query: &'a [(String, String)],
    pub body: &'a [u8],
}

impl RouteRequest<'_> {
    fn query(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    /// `readJsonObject`: anything that is not an object reads as `{}`.
    fn object(&self) -> Map<String, Value> {
        match serde_json::from_slice(self.body) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        }
    }
}

/// `Number(text)` for a query value.
fn js_number(text: Option<&str>) -> f64 {
    let Some(text) = text else { return 0.0 };
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    let radix = |prefix: &str, radix: u32| text.strip_prefix(prefix).or_else(|| text.strip_prefix(&prefix.to_uppercase())).map(|d| u64::from_str_radix(d, radix).map_or(f64::NAN, |n| n as f64));
    if let Some(n) = radix("0x", 16).or_else(|| radix("0o", 8)).or_else(|| radix("0b", 2)) {
        return n;
    }
    if text.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) {
        text.parse().unwrap_or(f64::NAN)
    } else if matches!(text, "Infinity" | "+Infinity") {
        f64::INFINITY
    } else {
        f64::NAN
    }
}

/// `decodeURIComponent`, `None` when it would throw.
fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let (mut out, mut at) = (Vec::new(), 0);
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = bytes.get(at + 1..at + 3).filter(|h| h.iter().all(u8::is_ascii_hexdigit))?;
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn runs_limit(req: &RouteRequest) -> Option<f64> {
    let limit = js_number(req.query("limit"));
    (limit.is_finite() && limit > 0.0).then_some(limit)
}

fn refusal(error: JobsError) -> (u16, Value) {
    (error.status, json!({ "error": error.message }))
}

/// The reads that need nothing but the database: a job and its history. They can
/// be served while the engine (and its pause switch) lives in another process.
pub fn scheduled_jobs_read(db: &Connection, req: &RouteRequest, now: i64) -> Answer {
    if req.method != "GET" {
        return None;
    }
    let parts: Vec<&str> = req.path.strip_prefix("/api/scheduled-jobs/")?.split('/').filter(|p| !p.is_empty()).collect();
    let id = decode_component(parts.first()?)?;
    let outcome = match parts.as_slice() {
        [_] => jobs::get(db, &id, now),
        [_, "runs"] => jobs::runs(db, &id, runs_limit(req)).map(|runs| json!({ "runs": runs })),
        _ => return None,
    };
    Some(outcome.map_or_else(refusal, |body| (200, body)))
}

pub struct ScheduledJobsRouter<'a> {
    pub jobs: &'a JobsService,
    pub starts: &'a Engine,
    pub host: &'a dyn ScheduleRouteHost,
    pub board: &'a dyn Board,
}

impl ScheduledJobsRouter<'_> {
    fn state(&self, db: &Connection) -> Result<(bool, i64), JobsError> {
        Ok((self.starts.is_paused(), in_flight(db)?))
    }

    fn state_body(&self, db: &Connection) -> Result<Value, JobsError> {
        let (paused, running) = self.state(db)?;
        Ok(json!({ "startsPaused": paused, "inFlight": running }))
    }

    /// A model an agent job names must be one a provider lists.
    fn check_model(&self, input: &Map<String, Value>) -> Result<(), JobsError> {
        let model = input.get("action").and_then(|a| a["model"].as_str()).map(js_trim).filter(|m| !m.is_empty());
        let Some(model) = model else { return Ok(()) };
        let known = self.host.known_models();
        if !known.is_empty() && !known.iter().any(|k| k == model) {
            return Err(JobsError::new(format!("Unknown model \"{model}\"."), 400));
        }
        Ok(())
    }

    /// `outdated`: what a signature starts is the job as the person read it, and
    /// a request that names a version must name the one of now.
    fn outdated(&self, db: &Connection, id: &str, seen: Option<&Value>, starts: bool) -> Result<Option<Answer>, JobsError> {
        let stale = match seen {
            None => starts && self.host.carries_signature(),
            Some(seen) => *seen != self.jobs.get(db, id)?["contentDigest"],
        };
        let said = "This job changed since it was read, or the request does not say which version it means. Reload it and look again.";
        Ok(stale.then(|| Some((409, json!({ "error": said, "code": "job_changed" })))))
    }

    /// The job is off and the person is who switched it off.
    fn switched_off_by_person(&self, db: &Connection, id: &str) -> Result<bool, JobsError> {
        let off = one(db, "SELECT enabled = 0 AND switched_off_by = 'user' FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL", [id], |r| r.get::<_, Option<bool>>(0))?;
        Ok(off.flatten().unwrap_or(false))
    }

    fn route(&self, db: &Connection, req: &RouteRequest, parts: &[&str]) -> Result<Answer, JobsError> {
        let method = req.method;
        let person_only = |what: &str| Some((403, self.host.person_only_body(what)));
        if parts.is_empty() {
            return match method {
                "GET" => {
                    let list = self.jobs.list(db, req.query("projectId"))?;
                    let (paused, running) = self.state(db)?;
                    Ok(Some((200, json!({ "jobs": list, "startsPaused": paused, "inFlight": running }))))
                }
                "POST" => {
                    let mut input = req.object();
                    // Who the request is from wins over what its body declares.
                    if let Some(author) = self.host.author() {
                        input.insert("createdBy".into(), json!(author));
                    }
                    let asked = input.clone();
                    let waits = !self.host.verified_person() && asked.get("enabled").is_none_or(|v| v == &json!(true));
                    // What nobody verified is born off; the app is asked to sign one born on.
                    if !self.host.verified_person() && self.host.needs_key() && input.get("enabled") != Some(&json!(false)) {
                        return Ok(person_only("creating a scheduled job that is on"));
                    }
                    if !self.host.verified_person() {
                        self.jobs.check_start_without_person(&input)?;
                        input.insert("enabled".into(), json!(false));
                    }
                    self.check_model(&input)?;
                    let mut view = self.jobs.create(db, &input)?;
                    if let Some(id) = view["id"].as_str().map(str::to_string) {
                        self.record_provenance(db, &id, None, &asked)?;
                        if waits {
                            view = self.jobs.wait_for_owner(db, &id)?;
                        }
                    }
                    Ok(Some((201, view)))
                }
                _ => Ok(None),
            };
        }
        if parts[0] == "starts" && parts.len() == 2 && method == "POST" {
            match parts[1] {
                "pause" => self.starts.pause_starts(),
                "resume" => self.starts.resume_starts(),
                _ => return Ok(None),
            }
            return Ok(Some((200, self.state_body(db)?)));
        }
        let id = decode_component(parts[0]).ok_or_else(|| JobsError::new("URI error", 500))?;
        let id = id.as_str();
        Ok(match (parts.len(), method, parts.get(1).copied()) {
            (1, "GET", _) => Some((200, self.jobs.get(db, id)?)),
            (1, "PATCH", _) => {
                let mut input = req.object();
                let signed = self.host.verified_person();
                let job = self.jobs.get(db, id)?;
                let turns_live = input.get("shadow") == Some(&json!(false)) && job["shadow"] == json!(true) && input.get("enabled").unwrap_or(&job["enabled"]) == &json!(true);
                let switches_on = input.get("enabled") == Some(&json!(true)) || turns_live;
                if let Some(stale) = self.outdated(db, id, input.get("seen"), signed && switches_on)? {
                    return Ok(stale);
                }
                // Read above: no field of the job.
                input.shift_remove("seen");
                if input.get("enabled") == Some(&json!(true)) && !self.host.verified_person() {
                    return Ok(person_only("switching a scheduled job on"));
                }
                // Rewriting what a job that is on will do is starting it. Stricter than
                // Bun, which lets agents do it where the owner chose `agentJobs: auto`.
                if input.keys().any(|k| k != "enabled") && self.jobs.get(db, id)?["enabled"] == json!(true) && !self.host.verified_person() {
                    return Ok(person_only("starting or changing a scheduled job"));
                }
                self.check_model(&input)?;
                let before = job_row(db, id)?.map(|row| parse_job(&row)).transpose()?;
                let view = self.jobs.update(db, id, &input)?;
                if let Some(before) = &before {
                    self.record_provenance(db, id, Some(before), &input)?;
                }
                Some((200, view))
            }
            (1, "DELETE", _) => {
                // Deleted and made again, a job the person switched off would be on.
                if !self.host.verified_person() && self.switched_off_by_person(db, id)? {
                    return Ok(person_only("deleting a job the person switched off"));
                }
                self.jobs.remove(db, id)?;
                Some((200, json!({ "ok": true })))
            }
            (2, "POST", Some("run")) => {
                // Running a job that is off is switching it on for one run.
                let off = self.jobs.get(db, id)?["enabled"] != json!(true);
                let seen = req.object().get("seen").cloned();
                if let Some(stale) = self.outdated(db, id, seen.as_ref(), off && self.host.verified_person())? {
                    return Ok(stale);
                }
                if off && !self.host.verified_person() {
                    return Ok(person_only("running a job that is switched off"));
                }
                Some((202, self.jobs.run_now(db, id)?))
            }
            (2, "POST", Some("postpone")) => Some((200, self.jobs.postpone(db, id, &req.object())?)),
            (2, "POST", Some("convert-to-card")) => {
                // The destination board is a person's confirmation.
                if !self.host.verified_person() {
                    return Ok(person_only("converting a scheduled job into a card"));
                }
                let body = req.object();
                convert_agent_job_to_card(db, self.board, id, body.get("projectId").and_then(Value::as_str), self.jobs.host.now_ms())?;
                Some((200, self.jobs.get(db, id)?))
            }
            (2, "GET", Some("runs")) => Some((200, json!({ "runs": jobs::runs(db, id, runs_limit(req))? }))),
            _ => None,
        })
    }

    fn record_provenance(&self, db: &Connection, id: &str, before: Option<&Job>, input: &Map<String, Value>) -> Result<(), JobsError> {
        let verified = self.host.verified_person();
        let author = self.host.author().unwrap_or_else(|| if verified { "user" } else { "agent:unknown" }.into());
        self.jobs.record_provenance(db, id, before, input, verified, &author)
    }

    /// `Err` is what Bun throws past the router.
    pub fn handle(&self, db: &Connection, req: &RouteRequest) -> Result<Answer, Fail> {
        let Some(rest) = req.path.strip_prefix("/api/scheduled-jobs").filter(|r| r.is_empty() || r.starts_with('/')) else { return Ok(None) };
        let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
        match self.route(db, req, &parts) {
            Ok(answer) => Ok(answer),
            Err(error) if error.status == 500 => Err(error.message),
            Err(error) => Ok(Some(refusal(error))),
        }
    }
}

/// `GET /api/cron/runs`: a read of Topics' own database.
pub fn cron_runs_read(db: &Connection, req: &RouteRequest) -> Result<Answer, Fail> {
    if req.method != "GET" || req.path != "/api/cron/runs" {
        return Ok(None);
    }
    let runs = list_cron_runs(db, req.query("job"), runs_limit(req).unwrap_or(100.0))?;
    Ok(Some((200, json!({ "runs": runs }))))
}

pub struct CronRouter<'a> {
    pub cli: &'a dyn CronCli,
    /// `broadcastToAll`.
    pub publish: &'a dyn Fn(Value),
}

impl CronRouter<'_> {
    fn list(&self, db: &Connection) -> Result<Result<Vec<Value>, (u16, String)>, Fail> {
        let out = match self.cli.call(&LIST_ARGS) {
            Ok(out) => out,
            Err(error) => return Ok(Err((error.status, error.message))),
        };
        let Some(jobs) = read_job_list(&out) else { return Ok(Err((502, "jarvis-channels cron list: the answer is not a job list".into()))) };
        // R33: an id that lives in Topics is shown once, by Topics.
        let mut kept = Vec::new();
        for job in jobs {
            if !owned_by_topics(db, job["id"].as_str().unwrap_or(""))? {
                kept.push(job);
            }
        }
        Ok(Ok(kept))
    }

    fn broadcast(&self, db: &Connection) -> Result<(), Fail> {
        if let Ok(jobs) = self.list(db)? {
            (self.publish)(json!({ "type": "cron:updated", "jobs": jobs }));
        }
        Ok(())
    }

    fn command(&self, db: &Connection, id: &str, args: &[&str]) -> Result<Result<String, (u16, Value)>, Fail> {
        if owned_by_topics(db, id)? {
            return Ok(Err((409, json!({ "error": owned_by_topics_message(id) }))));
        }
        Ok(self.cli.call(args).map_err(|e| (e.status, json!({ "error": format!("Scheduler error: {}", e.message) }))))
    }

    fn done(&self, db: &Connection) -> Result<Answer, Fail> {
        self.broadcast(db)?;
        Ok(Some((200, json!({ "ok": true }))))
    }

    pub fn handle(&self, db: &Connection, req: &RouteRequest) -> Result<Answer, Fail> {
        let (method, path) = (req.method, req.path);
        if method == "GET" && path == "/api/cron/jobs" {
            return Ok(Some(match self.list(db)? {
                // A scheduler that does not answer must not look like every job was deleted.
                Err((_, message)) => (502, json!({ "jobs": [], "warning": format!("Scheduler error: {message}") })),
                Ok(jobs) => (200, json!({ "jobs": jobs })),
            }));
        }
        if let Some(answer) = cron_runs_read(db, req)? {
            return Ok(Some(answer));
        }
        if method == "POST" && path == "/api/cron/runs/sync" {
            return Ok(Some(match sync_cron_runs(db, self.cli)? {
                Ok((inserted, fetched)) => (200, json!({ "ok": true, "inserted": inserted, "jobsFetched": fetched })),
                Err(message) => (502, json!({ "error": format!("Scheduler error: {message}") })),
            }));
        }
        let Some(rest) = path.strip_prefix("/api/cron/jobs/") else { return Ok(None) };
        // `matchRoute`: one non-empty segment, decoded.
        let (segment, run) = match rest.split('/').collect::<Vec<_>>().as_slice() {
            [segment] => (*segment, false),
            [segment, "run"] => (*segment, true),
            _ => return Ok(None),
        };
        let Some(id) = decode_component(segment).filter(|id| !id.is_empty()) else { return Ok(None) };
        let id = id.as_str();
        match (method, run) {
            ("PATCH", false) => {
                let patch: Value = serde_json::from_slice(req.body).unwrap_or(Value::Null);
                let Some(enabled) = patch["enabled"].as_bool() else { return Ok(Some((400, json!({ "error": "Only `enabled` can be changed" })))) };
                match self.command(db, id, &[if enabled { "enable" } else { "disable" }, "--id", id])? {
                    Err(refused) => Ok(Some(refused)),
                    Ok(_) => self.done(db),
                }
            }
            ("POST", true) => match self.command(db, id, &["run", "--id", id, "--json"])? {
                Err(refused) => Ok(Some(refused)),
                Ok(out) => {
                    let out: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
                    // An `ok` that does not confirm the start does not mark the row as run.
                    if out["ok"] != json!(true) {
                        let reason = out["reason"].as_str().unwrap_or("the scheduler gave no reason");
                        return Ok(Some((409, json!({ "error": format!("Not run: {reason}") }))));
                    }
                    self.done(db)
                }
            },
            ("DELETE", false) => match self.command(db, id, &["rm", "--id", id])? {
                Err(refused) => Ok(Some(refused)),
                Ok(_) => self.done(db),
            },
            _ => Ok(None),
        }
    }
}
