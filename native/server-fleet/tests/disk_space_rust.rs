//! The cases of Bun's `disk-space-rust.test.ts`, with the REAL cargo on
//! projects made for the test. Each case is one where clearing would have broken
//! a build, a program or somebody's own files.
//!
//! On Linux, and on macOS only in CI: everything here is under a temporary
//! folder, and still a clearing never runs on a person's machine to try it.
#![cfg(unix)]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use topics_server_fleet::api::nodes::*;
use topics_server_fleet::ports::nodes::*;
use topics_server_fleet::wiring::Processes;

const HOUR: i64 = 60 * 60 * 1000;
const QUIET: i64 = topics_server_fleet::nodes::disk_entries::RUST_QUIET_HOURS as i64;

fn here() -> bool {
    let system = cfg!(target_os = "linux") || (cfg!(target_os = "macos") && std::env::var_os("CI").is_some());
    let found = |program: &str| Command::new(program).arg("-v").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok();
    let proof = system && found("cargo") && found("lsof");
    assert!(proof || std::env::var_os("TOPICS_REQUIRE_CARGO_PROOF").is_none(), "cargo and lsof are needed for this proof");
    proof
}

/// The variables of the run that started the test must not reach the builds it
/// judges.
fn inherited(name: &str) -> bool {
    (name.starts_with("CARGO_") && name != "CARGO_HOME") || name.starts_with("RUSTC") || name.starts_with("RUSTFLAGS")
}

fn put(path: PathBuf, text: &str) -> PathBuf {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    path
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Tool {
    /// The real cargo.
    #[default]
    Real,
    Says(ToolOutcome),
}

struct Scene {
    root: PathBuf,
    checkouts: Arc<Mutex<Vec<PathBuf>>>,
    env: HashMap<String, String>,
}

impl Scene {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("rust-builds-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("cargo-home")).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let env = [("CARGO_HOME".to_string(), root.join("cargo-home").display().to_string())].into();
        Self { root, checkouts: Arc::default(), env }
    }

    /// A crate whose build waits `building` seconds and whose program lives `living`.
    fn krate(&self, name: &str, building: u64, living: u64) -> PathBuf {
        let dir = self.root.join(name);
        put(dir.join("Cargo.toml"), "[package]\nname = \"app\"\nversion = \"0.1.0\"\nedition = \"2021\"\n[workspace]\n");
        put(dir.join("src/main.rs"), &format!("fn main() {{ println!(\"ready\"); std::thread::sleep(std::time::Duration::from_secs({living})); }}\n"));
        put(dir.join("build.rs"), &format!("fn main() {{ println!(\"cargo:rerun-if-changed=build.rs\"); std::thread::sleep(std::time::Duration::from_secs({building})); }}\n"));
        self.checkouts.lock().unwrap().push(dir.clone());
        dir
    }

    fn build(&self, dir: &Path, more: &[&str]) -> Child {
        let mut command = Command::new("cargo");
        command.args(["build", "--offline"]).args(more).current_dir(dir).stdout(Stdio::null()).stderr(Stdio::piped());
        for (name, _) in std::env::vars_os() {
            if name.to_str().is_some_and(inherited) {
                command.env_remove(name);
            }
        }
        command.envs(&self.env).spawn().unwrap()
    }

    fn built(&self, dir: &Path, more: &[&str]) {
        let out = self.build(dir, more).wait_with_output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    fn places(&self) -> Places {
        let checkouts = self.checkouts.clone();
        let rust = RustPlaces { checkouts: Arc::new(move || checkouts.lock().unwrap().clone()), shared: Arc::new(Vec::new), package_dir: self.root.join("empty") };
        Places { home: self.root.join("home"), media_dir: self.root.join("media"), env: self.env.clone(), rust: Some(rust) }
    }

    /// By default the clock is past the quiet hours.
    fn service(&self) -> Arc<Service> {
        self.service_with(Fake::default(), QUIET + 1)
    }

    fn service_with(&self, fake: Fake, hours_later: i64) -> Arc<Service> {
        let entry = *SPACE_ENTRIES.iter().find(|e| e.id == "rust-builds").unwrap();
        let host = Host { later: hours_later * HOUR, reading: fake.reading, during: fake.during };
        let tools = Tools { tool: fake.tool, env: self.env.clone(), calls: fake.calls, system: SystemTools { runner: Processes, home: self.root.clone() } };
        Arc::new(DiskSpaceService::new(self.root.join("data"), vec![entry], self.places(), tools, Du, host))
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[derive(Default)]
struct Fake {
    tool: Tool,
    /// `None`: the real reading of this machine.
    reading: Option<Option<MachineUse>>,
    /// Run once the machine was read, with the lock in hand.
    during: Option<Arc<dyn Fn() + Send + Sync>>,
    calls: Arc<Mutex<Vec<Vec<String>>>>,
}

type Service = DiskSpaceService<Tools, Du, Host>;

struct Tools {
    tool: Tool,
    env: HashMap<String, String>,
    calls: Arc<Mutex<Vec<Vec<String>>>>,
    system: SystemTools<Processes>,
}

impl RunTool for Tools {
    async fn run(&self, argv: &[&str], mut options: RunOptions) -> ToolAnswer {
        if argv.get(1) == Some(&"clean") {
            self.calls.lock().unwrap().push(argv.iter().map(|a| a.to_string()).collect());
        }
        match self.tool {
            Tool::Says(outcome) => ToolAnswer { outcome, stdout: "cargo 1.96.0".into() },
            Tool::Real => {
                options.env.extend(self.env.clone());
                self.system.run(argv, options).await
            }
        }
    }
}

struct Du;

impl Sizer for Du {
    async fn size(&self, path: &Path) -> Option<u64> {
        disk_usage(&Processes, path).await
    }
}

struct Host {
    later: i64,
    reading: Option<Option<MachineUse>>,
    during: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl DiskHost for Host {
    fn volume(&self, _: &Path) -> Option<Volume> {
        None
    }
    fn low_below_gb(&self) -> f64 {
        30.0
    }
    fn is_primary(&self) -> Option<bool> {
        None
    }
    fn temp_folders(&self) -> Vec<PathBuf> {
        Vec::new()
    }
    fn now_ms(&self) -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64 + self.later
    }
    async fn read_use(&self) -> Option<MachineUse> {
        let read = match &self.reading {
            Some(reading) => reading.clone(),
            // The commands of the other runs of a shared test machine are left
            // out; what is held is the real reading.
            None => read_machine_use(&Processes).await.map(|mut used| {
                used.commands.clear();
                used
            }),
        };
        if let Some(during) = &self.during {
            during();
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        read
    }
}

async fn settle(space: &Service) {
    while space.state()["measuring"] == true {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The line the clearing wrote, or the refusal.
async fn clear(space: &Arc<Service>) -> Value {
    match space.clear_now("rust-builds") {
        Choice::Started => {
            settle(space).await;
            space.state()["log"][0].clone()
        }
        refused => json!({ "result": refused.word(), "freedBytes": 0 }),
    }
}

fn row(space: &Service) -> Value {
    space.state()["entries"][0].clone()
}

fn assert_left(line: &Value, result: &str) {
    assert_eq!((&line["result"], &line["freedBytes"]), (&json!(result), &json!(0)), "{line}");
}

#[tokio::test(flavor = "multi_thread")]
async fn during_a_build_the_folder_stays_and_the_build_ends_well() {
    if !here() {
        return;
    }
    let scene = Scene::new("building");
    let dir = scene.krate("a", 8, 0);
    let mut child = scene.build(&dir, &[]);
    // A cold cargo can take many seconds before the folder is there.
    let started = dir.join("target/debug/build");
    let deadline = Instant::now() + Duration::from_secs(60);
    while !started.exists() && child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(started.exists());
    assert_left(&clear(&scene.service()).await, "in-use");
    assert!(child.wait().unwrap().success());
    assert!(dir.join("target/debug/app").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn built_within_the_quiet_hours_it_stays_and_the_person_may_choose_them() {
    if !here() {
        return;
    }
    let scene = Scene::new("quiet");
    let dir = scene.krate("a", 0, 0);
    scene.built(&dir, &[]);
    assert_left(&clear(&scene.service_with(Fake::default(), QUIET - 1)).await, "used-recently");
    let space = scene.service();
    assert_eq!(space.set_quiet_hours("rust-builds", 0), Choice::NoQuietHours);
    assert_eq!(space.set_quiet_hours("rust-builds", 721), Choice::NoQuietHours);
    assert_eq!(space.set_quiet_hours("npm", 24), Choice::Unknown);
    assert_eq!(space.set_quiet_hours("rust-builds", 24), Choice::Saved);
    assert_left(&clear(&space).await, "used-recently");
    // Also after a restart.
    let restarted = scene.service();
    assert_left(&clear(&restarted).await, "used-recently");
    assert_eq!(row(&restarted)["quietHours"], 24);
    assert!(dir.join("target/debug/app").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_of_it_running_under_another_name_keeps_it() {
    if !here() {
        return;
    }
    let scene = Scene::new("running");
    let dir = scene.krate("a", 0, 60);
    scene.built(&dir, &[]);
    let program = format!("exec -a another-name \"{}\"", dir.join("target/debug/app").display());
    let mut child = Command::new("bash").args(["-c", &program]).stdout(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    let line = clear(&scene.service()).await;
    child.kill().unwrap();
    child.wait().unwrap();
    assert_left(&line, "in-use");
    assert!(dir.join("target/debug/app").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_persons_file_among_cargos_keeps_the_folder() {
    if !here() {
        return;
    }
    let scene = Scene::new("own-file");
    let dir = scene.krate("a", 0, 0);
    scene.built(&dir, &[]);
    let own = put(dir.join("target/debug/notes.txt"), "precious");
    assert_left(&clear(&scene.service()).await, "shown-only");
    assert!(own.exists() && dir.join("target/debug/app").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_configuration_pointing_to_a_project_with_a_debug_folder_of_its_own() {
    if !here() {
        return;
    }
    let mut scene = Scene::new("project");
    let own = put(scene.root.join("project/debug/deps/mine.txt"), "precious");
    scene.env.insert("CARGO_TARGET_DIR".into(), scene.root.join("project").display().to_string());
    assert_left(&clear(&scene.service()).await, "shown-only");
    assert!(own.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn through_a_link_with_intermediate_files_elsewhere_release_and_that_folder_stay() {
    if !here() {
        return;
    }
    let mut scene = Scene::new("link");
    let dir = scene.krate("a", 0, 0);
    scene.built(&dir, &[]);
    scene.built(&dir, &["--release"]);
    let elsewhere = put(scene.root.join("elsewhere/debug/precious"), "precious");
    put(scene.root.join("cargo-home/config.toml"), &format!("[build]\nbuild-dir = \"{}\"\n", scene.root.join("elsewhere").display()));
    symlink(dir.join("target"), scene.root.join("link")).unwrap();
    scene.env.insert("CARGO_TARGET_DIR".into(), scene.root.join("link").display().to_string());
    let line = clear(&scene.service()).await;
    assert_eq!((&line["result"], &line["folders"]), (&json!("cleared"), &json!({ "cleared": 1 })), "{line}");
    assert!(line["freedBytes"].as_u64().unwrap() > 0);
    assert!(!dir.join("target/debug").exists());
    assert!(dir.join("target/release/app").exists() && elsewhere.exists());
    // The next build starts from nothing and ends well.
    scene.built(&dir, &[]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_build_that_arrives_during_the_clearing_waits_then_ends_well() {
    if !here() {
        return;
    }
    let scene = Arc::new(Scene::new("arrives"));
    let dir = scene.krate("a", 0, 0);
    scene.built(&dir, &[]);
    let waiting: Arc<Mutex<Option<Child>>> = Arc::default();
    let (builder, slot, built) = (scene.clone(), waiting.clone(), dir.clone());
    // The lock is in hand here: the build that starts now finds it taken.
    let during = Arc::new(move || *slot.lock().unwrap() = Some(builder.build(&built, &[])));
    let line = clear(&scene.service_with(Fake { during: Some(during), ..Fake::default() }, QUIET + 1)).await;
    assert_eq!(line["result"], "cleared", "{line}");
    let mut child = waiting.lock().unwrap().take().unwrap();
    let mut said = String::new();
    child.stderr.take().unwrap().read_to_string(&mut said).unwrap();
    assert!(child.wait().unwrap().success(), "{said}");
    assert!(said.contains("Blocking"), "{said}");
    assert!(dir.join("target/debug/app").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn of_several_folders_each_is_judged_by_itself_and_the_line_counts_them() {
    if !here() {
        return;
    }
    let scene = Scene::new("several");
    let (resting, own) = (scene.krate("a", 0, 0), scene.krate("b", 0, 0));
    scene.built(&resting, &[]);
    scene.built(&own, &[]);
    put(own.join("target/debug/notes.txt"), "precious");
    let line = clear(&scene.service()).await;
    assert_eq!((&line["result"], &line["folders"]), (&json!("cleared"), &json!({ "cleared": 1, "shown-only": 1 })), "{line}");
    assert!(!resting.join("target/debug").exists());
    assert!(own.join("target/debug/app").exists());
}

/// What Cargo leaves, by hand: these cases run no cargo.
fn pretend(target: &Path) -> PathBuf {
    put(target.join("CACHEDIR.TAG"), "Signature: x\n# This file is a cache directory tag created by cargo.\n");
    put(target.join("debug/.cargo-lock"), "");
    put(target.join("debug/deps/app-0123456789abcdef"), "precious")
}

fn pretended(tool: ToolOutcome, calls: &Arc<Mutex<Vec<Vec<String>>>>, reading: Option<MachineUse>) -> Fake {
    Fake { tool: Tool::Says(tool), reading: Some(reading), calls: calls.clone(), during: None }
}

fn nobody() -> Option<MachineUse> {
    Some(MachineUse::default())
}

#[tokio::test(flavor = "multi_thread")]
async fn with_no_cargo_the_folders_are_measured_and_only_shown() {
    let scene = Scene::new("no-cargo");
    pretend(&scene.krate("a", 0, 0).join("target"));
    let calls = Arc::default();
    let space = scene.service_with(pretended(ToolOutcome::Missing, &calls, nobody()), QUIET + 1);
    space.measure_all().await;
    let shown = row(&space);
    assert_eq!((&shown["shownOnly"], &shown["limit"], &shown["quietHours"], &shown["command"]), (&json!("tool-missing"), &json!("brief-reads"), &json!(QUIET), &Value::Null));
    assert!(shown["bytes"].as_u64().unwrap() > 0);
    assert_left(&clear(&space).await, "shown-only");
    assert!(calls.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn when_something_is_missing_nothing_is_touched_and_it_says_why() {
    let scene = Scene::new("missing");
    let target = scene.krate("a", 0, 0).join("target");
    let kept = pretend(&target);
    let calls = Arc::default();
    let ask = |tool, reading| clear_owned(scene.service_with(pretended(tool, &calls, reading), QUIET + 1));
    assert_eq!(ask(ToolOutcome::Failed, nobody()).await["result"], "tool-silent");
    assert_eq!(ask(ToolOutcome::Ok, None).await["result"], "use-unknown");
    // The mark of a cache, written by another tool.
    put(target.join("CACHEDIR.TAG"), "Signature: x\n");
    assert_eq!(ask(ToolOutcome::Ok, nobody()).await["result"], "shown-only");
    pretend(&target);
    std::fs::remove_file(target.join("debug/.cargo-lock")).unwrap();
    assert_eq!(ask(ToolOutcome::Ok, nobody()).await["result"], "shown-only");
    assert!(calls.lock().unwrap().is_empty());
    assert!(kept.exists());
}

async fn clear_owned(space: Arc<Service>) -> Value {
    clear(&space).await
}

#[tokio::test(flavor = "multi_thread")]
async fn off_until_a_person_turns_it_on_and_one_used_recently_is_asked_again_an_hour_later() {
    let scene = Scene::new("off");
    let target = scene.krate("a", 0, 0).join("target");
    pretend(&target);
    let calls = Arc::default();
    let space = scene.service_with(pretended(ToolOutcome::Ok, &calls, nobody()), QUIET + 1);
    space.measure_all().await;
    assert_eq!(row(&space)["auto"], false);
    assert!(!space.auto_next().await);
    let soon = SystemTime::now() + Duration::from_secs(QUIET as u64 * 3600);
    std::fs::File::open(target.join("debug/deps")).unwrap().set_modified(soon).unwrap();
    assert_eq!(space.set_auto("rust-builds", true), Choice::Saved);
    assert!(space.auto_next().await);
    assert_left(&space.state()["log"][0], "used-recently");
    assert!(!space.auto_next().await);
    assert!(calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn the_folders_are_those_of_the_known_checkouts_the_environment_and_cargos_configuration() {
    let scene = Scene::new("folders");
    let repo = scene.krate("repo", 0, 0);
    scene.krate("repo/native/tool", 0, 0);
    for args in [["init", "-q"], ["add", "-A"]] {
        let mut git = Command::new("git");
        git.arg("-C").arg(&repo).args(args);
        for (name, _) in std::env::vars_os() {
            if name.to_str().is_some_and(|n| n.starts_with("GIT_")) {
                git.env_remove(name);
            }
        }
        assert!(git.status().unwrap().success());
    }
    let root = &scene.root;
    let mut wanted: Vec<PathBuf> = ["repo/target", "repo/native/tool/target", "from-config", "from-home", "from-env", "shared"].iter().map(|d| root.join(d)).collect();
    for dir in wanted.iter().chain([&root.join("repo/stray/target")]) {
        std::fs::create_dir_all(dir).unwrap();
    }
    put(repo.join("native/.cargo/config.toml"), "[build]\ntarget-dir = \"../../from-config\"\n");
    put(root.join("cargo-home/config.toml"), &format!("[build]\ntarget-dir = \"{}\"\n", root.join("from-home").display()));
    let env = [("CARGO_TARGET_DIR".to_string(), root.join("from-env").display().to_string())].into();
    let shared = [root.join("shared"), root.join("never-built")];
    let mut found = build_folders(&[repo, root.join("gone")], &shared, &root.join("cargo-home"), &env).await;
    found.sort();
    wanted.sort();
    assert_eq!(found, wanted);
}
