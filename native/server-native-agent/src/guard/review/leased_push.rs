//! `leased-push.ts`: a forced push WITH a lease, to the agent's own branch, the
//! one forced push the reviewer may judge. Everything that is not proven stays
//! refused, exactly like a push forced without a lease.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::branch::checked_out_branch;
use topics_server_chat::checks::shell_line::{line_commands, uses_long_option};
use topics_server_chat::checks::shell_read_only::is_read_only_in;

use super::re;
use crate::guard::js;

const LEASE: &str = "--force-with-lease";
const PUSH_OPTIONS: [&str; 8] = [LEASE, "--force-if-includes", "-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"];
const KEEPS_BRANCH: [&str; 5] = ["fetch", "rebase", "merge", "add", "commit"];

fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(cwd).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut pipe = child.stdout.take()?;
    // Read while waiting: a long answer would fill the pipe and never end.
    let reader = std::thread::spawn(move || {
        let mut out = String::new();
        pipe.read_to_string(&mut out).ok().map(|_| out)
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = reader.join().ok().flatten()?;
                return status.success().then(|| out.trim().to_string());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The checked-out branch and its remote are the same after this git command as before it.
fn keeps_branch(words: &[String]) -> bool {
    let Some((verb, args)) = words.split_first() else { return false };
    if !KEEPS_BRANCH.contains(&verb.as_str()) {
        return false;
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    // `rebase -x` and `fetch --upload-pack` or `ext::` run a command, which could switch branch.
    if uses_long_option(&args, &["--exec", "--upload-pack"]) || args.iter().any(|a| a.contains("::")) {
        return false;
    }
    // It rewrites the upstream, which is where a push with no refspec goes.
    if verb == "fetch" && uses_long_option(&args, &["--set-upstream"]) {
        return false;
    }
    // `git rebase <base> <branch>` checks that branch out first.
    verb != "rebase"
        || (!args.iter().any(|a| re!(r"^-[a-zA-Z]*x").is_match(a)) && !uses_long_option(&args, &["--onto"]) && args.iter().filter(|a| !a.starts_with('-')).count() <= 1)
}

fn harmless_companion(words: &[String], cwd: &str) -> bool {
    match words.first().map(String::as_str) {
        Some("cd") => {
            let [_, dir] = words else { return false };
            matches!((js::realpath(&js::resolve(&[cwd, dir])), js::realpath(cwd)), (Some(a), Some(b)) if a == b)
        }
        Some("git") if keeps_branch(words.get(1..).unwrap_or(&[])) => true,
        _ => is_read_only_in(words, cwd),
    }
}

fn push_mode(cwd: &str) -> String {
    git(cwd, &["config", "--get", "push.default"]).unwrap_or_else(|| "simple".into())
}

/// Where git itself would push with no refspec, or `None` when more than one branch could go.
fn upstream_push(cwd: &str) -> Option<(String, String)> {
    if !["simple", "current", "upstream", "tracking"].contains(&push_mode(cwd).as_str()) {
        return None;
    }
    let reference = git(cwd, &["rev-parse", "--symbolic-full-name", "@{push}"])?;
    let (remote, branch) = reference.strip_prefix("refs/remotes/")?.split_once('/')?;
    (!remote.is_empty() && !branch.is_empty()).then(|| (remote.to_string(), branch.to_string()))
}

fn pushes_own_branch(args: &[String], cwd: &str) -> bool {
    let Some(branch) = checked_out_branch(cwd).filter(|b| b != "main" && b != "master") else { return false };
    let options: Vec<&str> = args.iter().map(String::as_str).filter(|a| a.starts_with('-')).collect();
    let lease: Vec<&str> = options.iter().copied().filter(|a| *a == LEASE || a.strip_prefix(LEASE).is_some_and(|r| r.starts_with('='))).collect();
    let [lease] = lease.as_slice() else { return false };
    let lease_ref = lease.get(LEASE.len() + 1..).unwrap_or("").split(':').next().unwrap_or("");
    if !lease_ref.is_empty() && lease_ref != branch {
        return false;
    }
    if !options.iter().all(|a| a == lease || PUSH_OPTIONS.contains(a) || *a == "--progress") {
        return false;
    }
    let operands: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with('-')).collect();
    let (remote, refspec) = match operands.as_slice() {
        [] => (None, None),
        [remote] => (Some(*remote), None),
        [remote, refspec] => (Some(*remote), Some(*refspec)),
        _ => return false,
    };
    let target = match refspec {
        None => upstream_push(cwd),
        Some(_) => remote.map(|r| (r.to_string(), branch.clone())),
    };
    let Some((target_remote, target_branch)) = target else { return false };
    if target_branch != branch || remote.is_some_and(|r| r != target_remote) {
        return false;
    }
    if let Some(refspec) = refspec {
        let own = [branch.clone(), format!("refs/heads/{branch}")];
        let mut pieces = refspec.split(':');
        let source = pieces.next().unwrap_or("");
        let destination = pieces.next();
        if pieces.next().is_some() || !(source == "HEAD" || own.iter().any(|o| o == source)) {
            return false;
        }
        // With no destination git may send it to the upstream, whatever its name (`push.default=upstream`).
        let lands = match destination {
            None => ["simple", "current"].contains(&push_mode(cwd).as_str()),
            Some(destination) => own.iter().any(|o| o == destination),
        };
        if !lands {
            return false;
        }
    }
    // A remote by name, whose own settings neither redirect the push nor mirror every branch.
    if !git(cwd, &["remote"]).unwrap_or_default().split('\n').any(|r| r == target_remote) {
        return false;
    }
    let set = |args: &[&str]| git(cwd, args).is_some_and(|v| !v.is_empty());
    if set(&["config", "--get-all", &format!("remote.{target_remote}.push")]) || set(&["config", "--get", &format!("remote.{target_remote}.mirror")]) {
        return false;
    }
    // `pushurl` and `pushInsteadOf` send the push to another repository than the one the lease was read from.
    let fetch_url = git(cwd, &["remote", "get-url", "--all", &target_remote]);
    if fetch_url.is_none()
        || set(&["config", "--get-all", &format!("remote.{target_remote}.pushurl")])
        || git(cwd, &["remote", "get-url", "--push", "--all", &target_remote]) != fetch_url
    {
        return false;
    }
    // Unknown default branch: it could be this one, so the refusal stays.
    git(cwd, &["symbolic-ref", &format!("refs/remotes/{target_remote}/HEAD")]).is_some_and(|head| head != format!("refs/remotes/{target_remote}/{branch}"))
}

pub fn is_leased_push_to_own_branch(line: &str, cwd: Option<&str>) -> bool {
    let Some(cwd) = cwd.filter(|c| !c.is_empty()) else { return false };
    if !line.contains(LEASE) {
        return false;
    }
    let Some(commands) = line_commands(line) else { return false };
    let is_push = |words: &[String]| words.first().is_some_and(|w| w == "git") && words.get(1).is_some_and(|w| w == "push");
    let pushes: Vec<&[String]> = commands.iter().map(|c| c.words.as_slice()).filter(|w| is_push(w)).collect();
    let [push] = pushes.as_slice() else { return false };
    commands.iter().filter(|c| !is_push(&c.words)).all(|c| harmless_companion(&c.words, cwd)) && pushes_own_branch(push.get(2..).unwrap_or(&[]), cwd)
}
