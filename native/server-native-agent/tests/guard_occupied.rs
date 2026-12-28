//! A chat's folder occupied by something that is not a checkout: the resume still
//! gets a checkout there, nothing is deleted and nothing is nested. The twin of
//! `production-isolation.occupied.test.ts`, on the ports the host really uses.
//!
//! @covers GITISO-02
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use topics_server_chat::resume::native_chat_lock::NativeChatLocks;
use topics_server_native_agent::guard::{ensure_isolated_workspace, isolated_path_for};
use topics_server_native_agent::host::tools::{scratch_id, Checkouts};

fn git(cwd: &str, args: &[&str]) -> String {
    let mut command = Command::new("git");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    command.env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1");
    command.args(["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null"]).args(args);
    let out = command.output().expect("git runs");
    assert!(out.status.success(), "git {args:?} in {cwd}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A production checkout with a remote, and the chat checkouts beside it.
struct Fixture {
    base: PathBuf,
    prod: String,
    root: String,
    locks: Arc<NativeChatLocks>,
    ports: Checkouts,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

impl Fixture {
    fn new(name: &str) -> Self {
        let base = std::env::temp_dir().join(format!("prod-occupied-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("prod")).unwrap();
        let base = std::fs::canonicalize(&base).unwrap();
        let text = |p: &Path| p.to_str().unwrap().to_string();
        let (remote, prod, root) = (text(&base.join("remote.git")), text(&base.join("prod")), text(&base.join("worktrees")));
        git(text(&base).as_str(), &["init", "-q", "--bare", "-b", "main", &remote]);
        git(&prod, &["init", "-q", "-b", "main"]);
        write(&format!("{prod}/a.txt"), "one\n");
        git(&prod, &["add", "a.txt"]);
        git(&prod, &["commit", "-q", "-m", "base"]);
        git(&prod, &["remote", "add", "origin", &remote]);
        git(&prod, &["push", "-q", "origin", "main"]);
        git(&prod, &["fetch", "-q", "origin"]);
        let locks = Arc::new(NativeChatLocks::default());
        let ports = Checkouts { db: topics_server_core::Db::new(None, Vec::new()), locks: Arc::clone(&locks) };
        Fixture { base, prod, root, locks, ports }
    }

    fn folder_of(&self, key: &str) -> String {
        isolated_path_for(Some(&self.prod), key, Some(&self.prod), Some(&self.root), &self.ports).expect("bound to production")
    }

    async fn resume(&self, key: &str) -> String {
        ensure_isolated_workspace(Some(&self.prod), key, Some(&self.prod), Some(&self.root), &self.ports)
            .await
            .expect("a checkout")
            .expect("a folder")
    }

    fn add_checkout(&self, at: &str) {
        git(&self.prod, &["worktree", "add", "-q", "--detach", "-f", at, "main"]);
    }

    fn expect_work(&self, ws: &str) {
        assert_eq!(read(&format!("{ws}/a.txt")), "unsaved\n");
        assert_eq!(read(&format!("{ws}/notes.md")), "mine");
        assert_eq!(git(ws, &["status", "--porcelain"]).lines().count(), 2);
        assert!(git(&self.prod, &["worktree", "list"]).contains(&format!("{ws} ")), "{ws} is not registered");
    }
}

fn write(path: &str, text: &str) {
    std::fs::write(path, text).unwrap();
}

fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

fn dirty(ws: &str) {
    write(&format!("{ws}/a.txt"), "unsaved\n");
    write(&format!("{ws}/notes.md"), "mine");
}

fn entries(dir: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[tokio::test]
async fn retired_agent_resumed_the_nested_dirty_checkout_goes_home() {
    let fx = Fixture::new("retired");
    let path = fx.folder_of("topic:retired");
    let other_home = fx.folder_of("topic:other");
    std::fs::create_dir_all(&path).unwrap();
    write(&format!("{path}/.keep"), "folder recreated after a removal");
    let nested = format!("{path}/{}", scratch_id("topic:other"));
    fx.add_checkout(&nested);
    dirty(&nested);

    assert_eq!(fx.resume("topic:retired").await, path);
    assert_eq!(git(&path, &["rev-parse", "--show-toplevel"]), path);
    assert!(!Path::new(&nested).exists());
    fx.expect_work(&other_home);
    assert!(read(&format!("{path}.aside-1/.keep")).contains("recreated"));
    assert_eq!(fx.resume("topic:other").await, other_home);
    fx.expect_work(&other_home);
}

#[tokio::test]
async fn nested_checkout_whose_home_was_made_again_goes_beside_it() {
    let fx = Fixture::new("remade");
    let other_home = fx.resume("topic:remade").await;
    let path = fx.folder_of("topic:second");
    std::fs::create_dir_all(&path).unwrap();
    let nested = format!("{path}/{}", scratch_id("topic:remade"));
    fx.add_checkout(&nested);
    dirty(&nested);

    assert_eq!(fx.resume("topic:second").await, path);
    fx.expect_work(&format!("{other_home}.aside-1"));
    assert_eq!(git(&other_home, &["status", "--porcelain"]), "");
}

#[tokio::test]
async fn checkout_made_by_hand_inside_goes_aside_and_stays_usable() {
    let fx = Fixture::new("hand");
    let path = fx.folder_of("topic:hand");
    std::fs::create_dir_all(&path).unwrap();
    fx.add_checkout(&format!("{path}/by-hand"));
    dirty(&format!("{path}/by-hand"));

    assert_eq!(fx.resume("topic:hand").await, path);
    fx.expect_work(&format!("{path}.aside-1/by-hand"));
}

#[tokio::test]
async fn empty_folder_and_an_idle_checkout_nothing_ends_up_inside() {
    let fx = Fixture::new("idle");
    let idle = fx.resume("topic:idle").await;
    let past = Duration::from_secs(5 * 3600);
    for name in entries(&idle) {
        let file = format!("{idle}/{name}");
        if Path::new(&file).is_file() {
            std::fs::File::options().write(true).open(&file).unwrap().set_modified(SystemTime::now() - past).unwrap();
        }
    }
    fx.locks.claim(&scratch_id("topic:idle"), (topics_server_core::js::now_ms() - past.as_millis() as i64) as f64);
    let path = fx.folder_of("topic:empty");
    std::fs::create_dir_all(&path).unwrap();

    assert_eq!(fx.resume("topic:empty").await, path);
    assert_eq!(git(&path, &["rev-parse", "--show-toplevel"]), path);
    assert_eq!(entries(&path), [".git", "a.txt"]);
}
