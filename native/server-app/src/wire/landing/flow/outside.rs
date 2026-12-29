//! What of a delivered branch is not on main yet, asked of git and GitHub.

use std::path::Path;

use topics_server_landing::history::carried::{commit_outside_main, OutsideMain};
use topics_server_landing::ports::{Command, Runner};
use topics_server_worktrees::api as trees;

use super::{Host, COMMAND_TIMEOUT};

impl Host {
    /// Runs programs that can be slow: never called with the database in hand.
    pub(super) fn outside_of_main(&self, repo: &str, branch: &str, commit: &str) -> OutsideMain {
        let Ok(desk) = self.desk() else { return OutsideMain::Unknown };
        let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
        let call = |argv: &[&str], cwd: &str| {
            desk.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: COMMAND_TIMEOUT, ..Command::default() })
        };
        commit_outside_main(&call, repo, branch, Some(commit), &trees::published_main_ref(Path::new(repo)), None)
    }
}
