//! `agent-tools.ts`: the sub-agents of a session.

use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::http::{Send, Tool};
use crate::js;
use crate::server::{fail, Bridge, Progress};

/// A child in a new worktree answers only once the checkout is ready.
const SPAWN_WORKTREE_TIMEOUT: Duration = Duration::from_secs(240);

fn need<'a>(tool: &str, key: &str, args: &'a Value) -> Tool<&'a str> {
    match js::filled(args, key) {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: '{key}' (string) is required")),
    }
}

impl Bridge {
    fn agent_path(&self, id: &str, rest: &str) -> String {
        self.session_path(&format!("/agents/{}{rest}", js::encode(id)))
    }

    pub(crate) async fn spawn_agent(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let prompt = need("spawn_agent", "prompt", args)?;
        let mut payload = Map::new();
        payload.insert("prompt".into(), json!(prompt));
        for key in ["name", "cwd", "model", "agent_type", "effort", "runtime", "machine"] {
            if let Some(v) = js::filled(args, key) {
                payload.insert(key.into(), json!(v));
            }
        }
        let foreground = js::field(args, "run_in_background") == Some(&Value::Bool(false));
        if foreground {
            payload.insert("run_in_background".into(), json!(false));
        }
        let isolated = js::string(args, "isolation") == Some("worktree");
        if let Some(v) = js::filled(args, "isolation") {
            payload.insert("isolation".into(), json!(v));
        }
        let how = Send { budget: isolated.then_some(SPAWN_WORKTREE_TIMEOUT), ..Send::default() };
        let body = self.http("POST", &self.session_path("/agents/spawn"), Some(&Value::Object(payload)), how).await?.unwrap_or(Value::Null);
        let Some(id) = js::string(&body, "agentId") else { return fail("spawn_agent: server did not return an agentId") };
        let shown = |key: &str| js::field(&body, key).filter(|v| js::truthy(Some(v))).map(|v| js::text(Some(v)));
        let part = |label: &str, v: Option<String>| v.map_or_else(String::new, |v| format!(" · {label}={v}"));
        let head = format!(
            "spawned sub-agent \"{}\" · agentId={id} · cwd={}{}{}{}{}{}",
            js::or(&body, "name", id),
            js::or(&body, "cwd", "?"),
            part("branch", shown("branch")),
            part("runtime", shown("runtimeNote").or_else(|| shown("runtime"))),
            part("model", shown("model").or_else(|| shown("modelNote"))),
            part("agent_type", shown("agentType")),
            part("effort", shown("effort")),
        );
        let later = if js::string(&body, "notify") == Some("chat") {
            "its result will wake this chat when its turn ends, no need to poll".to_string()
        } else {
            format!("read its output with read_agent(agent_id=\"{id}\")")
        };
        if !foreground {
            return Ok(format!("{head} — {later}"));
        }

        let deadline = tokio::time::Instant::now() + self.timings.spawn_foreground;
        let wait = self.agent_path(id, "/wait");
        let mut leg = 1;
        while tokio::time::Instant::now() < deadline && !self.is_stopped() {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            let ms = self.timings.spawn_wait_leg.min(left).max(Duration::from_millis(100)).as_millis() as u64;
            let how = Send { budget: Some(Duration::from_millis(ms + 15_000)), stoppable: true, retry: None };
            let Ok(r) = self.http("GET", &format!("{wait}?legMs={ms}"), None, how).await else { break };
            let r = r.unwrap_or(Value::Null);
            match js::string(&r, "status") {
                Some("done") => {
                    if let Some(result) = js::field(&r, "result").filter(|v| js::truthy(Some(v))) {
                        return Ok(format!("{head}\n\n{}", self.ports.subagent_wake_text(result)));
                    }
                }
                Some("released") => break,
                _ => {}
            }
            progress.beat(leg, "the sub-agent is working");
            leg += 1;
        }
        let _ = self.get(&format!("{wait}?release=1")).await;
        if self.is_stopped() {
            let rest = head.strip_prefix("spawned ").unwrap_or(&head);
            return fail(format!("spawn_agent: the turn was stopped while waiting; {rest} goes on — {later}"));
        }
        let minutes = (self.timings.spawn_foreground.as_millis() as f64 / 60_000.0 + 0.5).floor();
        Ok(format!("{head} — still working after {minutes} minutes: status=running; {later}"))
    }

    pub(crate) async fn send_to_agent(&self, args: &Value) -> Tool {
        let id = need("send_to_agent", "agent_id", args)?;
        let input = need("send_to_agent", "input", args)?;
        let mut body = json!({ "input": input });
        if js::field(args, "raise_cap") == Some(&Value::Bool(true)) {
            body["raiseCap"] = json!(true);
        }
        let res = self.call("POST", &self.agent_path(id, "/send"), Some(&body)).await?;
        let is = |k: &str, v: bool| js::field(&res, k) == Some(&Value::Bool(v));
        if is("held", true) {
            return Ok(format!("held for {id}: the project is paused, so the message is held in memory and goes out by itself when it is resumed, as long as the server stays up. If it did not go out after the resume, send it again"));
        }
        if is("ok", false) && is("dropped", true) {
            return Ok(format!("not sent to {id}: the input contained only Ctrl+Z, so nothing was sent and no reply is expected"));
        }
        let mut resumed = if js::truthy(js::field(&res, "resumed")) { " (it had ended: resumed from where it was)".to_string() } else { String::new() };
        if let Some(note) = js::filled(&res, "note") {
            resumed = format!("{resumed}. {note}");
        }
        if let Some(wakes) = js::filled(&res, "wakes") {
            return Ok(format!("sent to {id}{resumed}. It was spawned by another session ({wakes}): its result wakes that session, not this one; follow it here with read_agent(agent_id=\"{id}\")"));
        }
        Ok(format!("sent to {id}{resumed} — its reply arrives like its first result (a chat is woken; otherwise read_agent(agent_id=\"{id}\"))"))
    }

    pub(crate) async fn read_agent(&self, args: &Value) -> Tool {
        let id = need("read_agent", "agent_id", args)?;
        let since = js::num(args, "since").unwrap_or(0.0);
        let path = self.agent_path(id, &format!("/read?since={}", js::number_text(since)));
        let body = self.get(&path).await?;
        let next = js::number_text(js::num(&body, "nextOffset").unwrap_or(since));
        let footer = format!("\n[since={next} source={}] — pass since={next} next time to page only new output", js::or(&body, "source", "?"));
        if js::string(&body, "source") == Some("buffer") {
            let buffer = js::tail(js::string(&body, "buffer").unwrap_or(""), 4000);
            let shown = if buffer.is_empty() { "(no output yet)".into() } else { format!("(transcript not ready yet — raw terminal tail)\n{buffer}") };
            return Ok(shown + &footer);
        }
        let events = js::array(&body, "events").map_or(&[] as &[Value], Vec::as_slice);
        if events.is_empty() {
            return Ok(format!("(no new output){footer}"));
        }
        let rendered: Vec<String> = events
            .iter()
            .map(|e| {
                if js::string(e, "type") == Some("tool_use") {
                    let input = js::field(e, "input").map_or_else(String::new, js::stringify);
                    js::trim(&format!("[tool_use] {} {input}", js::or(e, "name", "?"))).to_string()
                } else {
                    format!("[assistant] {}", js::or(e, "text", ""))
                }
            })
            .collect();
        Ok(rendered.join("\n\n") + &footer)
    }

    pub(crate) async fn list_agents(&self) -> Tool {
        let body = self.get(&self.session_path("/agents")).await?;
        let agents = js::array(&body, "agents").map_or(&[] as &[Value], Vec::as_slice);
        if agents.is_empty() {
            return Ok("No sub-agents spawned.".into());
        }
        let rows: Vec<String> = agents
            .iter()
            .map(|a| {
                let branch = js::field(a, "branch").filter(|b| js::truthy(Some(b)));
                let branch = branch.map_or_else(String::new, |b| format!(" branch={}", js::text(Some(b))));
                let state = match js::field(a, "state").filter(|s| js::truthy(Some(s)) && s.as_str() != Some("running")) {
                    Some(state) => js::text(Some(state)),
                    None => js::some(a, "phase").map_or_else(
                        || if js::truthy(js::field(a, "busy")) { "busy".into() } else { "idle".into() },
                        |p| js::text(Some(p)),
                    ),
                };
                let name = js::some(a, "name").map_or_else(|| js::text(js::field(a, "agentId")), |n| js::text(Some(n)));
                format!("[{state}] {name} id={} machine={} cwd={}{branch}", js::text(js::field(a, "agentId")), js::or(a, "machine", "local"), js::or(a, "cwd", "?"))
            })
            .collect();
        Ok(rows.join("\n"))
    }

    pub(crate) async fn stop_agent(&self, args: &Value) -> Tool {
        let id = need("stop_agent", "agent_id", args)?;
        let body = self.call("POST", &self.agent_path(id, "/stop"), Some(&json!({}))).await?;
        Ok(match js::field(&body, "branch").filter(|b| js::truthy(Some(b))).map(|b| js::text(Some(b))) {
            Some(branch) => format!("stopped sub-agent {id} · branch={branch} (read it with `git log main..{branch}`)"),
            None => format!("stopped sub-agent {id}"),
        })
    }
}
