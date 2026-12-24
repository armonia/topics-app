//! `lib/pty-bridge-process.ts`: who holds the PTY bridge socket, asked to the OS.

use std::time::Duration;

use serde_json::Value;
use topics_server_core::js;

use super::js_space;
use crate::ports::processes::Runner;

const TOOL_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq)]
pub struct BridgeProcess {
    pub pid: u32,
    /// `rust`, `node` or `unknown`.
    pub implementation: &'static str,
    /// ISO time the process started, to the second.
    pub started_at: String,
}

/// `ActiveBridge`.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveBridge {
    pub implementation: String,
    pub reason: String,
    pub path: Option<String>,
    pub pid: Option<u32>,
    pub started_at: Option<String>,
}

/// `ps -o etime=`, `[[dd-]hh:]mm:ss`, in milliseconds.
pub fn parse_elapsed(text: &str) -> Option<u64> {
    let text = text.trim_matches(js_space);
    // Days only come with hours.
    if text.contains('-') && text.matches(':').count() != 2 {
        return None;
    }
    super::reaper_rules::parse_elapsed(text)?.checked_mul(1000)
}

/// Which bridge a process is, from its executable and command line.
pub fn implementation_from_process(executable: &str, command: &str) -> &'static str {
    let executable = executable.trim_matches(js_space).trim_end_matches('/');
    let name = executable.rsplit('/').next().unwrap_or_default();
    if name.starts_with("pty-bridge") {
        return "rust";
    }
    let node = command.match_indices("pty-bridge.mjs").any(|(at, m)| command[at + m.len()..].chars().next().is_none_or(js_space));
    if node {
        "node"
    } else {
        "unknown"
    }
}

/// `identifyBridgeProcess`; never fails. `lsof` is the path of the tool.
pub async fn identify_bridge_process(runner: &impl Runner, lsof: &str, socket_path: &str, self_pid: u32, now_ms: Option<i64>, windows: bool) -> Option<BridgeProcess> {
    if windows {
        return None;
    }
    let listed = runner.run(lsof, &["-t", socket_path], TOOL_TIMEOUT).await.ok()?;
    let pids = listed.split('\n').filter_map(|l| l.trim_matches(js_space).parse::<u32>().ok()).filter(|p| *p > 0 && *p != self_pid);
    let (mut any_bridge, mut first) = (None, None);
    for pid in pids {
        let pid_text = pid.to_string();
        let ps = |column: &'static str| {
            let pid_text = pid_text.clone();
            async move { runner.run("ps", &["-p", &pid_text, "-o", column], TOOL_TIMEOUT).await.map(|s| s.trim_matches(js_space).to_string()) }
        };
        let Some(elapsed) = parse_elapsed(&ps("etime=").await.ok()?) else { continue };
        let executable = ps("comm=").await.ok()?;
        let command = ps("command=").await.ok()?;
        let now = now_ms.unwrap_or_else(js::now_ms);
        let info = BridgeProcess {
            pid,
            implementation: implementation_from_process(&executable, &command),
            started_at: js::iso_time((now - elapsed as i64).div_euclid(1000) * 1000),
        };
        let bridge = info.implementation != "unknown";
        // The bridge started on this very socket wins; then any bridge; then the first holder.
        if bridge && command.split(js_space).any(|word| word == socket_path) {
            return Some(info);
        }
        if bridge && any_bridge.is_none() {
            any_bridge = Some(info.clone());
        }
        first.get_or_insert(info);
    }
    any_bridge.or(first)
}

/// What the OS said over what the bridge said: the process only fills an "unknown".
pub fn with_bridge_process(active: ActiveBridge, info: &BridgeProcess) -> ActiveBridge {
    ActiveBridge {
        implementation: if active.implementation == "unknown" { info.implementation.into() } else { active.implementation },
        pid: Some(info.pid),
        started_at: Some(info.started_at.clone()),
        ..active
    }
}

impl ActiveBridge {
    pub fn to_json(&self) -> Value {
        serde_json::json!({ "implementation": self.implementation, "reason": self.reason, "path": self.path, "pid": self.pid, "startedAt": self.started_at })
    }
}
