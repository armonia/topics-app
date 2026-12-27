//! What the files of this module share.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use topics_server_files::exec;

use crate::api::{run_git, GitResult, QUERY, TIMEOUT_CODE};
use crate::ports::BranchPorts;

/// Hex text no other call of this machine gets.
pub(super) fn unique() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{:x}{nanos:x}{:x}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

/// A folder of our own under the temporary directory, removed when dropped.
pub(super) struct Scratch(PathBuf);

impl Scratch {
    pub(super) fn new(prefix: &str) -> Option<Scratch> {
        let dir = std::env::temp_dir().join(format!("{prefix}{}", unique()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        // It may hold a bundle of somebody's private code.
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir).ok()?;
        Some(Scratch(dir))
    }

    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Git that never asks for credentials: a prompt nobody answers is a hang.
pub(super) fn quiet_git(cwd: &Path, args: &[&str], timeout: Duration) -> GitResult {
    run_git(cwd, args, vec![("GIT_TERMINAL_PROMPT".into(), "0".into())], timeout)
}

/// The same for a call that may reach the network: it waits its turn first, and
/// the wait is outside the deadline.
pub(super) fn remote_git(ports: &dyn BranchPorts, cwd: &Path, args: &[&str], timeout: Duration) -> GitResult {
    if matches!(args.first(), Some(&("push" | "fetch" | "pull" | "ls-remote" | "clone"))) {
        if let Err(stderr) = ports.github_turn() {
            return GitResult { code: 1, stdout: String::new(), stderr };
        }
    }
    quiet_git(cwd, args, timeout)
}

/// `crate::api::git` with text on stdin.
pub(super) fn git_with_stdin(cwd: &Path, args: &[&str], stdin: String) -> GitResult {
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    let run = exec::Run { cwd: Some(cwd.to_path_buf()), env: Vec::new(), stdin: Some(stdin.into_bytes()) };
    match exec::run(&argv, run, QUERY) {
        Ok(out) => GitResult { code: out.code.unwrap_or(TIMEOUT_CODE), stdout: out.stdout, stderr: out.stderr },
        Err(error) => GitResult { code: 1, stdout: String::new(), stderr: error.to_string() },
    }
}

/// The non-empty lines, trimmed.
pub(super) fn lines(text: &str) -> Vec<String> {
    text.split('\n').map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect()
}

pub(super) fn head_of(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// The last `max` characters of the trimmed text.
pub(super) fn tail_of(text: &str, max: usize) -> String {
    let text = text.trim();
    text.chars().skip(text.chars().count().saturating_sub(max)).collect()
}

/// A full object id, as git prints it.
pub(super) fn is_object_id(text: &str) -> bool {
    (40..=64).contains(&text.len()) && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `rev-list --count` and the like: digits only.
pub(super) fn count_of(out: &str) -> Option<u64> {
    let text = out.trim();
    text.bytes().all(|b| b.is_ascii_digit()).then(|| text.parse().ok()).flatten()
}
