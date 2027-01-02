//! `routes/scheduled-jobs.ts` and `routes/cron.ts` with no transport: the answer
//! is `(status, body)`; `None` leaves the request to whoever is next.

use topics_server_core::page;
use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::cron_cli::{list_cron_runs, read_job_list, sync_cron_runs, LIST_ARGS};
use crate::schedule::engine::{in_flight, Engine};
use crate::schedule::jobs::{self, owned_by_topics_message, running_in_topics, Caller, JobsError, JobsService, StartSubject, StartVerdict, Verdict};
use crate::schedule::ports::{CronCli, ScheduleRouteHost};
use crate::schedule::store::Fail;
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

fn permission_refused(verdict: &StartVerdict) -> (u16, Value) {
    (403, json!({ "error": verdict.reason, "code": "permission_refused" }))
}

/// A job left waiting by the judgement says why, so the agent that wrote it can rewrite it.
fn with_held_reason(mut view: Value, caller: &Caller) -> Value {
    if let Some(verdict) = caller.start.as_ref().filter(|v| !caller.signed && v.verdict != Verdict::Allow) {
        if view["waitsForSwitchOn"] == true {
            view["heldReason"] = json!(verdict.reason);
        }
    }
    view
}

pub struct ScheduledJobsRouter<'a> {
    pub jobs: &'a JobsService,
    pub starts: &'a Engine,
    pub host: &'a dyn ScheduleRouteHost,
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

    /// The signature covers the bytes of the request, and `{enabled: true}` says
    /// nothing of what it turns on. The app sends back the `contentDigest` it read
    /// as `seen`: one that differs from the job of now is refused, and a signed
    /// request that starts something must carry it.
    fn outdated(&self, db: &Connection, id: &str, seen: Option<&Value>, starts: bool) -> Result<Answer, JobsError> {
        let current = match seen {
            None => !(starts && self.host.carries_signature()),
            Some(seen) => *seen == self.jobs.get(db, id)?["contentDigest"],
        };
        let error = "This job changed since it was read, or the request does not say which version it means. Reload it and look again.";
        Ok((!current).then(|| (409, json!({ "error": error, "code": "job_changed" }))))
    }

    fn caller(&self) -> Caller {
        Caller { signed: self.host.verified_person(), author: self.host.author(), start: self.host.start_verdict(), revoke: false }
    }

    /// What this request would start without the signature, for whoever judges
    /// it before it is served. A request the route refuses anyway starts nothing.
    pub fn pending_start(&self, db: &Connection, req: &RouteRequest) -> Option<StartSubject> {
        let rest = req.path.strip_prefix("/api/scheduled-jobs")?;
        let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
        let id = match parts.first() {
            Some(part) => Some(decode_component(part)?),
            None => None,
        };
        let id = id.as_deref();
        let input = match (parts.len(), req.method, parts.get(1).copied()) {
            (0, "POST", _) | (1, "PATCH", _) => req.object(),
            (2, "POST", Some("run")) => Map::from_iter([("enabled".to_string(), json!(true))]),
            (2, "POST", Some("postpone")) => self.jobs.postponement(db, id?, &req.object()).ok()??,
            _ => return None,
        };
        self.jobs.start_subject(db, &input, id).ok().flatten()
    }

    /// A change of a job, from `PATCH` or from postponing a one-time one.
    fn change(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Result<Answer, JobsError> {
        let person_only = |what: &str| Some((403, self.host.person_only_body(what)));
        self.check_model(input)?;
        let mut caller = self.caller();
        let signed = caller.signed;
        let started = if signed { None } else { self.jobs.start_subject(db, input, Some(id))? };
        let switches_on = self.jobs.switches_on(db, id, input)?;
        if let Some(stale) = self.outdated(db, id, input.get("seen"), signed && switches_on)? {
            return Ok(Some(stale));
        }
        // What the person decides stays theirs unless they let agents do it
        // (`agentJobs: auto`). That does not cover a scheduled card, nor a job
        // whose outcome goes to anyone but the owner.
        let reserved = self.jobs.hooks.agent_job_mode() == "ask"
            || self.jobs.get(db, id)?["action"]["kind"] == "card"
                        || self.jobs.get(db, id)?["action"]["kind"] == "workflow"
            || self.jobs.sends_elsewhere(db, id, input)?;
        if !signed {
            // The app signs on this refusal, so what the person starts or rewrites stays theirs.
            // The comparison is made only where Bun makes it: what it cannot read is an error of its own.
            if self.host.needs_key() && (switches_on || started.is_some() || self.jobs.changes_approved(db, id, input)?) {
                return Ok(person_only("starting or changing a scheduled job"));
            }
            if switches_on && reserved {
                return Ok(person_only("switching a scheduled job on"));
            }
            if switches_on && self.jobs.switched_off_by_person(db, id)? {
                return Ok(person_only("switching on a job the person switched off"));
            }
            caller.revoke = reserved && self.jobs.changes_approved(db, id, input)?;
        }
        // A flag is the person's to answer: from an agent the job waits for them.
        if let Some(refusal) = started.and(caller.start.as_ref()).filter(|v| v.verdict == Verdict::Deny) {
            return Ok(Some(permission_refused(refusal)));
        }
        Ok(Some((200, with_held_reason(self.jobs.update_as(db, id, input, &caller)?, &caller))))
    }

    fn route(&self, db: &Connection, req: &RouteRequest, parts: &[&str]) -> Result<Answer, JobsError> {
        let method = req.method;
        let person_only = |what: &str| Some((403, self.host.person_only_body(what)));
        if parts.is_empty() {
            return match method {
                "GET" => {
                    let list = self.jobs.list(db, req.query("projectId"))?;
                    let (paused, running) = self.state(db)?;
                    let mut body = json!({ "jobs": list, "startsPaused": paused, "inFlight": running });
                    // `?from=N`: one page of the list (FEEDCOST-06).
                    if let Some(from) = page::parse_from(req.query("from")) {
                        let all = body["jobs"].as_array().cloned().unwrap_or_default();
                        let (rows, next) = page::take_page(&all, from);
                        body["jobs"] = json!(rows);
                        body["next"] = json!(next);
                    }
                    Ok(Some((200, body)))
                }
                "POST" => {
                    let input = req.object();
                    let caller = self.caller();
                    self.check_model(&input)?;
                    // Only a registered key can answer the refusal: with none the job
                    // is saved all the same and waits to be switched on.
                    if !caller.signed && self.host.needs_key() && input.get("enabled") != Some(&json!(false)) {
                        return Ok(person_only("creating a scheduled job that is on"));
                    }
                    if !caller.signed {
                        let started = self.jobs.start_subject(db, &input, None)?;
                        if let Some(refusal) = started.and(caller.start.as_ref()).filter(|v| v.verdict == Verdict::Deny) {
                            return Ok(Some(permission_refused(refusal)));
                        }
                    }
                    Ok(Some((201, with_held_reason(self.jobs.create_as(db, &input, &caller)?, &caller))))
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
            (1, "PATCH", _) => self.change(db, id, &req.object())?,
            (1, "DELETE", _) => {
                // Deleted and made again, a job the person switched off would be on.
                if !self.host.verified_person() && self.jobs.switched_off_by_person(db, id)? {
                    return Ok(person_only("deleting a job the person switched off"));
                }
                self.jobs.remove(db, id)?;
                Some((200, json!({ "ok": true })))
            }
            (2, "POST", Some("run")) => {
                // Running a job that is off is switching it on for one run.
                let caller = self.caller();
                let on = Map::from_iter([("enabled".to_string(), json!(true))]);
                let started = if caller.signed { None } else { self.jobs.start_subject(db, &on, Some(id))? };
                let off = self.jobs.get(db, id)?["enabled"] != json!(true);
                if let Some(stale) = self.outdated(db, id, req.object().get("seen"), caller.signed && off)? {
                    return Ok(Some(stale));
                }
                if off && !caller.signed {
                    let reserved = self.jobs.hooks.agent_job_mode() == "ask"
                        || self.jobs.get(db, id)?["action"]["kind"] == "card"
                        || self.jobs.get(db, id)?["action"]["kind"] == "workflow"
                        || self.jobs.sends_elsewhere(db, id, &Map::new())?;
                    if self.host.needs_key() || reserved || self.jobs.switched_off_by_person(db, id)? {
                        return Ok(person_only("running a job that is switched off"));
                    }
                }
                if let Some(refusal) = started.and(caller.start.as_ref()).filter(|v| v.verdict != Verdict::Allow) {
                    return Ok(Some(permission_refused(refusal)));
                }
                Some((202, self.jobs.run_now_as(db, id, &caller)?))
            }
            (2, "POST", Some("postpone")) => {
                let input = req.object();
                match self.jobs.postponement(db, id, &input)? {
                    Some(mut moved) => {
                        if let Some(seen) = input.get("seen") {
                            moved.insert("seen".into(), seen.clone());
                        }
                        self.change(db, id, &moved)?
                    }
                    None => Some((200, self.jobs.postpone(db, id, &input)?)),
                }
            }
            (2, "GET", Some("runs")) => Some((200, json!({ "runs": jobs::runs(db, id, runs_limit(req))? }))),
            (4, "POST", Some("runs")) if matches!(parts[3], "approve" | "reject") => {
                // The ok a step stops for is the person's, whatever the setting says about agent jobs.
                if !self.host.verified_person() {
                    return Ok(person_only("answering a step of a workflow"));
                }
                let run_id = decode_component(parts[2]).ok_or_else(|| JobsError::new("URI error", 500))?;
                let step = req.object().get("step").and_then(Value::as_u64).map_or(usize::MAX, |s| s as usize);
                Some((200, self.jobs.answer_step(db, id, &run_id, parts[3] == "approve", step)?))
            }
            _ => None,
        })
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
    pub host: &'a dyn ScheduleRouteHost,
}

impl CronRouter<'_> {
    fn list(&self) -> Result<Result<Vec<Value>, (u16, String)>, Fail> {
        let out = match self.cli.call(&LIST_ARGS) {
            Ok(out) => out,
            Err(error) => return Ok(Err((error.status, error.message))),
        };
        let Some(jobs) = read_job_list(&out) else { return Ok(Err((502, "jarvis-channels cron list: the answer is not a job list".into()))) };
        // Ids that Topics knows too are listed: the panel shows one row per id (AUTO-06).
        Ok(Ok(jobs))
    }

    fn broadcast(&self) -> Result<(), Fail> {
        if let Ok(jobs) = self.list()? {
            (self.publish)(json!({ "type": "cron:updated", "jobs": jobs }));
        }
        Ok(())
    }

    /// `starts`: the command could leave two engines on, so it is refused while the Topics copy is on.
    fn command(&self, db: &Connection, id: &str, starts: bool, args: &[&str]) -> Result<Result<String, (u16, Value)>, Fail> {
        if starts && running_in_topics(db, id)? {
            return Ok(Err((409, json!({ "error": owned_by_topics_message(id) }))));
        }
        Ok(self.cli.call(args).map_err(|e| (e.status, json!({ "error": format!("Scheduler error: {}", e.message) }))))
    }

    fn done(&self) -> Result<Answer, Fail> {
        self.broadcast()?;
        Ok(Some((200, json!({ "ok": true }))))
    }

    pub fn handle(&self, db: &Connection, req: &RouteRequest) -> Result<Answer, Fail> {
        let (method, path) = (req.method, req.path);
        if method == "GET" && path == "/api/cron/jobs" {
            return Ok(Some(match self.list()? {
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
        // What such a job runs is not known here, so an agent's start cannot be judged:
        // it takes a click of the person, never their signature (PERSON-SIG-16).
        let person_only = |what: &str| Ok(Some((403, self.host.person_only_body(what))));
        match (method, run) {
            ("PATCH", false) => {
                let patch: Value = serde_json::from_slice(req.body).unwrap_or(Value::Null);
                let Some(enabled) = patch["enabled"].as_bool() else { return Ok(Some((400, json!({ "error": "Only `enabled` can be changed" })))) };
                if enabled && !self.host.person_by_interface() {
                    return person_only("switching a scheduled job on");
                }
                // Switching the Jarvis copy off is always allowed: it is how a job on in both engines is stopped.
                match self.command(db, id, enabled, &[if enabled { "enable" } else { "disable" }, "--id", id])? {
                    Err(refused) => Ok(Some(refused)),
                    Ok(_) => self.done(),
                }
            }
            ("POST", true) if !self.host.person_by_interface() => person_only("running a scheduled job"),
            ("POST", true) => match self.command(db, id, true, &["run", "--id", id, "--json"])? {
                Err(refused) => Ok(Some(refused)),
                Ok(out) => {
                    let out: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
                    // An `ok` that does not confirm the start does not mark the row as run.
                    if out["ok"] != json!(true) {
                        let reason = out["reason"].as_str().unwrap_or("the scheduler gave no reason");
                        return Ok(Some((409, json!({ "error": format!("Not run: {reason}") }))));
                    }
                    self.done()
                }
            },
            ("DELETE", false) => match self.command(db, id, true, &["rm", "--id", id])? {
                Err(refused) => Ok(Some(refused)),
                Ok(_) => self.done(),
            },
            _ => Ok(None),
        }
    }
}
