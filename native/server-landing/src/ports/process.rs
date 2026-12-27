//! Running a command (`lib/bounded-spawn.ts`, `lib/run-git.ts`: other cards).

use std::time::Duration;

/// `SPAWN_TIMEOUT` of `server/lib/bounded-spawn.ts`.
pub mod timeouts {
    use std::time::Duration;
    pub const QUERY: Duration = Duration::from_secs(30);
    pub const WRITE: Duration = Duration::from_secs(120);
    pub const COMMIT: Duration = Duration::from_secs(300);
    pub const LONG: Duration = Duration::from_secs(600);
}

#[derive(Clone, Debug, Default)]
pub struct Command<'a> {
    /// `argv[0]` is the program: `git`, `gh`, a script runner.
    pub argv: &'a [&'a str],
    pub cwd: Option<&'a str>,
    /// Added on top of the server's environment.
    pub env: &'a [(&'a str, &'a str)],
    pub stdin: Option<&'a str>,
    pub timeout: Duration,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Output {
    /// 124 on timeout, 1 when the program could not start.
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// The one way this crate starts a program. The real one queues GitHub calls
/// and kills the process group on timeout.
pub trait Runner: Send + Sync {
    fn run(&self, command: &Command<'_>) -> Output;

    /// `git -C <repo> <args>`, as `runGit` does.
    fn git(&self, repo: &str, args: &[&str], timeout: Duration) -> Output {
        let mut argv = vec!["git", "-C", repo];
        argv.extend_from_slice(args);
        self.run(&Command {
            argv: &argv,
            timeout,
            ..Command::default()
        })
    }
}
