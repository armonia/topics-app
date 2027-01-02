//! The ports that cross two areas of this crate, wired here so that only what
//! really belongs to other slices is left to the integrator.

use std::time::Duration;

use serde_json::Value;

use crate::api::machine::RunResult;
use crate::api::processes::{self, BoundedResult, SpawnOptions};
use crate::{machine, nodes, ports, primary};

/// The real `processes` area behind the small runner and parser ports.
#[derive(Debug, Clone, Copy, Default)]
pub struct Processes;

impl ports::machine::BoundedRunner for Processes {
    fn run(&self, argv: Vec<String>, timeout: Duration) -> ports::machine::Fut<'_, RunResult> {
        Box::pin(async move {
            let done = processes::run_bounded(&argv, SpawnOptions { timeout, ..Default::default() }).await;
            RunResult {
                code: done.exit_code,
                stdout: done.stdout,
                stderr: done.stderr,
                timed_out: done.timed_out,
                missing: done.spawn_failed,
            }
        })
    }
}

impl ports::nodes::Runner for Processes {
    async fn run(&self, argv: Vec<String>, options: SpawnOptions) -> BoundedResult {
        processes::run_bounded(&argv, options).await
    }
}

impl ports::processes::Runner for Processes {
    /// What the program wrote, whatever its exit code: `ps` of a process just gone exits 1.
    fn run<'a>(&'a self, command: &'a str, args: &'a [&'a str], timeout: Duration) -> ports::processes::BoxFuture<'a, Result<String, String>> {
        Box::pin(async move {
            let argv: Vec<String> = std::iter::once(command).chain(args.iter().copied()).map(str::to_string).collect();
            let done = processes::run_bounded(&argv, SpawnOptions { timeout, ..Default::default() }).await;
            if done.spawn_failed || done.timed_out {
                return Err(format!("{command}: {}", if done.timed_out { "no answer in time" } else { "did not start" }));
            }
            Ok(done.stdout)
        })
    }
}

impl ports::processes::SwapParser for Processes {
    fn swap_used_mb(&self, sysctl: &str) -> Option<f64> {
        nodes::mem_signal::parse_swap_used_mb(sysctl)
    }

    fn swap_total_mb(&self, sysctl: &str) -> Option<f64> {
        nodes::mem_signal::parse_swap_total_mb(sysctl)
    }
}

fn owned(headers: Vec<(&'static str, String)>) -> Vec<(String, String)> {
    headers.into_iter().map(|(name, value)| (name.to_string(), value)).collect()
}

/// For `NodeWiring::outgoing_headers`.
pub fn outgoing_headers(role: &primary::role::PrimaryRole) -> Vec<(String, String)> {
    owned(role.outgoing_headers())
}

/// For `NodeWiring::pairing_headers`.
pub fn pairing_headers(role: &primary::role::PrimaryRole) -> Vec<(String, String)> {
    owned(role.pairing_headers())
}

/// For `NodeWiring::capabilities_from_wire`: `Null` when the node does not say.
pub fn capabilities_from_wire(raw: &Value) -> Value {
    machine::capabilities::capabilities_from_wire(raw)
        .and_then(|caps| serde_json::to_value(caps).ok())
        .unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::ports::machine::BoundedRunner as _;

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_probe_runner_reads_a_real_process_and_names_a_missing_one() {
        let ok = Processes.run(vec!["sh".into(), "-c".into(), "printf out; printf err >&2; exit 3".into()], Duration::from_secs(10)).await;
        assert_eq!((ok.code, ok.stdout.as_str(), ok.stderr.as_str(), ok.missing), (Some(3), "out", "err", false));
        let missing = Processes.run(vec!["topics-no-such-executable".into()], Duration::from_secs(10)).await;
        assert!(missing.missing);
        assert_eq!(missing.code, None);
    }

    #[test]
    fn a_node_without_capabilities_reports_null() {
        assert_eq!(capabilities_from_wire(&Value::from("no")), Value::Null);
        assert_eq!(capabilities_from_wire(&serde_json::json!({ "os": "linux", "tools": ["git"] }))["tools"][0], "git");
    }
}
