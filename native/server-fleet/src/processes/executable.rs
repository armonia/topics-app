//! `utils/executable.ts`: ask a binary at a path for its version.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::{js_space, spawn};

const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ProbeResult {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

/// The first `X.Y[.Z][-tag]` of the first line, else that line.
pub fn parse_version(output: &str) -> Option<String> {
    if output.is_empty() {
        return None;
    }
    let colours = regex::Regex::new(r"\x1b\[[0-9;]*m").ok()?;
    let clean = colours.replace_all(output, "");
    let first = clean.trim_matches(js_space).split('\n').next()?.trim_matches(js_space);
    let semver = regex::Regex::new(r"v?[0-9]+\.[0-9]+(\.[0-9]+)?(-[A-Za-z0-9_.]+)?").ok()?;
    Some(semver.find(first).map_or(first, |m| m.as_str()).to_string())
}

/// `probeBinaryPath`: `<path> --version`, two seconds at most.
pub async fn probe_binary_path(path: &str) -> ProbeResult {
    let spawned = Command::new(path).arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
    let Ok(mut child) = spawned else { return ProbeResult::default() };
    let (mut stdout, mut stderr) = (child.stdout.take(), child.stderr.take());
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let all = async {
        let read_out = async {
            if let Some(s) = &mut stdout {
                let _ = s.read_to_end(&mut out).await;
            }
        };
        let read_err = async {
            if let Some(s) = &mut stderr {
                let _ = s.read_to_end(&mut err).await;
            }
        };
        tokio::join!(read_out, read_err);
        let _ = child.wait().await;
    };
    if tokio::time::timeout(PROBE_TIMEOUT, all).await.is_err() {
        let _ = child.start_kill();
        tokio::spawn(async move { child.wait().await });
        return ProbeResult { available: true, path: Some(path.into()), version: None };
    }
    let (out, err) = (spawn::decode(&out), spawn::decode(&err));
    let said = if out.is_empty() { &err } else { &out };
    ProbeResult { available: true, path: Some(path.into()), version: parse_version(said.trim_matches(js_space)) }
}
