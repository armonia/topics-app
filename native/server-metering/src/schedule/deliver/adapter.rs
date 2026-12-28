//! `deliver/adapter.ts`: one command that carries a text out of the app. The
//! text goes on stdin; stderr never leaves the app.

use std::process::ExitStatus;
use topics_server_core::server_jobs::{reap_tracked, track_server_job, JobOwner, TrackedJob};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::schedule::deliver::settings::{AdapterConfig, Destination};

#[derive(Debug, Clone)]
pub struct AdapterValues {
    pub destination: Destination,
    pub title: String,
    pub job_id: String,
    pub run_id: String,
    pub key: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AdapterCall {
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub stdin: String,
}

#[derive(Debug, Clone, Default)]
pub struct AdapterResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    /// Over the time limit, or a pipe left open: it may have gone out.
    pub timed_out: bool,
    pub signal: Option<String>,
}

pub trait AdapterRunner: Send + Sync {
    fn run(&self, call: &AdapterCall) -> Result<AdapterResult, String>;
}

const PLACEHOLDERS: [&str; 7] = ["{channel}", "{chat}", "{thread}", "{title}", "{jobId}", "{runId}", "{key}"];
pub const ADAPTER_TIMEOUT_MS: u64 = 60_000;

fn has_placeholder(template: &str) -> bool {
    PLACEHOLDERS.iter().any(|p| template.contains(p))
}

/// One pass: a filled value is never filled again.
fn fill(template: &str, values: &AdapterValues) -> String {
    let value_of = |name: &str| match name {
        "{channel}" => &values.destination.channel,
        "{chat}" => &values.destination.chat,
        "{thread}" => &values.destination.thread,
        "{title}" => &values.title,
        "{jobId}" => &values.job_id,
        "{runId}" => &values.run_id,
        _ => &values.key,
    };
    let mut out = String::new();
    let mut rest = template;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        match PLACEHOLDERS.iter().find(|p| rest.starts_with(**p)) {
            Some(name) => {
                out.push_str(value_of(name));
                rest = &rest[name.len()..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Fills the placeholders; an empty argument goes with the literal option that introduced it.
pub fn expand_argv(argv: &[String], values: &AdapterValues) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut introducer = false;
    for (index, template) in argv.iter().enumerate() {
        // The executable is never filled: a job title must not choose what runs.
        let item = if index == 0 { template.clone() } else { fill(template, values) };
        if !item.is_empty() {
            out.push(item);
            introducer = index > 0 && template.starts_with('-') && !has_placeholder(template);
            continue;
        }
        if introducer && out.len() > 1 {
            out.pop();
        }
        introducer = false;
    }
    out
}

/// `Bun.which`.
fn which(name: &str, path: &str) -> Option<PathBuf> {
    let executable = |p: &Path| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            p.is_file()
        }
    };
    std::env::split_paths(path).map(|dir| dir.join(name)).find(|p| executable(p))
}

/// `base_env`: the server's environment without the secrets a child must not get.
pub fn adapter_call(config: &AdapterConfig, values: &AdapterValues, stdin: &str, base_env: &BTreeMap<String, String>) -> Result<AdapterCall, String> {
    let mut argv = expand_argv(&config.argv, values);
    let executable = argv.first().cloned().unwrap_or_default();
    // A bare name is looked up on the PATH once, here: what runs is a path, never a shell word.
    let resolved = if executable.is_empty() || Path::new(&executable).is_absolute() {
        Some(executable.clone())
    } else {
        which(&executable, base_env.get("PATH").map(String::as_str).unwrap_or("")).map(|p| p.to_string_lossy().into_owned())
    };
    let resolved = resolved.filter(|r| !r.is_empty()).ok_or_else(|| format!("The delivery adapter \"{executable}\" was not found."))?;
    argv[0] = resolved;
    let mut env = base_env.clone();
    for (name, value) in &config.env {
        env.insert(name.clone(), fill(value.as_str().unwrap_or(""), values));
    }
    env.insert("TOPICS_DELIVERY_KEY".into(), values.key.clone());
    env.insert("TOPICS_JOB_ID".into(), values.job_id.clone());
    env.insert("TOPICS_JOB_RUN_ID".into(), values.run_id.clone());
    Ok(AdapterCall { argv, env, stdin: stdin.to_string() })
}

/// The server's environment without the secrets (`withoutGatewayToken`).
pub fn child_env() -> BTreeMap<String, String> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .filter(|(k, _)| k != "GATEWAY_TOKEN" && k != "TOPICS_SECRET_AGE_IDENTITY")
        .collect()
}

/// The process leads its own group, so a grandchild holding stdout cannot hold the sweep.
pub struct SpawnAdapter {
    pub timeout_ms: u64,
    pub pipe_grace_ms: u64,
}

impl Default for SpawnAdapter {
    fn default() -> Self {
        Self { timeout_ms: ADAPTER_TIMEOUT_MS, pipe_grace_ms: 2_000 }
    }
}

fn kill_tree(pid: u32) {
    #[cfg(unix)]
    if let Ok(pid) = i32::try_from(pid) {
        // SAFETY: a signal to the process group this adapter created.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill").args(["/pid", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// Asks whether the adapter ended. On Unix a thread waits for it, to take the
/// CPU it used with its exit status.
fn exit_of(mut child: std::process::Child, job: TrackedJob) -> Box<dyn FnMut() -> Option<ExitStatus>> {
    if cfg!(unix) {
        let (done, ended) = std::sync::mpsc::channel();
        let pid = child.id();
        std::thread::spawn(move || {
            if let Ok(status) = reap_tracked(pid, job) {
                let _ = done.send(status);
            }
        });
        return Box::new(move || ended.try_recv().ok());
    }
    Box::new(move || {
        let _ = &job;
        child.try_wait().ok().flatten()
    })
}

type Collected = (Arc<Mutex<Vec<u8>>>, std::thread::JoinHandle<()>);

fn collect(mut pipe: impl Read + Send + 'static) -> Collected {
    let text = Arc::new(Mutex::new(Vec::new()));
    let into = text.clone();
    let done = std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(n) = pipe.read(&mut chunk) {
            if n == 0 {
                break;
            }
            into.lock().unwrap_or_else(|p| p.into_inner()).extend_from_slice(&chunk[..n]);
        }
    });
    (text, done)
}

fn wait_until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    while !done() {
        if start.elapsed() >= limit {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

impl AdapterRunner for SpawnAdapter {
    fn run(&self, call: &AdapterCall) -> Result<AdapterResult, String> {
        let (executable, args) = call.argv.split_first().ok_or("empty argv")?;
        let mut command = Command::new(executable);
        command.args(args).env_clear().envs(&call.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        if let Some(mut stdin) = child.stdin.take() {
            let input = call.stdin.clone();
            std::thread::spawn(move || {
                let _ = stdin.write_all(input.as_bytes());
            });
        }
        let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else { return Err("no pipes".into()) };
        let (out, out_done) = collect(stdout);
        let (err, err_done) = collect(stderr);
        let pid = child.id();
        let job = track_server_job(i64::from(pid), JobOwner::Automation { name: "scheduled delivery".into() });
        let mut exited = exit_of(child, job);
        let grace = Duration::from_millis(self.pipe_grace_ms);
        let mut status = None;
        let mut timed_out = false;
        if !wait_until(Duration::from_millis(self.timeout_ms), || {
            status = exited();
            status.is_some()
        }) {
            timed_out = true;
            kill_tree(pid);
            wait_until(grace, || {
                status = exited();
                status.is_some()
            });
        }
        if !wait_until(grace, || out_done.is_finished() && err_done.is_finished()) {
            timed_out = true;
            kill_tree(pid);
        }
        #[cfg(unix)]
        let signal = status.and_then(|s| std::os::unix::process::ExitStatusExt::signal(&s)).map(|s| match s {
            libc::SIGKILL => "SIGKILL".to_string(),
            libc::SIGTERM => "SIGTERM".to_string(),
            libc::SIGINT => "SIGINT".to_string(),
            libc::SIGHUP => "SIGHUP".to_string(),
            libc::SIGSEGV => "SIGSEGV".to_string(),
            libc::SIGABRT => "SIGABRT".to_string(),
            other => format!("signal {other}"),
        });
        #[cfg(not(unix))]
        let signal = None;
        let text = |t: &Arc<Mutex<Vec<u8>>>| String::from_utf8_lossy(&t.lock().unwrap_or_else(|p| p.into_inner())).into_owned();
        Ok(AdapterResult { exit_code: status.and_then(|s| s.code()).unwrap_or(-1), signal, timed_out, stdout: text(&out), stderr: text(&err) })
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_adapter_is_told_which_delivery_it_runs() {
        let config = AdapterConfig { argv: vec!["/bin/send".into()], env: Default::default() };
        let values = AdapterValues { destination: Default::default(), title: "t".into(), key: "k1".into(), job_id: "j1".into(), run_id: "r1".into() };
        let call = adapter_call(&config, &values, "", &BTreeMap::new()).unwrap();
        let told = ["TOPICS_DELIVERY_KEY", "TOPICS_JOB_ID", "TOPICS_JOB_RUN_ID"].map(|name| call.env[name].clone());
        assert_eq!(told, ["k1", "j1", "r1"]);
    }
}
