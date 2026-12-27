//! A step of the board's own machinery that failed, told apart from a refusal
//! that the measured code can cause (a pre-push hook that declines the content).

use std::sync::LazyLock;

use regex::Regex;

use super::js;

/// A push runs the repo's pre-push hooks, which take minutes on a loaded machine.
pub const PUSH_TIMEOUT_MS: u64 = 300_000;

/// `git push --porcelain` refused the ref because the remote moved on.
pub fn pushed_non_fast_forward(out: &str) -> bool {
    out.contains("[rejected] (non-fast-forward)") || out.contains("[rejected] (fetch first)")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CiStep {
    Push,
    DraftPr,
}

/// Hears a step that failed for the board's own machinery.
pub type OnFault = dyn Fn(CiStep, &str) + Send + Sync;

impl CiStep {
    pub fn name(self) -> &'static str {
        match self {
            CiStep::Push => "push",
            CiStep::DraftPr => "draft-pr",
        }
    }
}

/// Cut by its cap, the network or the host silent, the credentials refused.
pub fn is_board_fault(error: &str) -> bool {
    static FAULT: LazyLock<Regex> = LazyLock::new(|| {
        let causes = [
            "exited 137", "killed after",
            "could not resolve host", "unable to access", "failed to connect", "connection (?:timed out|refused|reset)",
            "operation timed out", "network is unreachable", "remote end hung up", "early eof",
            "ssl certificate", "schannel", "gnutls", "tls handshake",
            "authentication failed", r"permission denied \(publickey", "could not read username", "http 401", "http 403",
            "http 5[0-9][0-9]", "error connecting to", "gh auth login", "not logged in",
        ];
        Regex::new(&format!("(?i-u:{})", causes.join("|"))).expect("static pattern")
    });
    FAULT.is_match(error)
}

/// Says a failed step in the server log; the caller hears of it only when the
/// cause is the board's machinery.
pub fn report_step_fault(task_id: &str, sha: &str, step: CiStep, reason: &str, on_fault: Option<&OnFault>) {
    eprintln!("[ci-evidence] {} {} failed on {}: {reason}", js::cut(task_id, 8), step.name(), js::cut(sha, 8));
    if let Some(report) = on_fault.filter(|_| is_board_fault(reason)) {
        report(step, reason);
    }
}
