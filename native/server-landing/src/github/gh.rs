//! One capped call to `gh` or `git`, as `spawnCapped` and `call` of `ci-evidence.ts` make it.

use std::time::Duration;

use super::text::{head, trim};
use crate::ports::{Command, Got, Output, Runner};

/// `CI_CALL_TIMEOUT_MS`.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

pub fn spawn(runner: &dyn Runner, argv: &[&str], cwd: &str) -> Output {
    runner.run(&Command {
        argv,
        cwd: Some(cwd),
        env: &[("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")],
        stdin: None,
        timeout: CALL_TIMEOUT,
    })
}

/// `(err || out).trim().slice(0, max)`.
pub fn said(out: &Output, max: usize) -> &str {
    head(
        trim(if out.stderr.is_empty() {
            &out.stdout
        } else {
            &out.stderr
        }),
        max,
    )
}

fn named<'a>(argv: &[&'a str]) -> String {
    argv.iter()
        .take(3)
        .copied()
        .collect::<Vec<&'a str>>()
        .join(" ")
}

pub fn exited(argv: &[&str], out: &Output, max: usize) -> String {
    format!("{} exited {}: {}", named(argv), out.code, said(out, max))
}

pub fn call<T>(
    runner: &dyn Runner,
    argv: &[&str],
    cwd: &str,
    parse: impl FnOnce(&str) -> Got<T>,
) -> Got<T> {
    let out = spawn(runner, argv, cwd);
    if out.code != 0 {
        return Err(exited(argv, &out, 400));
    }
    parse(&out.stdout).map_err(|why| format!("{}: unreadable answer ({why})", named(argv)))
}
