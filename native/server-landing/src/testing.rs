//! Fakes shared by the tests and the parity drivers.

use std::io::Write;
use std::process::Stdio;

use crate::ports::{
    Command, ConflictPulls, GithubPulls, Got, OpenPull, Output, PullStatus, Pushed, Runner,
};

/// Starts real programs, with no queue and no timeout: for temporary
/// repositories and a fake `gh` first on `PATH`, never for the real GitHub.
pub struct LocalRunner;

impl Runner for LocalRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let failed = |why: String| Output {
            code: 1,
            stdout: String::new(),
            stderr: why,
        };
        let Some((program, args)) = command.argv.split_first() else {
            return failed("empty command".into());
        };
        let mut process = std::process::Command::new(program);
        process
            .args(args)
            .envs(command.env.iter().copied())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        process.stdin(if command.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        if let Some(cwd) = command.cwd {
            process.current_dir(cwd);
        }
        let mut child = match process.spawn() {
            Ok(child) => child,
            Err(error) => return failed(error.to_string()),
        };
        if let (Some(text), Some(mut pipe)) = (command.stdin, child.stdin.take()) {
            // A program that exits without reading closes the pipe: its exit code tells.
            let _ = pipe.write_all(text.as_bytes());
        }
        match child.wait_with_output() {
            Ok(out) => Output {
                code: out.status.code().unwrap_or(1),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            },
            Err(error) => failed(error.to_string()),
        }
    }
}

/// A GitHub that never answers.
pub struct NoPulls;

fn silent<T>() -> Got<T> {
    Err("GitHub did not answer".into())
}

impl GithubPulls for NoPulls {
    fn repo(&self, _cwd: &str) -> Got<String> {
        silent()
    }
    fn push(&self, _cwd: &str, _sha: &str, _branch: &str, _lease: Option<&str>) -> Got<Pushed> {
        silent()
    }
    fn remote_head(&self, _cwd: &str, _branch: &str) -> Got<Option<String>> {
        silent()
    }
    fn contains(&self, _cwd: &str, _sha: &str, _of: &str) -> Got<bool> {
        silent()
    }
    fn open_pull_request(&self, _cwd: &str, _repo: &str, _branch: &str) -> Got<Option<OpenPull>> {
        silent()
    }
    fn draft_pull_request(
        &self,
        _cwd: &str,
        _repo: &str,
        _branch: &str,
        _title: &str,
        _body: &str,
    ) -> Got<u64> {
        silent()
    }
    fn mark_ready(&self, _cwd: &str, _repo: &str, _pr: u64) -> Got<()> {
        silent()
    }
    fn enable_auto_merge(
        &self,
        _cwd: &str,
        _repo: &str,
        _pr: u64,
        _subject: &str,
        _queue: bool,
    ) -> Got<()> {
        silent()
    }
    fn disable_auto_merge(&self, _cwd: &str, _repo: &str, _pr: u64) -> Got<()> {
        silent()
    }
    fn pull_request_state(&self, _cwd: &str, _repo: &str, _pr: u64) -> Got<PullStatus> {
        silent()
    }
}

impl ConflictPulls for NoPulls {
    fn close_pull_request(&self, _cwd: &str, _repo: &str, _pr: u64, _comment: &str) -> Got<()> {
        silent()
    }
}

pub mod flow;
