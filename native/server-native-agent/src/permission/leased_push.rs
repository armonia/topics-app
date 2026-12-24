//! `server/lib/leased-push.ts`: a forced push WITH a lease, to the agent's own
//! branch, is the one forced push the reviewer may judge. It is not allowed here:
//! it only stops being a fixed refusal. Everything not proven stays refused.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::checked_out_branch::checked_out_branch;
use super::read_paths::{real_path, resolve};
use super::shell_line::{line_commands, uses_long_option};
use super::shell_read_only::{is_read_only_command, Place};

const LEASE: &str = "--force-with-lease";
const PUSH_OPTIONS: [&str; 8] = [LEASE, "--force-if-includes", "-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"];
const KEEPS_BRANCH: [&str; 5] = ["fetch", "rebase", "merge", "add", "commit"];

/// `git -C cwd args`, trimmed stdout; `None` on failure or after five seconds.
fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(cwd).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        pipe.read_to_string(&mut out).map(|_| out)
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let out = reader.join().ok()?.ok()?;
    status.success().then(|| out.trim().to_string())
}

fn same_place(a: &str, b: &str) -> bool {
    matches!((real_path(a), real_path(b)), (Some(a), Some(b)) if a == b)
}

/// The checked-out branch and its remote are the same after this git command as before it.
fn keeps_branch(words: &[String]) -> bool {
    let Some((verb, args)) = words.split_first() else { return false };
    if !KEEPS_BRANCH.contains(&verb.as_str()) {
        return false;
    }
    // `rebase -x` and `fetch --upload-pack` or `ext::` run a command, which could switch branch.
    if uses_long_option(args, &["--exec", "--upload-pack"]) || args.iter().any(|a| a.contains("::")) {
        return false;
    }
    // It rewrites the upstream, which is where a push with no refspec goes.
    if verb == "fetch" && uses_long_option(args, &["--set-upstream"]) {
        return false;
    }
    if verb != "rebase" {
        return true;
    }
    // `git rebase <base> <branch>` checks that branch out first.
    let runs = |a: &String| a.strip_prefix('-').is_some_and(|rest| rest.chars().take_while(char::is_ascii_alphabetic).any(|c| c == 'x'));
    !args.iter().any(runs) && !uses_long_option(args, &["--onto"]) && args.iter().filter(|a| !a.starts_with('-')).count() <= 1
}

fn harmless_companion(words: &[String], cwd: &str) -> bool {
    match words.first().map(String::as_str) {
        Some("cd") => words.len() == 2 && same_place(&resolve(cwd, &words[1]), cwd),
        Some("git") if keeps_branch(&words[1..]) => true,
        _ => is_read_only_command(words, Place { folder: Some(cwd), located: true, fed: true }),
    }
}

fn push_mode(cwd: &str) -> String {
    git(cwd, &["config", "--get", "push.default"]).unwrap_or_else(|| "simple".into())
}

/// Where git itself would push with no refspec, or `None` when the settings could
/// send more than one branch.
fn upstream_push(cwd: &str) -> Option<(String, String)> {
    if !["simple", "current", "upstream", "tracking"].contains(&push_mode(cwd).as_str()) {
        return None;
    }
    let found = git(cwd, &["rev-parse", "--symbolic-full-name", "@{push}"])?;
    let (remote, branch) = found.strip_prefix("refs/remotes/")?.split_once('/')?;
    (!remote.is_empty() && !branch.is_empty()).then(|| (remote.to_string(), branch.to_string()))
}

fn pushes_own_branch(args: &[String], cwd: &str) -> bool {
    let Some(branch) = checked_out_branch(cwd) else { return false };
    if branch == "main" || branch == "master" {
        return false;
    }
    let options: Vec<&str> = args.iter().map(String::as_str).filter(|a| a.starts_with('-')).collect();
    let lease: Vec<&str> =
        options.iter().copied().filter(|a| *a == LEASE || a.strip_prefix(LEASE).is_some_and(|r| r.starts_with('='))).collect();
    let [lease] = lease[..] else { return false };
    let lease_ref = lease.get(LEASE.len() + 1..).unwrap_or("").split(':').next().unwrap_or("");
    if !lease_ref.is_empty() && lease_ref != branch {
        return false;
    }
    if !options.iter().all(|a| *a == lease || PUSH_OPTIONS.contains(a) || *a == "--progress") {
        return false;
    }
    let operands: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with('-')).collect();
    let (remote, refspec) = match operands[..] {
        [] => (None, None),
        [remote] => (Some(remote), None),
        [remote, refspec] => (Some(remote), Some(refspec)),
        _ => return false,
    };
    let target = match (refspec, remote) {
        (None, _) => upstream_push(cwd),
        (Some(_), Some(remote)) => Some((remote.to_string(), branch.clone())),
        (Some(_), None) => None,
    };
    let Some((target_remote, target_branch)) = target else { return false };
    if target_branch != branch || remote.is_some_and(|r| r != target_remote) {
        return false;
    }
    if let Some(refspec) = refspec {
        let full = format!("refs/heads/{branch}");
        let own = [branch.as_str(), full.as_str()];
        let mut parts = refspec.split(':');
        let (source, destination) = (parts.next().unwrap_or(""), parts.next());
        if parts.next().is_some() || !(source == "HEAD" || own.contains(&source)) {
            return false;
        }
        // With no destination git may send it to the upstream, whatever its name (`push.default=upstream`).
        let lands_own = match destination {
            None => ["simple", "current"].contains(&push_mode(cwd).as_str()),
            Some(destination) => own.contains(&destination),
        };
        if !lands_own {
            return false;
        }
    }
    // A remote by name, whose own settings neither redirect the push nor mirror every branch.
    if !git(cwd, &["remote"]).unwrap_or_default().split('\n').any(|r| r == target_remote) {
        return false;
    }
    let setting = |key: String, all: &str| git(cwd, &["config", all, &key]).is_some_and(|v| !v.is_empty());
    if setting(format!("remote.{target_remote}.push"), "--get-all") || setting(format!("remote.{target_remote}.mirror"), "--get") {
        return false;
    }
    // `pushurl` and `pushInsteadOf` send the push to another repository than the one the lease was read from.
    let Some(fetch_url) = git(cwd, &["remote", "get-url", "--all", &target_remote]) else { return false };
    if setting(format!("remote.{target_remote}.pushurl"), "--get-all")
        || git(cwd, &["remote", "get-url", "--push", "--all", &target_remote]).as_deref() != Some(fetch_url.as_str())
    {
        return false;
    }
    // Unknown default branch: it could be this one, so the refusal stays.
    git(cwd, &["symbolic-ref", &format!("refs/remotes/{target_remote}/HEAD")])
        .is_some_and(|head| head != format!("refs/remotes/{target_remote}/{branch}"))
}

pub fn is_leased_push_to_own_branch(line: &str, cwd: Option<&str>) -> bool {
    let Some(cwd) = cwd.filter(|c| !c.is_empty() && line.contains(LEASE)) else { return false };
    let Some(commands) = line_commands(line) else { return false };
    let is_push = |w: &Vec<String>| w.first().is_some_and(|v| v == "git") && w.get(1).is_some_and(|v| v == "push");
    let (pushes, others): (Vec<_>, Vec<_>) = commands.into_iter().map(|c| c.words).partition(is_push);
    let [push] = &pushes[..] else { return false };
    others.iter().all(|w| harmless_companion(w, cwd)) && pushes_own_branch(&push[2..], cwd)
}
