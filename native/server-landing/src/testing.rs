//! Fakes shared by the tests and the parity drivers.

use std::io::Write;
use std::process::Stdio;

use crate::ports::{Command, Output, Runner};

/// Starts real programs, with no queue and no timeout: for temporary
/// repositories and a fake `gh` first on `PATH`, never for the real GitHub.
pub struct LocalRunner;

impl Runner for LocalRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let failed = |why: String| Output { code: 1, stdout: String::new(), stderr: why };
        let Some((program, args)) = command.argv.split_first() else { return failed("empty command".into()) };
        let mut process = std::process::Command::new(program);
        process.args(args).envs(command.env.iter().copied()).stdout(Stdio::piped()).stderr(Stdio::piped());
        process.stdin(if command.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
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

pub mod flow;
