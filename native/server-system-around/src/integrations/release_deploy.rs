//! `server/lib/release-deploy.ts`: asks the release command of a self-hosted
//! checkout to deploy.

use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Mutex;

use super::jsx::{self, Env};
use super::ports::Git;

pub fn release_deploy_argv(repo: &str, env: &Env, rev: &str) -> Option<Vec<String>> {
    let cmd = jsx::var(env, "TOPICS_RELEASE_CMD")?;
    let live = jsx::var(env, "TOPICS_LIVE_CHECKOUT")?;
    if std::fs::canonicalize(repo).ok()? != std::fs::canonicalize(live).ok()? {
        return None;
    }
    Some(vec!["bash".into(), cmd.into(), "deploy".into(), rev.into()])
}

/// Starts the command detached; `true` once it is asked for.
pub fn start_release_deploy(repo: &str, env: &Env, rev: &str) -> bool {
    let Some(argv) = release_deploy_argv(repo, env, rev) else { return false };
    let mut command = Command::new(&argv[0]);
    command.args(&argv[1..]).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if let Some(live) = env.get("TOPICS_LIVE_CHECKOUT") {
        command.env("TOPICS_RELEASE_REPO", live);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    match command.spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            true
        }
        // Bun reports a failed spawn later, on the child; it still answers true.
        Err(error) => {
            eprintln!("[release] could not start the release command: {error}");
            true
        }
    }
}

/// What has already been asked, and one request at a time (the lock).
#[derive(Default)]
pub struct MainRelease {
    asked: Mutex<HashMap<String, String>>,
}

fn full_sha(git: &dyn Git, cwd: &str, rev: &str) -> Option<String> {
    let r = git.git(cwd, &["rev-parse", "--verify", "-q", &format!("{rev}^{{commit}}")], &[]).ok()?;
    let sha = if r.code == 0 { jsx::trim(&r.stdout).to_string() } else { String::new() };
    (!sha.is_empty()).then_some(sha)
}

fn is_ancestor(git: &dyn Git, cwd: &str, a: &str, b: &str) -> bool {
    a == b || git.git(cwd, &["merge-base", "--is-ancestor", a, b], &[]).is_ok_and(|r| r.code == 0)
}

fn newest_main(git: &dyn Git, cwd: &str) -> Option<String> {
    let _ = git.git(cwd, &["fetch", "-q", "origin", "main"], &[]);
    let local = full_sha(git, cwd, "refs/heads/main");
    let remote = full_sha(git, cwd, "refs/remotes/origin/main");
    match (local, remote) {
        (Some(local), Some(remote)) => Some(if is_ancestor(git, cwd, &local, &remote) { remote } else { local }),
        (local, remote) => remote.or(local),
    }
}

fn current_release(env: &Env, home: &Path) -> Option<String> {
    let dir = jsx::var(env, "TOPICS_RELEASES_DIR").map(Into::into).unwrap_or_else(|| home.join(".topics").join("releases"));
    Some(std::fs::read_link(dir.join("current")).ok()?.file_name()?.to_string_lossy().into_owned())
}

impl MainRelease {
    /// `"started"`, `"already"` or `"off"`.
    pub fn request(&self, git: &dyn Git, env: &Env, home: &Path, repo: &str, commit: Option<&str>, deploy: &dyn Fn(&str, &Env, &str) -> bool) -> &'static str {
        let mut asked = self.asked.lock().unwrap_or_else(|p| p.into_inner());
        if release_deploy_argv(repo, env, "main").is_none() {
            return "off";
        }
        let target = match commit.filter(|c| !c.is_empty()) {
            Some(commit) => full_sha(git, repo, commit),
            None => newest_main(git, repo),
        };
        let Some(target) = target else { return if deploy(repo, env, "main") { "started" } else { "off" } };
        for done in [current_release(env, home), asked.get(repo).cloned()].into_iter().flatten() {
            if is_ancestor(git, repo, &target, &done) {
                return "already";
            }
        }
        if !deploy(repo, env, &target) {
            return "off";
        }
        asked.insert(repo.into(), target);
        "started"
    }
}
