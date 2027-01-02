//! How many times git is started for a round. The `git` these tests put first on the PATH
//! writes down the folder it was called in, then is git.
#![cfg(unix)]

use std::collections::HashSet;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::LazyLock;

use topics_server_worktrees::api::{commit_is_ancestor, other_local_branches, published_main_ref, OwnCommitsOptions};

struct Counter {
    real: PathBuf,
    log: PathBuf,
    _folder: tempfile::TempDir,
}

static COUNTER: LazyLock<Counter> = LazyLock::new(|| {
    let path = std::env::var_os("PATH").expect("PATH");
    let real = std::env::split_paths(&path).map(|d| d.join("git")).find(|g| g.is_file()).expect("git");
    let folder = tempfile::tempdir().expect("folder");
    let (shim, log) = (folder.path().join("git"), folder.path().join("calls"));
    std::fs::write(&shim, format!("#!/bin/sh\necho \"$PWD $*\" >> '{}'\nexec '{}' \"$@\"\n", log.display(), real.display())).expect("shim");
    std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).expect("mode");
    std::env::set_var("PATH", std::env::join_paths(std::iter::once(folder.path().to_path_buf()).chain(std::env::split_paths(&path))).expect("PATH"));
    Counter { real, log, _folder: folder }
});

struct Repo(tempfile::TempDir);

impl Repo {
    fn new() -> Repo {
        LazyLock::force(&COUNTER);
        let repo = Repo(tempfile::tempdir().expect("folder"));
        repo.git(&["init", "-q", "-b", "main"]);
        repo
    }
    fn at(&self) -> PathBuf {
        self.0.path().canonicalize().expect("path")
    }
    /// Not counted.
    fn git(&self, args: &[&str]) -> String {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"];
        let out = Command::new(&COUNTER.real).args(who).args(args).current_dir(self.0.path()).output().expect("git");
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }
    fn commit(&self, word: &str) -> String {
        self.git(&["commit", "-q", "--allow-empty", "-m", word]);
        self.git(&["rev-parse", "HEAD"])
    }
    fn calls(&self) -> usize {
        let at = format!("{} ", self.at().display());
        std::fs::read_to_string(&COUNTER.log).unwrap_or_default().lines().filter(|l| l.starts_with(&at)).count()
    }
}

/// @covers PERF-GIT-01
#[test]
fn a_round_over_many_commits_asks_git_once_for_each() {
    let repo = Repo::new();
    let commits: Vec<String> = (0..30).map(|n| repo.commit(&n.to_string())).collect();
    repo.git(&["update-ref", "refs/remotes/origin/main", &commits[19]]);
    let at = repo.at();
    let round = || {
        let before = repo.calls();
        let held = commits.iter().filter(|c| commit_is_ancestor(&at, c, &published_main_ref(&at)) == Some(true)).count();
        (held, repo.calls() - before)
    };
    // Four questions settle which main it is, whatever the number of commits.
    assert_eq!(round(), (20, 30 + 4));
    assert_eq!(round(), (20, 0));
    // Main takes five more: one answer carries the old yes, and the ten that were not in are asked.
    repo.git(&["update-ref", "refs/remotes/origin/main", &commits[24]]);
    assert_eq!(round(), (25, 1 + 1 + 10));
    // A commit nobody has is an error of git, every time.
    let nobody = "0123456789012345678901234567890123456789";
    let before = repo.calls();
    assert_eq!([(); 2].map(|()| commit_is_ancestor(&at, nobody, "refs/remotes/origin/main")), [None, None]);
    assert_eq!(repo.calls() - before, 2);
}

/// One process for each branch, as it was: the answer to compare with.
fn merged_one_by_one(repo: &Repo, main: &str, tip: &str, others: &[String]) -> HashSet<String> {
    let holding = repo.git(&["for-each-ref", "--format=%(refname)", &format!("--contains={tip}"), "refs/heads/"]);
    let holds: HashSet<&str> = holding.lines().collect();
    let apart = |other: &&String| holds.contains(other.as_str()) && !repo.git(&["rev-list", "--first-parent", &format!("{main}..{other}")]).lines().any(|l| l == tip);
    others.iter().filter(apart).cloned().collect()
}

/// @covers PERF-GIT-01
#[test]
fn the_branches_that_merged_a_card_are_found_with_one_reading() {
    let repo = Repo::new();
    repo.commit("base");
    repo.git(&["branch", "side"]);
    repo.git(&["switch", "-qc", "card"]);
    let tip = repo.commit("work");
    // A fixed mix of the three ways a branch may hold the card, and of main moving on.
    for n in 0..36_usize {
        let name = format!("b{n}");
        let from = match n % 4 {
            0 => "card".to_owned(),
            1 | 2 => "side".to_owned(),
            _ => format!("b{}", n - 1 - n % 3),
        };
        repo.git(&["switch", "-qc", &name, &from]);
        repo.commit(&name);
        if n % 4 == 1 {
            repo.git(&["merge", "-q", "--no-ff", "-m", "card", "card"]);
        }
        if n % 5 == 2 {
            repo.git(&["merge", "-q", "--no-ff", "-m", "other", &format!("b{}", n / 2)]);
        }
        repo.commit("after");
    }
    let at = repo.at();
    let all: Vec<String> = (0..36).map(|n| format!("refs/heads/b{n}")).chain(["refs/heads/side".to_owned()]).collect();
    let merged = merged_one_by_one(&repo, "refs/heads/main", &tip, &all);
    assert!(merged.len() > 8 && merged.len() < 30, "the mix holds both kinds: {}", merged.len());
    let before = repo.calls();
    let found: HashSet<String> = other_local_branches(&at, "card", &OwnCommitsOptions { main_ref: "main", ..Default::default() }).expect("an answer").into_iter().collect();
    let asked = repo.calls() - before;
    assert_eq!(found, all.iter().filter(|b| !merged.contains(*b)).cloned().collect::<HashSet<_>>());
    assert_eq!(asked, 4, "the branches, the tip, who holds it, their chains");
}

