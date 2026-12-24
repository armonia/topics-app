//! `process-tools.ts`, `command-tools.ts` and the ports already taken.

use std::time::Duration;

use serde_json::{json, Value};

use crate::catalog::is_board_profile;
use crate::http::{Send, Tool};
use crate::js;
use crate::server::{fail, Bridge};

const MAX_OUTPUT: usize = 8000;

fn need_process<'a>(tool: &str, args: &'a Value) -> Tool<&'a str> {
    match js::filled(args, "process_id") {
        Some(id) => Ok(id),
        None => fail(format!("{tool}: 'process_id' (string) is required")),
    }
}

fn cap_stop_note(body: &Value) -> String {
    let minutes = js::field(body, "capStopMinutes");
    if !js::truthy(minutes) {
        return String::new();
    }
    format!("\n[stopped by the time cap after {} minutes: shorten it (run parts in parallel, offload, cut slow tests) or, if it waits for a time or an event, schedule it (schedule)]", js::text(minutes))
}

/// The tail of a long output, and the line that says it was cut.
fn tail_of(body: &Value, hint: &str) -> (String, String) {
    let output = js::string(body, "output").unwrap_or("");
    if js::len(output) > MAX_OUTPUT {
        (format!("…(truncated, showing tail; {hint})\n"), js::tail(output, MAX_OUTPUT))
    } else {
        (String::new(), output.to_string())
    }
}

fn exit_of(body: &Value) -> String {
    js::some(body, "exitCode").map_or_else(String::new, |c| format!(" exit={}", js::text(Some(c))))
}

/// `formatPortsInUse`.
pub fn format_ports_in_use(entries: &[Value]) -> String {
    if entries.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = entries
        .iter()
        .map(|e| format!("  {} {} ({})", js::text(js::field(e, "port")), js::or(e, "project", "not launched by Topics"), js::text(js::field(e, "command"))))
        .collect();
    format!("Ports already in use on this machine (pick a free one, e.g. via --port or PORT, before starting a server):\n{}", lines.join("\n"))
}

impl Bridge {
    pub(crate) async fn run_script(&self, args: &Value) -> Tool {
        let Some(script) = js::filled(args, "script") else { return fail("run_script: 'script' (string) is required") };
        let body = self.call("POST", &self.session_path("/scripts/run"), Some(&json!({ "scriptName": script }))).await?;
        let Some(id) = js::string(&body, "processId") else { return fail("run_script: server did not return a processId") };
        Ok(format!("started · processId={id} · pid={} — read output with read_process_output(process_id=\"{id}\")", js::or(&body, "pid", "?")))
    }

    pub(crate) async fn list_processes(&self) -> Tool {
        let body = self.get(&self.session_path("/scripts")).await?;
        let in_use = format_ports_in_use(js::array(&body, "portsInUse").map_or(&[], Vec::as_slice));
        let with_ports = |text: String| if in_use.is_empty() { text } else { format!("{text}\n\n{in_use}") };
        let scripts = js::array(&body, "scripts").map_or(&[] as &[Value], Vec::as_slice);
        if scripts.is_empty() {
            return Ok(with_ports("No processes running or recent.".into()));
        }
        let rows: Vec<String> = scripts
            .iter()
            .map(|s| {
                let ports = js::array(s, "ports")
                    .filter(|p| !p.is_empty())
                    .map_or_else(String::new, |p| format!(" ports={}", js::text(Some(&Value::Array(p.clone())))));
                let capped = if js::truthy(js::field(s, "timedOut")) { " stopped-by-time-cap" } else { "" };
                let t = |k| js::text(js::field(s, k));
                format!("[{}] {} id={} pid={}{ports}{}{capped}", t("status"), t("scriptName"), t("processId"), js::or(s, "pid", "?"), exit_of(s))
            })
            .collect();
        Ok(with_ports(rows.join("\n")))
    }

    pub(crate) async fn read_process_output(&self, args: &Value) -> Tool {
        let id = need_process("read_process_output", args)?;
        let offset = js::num(args, "offset").unwrap_or(0.0);
        let path = self.session_path(&format!("/scripts/{}/output?offset={}", js::encode(id), js::number_text(offset)));
        let body = self.get(&path).await?;
        let (head, output) = tail_of(&body, "call again with the returned offset to page");
        let done = if js::truthy(js::field(&body, "done")) { " done" } else { "" };
        let footer = format!("[offset={} status={}{done}{}]", js::or(&body, "offset", "0"), js::or(&body, "status", "?"), exit_of(&body));
        Ok(format!("{head}{output}\n{footer}{}", cap_stop_note(&body)))
    }

    pub(crate) async fn wait_for_process(&self, args: &Value) -> Tool {
        let id = need_process("wait_for_process", args)?;
        let mut pairs: Vec<(&str, String)> = Vec::new();
        if let Some(o) = js::num(args, "offset") {
            pairs.push(("offset", js::number_text(o)));
        }
        let timeout = js::num(args, "timeout_ms");
        if let Some(t) = timeout {
            pairs.push(("timeout_ms", js::number_text(t)));
        }
        if let Some(u) = js::filled(args, "until") {
            pairs.push(("until", u.to_string()));
        }
        let path = self.session_path(&format!("/scripts/{}/wait?{}", js::encode(id), js::query(&pairs)));
        // The transport gives up after the server's own timer, never before it.
        let budget = Duration::from_millis((timeout.map_or(120_000.0, |t| t.min(240_000.0)).max(-20_000.0) + 20_000.0) as u64);
        let how = Send { budget: Some(budget), stoppable: true, retry: None };
        let body = self.http("GET", &path, None, how).await?.unwrap_or(Value::Null);
        let (head, output) = tail_of(&body, "re-read from the returned offset to page");
        let reason = js::or(&body, "reason", "timeout");
        let secs = (js::num(&body, "waitedMs").unwrap_or(0.0) / 1000.0 + 0.5).floor();
        let secs = js::number_text(secs);
        let exit = exit_of(&body);
        let status = js::or(&body, "status", "?");
        let ended = js::field(&body, "status").is_some_and(|s| s.as_str() != Some("running"));
        let offset = js::or(&body, "offset", "0");
        let verdict = match reason.as_str() {
            "exit" => format!("finished after {secs}s · status={status}{exit}"),
            "match" => {
                let state = if ended { format!("finished · status={}{exit}", js::text(js::field(&body, "status"))) } else { "still running".into() };
                format!("matched after {secs}s · {state}")
            }
            _ => format!("STILL RUNNING after {secs}s (not an error) · call wait_for_process again with offset={offset}"),
        };
        let dropped = js::field(&body, "truncatedLines");
        let lost = if js::truthy(dropped) { format!(" dropped={}", js::text(dropped)) } else { String::new() };
        Ok(format!("{head}{output}\n[reason={reason} offset={offset}{lost}] {verdict}{}", cap_stop_note(&body)))
    }

    pub(crate) async fn stop_process(&self, args: &Value) -> Tool {
        let id = need_process("stop_process", args)?;
        self.call("POST", &self.session_path(&format!("/scripts/{}/stop", js::encode(id))), Some(&json!({}))).await?;
        Ok(format!("stopped {id}"))
    }

    pub(crate) async fn run_command(&self, args: &Value) -> Tool {
        let Some(command) = js::string(args, "command").filter(|c| !js::trim(c).is_empty()) else {
            return fail("run_command: 'command' (non-empty string) is required");
        };
        let mut body = json!({ "command": command });
        if let Some(cwd) = js::filled(args, "cwd") {
            body["cwd"] = json!(cwd);
        }
        if js::field(args, "wake") == Some(&Value::Bool(false)) {
            body["wake"] = json!(false);
        }
        if let Some(d) = js::string(args, "description").filter(|d| !js::trim(d).is_empty()) {
            body["description"] = json!(d);
        }
        let res = self.call("POST", &self.session_path("/commands/run"), Some(&body)).await?;
        let Some(id) = js::string(&res, "processId") else { return fail("run_command: server did not return a processId") };
        let after = if !js::truthy(js::field(&res, "wake")) {
            "no wake: check it with read_process_output or wait_for_process"
        } else if is_board_profile(self.args.profile.as_deref()) {
            "now get its outcome with wait_for_process in this same turn, and do not end your turn while it runs"
        } else {
            "this topic gets a message with the outcome when it ends, so you can end your turn"
        };
        let retry_of = js::string(args, "retry_of").map_or("", js::trim);
        let link = if retry_of.is_empty() { String::new() } else { format!(" · retry_of={retry_of}") };
        Ok(format!("started · processId={id}{link} · pid={} · {after}", js::or(&res, "pid", "?")))
    }
}
