//! What a delivery is, whether it reached main, and the protections of a land
//! that read or move git history.

pub mod carried;
pub mod delivery_branch_ref;
pub mod delivery_conflict_gate;
pub mod delivery_ref_keep;
pub mod land_attribution_gate;
pub mod land_carry;
pub mod land_merge_undo;
pub mod landing_audit;
pub mod landing_audit_pass;
pub mod landing_candidates;
pub mod landing_files;
pub mod landing_verdict;
pub mod merged_pr_proof;
pub mod merged_pr_settle;
pub mod publish_delivery_branch;
pub mod released_delivery;
pub mod squash_landed;
pub mod task_delivery_capture;
pub mod task_delivery_reference;
pub mod task_landing_content_proof;
mod text;

#[cfg(test)]
mod fakes;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::ports::{timeouts, Command, Output, Runner};

/// Git with the deadline of one caller.
#[derive(Clone, Copy)]
pub struct Git<'a> {
    pub runner: &'a dyn Runner,
    pub timeout: Duration,
}

impl<'a> Git<'a> {
    /// For a question (`defaultRunGit` of `own-commits.ts`).
    pub fn query(runner: &'a dyn Runner) -> Self {
        Self {
            runner,
            timeout: timeouts::QUERY,
        }
    }

    /// For the land, which creates commits (`defaultRunGit` of `task-automerge.ts`).
    pub fn land(runner: &'a dyn Runner) -> Self {
        Self {
            runner,
            timeout: timeouts::LONG,
        }
    }

    pub fn run(&self, cwd: &str, args: &[&str]) -> Output {
        self.with(cwd, args, &[], None)
    }

    pub fn with(
        &self,
        cwd: &str,
        args: &[&str],
        env: &[(&str, &str)],
        stdin: Option<&str>,
    ) -> Output {
        let mut argv = vec!["git", "-C", cwd];
        argv.extend_from_slice(args);
        self.runner.run(&Command {
            argv: &argv,
            cwd: None,
            env,
            stdin,
            timeout: self.timeout,
        })
    }
}

/// `args` followed by `more`: file lists after `--`.
fn with_files<'a>(args: &[&'a str], more: &'a [String]) -> Vec<&'a str> {
    args.iter()
        .copied()
        .chain(more.iter().map(String::as_str))
        .collect()
}

/// A private temporary folder, removed when it goes out of scope.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> std::io::Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        loop {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let name = format!(
                "{prefix}{}-{}-{nanos:x}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(name);
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
