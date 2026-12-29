//! `lib/bounded-spawn.ts` for the blocking code of the landing: the fleet's
//! bounded spawn (deadline, process group) behind the GitHub gate of review.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use topics_server_core::github_token::{self, Auth};
use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
use topics_server_landing::ports::*;
use topics_server_review::api::ci::{github_gate, github_lane, is_github_call, QUEUE_FULL_CODE};

#[derive(Default)]
pub(crate) struct BoundedRunner {
    /// Added to every program's environment. Empty outside the tests.
    extra: Mutex<Vec<(String, String)>>,
}

impl BoundedRunner {
    fn extra(&self) -> Vec<(String, String)> {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    #[cfg(test)]
    pub(crate) fn set_env(&self, name: &str, value: &str) {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).push((name.into(), value.into()));
    }

    /// Its programs are the scripts of a test.
    pub(crate) fn is_faked(&self) -> bool {
        !self.extra().is_empty()
    }

    /// Where `bin` is on the `PATH` the programs are started with.
    pub(super) fn which(&self, bin: &str) -> Option<String> {
        let added = self.extra().into_iter().rev().find(|(k, _)| k == "PATH").map(|(_, v)| v);
        let path = added.map(Into::into).or_else(|| std::env::var_os("PATH"))?;
        std::env::split_paths(&path).map(|dir| dir.join(bin)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
    }
}

/// The fleet's spawn is async and the landing blocks: its own small runtime,
/// entered from a thread of its own, so a call works from any caller.
pub(super) fn spawner() -> Option<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(1).thread_name("landing-spawn").enable_all().build().ok()).as_ref()
}

impl Runner for BoundedRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let failed = |why: &str| Output { code: 1, stdout: String::new(), stderr: why.to_string() };
        let Some(runtime) = spawner() else { return failed("no runtime to start a program") };
        let argv: Vec<String> = command.argv.iter().map(|a| a.to_string()).collect();
        let extra = self.extra();
        let added = !extra.is_empty() || !command.env.is_empty();
        let options = |auth: &Auth| {
            let env = (added || !auth.env().is_empty()).then(|| {
                let own = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
                let asked = command.env.iter().copied().chain(auth.env()).map(|(k, v)| (k.to_string(), v.to_string()));
                own.chain(extra.clone()).chain(asked).collect()
            });
            SpawnOptions {
                cwd: command.cwd.map(PathBuf::from),
                env,
                stdin_data: command.stdin.map(|s| s.as_bytes().to_vec()),
                timeout: if command.timeout.is_zero() { timeouts::QUERY } else { command.timeout },
                grace: None,
            }
        };
        // The pace is GitHub's: a script of a test waits for nobody.
        let paced = is_github_call(&argv) && !(cfg!(test) && self.is_faked());
        let run = async {
            if paced {
                if let Err(why) = github_gate().acquire(github_lane(&argv)).await {
                    return Output { code: QUEUE_FULL_CODE as i32, stdout: String::new(), stderr: why };
                }
            }
            let auth = github_token::auth_for(&argv);
            if matches!(auth, Auth::Locked) {
                return Output { code: github_token::LOCKED_CODE as i32, stdout: String::new(), stderr: github_token::LOCKED_WHY.into() };
            }
            let mut result = run_bounded(&argv, options(&auth)).await;
            if let Some(next) = github_token::retry(&argv, &auth, i64::from(result.exit_code.unwrap_or(1)), &result.stderr) {
                result = run_bounded(&argv, options(&next)).await;
            }
            if result.spawn_failed {
                return failed(result.spawn_error.as_deref().unwrap_or("the program could not start"));
            }
            let code = if result.timed_out { 124 } else { result.exit_code.unwrap_or(1) };
            Output { code, stdout: result.stdout, stderr: result.stderr }
        };
        topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| runtime.block_on(run)).join())).unwrap_or_else(|_| failed("the run stopped"))
    }
}
