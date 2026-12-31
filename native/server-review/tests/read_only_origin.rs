//! A read-only origin is knocked at once, then left alone.
//! @covers KANBAN-142

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use async_trait::async_trait;
use topics_server_review::ci::api::{close_ci_draft, Gh, Spawn, Spawned};

struct Local;

#[async_trait]
impl Spawn for Local {
    async fn run(&self, argv: &[String], cwd: &str, _: u64) -> Spawned {
        let out = Command::new(&argv[0]).args(&argv[1..]).current_dir(cwd).output().expect("spawn");
        let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        Spawned { code: i64::from(out.status.code().unwrap_or(-1)), out: text(&out.stdout), err: text(&out.stderr) }
    }
}

/// A folder of this test's own, gone with it.
struct Scratch(std::path::PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("readonly-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir");
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sh(dir: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args).current_dir(dir).status().expect("git").success();
    assert!(ok, "git {args:?}");
}

#[tokio::test]
async fn a_read_only_origin_is_pushed_to_once() {
    let root = Scratch::new("origin");
    let (origin, work) = (root.path().join("origin.git"), root.path().join("work"));
    sh(root.path(), &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    sh(root.path(), &["clone", "-q", "origin.git", "work"]);
    sh(&work, &["checkout", "-q", "-B", "main"]);
    sh(&work, &["commit", "-q", "--allow-empty", "-m", "a"]);
    sh(&work, &["push", "-q", "origin", "main", "main:topics/done"]);
    let pushes = root.path().join("pushes");
    let hook = origin.join("hooks/pre-receive");
    fs::create_dir_all(origin.join("hooks")).expect("hooks");
    fs::write(&hook, format!("#!/bin/sh\necho x >> '{}'\necho 'This repository was archived so it is read-only.' >&2\nexit 1\n", pushes.display())).expect("hook");
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod");

    let gh = Gh { spawn: Arc::new(Local), home: root.path().to_string_lossy().into_owned() };
    let cwd = work.to_string_lossy().into_owned();
    for _ in 0..2 {
        let done = close_ci_draft(&gh, &cwd, "topics/done", "landed", false, false).await;
        assert_eq!((done.branch_deleted, done.problems.len()), (false, 0), "{done:?}");
    }
    assert_eq!(fs::read_to_string(pushes).expect("asked once").lines().count(), 1);
}
