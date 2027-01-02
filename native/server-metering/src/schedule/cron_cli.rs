//! The other scheduler (`routes/cron.ts`, `lib/cron-runs.ts`): its command line
//! is the only door, and its finished runs are copied into `cron_runs`.

use std::collections::BTreeMap;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::deliver::adapter::{AdapterCall, AdapterRunner, SpawnAdapter};
use crate::schedule::ports::{CronCli, CronCliError};
use crate::schedule::store::{self, all, one, Fail};
use crate::schedule::time::{iso, js_head, js_trim};

const RUNS_PER_JOB: &str = "50";
const OUTPUT_CAP: usize = 1000;
/// `SPAWN_TIMEOUT.query`.
const TIMEOUT_MS: u64 = 30_000;
// `--all`: without it disabled jobs are left out, and the panel re-enables them from here.
pub const LIST_ARGS: [&str; 3] = ["list", "--json", "--all"];

/// Runs the binary; `bin` is `None` when it is not on the PATH.
pub struct SpawnCronCli {
    pub bin: Option<String>,
    /// The environment of the call, PATH already augmented.
    pub env: BTreeMap<String, String>,
}

fn failed(status: u16, message: impl Into<String>) -> CronCliError {
    CronCliError { status, message: message.into() }
}

impl CronCli for SpawnCronCli {
    fn call(&self, args: &[&str]) -> Result<String, CronCliError> {
        let bin = self.bin.as_ref().ok_or_else(|| failed(502, "jarvis-channels not found on PATH"))?;
        let argv = [bin.as_str(), "cron"].iter().chain(args).map(|s| s.to_string()).collect();
        let call = AdapterCall { argv, env: self.env.clone(), stdin: String::new() };
        let result = SpawnAdapter { timeout_ms: TIMEOUT_MS, pipe_grace_ms: 2_000 }.run(&call).map_err(|e| failed(502, format!("jarvis-channels did not start: {e}")))?;
        if result.timed_out {
            return Err(failed(502, format!("jarvis-channels cron {} timed out", args.first().unwrap_or(&""))));
        }
        judge(result.exit_code, &result.stdout, &result.stderr)
    }
}

/// Exit 0 answers; anything else is the last line, 400 when the job is not there.
pub fn judge(exit_code: i32, stdout: &str, stderr: &str) -> Result<String, CronCliError> {
    if exit_code == 0 {
        return Ok(stdout.to_string());
    }
    let shown = if js_trim(stderr).is_empty() { js_trim(stdout) } else { js_trim(stderr) };
    let tail = shown.split('\n').next_back().filter(|t| !t.is_empty()).map_or_else(|| format!("exit {exit_code}"), str::to_string);
    let both = format!("{stderr}{stdout}");
    let missing = ["non trovato", "ambiguo", "not-found"].iter().any(|m| both.contains(m));
    Err(failed(if missing { 400 } else { 502 }, tail))
}

fn iso_of(ms: &Value) -> Value {
    ms.as_f64().filter(|m| m.is_finite()).and_then(|m| iso(m as i64).ok()).map_or(Value::Null, Value::String)
}

fn jobs_of(stdout: &str) -> Option<Vec<Value>> {
    let data: Value = serde_json::from_str(stdout).ok()?;
    data["jobs"].as_array().cloned()
}

fn named(job: &Value) -> Option<(&str, &str)> {
    let id = job["id"].as_str().filter(|i| !i.is_empty())?;
    Some((id, job["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(id)))
}

/// The jobs of `cron list` in the panel's shape, `None` when it is not a list.
pub fn read_job_list(stdout: &str) -> Option<Vec<Value>> {
    let jobs = jobs_of(stdout)?;
    Some(
        jobs.iter()
            .filter_map(|job| {
                let (id, name) = named(job)?;
                let state = &job["state"];
                let schedule = &job["schedule"];
                Some(json!({
                    "id": id,
                    "name": name,
                    "enabled": job["enabled"] != json!(false),
                    // `clock`: `enabled` is the Topics copy's, `engineEnabled` says if Jarvis runs the job
                    // itself; null when the binary in service does not say.
                    "source": job["source"].as_str(),
                    "engineEnabled": job["engineEnabled"].as_bool(),
                    "schedule": if schedule.is_object() || schedule.is_array() { schedule.clone() } else { Value::Null },
                    "nextRunAt": iso_of(&state["nextRunAtMs"]),
                    "lastRunAt": iso_of(&state["lastRunAtMs"]),
                    "lastStatus": state["lastStatus"].as_str(),
                }))
            })
            .collect(),
    )
}

/// Copies finished runs into `cron_runs`; a job is asked only when it ran since
/// the newest one stored. `(new rows, jobs fetched)`.
pub fn sync_cron_runs(db: &Connection, cli: &dyn CronCli) -> Result<Result<(usize, usize), String>, Fail> {
    let listed = match cli.call(&LIST_ARGS) {
        Ok(listed) => listed,
        Err(error) => return Ok(Err(error.message)),
    };
    let Some(jobs) = jobs_of(&listed) else { return Ok(Err("cron list: the answer is not a job list".into())) };
    let mut stale = Vec::new();
    for job in &jobs {
        let Some((id, name)) = named(job) else { continue };
        let Some(last) = job["state"]["lastRunAtMs"].as_f64() else { continue };
        let newest: Option<Option<f64>> = one(db, "SELECT MAX(run_at) FROM cron_runs WHERE job_id = ?", [id], |r| r.get(0))?;
        if last > newest.flatten().unwrap_or(0.0) {
            stale.push((id.to_string(), name.to_string()));
        }
    }
    let mut inserted = 0;
    for (id, name) in &stale {
        // One job failing must not hide the others.
        let Ok(out) = cli.call(&["runs", "--id", id, "--json", "--limit", RUNS_PER_JOB]) else { continue };
        let Ok(data) = serde_json::from_str::<Value>(&out) else { continue };
        for entry in data["entries"].as_array().into_iter().flatten() {
            let Some(run_at) = entry["runAtMs"].as_f64() else { continue };
            let text = |k: &str| entry[k].as_str().map(|t| js_head(t, OUTPUT_CAP).to_string());
            let number = |k: &str| entry[k].as_f64().map(|t| t as i64);
            inserted += store::run(
                db,
                "INSERT OR IGNORE INTO cron_runs (job_id, job_name, run_at, ended_at, duration_ms, status, error, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                params![id, name, run_at as i64, number("ts"), number("durationMs"), entry["status"].as_str().unwrap_or("unknown"), text("error"), text("output")],
            )?;
        }
    }
    Ok(Ok((inserted, stale.len())))
}

struct CronRun {
    job_id: String,
    job_name: String,
    run_at: i64,
    ended_at: Option<i64>,
    duration_ms: Option<i64>,
    status: String,
    error: Option<String>,
    output: Option<String>,
}

/// Recent runs with the tokens of the chat turns they started.
pub fn list_cron_runs(db: &Connection, job_id: Option<&str>, limit: f64) -> Result<Vec<Value>, Fail> {
    let limit = limit.clamp(1.0, 500.0);
    let runs = all(
        db,
        "SELECT job_id, job_name, run_at, ended_at, duration_ms, status, error, output FROM cron_runs WHERE (?1 IS NULL OR job_id = ?1) ORDER BY run_at DESC LIMIT ?2",
        params![job_id, limit as i64],
        |r| Ok(CronRun { job_id: r.get(0)?, job_name: r.get(1)?, run_at: r.get(2)?, ended_at: r.get(3)?, duration_ms: r.get(4)?, status: r.get(5)?, error: r.get(6)?, output: r.get(7)? }),
    )?;
    runs.into_iter()
        .map(|run| {
            let tokens: Option<(f64, f64, Option<f64>)> = one(
                db,
                "SELECT CAST(COALESCE(SUM(m.usage_prompt_tokens), 0) AS REAL), CAST(COALESCE(SUM(m.usage_completion_tokens), 0) AS REAL), CAST(SUM(m.cost_cents) AS REAL)
     FROM messages m JOIN topics t ON t.session_key = m.session_key
     WHERE t.name = ?3 AND m.role = 'assistant' AND m.timestamp BETWEEN ?1 AND ?2",
                params![iso(run.run_at)?, iso(run.ended_at.unwrap_or(run.run_at) + 60_000)?, run.job_name],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let (input, output_tokens, cents) = tokens.unwrap_or((0.0, 0.0, None));
            Ok(json!({
                "jobId": run.job_id, "jobName": run.job_name, "runAt": run.run_at, "endedAt": run.ended_at, "durationMs": run.duration_ms,
                "status": run.status, "error": run.error, "output": run.output, "inputTokens": input, "outputTokens": output_tokens, "costUsd": cents.map(|c| c / 100.0),
            }))
        })
        .collect()
}
