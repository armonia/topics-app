//! A repository whose git answers when a test says so. Its own configuration includes a
//! pipe nobody has written yet, so any git that opens it stops there. The `PATH` of the
//! process is not touched: the other tests keep their git.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;

pub(crate) struct SlowGit {
    pipe: PathBuf,
}

/// Every git stopped on the pipe, until this is dropped.
pub(crate) struct Stopped {
    pipe: PathBuf,
    _open: File,
}

pub(crate) fn git(dir: &Path, args: &[&str]) -> String {
    let who = ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    let out = Command::new("git").args(who).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

impl SlowGit {
    /// From here on every git in `repo` waits.
    pub(crate) fn on(repo: &Path) -> Self {
        let pipe = repo.join(".git/slow");
        git(repo, &["config", "include.path", "slow"]);
        let _ = std::fs::remove_file(&pipe);
        assert!(Command::new("mkfifo").arg(&pipe).status().unwrap().success());
        Self { pipe }
    }

    /// Waits for a git to be stopped, and keeps it there.
    pub(crate) fn stopped(self) -> Stopped {
        let (told, opened) = mpsc::channel();
        let pipe = self.pipe.clone();
        // Opening the pipe to write waits for who reads it.
        std::thread::spawn(move || told.send(OpenOptions::new().write(true).open(pipe).unwrap()));
        let open = opened.recv_timeout(Duration::from_secs(20)).expect("git was not asked");
        Stopped { pipe: self.pipe, _open: open }
    }
}

impl Drop for Stopped {
    fn drop(&mut self) {
        // An empty file takes the place of the pipe first: the next git goes straight on.
        let plain = self.pipe.with_extension("plain");
        let old = self.pipe.with_extension("old");
        let _ = std::fs::remove_file(&old);
        std::fs::hard_link(&self.pipe, &old).unwrap();
        std::fs::write(&plain, "").unwrap();
        std::fs::rename(&plain, &self.pipe).unwrap();
        // A git that looked the pipe up just before the rename may open it long after, and with
        // no writer it would wait there until its own deadline. Keep letting such ones through:
        // opened for reading and writing, a pipe waits for nobody.
        std::thread::spawn(move || {
            for _ in 0..200 {
                let writer = OpenOptions::new().read(true).write(true).open(&old);
                std::thread::sleep(Duration::from_millis(50));
                drop(writer);
                std::thread::sleep(Duration::from_millis(50));
            }
        });
    }
}
