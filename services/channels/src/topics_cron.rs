//! Scheduled jobs that live in Topics, seen through the same door as the ones in jobs.json.
//!
//! During the move a job can sit in either engine. Whoever reads `cron-list` must not lose one, and a job created with
//! `cron add` must not be born in the engine that is being emptied. Topics is consulted only when its address is written
//! down (`JC_TOPICS_URL`, or the `topics` key of engine.json): a home without it behaves exactly as before.
//!
//! Two kinds of job live in Topics:
//! - a native one: a silent command, defined and run there (id made here);
//! - a clock: the definition stays in jobs.json (paused), Topics keeps time and hands the same definition to
//!   `job-fire`, so the body, the delivery and the agent stay as they are, and what Topics judged is what runs.
use crate::engine::{call, http};
use chrono::DateTime;
use serde_json::{Value, json};
use std::path::Path;

/// Where Topics is, when somebody said so. Not guessed: a default address would reach a real app from a test.
pub fn base(home: &Path) -> Option<String> {
    if let Ok(u) = std::env::var("JC_TOPICS_URL") {
        return Some(u.trim_end_matches('/').to_string()).filter(|u| !u.is_empty());
    }
    let v: Value = serde_json::from_str(&std::fs::read_to_string(home.join("engine.json")).ok()?).ok()?;
    v["topics"].as_str().map(|s| s.trim_end_matches('/').to_string()).filter(|s| !s.is_empty())
}

fn req(method: &str, url: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    call(&http(15), method, url, body)
}

/// The jobs Topics really runs (the shadow copies of the import do not count).
pub fn fetch(base: &str) -> Result<Vec<Value>, String> {
    let (code, v) = req("GET", &format!("{base}/api/scheduled-jobs"), None)?;
    if code != 200 {
        return Err(format!("Topics ha risposto {code} alla lista dei lavori"));
    }
    let jobs = v["jobs"].as_array().ok_or("Topics: elenco dei lavori non valido")?;
    Ok(jobs.iter().filter(|j| j["shadow"] != true).cloned().collect())
}

fn ms(iso: &Value) -> Option<i64> {
    iso.as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis())
}

/// Runs that did not fail: nothing ran, or somebody stopped it. They are not errors and never count as one.
fn is_neutral(s: &str) -> bool {
    matches!(s, "skipped" | "missed" | "cancelled" | "interrupted")
}

fn old_status(s: &str) -> &'static str {
    match s {
        "ok" => "ok",
        s if is_neutral(s) => "skipped",
        _ => "error",
    }
}

/// A finished run that really failed.
fn is_failure(r: &Value) -> bool {
    r["finishedAt"].is_string() && r["status"].as_str().is_some_and(|s| s != "ok" && !is_neutral(s))
}

fn run_entry(job: &str, r: &Value) -> Value {
    let (start, end) = (ms(&r["startedAt"]).or_else(|| ms(&r["scheduledFor"])), ms(&r["finishedAt"]));
    let status = r["status"].as_str().unwrap_or("");
    let error = r["reason"].as_str().or_else(|| r["stderr"].as_str()).filter(|_| old_status(status) == "error");
    json!({"jobId": job, "action": "finished", "runAtMs": start, "ts": end, "durationMs": start.zip(end).map(|(s, e)| e - s),
        "status": old_status(status), "error": error, "output": r["stdout"]})
}

/// A run history in the format of `cron-runs`, for a native job.
pub fn runs(base: &str, id: &str, limit: usize) -> Result<Value, String> {
    let (code, v) = req("GET", &format!("{base}/api/scheduled-jobs/{id}/runs?limit={limit}"), None)?;
    if code != 200 {
        return Err(format!("Topics ha risposto {code} ai giri di {id}"));
    }
    let entries: Vec<Value> = v["runs"].as_array().into_iter().flatten().filter(|r| r["finishedAt"].is_string()).map(|r| run_entry(id, r)).collect();
    Ok(json!({"entries": entries}))
}

/// One Topics job in the shape of `cron-list` (an extra `source` says where it lives).
pub fn to_listing(j: &Value, errors: usize) -> Value {
    let schedule = match j["schedule"]["kind"].as_str() {
        Some("every") => json!({"kind": "every", "everyMs": j["schedule"]["minutes"].as_i64().unwrap_or(0) * 60_000}),
        _ => j["schedule"].clone(),
    };
    let last = &j["lastRun"];
    let (start, end) = (ms(&last["startedAt"]).or_else(|| ms(&last["scheduledFor"])), ms(&last["finishedAt"]));
    let enabled = j["enabled"] == true;
    let status = last["status"].as_str().filter(|_| end.is_some());
    json!({
        "id": j["id"], "name": j["name"], "enabled": enabled, "schedule": schedule, "source": "topics",
        "payload": {"kind": if j["action"]["kind"] == "agent" { "agentTurn" } else { "command" }},
        "delivery": match j["deliver"].as_object() {
            Some(d) => json!({"mode": "announce", "channel": d.get("channel"), "to": d.get("chat")}),
            None => json!({"mode": "none"}),
        },
        "state": {
            "lastRunAtMs": start.filter(|_| end.is_some()), "lastStatus": status.map(old_status),
            "lastError": last["reason"].as_str().or_else(|| last["stderr"].as_str()).filter(|_| status.is_some_and(|s| old_status(s) == "error")),
            "lastDurationMs": start.zip(end).map(|(s, e)| e - s), "consecutiveErrors": errors,
            "nextRunAtMs": if enabled { ms(&j["nextRunAt"]) } else { None },
            "runningAtMs": start.filter(|_| end.is_none() && matches!(last["status"].as_str(), Some("starting" | "running"))),
        },
    })
}

/// How many runs in a row failed, from the history (only asked for a job whose last run failed).
fn error_streak(base: &str, id: &str) -> usize {
    let Ok((200, v)) = req("GET", &format!("{base}/api/scheduled-jobs/{id}/runs?limit=50"), None) else { return 1 };
    v["runs"].as_array().into_iter().flatten().filter(|r| r["finishedAt"].is_string() && !r["status"].as_str().is_some_and(is_neutral)).take_while(|r| r["status"] != "ok").count().max(1)
}

/// The file listing plus what Topics holds. A Topics job with the id of a file job is its clock: the file entry stays
/// (name, body, delivery) and only takes on the clock's state, so a job is never listed twice.
pub fn merge(mut listing: Value, topics: &[Value], base: &str) -> Value {
    let Some(jobs) = listing["jobs"].as_array_mut() else { return listing };
    for t in topics {
        let id = t["id"].as_str().unwrap_or("");
        let failed = is_failure(&t["lastRun"]);
        let native = to_listing(t, if failed { error_streak(base, id) } else { 0 });
        match jobs.iter_mut().find(|j| j["id"] == t["id"]) {
            Some(file) => {
                // `enabled` becomes the clock's: whether this engine runs the definition itself is kept apart,
                // or a job that runs from here with its clock off reads as switched off.
                let own = file["enabled"] == true;
                file["engineEnabled"] = json!(own);
                file["enabled"] = native["enabled"].clone();
                // The next start is the one of the engine that will make it.
                if !own || native["enabled"] == true {
                    file["schedule"] = native["schedule"].clone();
                    file["state"]["nextRunAtMs"] = native["state"]["nextRunAtMs"].clone();
                }
                file["source"] = json!("clock");
            }
            None => jobs.push(native),
        }
    }
    listing
}

/// `cron-list` for the whole system: the file's jobs, then Topics'. Unreachable Topics is said, never silent.
pub fn merged_listing(home: &Path, file: Value) -> Value {
    let Some(b) = base(home) else { return file };
    match fetch(&b) {
        Ok(t) => merge(file, &t, &b),
        Err(e) => {
            eprintln!("cron-list: Topics non raggiungibile ({e}): l'elenco ha solo i lavori del file");
            let mut f = file;
            f["topicsError"] = json!(e);
            f
        }
    }
}

/// Topics jobs that a reference (id, id prefix, name) points at.
pub fn matching<'a>(topics: &'a [Value], r: &str) -> Vec<&'a Value> {
    topics.iter().filter(|j| !r.is_empty() && (j["id"].as_str().is_some_and(|i| i == r || i.starts_with(r)) || j["name"] == r)).collect()
}

/// Topics reads a job before it answers, and its reviewer can take 20 s twice: an answer given up on sooner leaves there
/// what the caller was told had failed.
const JUDGED_SECS: u64 = 60;

/// A job asked on that Topics keeps off: whoever asked must read it, or «ok» would pass for «it runs».
fn say_held(what: &str, id: &str, job: &Value, more: &str) {
    if job["waitsForSwitchOn"] == true {
        let why = job["waitsBecause"].as_str().map(|w| format!(" Motivo: {w}")).unwrap_or_default();
        eprintln!("{what}: il lavoro {id} è FERMO, non parte finché una persona non lo accende in Topics.{why}{more}");
    }
}

pub fn patch(base: &str, id: &str, body: &Value) -> Result<(), String> {
    let (code, v) = call(&http(JUDGED_SECS), "PATCH", &format!("{base}/api/scheduled-jobs/{id}"), Some(body))?;
    if code != 200 {
        return Err(format!("Topics {code}: {}", v["error"].as_str().unwrap_or("modifica rifiutata")));
    }
    // a new hour can stop a job too: only who switched it off knows already
    if body["enabled"] != false {
        say_held("cron", id, &v, "");
    }
    Ok(())
}

pub fn delete(base: &str, id: &str) -> Result<(), String> {
    let (code, v) = req("DELETE", &format!("{base}/api/scheduled-jobs/{id}"), None)?;
    if code == 200 { Ok(()) } else { Err(format!("Topics {code}: {}", v["error"].as_str().unwrap_or("cancellazione rifiutata"))) }
}

pub fn run_now(base: &str, id: &str) -> Result<(), String> {
    let (code, v) = req("POST", &format!("{base}/api/scheduled-jobs/{id}/run"), Some(&json!({})))?;
    if code == 202 || code == 200 { Ok(()) } else { Err(format!("Topics {code}: {}", v["error"].as_str().unwrap_or("avvio rifiutato"))) }
}

pub enum Created {
    Native,
    /// The caller must persist a paused definition for the remote clock.
    Clock,
}

/// Where a job does its work: the folder it names, or the one of its agent. Never `/`, which belongs to no work and
/// made Topics doubt every job.
fn folder(home: &Path, run: &Value) -> String {
    let named = run["cwd"].as_str().map(crate::cron::expand_home).filter(|c| Path::new(c).is_absolute());
    let of_agent = || {
        let cfg = crate::engine::load_cfg(home).ok()?;
        let agent = cfg.agents.get(run["agent"].as_str().unwrap_or("main")).or_else(|| cfg.agents.get(&cfg.default_agent))?;
        Some(crate::engine::exp(&agent.workspace).display().to_string())
    };
    named.or_else(of_agent).unwrap_or_else(|| home.display().to_string())
}

/// A silent command with no host runs natively in Topics; anything that delivers, is an agent, or has a host is a clock.
/// A job that Topics keeps off is said on stderr with the reason: whoever made it is the one who can write it again.
pub fn create(base: &str, id: &str, name: &str, schedule: &Value, run: &Value, deliver: &Value, host: bool, enabled: bool, home: &Path, exe: &Path) -> Result<Created, String> {
    let native = run["kind"] == "command" && deliver.is_null() && !host;
    // the job's own limit, when it has one: a fixed 3600/7500 cut a 12000 s run short (02/12)
    let limit = run["timeoutSeconds"].as_u64();
    let action = if native {
        json!({"kind": "command", "argv": run["argv"], "cwd": folder(home, run), "timeoutSec": limit.unwrap_or(3600)})
    } else {
        // the clock names the home it must read: Topics does not pass the service's environment.
        // It outlives the run it starts by the same 3900 s margin as the default (7500 over 3600)
        let mut clock = json!({"kind": "command", "cwd": folder(home, run), "timeoutSec": limit.map_or(7500, |t| t.saturating_add(3900).max(7500)),
            "env": {"JARVIS_CHANNELS_HOME": home.display().to_string()}});
        // `job-fire` asks nobody whether the job is this machine's: one tied to a machine still goes through `cron-run`
        if host || !crate::host_role::read_dir_state(home).lists(None) {
            clock["argv"] = json!([exe.display().to_string(), "cron-run", id]);
        } else {
            clock["argv"] = json!([exe.display().to_string(), "job-fire"]);
            clock["stdin"] = json!(json!({"id": id, "name": name, "paused": false, "schedule": schedule, "run": run, "deliver": deliver}).to_string());
        }
        clock
    };
    let body = json!({"id": id, "name": name, "schedule": schedule, "action": action, "enabled": enabled,
        "policy": {"repeatable": false}, "createdBy": "jarvis-channels"});
    // no answer: take it back, or a job the caller was told does not exist would stay there, on
    let made = call(&http(JUDGED_SECS), "POST", &format!("{base}/api/scheduled-jobs"), Some(&body)).inspect_err(|_| {
        let _ = delete(base, id);
    })?;
    match made {
        (201 | 200, made) => {
            if enabled {
                // the outcome goes back to the chat of the turn, and Topics lets only the owner's through by itself
                let elsewhere = if deliver.is_null() || deliver["chat"] == "principale" { "" } else { " (L'esito alla persona proprietaria: --announce, senza --turn né --channel.)" };
                say_held("cron add", id, &made, elsewhere);
            }
            Ok(if native { Created::Native } else { Created::Clock })
        }
        (code, v) => Err(format!("Topics {code}: {}", v["error"].as_str().unwrap_or("lavoro rifiutato"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_job_takes_the_old_shape() {
        let j = json!({"id": "n1", "name": "Muto", "enabled": true, "schedule": {"kind": "every", "minutes": 15}, "action": {"kind": "command"},
            "deliver": null, "nextRunAt": "2026-12-04T10:00:00.000Z", "lastRun": {"status": "ok", "startedAt": "2026-12-04T09:45:00.000Z", "finishedAt": "2026-12-04T09:45:02.000Z"}});
        let l = to_listing(&j, 0);
        assert_eq!(l["schedule"], json!({"kind": "every", "everyMs": 900_000}));
        assert_eq!(l["state"]["lastDurationMs"], 2000);
        assert_eq!(l["state"]["lastStatus"], "ok");
        assert_eq!(l["delivery"], json!({"mode": "none"}));
    }

    #[test]
    fn neutral_runs_are_not_errors() {
        for st in ["skipped", "missed", "cancelled", "interrupted"] {
            let j = json!({"id": "n", "enabled": true, "schedule": {"kind": "cron"}, "action": {"kind": "command"},
                "lastRun": {"status": st, "startedAt": "2026-12-04T09:45:00.000Z", "finishedAt": "2026-12-04T09:45:02.000Z", "reason": "x"}});
            assert!(!is_failure(&j["lastRun"]), "{st}");
            let l = to_listing(&j, 0);
            assert_eq!(l["state"]["lastStatus"], "skipped", "{st}");
            assert!(l["state"]["lastError"].is_null(), "{st}");
        }
        assert!(is_failure(&json!({"status": "failed", "finishedAt": "2026-12-04T09:45:02.000Z"})));
    }

    #[test]
    fn a_clock_is_not_listed_twice() {
        let file = json!({"jobs": [{"id": "c1", "name": "Brief", "enabled": false, "schedule": {"kind": "cron"}, "state": {"nextRunAtMs": null}}]});
        let t = [json!({"id": "c1", "name": "Brief", "enabled": true, "schedule": {"kind": "cron", "expr": "0 9 * * *", "tz": "local"}, "action": {"kind": "command"}, "nextRunAt": "2026-12-04T08:00:00.000Z"}),
            json!({"id": "n2", "name": "Solo Topics", "enabled": true, "schedule": {"kind": "cron", "expr": "0 8 * * *", "tz": "local"}, "action": {"kind": "command"}})];
        let m = merge(file, &t, "http://unused");
        let jobs = m["jobs"].as_array().unwrap();
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0]["enabled"], true);
        assert_eq!(jobs[0]["source"], "clock");
        assert_eq!(jobs[1]["source"], "topics");
    }
}
