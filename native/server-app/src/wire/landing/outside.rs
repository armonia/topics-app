//! What of a delivered branch is not on main yet, asked of git and GitHub.

use std::path::Path;
use std::time::Duration;

use topics_server_landing::history::carried::{commit_outside_main, commit_outside_published_main, OutsideMain};
use topics_server_landing::ports::{Command, Runner};
use topics_server_worktrees::api as trees;

use super::LandingDesk;

/// `CI_CALL_TIMEOUT_MS`, the cap of one of these calls in Bun.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);

impl LandingDesk {
    /// Runs programs that can be slow: never called with the database in hand.
    pub(super) fn outside_main(&self, repo: &str, branch: &str, delivered: Option<&str>) -> OutsideMain {
        let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
        let call = |argv: &[&str], cwd: &str| self.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: CALL_TIMEOUT, ..Command::default() });
        commit_outside_main(&call, repo, branch, delivered, &trees::published_main_ref(Path::new(repo)), None)
    }

    /// [`Self::outside_main`] with main fetched from origin first.
    pub(super) fn outside_published_main(&self, repo: &str, branch: &str, delivered: Option<&str>) -> OutsideMain {
        let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
        let call = |argv: &[&str], cwd: &str| self.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: CALL_TIMEOUT, ..Command::default() });
        let path = Path::new(repo);
        let trunk = (!trees::publish_main_disabled(path)).then(|| trees::integration_branch(path));
        commit_outside_published_main(&call, repo, branch, delivered, trunk.as_deref(), &|| trees::published_main_ref(path))
    }
}
