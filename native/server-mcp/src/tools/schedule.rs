//! `schedule-tools.ts`, and `phone-tools.ts`.

use serde_json::{json, Map, Value};

use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

const JOBS: &str = "/api/scheduled-jobs";

fn need<'a>(tool: &str, field: &str, value: Option<&'a Value>) -> Tool<&'a str> {
    match value.and_then(Value::as_str).map(js::trim).filter(|v| !v.is_empty()) {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: '{field}' (non-empty string) is required")),
    }
}

fn answer(tool: &str, value: Option<Value>) -> Tool<Value> {
    match value {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: the server sent no answer")),
    }
}

fn job_path(id: &str, rest: &str) -> String {
    format!("{JOBS}/{}{rest}", js::encode(id))
}

fn line(job: &Value) -> String {
    let state = if js::truthy(js::field(job, "shadow")) {
        "on trial (shadow)"
    } else if js::truthy(js::field(job, "enabled")) {
        "on"
    } else {
        "paused"
    };
    let schedule = js::field(job, "schedule").map_or_else(|| "undefined".into(), js::stringify);
    let last = js::field(job, "lastRun").filter(|r| js::truthy(Some(r))).map_or_else(|| "never".into(), |r| js::text(js::field(r, "status")));
    let f = |k| js::text(js::field(job, k));
    format!("{} · {} · {state} · {schedule} · next {} · last {last}", f("id"), f("name"), js::or(job, "nextRunAt", "none"))
}

impl Bridge {
    async fn refuse_shadow(&self, tool: &str, id: Option<&Value>) -> Tool<()> {
        let id = need(tool, "job_id", id)?;
        let job = self.get(&job_path(id, "")).await?;
        if js::truthy(js::field(&job, "shadow")) {
            return fail(format!("{tool}: job {id} is on trial (shadow) and belongs to the external engine"));
        }
        Ok(())
    }

    pub(crate) async fn create_scheduled_job(&self, args: &Value) -> Tool {
        let name = need("create_scheduled_job", "name", js::field(args, "name"))?;
        let agent = js::string(args, "prompt").is_some_and(|p| !js::trim(p).is_empty());
        if !agent && !js::array(args, "command").is_some_and(|c| c.iter().all(Value::is_string)) {
            return fail("create_scheduled_job: 'command' must be a list of strings");
        }
        let mut action = Map::new();
        if agent {
            action.insert("kind".into(), json!("agent"));
            action.insert("prompt".into(), js::field(args, "prompt").cloned().unwrap_or(Value::Null));
            if let Some(v) = js::filled(args, "agent_id") {
                action.insert("agentId".into(), json!(v));
            }
            if let Some(v) = js::filled(args, "model") {
                action.insert("model".into(), json!(v));
            }
            if let Some(v) = js::num(args, "timeout_sec") {
                action.insert("timeoutMs".into(), js::value_of(v * 1000.0));
            }
        } else {
            action.insert("kind".into(), json!("command"));
            action.insert("argv".into(), js::field(args, "command").cloned().unwrap_or(Value::Null));
            if let Some(v) = js::filled(args, "cwd") {
                action.insert("cwd".into(), json!(v));
            }
            if let Some(v) = js::string(args, "stdin") {
                action.insert("stdin".into(), json!(v));
            }
            if let Some(v) = js::field(args, "timeout_sec").filter(|v| v.is_number()) {
                action.insert("timeoutSec".into(), v.clone());
            }
        }
        let mut body = Map::new();
        body.insert("name".into(), json!(name));
        if let Some(s) = js::field(args, "schedule") {
            body.insert("schedule".into(), s.clone());
        }
        body.insert("action".into(), Value::Object(action));
        body.insert("createdBy".into(), json!(format!("agent:{}", self.args.session_key)));
        if let Some(v) = js::filled(args, "project_id") {
            body.insert("projectId".into(), json!(v));
        }
        if let Some(d) = js::field(args, "deliver").filter(|d| d.is_object() || d.is_array()) {
            body.insert("deliver".into(), d.clone());
        }
        let job = answer("create_scheduled_job", self.http("POST", JOBS, Some(&Value::Object(body)), Default::default()).await?)?;
        let born = if js::truthy(js::field(&job, "enabled")) { "created and on" } else { "created PAUSED, the person turns it on" };
        // Nobody but whoever wrote it can write it again: it must read what holds it.
        let why = js::filled(&job, "waitsBecause").map_or_else(String::new, |why| format!("\nWhat holds it: {why}"));
        Ok(format!("{born} · {}{why}", line(&job)))
    }

    pub(crate) async fn list_scheduled_jobs(&self, args: &Value) -> Tool {
        let q = js::filled(args, "project_id").map_or_else(String::new, |p| format!("?projectId={}", js::encode(p)));
        let res = answer("list_scheduled_jobs", self.http("GET", &format!("{JOBS}{q}"), None, Default::default()).await?)?;
        let Some(all) = js::array(&res, "jobs") else { return fail("undefined is not an object (evaluating 'all.filter')") };
        let jobs: Vec<&Value> = all.iter().filter(|j| !js::truthy(js::field(j, "shadow"))).collect();
        let trial = all.len() - jobs.len();
        let tail = if trial > 0 { format!("\n({trial} more on trial, shadow: they only record what they would run)") } else { String::new() };
        Ok(if jobs.is_empty() {
            format!("no scheduled jobs{tail}")
        } else {
            jobs.iter().map(|j| line(j)).collect::<Vec<_>>().join("\n") + &tail
        })
    }

    pub(crate) async fn run_scheduled_job(&self, args: &Value) -> Tool {
        let id = need("run_scheduled_job", "job_id", js::field(args, "job_id"))?;
        let run = answer("run_scheduled_job", self.http("POST", &job_path(id, "/run"), Some(&json!({})), Default::default()).await?)?;
        Ok(format!("run {} · {}", js::text(js::field(&run, "id")), js::text(js::field(&run, "status"))))
    }

    pub(crate) async fn pause_scheduled_job(&self, args: &Value) -> Tool {
        self.refuse_shadow("pause_scheduled_job", js::field(args, "job_id")).await?;
        let id = need("pause_scheduled_job", "job_id", js::field(args, "job_id"))?;
        let job = answer("pause_scheduled_job", self.http("PATCH", &job_path(id, ""), Some(&json!({ "enabled": false })), Default::default()).await?)?;
        Ok(format!("paused · {}", line(&job)))
    }

    pub(crate) async fn delete_scheduled_job(&self, args: &Value) -> Tool {
        let id = need("delete_scheduled_job", "job_id", js::field(args, "job_id"))?;
        self.refuse_shadow("delete_scheduled_job", Some(&json!(id))).await?;
        self.call("DELETE", &job_path(id, ""), None).await?;
        Ok(format!("deleted {id}"))
    }

    pub(crate) async fn phone_test(&self, args: &Value) -> Tool {
        const ACTIONS: [&str; 7] = ["open", "screenshot", "record_start", "record_stop", "console", "close", "status"];
        let Some(action) = js::string(args, "action").filter(|a| ACTIONS.contains(a)) else {
            return fail(format!("phone_test: 'action' must be one of {}", ACTIONS.join(", ")));
        };
        let mut request = json!({ "action": action });
        for key in ["url", "device", "backend"] {
            if let Some(v) = js::filled(args, key).filter(|v| !(key == "backend" && *v == "auto")) {
                request[key] = json!(v);
            }
        }
        if let Some(s) = js::field(args, "seconds").filter(|s| s.is_number()) {
            request["seconds"] = s.clone();
        }
        Ok(self.ports.phone_test(request).await?)
    }
}
