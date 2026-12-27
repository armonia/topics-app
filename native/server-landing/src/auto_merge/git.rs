//! Git as the land runs it: it signs the commits it makes and it has a deadline.

use std::sync::Arc;

use crate::ports::{timeouts, Answer, Command, GitExtra, GitIdentity, LandGit, Output, Runner};

/// A runner whose `git -C <repo>` has a committer even where the machine has
/// none. The land and the steps it calls share it.
pub struct SigningRunner {
    pub runner: Arc<dyn Runner>,
    pub identity: Arc<dyn GitIdentity>,
}

impl Runner for SigningRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let ["git", "-C", repo, ..] = command.argv else {
            return self.runner.run(command);
        };
        let identity = self.identity.env_for(repo);
        let env: Vec<(&str, &str)> = identity
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .chain(command.env.iter().copied())
            .collect();
        self.runner.run(&Command {
            env: &env,
            ..command.clone()
        })
    }
}

/// `defaultRunGit`, on a [`SigningRunner`]. A fetch has the short deadline,
/// everything else the long one.
pub struct RunnerGit(pub Arc<dyn Runner>);

impl LandGit for RunnerGit {
    fn git_with(&self, cwd: &str, args: &[&str], extra: GitExtra<'_>) -> Answer<Output> {
        let argv: Vec<&str> = ["git", "-C", cwd]
            .into_iter()
            .chain(args.iter().copied())
            .collect();
        let timeout = if args.first() == Some(&"fetch") {
            timeouts::QUERY
        } else {
            timeouts::LONG
        };
        Ok(self.0.run(&Command {
            argv: &argv,
            cwd: None,
            env: extra.env,
            stdin: extra.stdin,
            timeout,
        }))
    }
}
