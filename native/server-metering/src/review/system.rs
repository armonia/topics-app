//! The machine a scheduled review runs on: `runGit`, `runBounded`,
//! `resolveClaudeBin` and `ensureScratchDir`. Blocking.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::driver::execute;
use super::ports::{GitResult, ProcessRequest, ProcessResult, ReviewSystem};

pub struct HostSystem {
    /// `{worktree root}/_scratch`.
    pub scratch: PathBuf,
    pub claude: Option<String>,
}

impl ReviewSystem for HostSystem {
    fn run_git(&self, cwd: &Path, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitResult {
        let mut argv = vec!["git".to_string(), "-C".to_string(), cwd.to_string_lossy().into_owned()];
        argv.extend(args.iter().map(|a| a.to_string()));
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let run = execute(&argv, None, &env, None, Duration::from_millis(timeout_ms));
        if run.spawn_failed {
            return GitResult { code: 1, stdout: String::new(), stderr: run.spawn_error.unwrap_or_default() };
        }
        let stderr = if run.stderr.is_empty() && run.timed_out { "timeout".to_string() } else { run.stderr };
        GitResult { code: run.exit_code.unwrap_or(124), stdout: run.stdout, stderr }
    }

    fn run(&self, request: ProcessRequest) -> ProcessResult {
        execute(&request.argv, Some(&request.cwd), &request.env, request.stdin.as_deref(), Duration::from_millis(request.timeout_ms))
    }

    fn claude_bin(&self) -> Option<String> {
        self.claude.clone()
    }

    fn scratch_dir(&self, name: &str) -> Result<PathBuf, String> {
        let dir = self.scratch.join(name);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
}
