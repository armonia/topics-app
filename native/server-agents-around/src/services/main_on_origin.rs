//! `main`, on origin after every land, fast-forward only
//! (`server/services/main-on-origin.ts`).

use std::time::Duration;

use super::js;
use crate::ports::{GitOutput, MainPushRepo, QueueMode};

#[derive(Debug, Clone, PartialEq)]
pub enum MainPush {
    Ok { pushed: u64 },
    Failed { reason: String },
}

fn failed(reason: String) -> Result<MainPush, String> {
    Ok(MainPush::Failed { reason })
}

fn tail(s: &str) -> String {
    let lines: Vec<&str> = js::trim(s).split('\n').collect();
    js::head_units(&lines[lines.len().saturating_sub(3)..].join(" "), 300)
}

fn or<'a>(text: &'a str, other: &'a str) -> &'a str {
    if text.is_empty() { other } else { text }
}

/// `Number.parseInt(s.trim(), 10) || 0`.
fn leading_count(s: &str) -> u64 {
    let digits: String = js::trim(s).trim_start_matches('+').chars().take_while(char::is_ascii_digit).collect();
    digits.parse().unwrap_or(0)
}

/// Push local `branch` to origin once it is a fast-forward of it. `Err` is a
/// git that could not be run at all.
pub fn push_main_to_origin(repo: &dyn MainPushRepo, path: &str, requested_branch: Option<&str>) -> Result<MainPush, String> {
    let branch = match requested_branch {
        Some(b) => b.to_owned(),
        None => repo.integration_branch(path)?,
    };
    let run = |args: &[&str]| -> Result<GitOutput, String> { repo.git(path, args) };
    let local = format!("refs/heads/{branch}");
    let remote = format!("refs/remotes/origin/{branch}");
    let range = format!("{remote}..{local}");

    if run(&["remote", "get-url", "origin"])?.code != 0 || repo.publish_main_disabled(path)? {
        return Ok(MainPush::Ok { pushed: 0 });
    }
    let fetch = run(&["fetch", "--no-tags", "-q", "origin", &branch])?;
    if fetch.code != 0 {
        let why = tail(&fetch.stderr);
        return failed(format!("fetch di origin/{branch} fallito: {}", or(&why, "nessun motivo"))); // allow-italian: reason a person reads
    }
    // Behind the merge queue main is never pushed: it only follows origin.
    let mode = if branch == "main" { repo.queue_mode(path).unwrap_or(QueueMode::Unknown) } else { QueueMode::Off };
    match mode {
        QueueMode::Unknown => {
            return failed(format!("stato della merge queue di {branch} sconosciuto (GitHub non risponde): niente push, riprovo al giro successivo")) // allow-italian: reason a person reads
        }
        QueueMode::On => {
            let ahead = run(&["rev-list", "--count", &range])?;
            let n = if ahead.code == 0 { leading_count(&ahead.stdout) } else { 0 };
            if n == 0 {
                return Ok(MainPush::Ok { pushed: 0 });
            }
            return failed(format!("merge queue attiva su {branch}: {n} commit del {branch} locale non sono su origin e non si spingono, vanno portati con una PR")); // allow-italian: reason a person reads
        }
        QueueMode::Off => {}
    }
    // One extra round covers origin moving again between our merge and our push.
    for attempt in 0..3 {
        let ahead = run(&["rev-list", "--count", &range])?;
        if ahead.code != 0 {
            return Ok(MainPush::Ok { pushed: 0 });
        }
        let n = leading_count(&ahead.stdout);
        if n == 0 {
            return Ok(MainPush::Ok { pushed: 0 });
        }
        if run(&["merge-base", "--is-ancestor", &remote, &local])?.code != 0 {
            if let Some(reason) = merge_origin_into(repo, path, &branch)? {
                return failed(reason);
            }
            continue;
        }
        let push = run(&["push", "origin", &format!("{local}:{local}")])?;
        if push.code == 0 {
            return Ok(MainPush::Ok { pushed: n });
        }
        // Rejected because origin moved on: refresh and go around again, never forced.
        let refetch = run(&["fetch", "--no-tags", "-q", "origin", &branch])?;
        let still_ahead = refetch.code == 0 && run(&["merge-base", "--is-ancestor", &remote, &local])?.code != 0;
        if !still_ahead || attempt == 2 {
            let why = tail(or(&push.stderr, &push.stdout));
            return failed(format!("git push fallito: {}", or(&why, "nessun motivo"))); // allow-italian: reason a person reads
        }
    }
    failed(format!("push di {branch} non riuscito: origin continua ad avanzare")) // allow-italian: reason a person reads
}

/// Merge `origin/<branch>` into the local one. `Some(reason)` when it could not;
/// on conflict the merge is aborted.
fn merge_origin_into(repo: &dyn MainPushRepo, path: &str, branch: &str) -> Result<Option<String>, String> {
    let head = repo.git(path, &["symbolic-ref", "--short", "-q", "HEAD"])?;
    if head.code != 0 || js::trim(&head.stdout) != branch {
        return Ok(Some(format!("{branch} locale e origin/{branch} hanno storie divergenti: niente push ({branch} non è il ramo attivo, non posso fonderli)"))); // allow-italian: reason a person reads
    }
    let merge = repo.git(path, &["merge", "--no-edit", &format!("refs/remotes/origin/{branch}")])?;
    if merge.code == 0 {
        return Ok(None);
    }
    let conflicts = repo.git(path, &["diff", "--name-only", "--diff-filter=U"])?;
    let files: Vec<&str> = js::trim(&conflicts.stdout).split('\n').filter(|f| !f.is_empty()).collect();
    repo.git(path, &["merge", "--abort"])?;
    let why = if files.is_empty() {
        let text = tail(or(&merge.stderr, &merge.stdout));
        or(&text, "nessun motivo").to_owned()
    } else {
        format!("conflitto nei file: {}", files.join(", ")) // allow-italian: reason a person reads
    };
    Ok(Some(format!("{branch} locale e origin/{branch} hanno storie divergenti e la fusione non è riuscita ({why}): {branch} locale è rimasto com'era"))) // allow-italian: reason a person reads
}

/// Push again every land that stayed behind. Worktrees of one repository share
/// one `main`: pushed once, `on_pushed` told for each.
pub fn sweep_unpushed_mains(
    repo: &dyn MainPushRepo,
    repos: &[String],
    mut on_pushed: impl FnMut(&str, u64),
    pause: Duration,
) -> Vec<(String, MainPush)> {
    let mut groups: Vec<(String, Vec<&String>)> = Vec::new();
    for path in repos {
        let key = repo
            .git(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .ok()
            .filter(|o| o.code == 0 && !js::trim(&o.stdout).is_empty())
            .map_or_else(|| path.clone(), |o| js::trim(&o.stdout).to_owned());
        match groups.iter_mut().find(|g| g.0 == key) {
            Some(group) => group.1.push(path),
            None => groups.push((key, vec![path])),
        }
    }
    let mut out = Vec::new();
    for (i, (_, members)) in groups.iter().enumerate() {
        if i > 0 && !pause.is_zero() {
            std::thread::sleep(pause);
        }
        let Some((first, rest)) = members.split_first() else { continue };
        let result = push_main_to_origin(repo, first, None).unwrap_or_else(|reason| MainPush::Failed { reason });
        if let MainPush::Ok { pushed } = result {
            on_pushed(first, pushed);
            rest.iter().for_each(|r| on_pushed(r, 0));
        }
        out.push(((*first).clone(), result));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::Path;
    use std::process::Command;

    /// Real git, on repositories made for the test.
    pub struct RealGit(RefCell<QueueMode>);
    impl MainPushRepo for RealGit {
        fn git(&self, cwd: &str, args: &[&str]) -> Result<GitOutput, String> {
            let out = Command::new("git").arg("-C").arg(cwd).args(args).output().map_err(|e| e.to_string())?;
            Ok(GitOutput {
                code: out.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            })
        }
        fn integration_branch(&self, _: &str) -> Result<String, String> {
            Ok("main".into())
        }
        fn publish_main_disabled(&self, _: &str) -> Result<bool, String> {
            Ok(false)
        }
        fn queue_mode(&self, _: &str) -> Result<QueueMode, String> {
            Ok(*self.0.borrow())
        }
    }

    fn git(cwd: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
            .args(args)
            .status()
            .is_ok_and(|s| s.success());
        assert!(ok, "git {args:?}");
    }

    fn commit(repo: &Path, file: &str, text: &str) {
        std::fs::write(repo.join(file), text).expect("file");
        git(repo, &["add", file]);
        git(repo, &["commit", "-qm", file]);
    }

    #[test]
    fn pushes_fast_forward_and_respects_the_queue() {
        let dir = crate::services::mac_bridge::tests::Scratch::new("push");
        let (origin, work) = (dir.0.join("origin.git"), dir.0.join("work"));
        git(&dir.0, &["init", "-q", "--bare", "origin.git"]);
        git(&dir.0, &["init", "-q", "work"]);
        commit(&work, "a", "1");
        let path = work.to_string_lossy().into_owned();
        let repo = RealGit(RefCell::new(QueueMode::Off));
        assert_eq!(push_main_to_origin(&repo, &path, None), Ok(MainPush::Ok { pushed: 0 }), "no origin");
        git(&work, &["remote", "add", "origin", &origin.to_string_lossy()]);
        git(&work, &["push", "-q", "origin", "main"]);
        commit(&work, "b", "2");
        for (mode, word) in [(QueueMode::On, "merge queue attiva"), (QueueMode::Unknown, "sconosciuto")] {
            *repo.0.borrow_mut() = mode;
            let got = push_main_to_origin(&repo, &path, None);
            assert!(matches!(&got, Ok(MainPush::Failed { reason }) if reason.contains(word)), "{got:?}");
        }
        *repo.0.borrow_mut() = QueueMode::Off;
        let mut told = Vec::new();
        let out = sweep_unpushed_mains(&repo, &[path.clone(), path.clone()], |_, n| told.push(n), Duration::ZERO);
        assert_eq!((out.len(), told), (1, vec![1, 0]));
    }
}
