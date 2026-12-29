//! What of a delivered branch is not on main yet, asked of git and GitHub.

use std::path::Path;

use topics_server_landing::history::carried::{commit_outside_main, OutsideMain};
use topics_server_landing::ports::{timeouts, Command, Runner};
use topics_server_worktrees::api as trees;

use super::LandingDesk;

impl LandingDesk {
    /// Runs programs that can be slow: never called with the database in hand.
    pub(super) fn outside_main(&self, repo: &str, branch: &str, delivered: Option<&str>) -> OutsideMain {
        let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
        let call = |argv: &[&str], cwd: &str| self.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: timeouts::QUERY, ..Command::default() });
        commit_outside_main(&call, repo, branch, delivered, &trees::published_main_ref(Path::new(repo)), None)
    }
}
