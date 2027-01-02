//! The cases of `disk-space-rust.test.ts`, with the real cargo on projects made for the
//! test: each one is where clearing would have broken a build or somebody's own files.
//! @covers SYSTEM-DISK-09
#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_fleet::api::nodes::*;
use topics_server_fleet::nodes::disk_rust::{build_folders, RustPlaces};
use topics_server_fleet::ports::nodes::*;

const HOUR: i64 = 3_600_000;

/// The real cargo, or an answer the test chooses without running anything.
#[derive(Clone)]
struct World {
    root: PathBuf,
    now: Arc<AtomicI64>,
    checkouts: Arc<Mutex<Vec<String>>>,
    cargo: Arc<Mutex<Option<ToolOutcome>>>,
}

impl World {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("rust-builds-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("cargo-home")).unwrap();
        let root = std::fs::canonicalize(dir).unwrap();
        let real_now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        // Past the quiet hours of what the test builds now.
        Self { root, now: Arc::new(AtomicI64::new(real_now + 7 * HOUR)), checkouts: Arc::default(), cargo: Arc::default() }
    }

    fn crate_at(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        put(&dir.join("Cargo.toml"), "[package]\nname = \"app\"\nversion = \"0.1.0\"\nedition = \"2021\"\n[workspace]\n");
        put(&dir.join("src/main.rs"), "fn main() {}\n");
        self.checkouts.lock().unwrap().push(dir.to_string_lossy().into_owned());
        dir
    }

    fn service(&self) -> Arc<DiskSpaceService<World, World, World>> {
        let checkouts = self.checkouts.clone();
        let rust = RustPlaces { checkouts: Arc::new(move || checkouts.lock().unwrap().clone()), shared: Arc::new(Vec::new), package_dir: self.root.join("empty") };
        let env = HashMap::from([("CARGO_HOME".to_string(), self.root.join("cargo-home").to_string_lossy().into_owned())]);
        let places = Places { home: self.root.join("home"), media_dir: self.root.join("media"), env, rust: Some(rust) };
        let entry = *SPACE_ENTRIES.iter().find(|e| e.id == "rust-builds").unwrap();
        Arc::new(DiskSpaceService::new(self.root.join("data"), vec![entry], places, self.clone(), self.clone(), self.clone()))
    }
}

fn put(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn cargo(dir: &Path, args: &[&str]) {
    let out = Command::new("cargo").args(args).arg("--offline").current_dir(dir).env_remove("CARGO_TARGET_DIR").env_remove("CARGO_BUILD_TARGET_DIR").output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

impl RunTool for World {
    async fn run(&self, argv: &[&str], options: RunOptions) -> ToolAnswer {
        if let Some(outcome) = *self.cargo.lock().unwrap() {
            return ToolAnswer { outcome, stdout: String::new() };
        }
        let out = Command::new(argv[0]).args(&argv[1..]).envs(options.env).env_remove("CARGO_TARGET_DIR").output();
        let outcome = if out.is_ok_and(|o| o.status.success()) { ToolOutcome::Ok } else { ToolOutcome::Failed };
        ToolAnswer { outcome, stdout: String::new() }
    }
}

impl Sizer for World {
    async fn size(&self, path: &Path) -> Option<u64> {
        Some(if path.exists() { 1000 } else { 0 })
    }
}

impl DiskHost for World {
    fn volume(&self, _: &Path) -> Option<Volume> {
        None
    }
    fn low_below_gb(&self) -> f64 {
        10.0
    }
    fn is_primary(&self) -> Option<bool> {
        None
    }
    fn temp_folders(&self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    async fn read_use(&self) -> Option<MachineUse> {
        Some(MachineUse { commands: Vec::new(), held_paths: Vec::new() })
    }
}

async fn clear(space: &Arc<DiskSpaceService<World, World, World>>) -> Value {
    let answer = space.clear_now("rust-builds");
    while space.state()["measuring"] == true {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    match answer {
        Choice::Started => space.state()["log"][0].clone(),
        refused => json!({ "result": refused.word() }),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_at_rest_goes_release_stays_and_a_persons_file_keeps_its_folder() {
    let world = World::new("rest");
    let (resting, own) = (world.crate_at("a"), world.crate_at("b"));
    cargo(&resting, &["build"]);
    cargo(&resting, &["build", "--release"]);
    cargo(&own, &["build"]);
    put(&own.join("target/debug/notes.txt"), "precious");
    let line = clear(&world.service()).await;
    assert_eq!((&line["result"], &line["folders"]), (&json!("cleared"), &json!({ "cleared": 1, "shown-only": 1 })), "{line}");
    assert!(!resting.join("target/debug").exists() && resting.join("target/release/app").exists());
    assert!(own.join("target/debug/app").exists() && own.join("target/debug/notes.txt").exists());
    cargo(&resting, &["build"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_locked_folder_is_in_use_and_a_recent_one_waits_the_quiet_hours_a_person_chose() {
    let world = World::new("locked");
    let dir = world.crate_at("a");
    cargo(&dir, &["build"]);
    let space = world.service();
    // A build holds the lock Cargo takes.
    let lock = std::fs::OpenOptions::new().read(true).write(true).open(dir.join("target/debug/.cargo-lock")).unwrap();
    // SAFETY: the descriptor is open for as long as `lock` lives.
    assert_eq!(unsafe { libc::flock(std::os::fd::AsRawFd::as_raw_fd(&lock), libc::LOCK_EX) }, 0);
    assert_eq!(clear(&space).await["result"], "in-use");
    drop(lock);
    assert_eq!(space.set_quiet_hours("rust-builds", 24), Ok(true));
    let line = clear(&space).await;
    assert_eq!((&line["result"], &line["freedBytes"]), (&json!("used-recently"), &json!(0)));
    // Also after a restart.
    assert_eq!(world.service().state()["entries"][0]["quietHours"], json!(24));
    assert_eq!(space.set_quiet_hours("rust-builds", 721), Err("no-quiet-hours"));
    assert!(dir.join("target/debug/app").exists());
}

/// What Cargo leaves, by hand.
fn pretend(target: &Path) {
    put(&target.join("CACHEDIR.TAG"), "Signature: x\n# This file is a cache directory tag created by cargo.\n");
    put(&target.join("debug/.cargo-lock"), "");
    put(&target.join("debug/deps/app-0123456789abcdef"), "x");
}

#[tokio::test(flavor = "multi_thread")]
async fn when_something_is_missing_nothing_is_touched_and_it_says_why() {
    let world = World::new("missing");
    let target = world.crate_at("a").join("target");
    pretend(&target);
    *world.cargo.lock().unwrap() = Some(ToolOutcome::Missing);
    let space = world.service();
    space.measure_all().await;
    let row = space.state()["entries"][0].clone();
    assert_eq!((&row["shownOnly"], &row["limit"], &row["quietHours"]), (&json!("tool-missing"), &json!("brief-reads"), &json!(6)));
    assert_eq!(clear(&space).await["result"], "shown-only");
    *world.cargo.lock().unwrap() = Some(ToolOutcome::Failed);
    assert_eq!(world.service().clear_now("rust-builds"), Choice::ShownOnly);
    *world.cargo.lock().unwrap() = Some(ToolOutcome::Ok);
    for spoil in ["CACHEDIR.TAG", "debug/.cargo-lock"] {
        pretend(&target);
        if spoil == "CACHEDIR.TAG" {
            put(&target.join(spoil), "Signature: x\n");
        } else {
            std::fs::remove_file(target.join(spoil)).unwrap();
        }
        let fresh = world.service();
        fresh.measure_all().await;
        assert_eq!(fresh.state()["entries"][0]["shownOnly"], "not-recognized", "{spoil}");
    }
    assert!(target.join("debug/deps/app-0123456789abcdef").exists());
}

#[test]
fn the_folders_are_those_of_the_checkouts_the_environment_and_cargos_configuration() {
    let world = World::new("folders");
    let repo = world.crate_at("repo");
    world.crate_at("repo/native/tool");
    for args in [&["init", "-q"][..], &["add", "-A"][..]] {
        assert!(Command::new("git").arg("-C").arg(&repo).args(args).status().unwrap().success());
    }
    let wanted = ["repo/target", "repo/native/tool/target", "from-config", "from-home", "from-env", "shared"].map(|d| world.root.join(d));
    for dir in wanted.iter().chain([&world.root.join("repo/stray/target")]) {
        std::fs::create_dir_all(dir).unwrap();
    }
    put(&repo.join("native/.cargo/config.toml"), "[build]\ntarget-dir = \"../../from-config\"\n");
    put(&world.root.join("cargo-home/config.toml"), &format!("[build]\ntarget-dir = \"{}\"\n", world.root.join("from-home").display()));
    let env = HashMap::from([("CARGO_TARGET_DIR".to_string(), world.root.join("from-env").to_string_lossy().into_owned())]);
    let roots = [repo.to_string_lossy().into_owned(), world.root.join("gone").to_string_lossy().into_owned()];
    let shared = [world.root.join("shared"), world.root.join("never-built")].map(|p| p.to_string_lossy().into_owned());
    let found = build_folders(&roots, &shared, &env, &world.root.join("cargo-home"));
    let mut expected = wanted.to_vec();
    expected.sort();
    assert_eq!(found, expected);
}
