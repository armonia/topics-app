//! `server/lib/remote-check.ts`: heavy pre-review checks on a remote machine,
//! with a local fallback.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

use super::jsx;
use super::ports::CheckRunner;

pub const HEAVY_QUEUE_ENV: &str = "TOPICS_HEAVY_CHECK_QUEUE";
pub const HEAVY_PROBE_ENV: &str = "TOPICS_HEAVY_CHECK_PROBE";
pub const CONTACT_TIMEOUT_MS: u64 = 30_000;

static HEAVY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)(e2e|playwright|test:unit|test:touched|bun test|build|vite build)(?-u:\b)").expect("constant"));
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{(cwd|cmd)\}").expect("constant"));

pub fn is_heavy_check(cmd: &str) -> bool {
    HEAVY.is_match(cmd)
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// One pass: a value that itself contains a placeholder is never substituted again.
pub fn remote_command(template: &str, cwd: &str, cmd: &str) -> String {
    PLACEHOLDER.replace_all(template, |c: &regex::Captures| sh_quote(if &c[1] == "cwd" { cwd } else { cmd })).into_owned()
}

pub fn runs_remotely(template: &str, cmd: &str) -> bool {
    !jsx::trim(template).is_empty() && is_heavy_check(cmd)
}

/// Runs `check` (`{name, cmd}`) in `cwd`, on the node when the template says so.
/// The runner enforces the timeout it is given: that is the contact deadline.
pub fn run_with_fallback(runner: &dyn CheckRunner, template: &str, contact_ms: u64, probe_template: &str, check: &Value, cwd: &str, timeout_ms: u64) -> Result<Value, String> {
    let cmd = check["cmd"].as_str().unwrap_or_default();
    if jsx::trim(template).is_empty() || !is_heavy_check(cmd) {
        return runner.run(check, cwd, timeout_ms);
    }
    let name = check["name"].as_str().unwrap_or_default();
    let probe_from = if jsx::trim(probe_template).is_empty() { template } else { probe_template };
    let probe = json!({ "name": format!("{name} (contatto)"), "cmd": remote_command(probe_from, cwd, "true") }); // allow-italian: check name Bun uses
    let (reachable, why) = match runner.run(&probe, cwd, contact_ms) {
        Ok(run) => {
            let why = if run["timedOut"] == true { "nessuna risposta".to_string() } else { format!("contatto uscito {}", run["code"]) }; // allow-italian: text Bun shows
            (run["ok"] == true, why)
        }
        Err(error) => (false, error),
    };
    if runner.aborted() {
        return runner.run(check, cwd, timeout_ms);
    }
    if !reachable {
        let held = runner.local_gate(name)?;
        let run = runner.run(check, cwd, timeout_ms);
        drop(held);
        let mut run = run?;
        let tail = run["tail"].as_str().unwrap_or_default();
        run["tail"] = json!(format!("[nodo remoto non raggiunto: {why}; eseguito in locale]\n{tail}")); // allow-italian: text Bun shows
        run["ranOn"] = json!("local");
        return Ok(run);
    }
    let mut remote = check.clone();
    remote["cmd"] = json!(remote_command(template, cwd, cmd));
    let mut run = runner.run(&remote, cwd, timeout_ms)?;
    run["cmd"] = json!(cmd);
    run["ranOn"] = json!("remote");
    Ok(run)
}
