//! Repositories and stand-ins for the unit tests of this group. The parity test
//! answers the same questions with the real functions of Bun.

use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use super::text::{lines, names};
use super::{Git, TempDir};
use crate::api::CommitStatus;
use crate::ports::history::{LandText, RepoReads};
use crate::ports::{Command, Output, Runner};
use crate::testing::LocalRunner;

/// A temporary repository with one commit on `main`.
pub struct Repo {
    pub dir: PathBuf,
    path: String,
    _temp: TempDir,
}

impl Repo {
    pub fn new(name: &str) -> Self {
        let temp = TempDir::new(&format!("landing-{name}-")).unwrap();
        // git reads the verbatim prefix of Windows as a host name.
        let dir = topics_server_core::paths::real(&temp.0).unwrap();
        let repo = Self {
            path: dir.to_string_lossy().into_owned(),
            dir,
            _temp: temp,
        };
        repo.git(&["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.name", "T"),
            ("user.email", "t@example.com"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
        ] {
            repo.git(&["config", key, value]);
        }
        repo.commit("root", "root\n", "root");
        repo
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn git(&self, args: &[&str]) -> String {
        self.git_env(args, &[])
    }

    pub fn git_env(&self, args: &[&str], env: &[(&str, &str)]) -> String {
        let out = Git::land(&LocalRunner).with(&self.path, args, env, None);
        assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
        out.stdout.trim().to_owned()
    }

    pub fn write(&self, file: &str, text: &str) {
        let path = self.dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    pub fn read(&self, file: &str) -> String {
        std::fs::read_to_string(self.dir.join(file)).unwrap()
    }

    pub fn commit(&self, file: &str, text: &str, message: &str) {
        self.commit_at(file, text, message, "2026-07-01T10:00:00+02:00");
    }

    pub fn commit_at(&self, file: &str, text: &str, message: &str, when: &str) {
        self.write(file, text);
        self.git(&["add", "-A"]);
        self.git_env(
            &["commit", "-q", "--allow-empty", "-m", message],
            &[("GIT_AUTHOR_DATE", when), ("GIT_COMMITTER_DATE", when)],
        );
    }
}

/// A git that answers what the test says and remembers what it was asked
/// (without `git -C <repo>`).
pub struct Scripted<F> {
    answer: F,
    calls: Mutex<Vec<Vec<String>>>,
}

impl<F: Fn(&[String]) -> (i32, String) + Send + Sync> Scripted<F> {
    pub fn new(answer: F) -> Self {
        Self {
            answer,
            calls: Mutex::default(),
        }
    }

    pub fn calls(&self) -> Vec<Vec<String>> {
        self.calls
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

impl<F: Fn(&[String]) -> (i32, String) + Send + Sync> Runner for Scripted<F> {
    fn run(&self, command: &Command<'_>) -> Output {
        let skip = if command.argv.first() == Some(&"git") {
            3
        } else {
            0
        };
        let args: Vec<String> = command
            .argv
            .iter()
            .skip(skip)
            .map(|a| a.to_string())
            .collect();
        let (code, stdout) = (self.answer)(&args);
        self.calls
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(args);
        Output {
            code,
            stdout,
            stderr: String::new(),
        }
    }
}

/// Short answers from real git, enough for the unit tests.
pub struct Repos;

fn ask(repo: &str, args: &[&str]) -> Output {
    Git::query(&LocalRunner).run(repo, args)
}

impl RepoReads for Repos {
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        let others: Vec<String> = lines(
            &ask(
                repo,
                &["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
            )
            .stdout,
        )
        .filter(|b| *b != branch && *b != main_ref)
        .map(|b| format!("^{b}"))
        .collect();
        let out = ask(
            repo,
            &super::with_files(&["rev-list", branch, &format!("^{main_ref}")], &others),
        );
        (out.code == 0).then(|| lines(&out.stdout).map(Into::into).collect())
    }
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool> {
        match ask(repo, &["merge-base", "--is-ancestor", commit, main_ref]).code {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        }
    }
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus {
        match self.commit_is_ancestor(repo, commit, main_ref) {
            Some(true) => CommitStatus::Merged,
            Some(false) => CommitStatus::Unmerged,
            None => CommitStatus::Gone,
        }
    }
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool {
        self.commit_is_ancestor(repo, branch, "main") == Some(true)
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        ask(
            repo,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
        )
        .code
            == 0
    }
    fn published_main_ref(&self, repo: &str) -> String {
        let remote = "refs/remotes/origin/main";
        if ask(repo, &["rev-parse", "--verify", "--quiet", remote]).code == 0 {
            remote.into()
        } else {
            "main".into()
        }
    }
    fn change_undone_on(&self, _: &str, _: &str, _: &str, _: &str) -> Option<bool> {
        Some(false)
    }
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
        let out = ask(
            repo,
            &[
                "log",
                main_ref,
                "--merges",
                "-n",
                "1",
                "-F",
                &format!("--grep=merge task {task_id}"),
                "--format=%H",
            ],
        );
        let sha = lines(&out.stdout).next()?.to_owned();
        Some(format!("{sha}^1..{sha}"))
    }
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool {
        let changed = names(
            &ask(
                repo,
                &[
                    "diff",
                    "--name-only",
                    "-z",
                    &format!("{main_ref}...{branch}"),
                ],
            )
            .stdout,
        );
        !changed.is_empty()
            && ask(
                repo,
                &super::with_files(&["diff", "--quiet", branch, main_ref, "--"], &changed),
            )
            .code
                == 0
    }
    fn is_own_git_root(&self, dir: &str) -> bool {
        ask(dir, &["rev-parse", "--show-prefix"])
            .stdout
            .trim()
            .is_empty()
    }
    fn unique_source_files(&self, paths: &[String]) -> Vec<String> {
        paths
            .iter()
            .filter(|p| !p.ends_with("bun.lock"))
            .cloned()
            .collect()
    }
    fn exclude_stdin(&self, refs: &[String]) -> String {
        refs.iter().map(|r| format!("^{r}\n")).collect()
    }
}

pub struct Text;

impl LandText for Text {
    fn card_tag(&self, task_id: &str) -> String {
        format!("(card {})", super::text::head(task_id, 8))
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        let mut rows = stdout.split('\n').skip(1);
        let files: Vec<String> = rows
            .by_ref()
            .take_while(|l| !l.is_empty())
            .map(Into::into)
            .collect();
        if stdout.split('\n').any(str::is_empty) {
            files
        } else {
            vec![]
        }
    }
}
