//! The cases of Bun's disk space tests (`disk-space-service.test.ts`,
//! `disk-space-clear.test.ts`): nothing goes until someone chooses, only what
//! comes back, never what is in use, every round leaves its line.
#![cfg(unix)]

use std::collections::HashMap;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_fleet::api::nodes::*;
use topics_server_fleet::api::processes::{BoundedResult, SpawnOptions};
use topics_server_fleet::ports::nodes::*;

const DAY: i64 = 24 * 60 * 60 * 1000;
const HOUR: i64 = 60 * 60 * 1000;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fleet-disk-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("home")).unwrap();
    std::fs::canonicalize(dir).unwrap()
}

fn make(root: &Path, path: &str) -> PathBuf {
    let dir = root.join(path);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// What the fakes share: the clock, the commands run, what the machine says.
#[derive(Clone)]
struct World {
    root: PathBuf,
    now: Arc<AtomicI64>,
    commands: Arc<Mutex<Vec<Vec<String>>>>,
    machine: Arc<Mutex<Option<MachineUse>>>,
    /// What `npm config get cache` answers: the outcome and the folder.
    npm: Arc<Mutex<(ToolOutcome, PathBuf)>>,
    /// What a clearing answers.
    clean: Arc<Mutex<ToolOutcome>>,
    size: Arc<Mutex<Option<u64>>>,
    sized: Arc<AtomicUsize>,
}

fn idle() -> MachineUse {
    MachineUse { commands: vec![RunningCommand { command: "/sbin/launchd".into(), lately: false }], held_paths: vec!["/dev/null".into()] }
}

impl World {
    fn new(name: &str) -> Self {
        let root = temp(name);
        make(&root, "npm/_cacache/content-v2/sha512");
        Self {
            npm: Arc::new(Mutex::new((ToolOutcome::Ok, root.join("npm")))),
            root,
            now: Arc::new(AtomicI64::new(1_800_000_000_000)),
            commands: Arc::default(),
            machine: Arc::new(Mutex::new(Some(idle()))),
            clean: Arc::new(Mutex::new(ToolOutcome::Ok)),
            size: Arc::new(Mutex::new(Some(5000))),
            sized: Arc::default(),
        }
    }

    fn entry(id: &str) -> SpaceEntry {
        *SPACE_ENTRIES.iter().find(|e| e.id == id).unwrap()
    }

    fn service_in(&self, data: &str, entries: Vec<SpaceEntry>) -> Arc<DiskSpaceService<World, World, World>> {
        let places = Places { home: self.root.join("home"), media_dir: self.root.join("media"), env: HashMap::new(), rust: None };
        Arc::new(DiskSpaceService::new(self.root.join(data), entries, places, self.clone(), self.clone(), self.clone()))
    }

    fn service(&self) -> Arc<DiskSpaceService<World, World, World>> {
        self.service_in("data", vec![Self::entry("npm")])
    }

    fn ran(&self) -> usize {
        self.commands.lock().unwrap().len()
    }
}

impl RunTool for World {
    async fn run(&self, argv: &[&str], _: RunOptions) -> ToolAnswer {
        let answer = |outcome, stdout: String| ToolAnswer { outcome, stdout };
        match argv {
            ["npm", "config", ..] => {
                let (outcome, path) = self.npm.lock().unwrap().clone();
                answer(outcome, format!("npm notice\n{}", path.display()))
            }
            ["npm", "cache", "clean", ..] => {
                self.commands.lock().unwrap().push(argv.iter().map(|a| a.to_string()).collect());
                let outcome = *self.clean.lock().unwrap();
                if outcome == ToolOutcome::Ok {
                    // As npm does: the whole folder goes.
                    let _ = std::fs::remove_dir_all(self.npm.lock().unwrap().1.join("_cacache"));
                    *self.size.lock().unwrap() = Some(1000);
                }
                answer(outcome, String::new())
            }
            _ => answer(ToolOutcome::Missing, String::new()),
        }
    }
}

impl Sizer for World {
    async fn size(&self, _: &Path) -> Option<u64> {
        self.sized.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        *self.size.lock().unwrap()
    }
}

impl DiskHost for World {
    fn volume(&self, _: &Path) -> Option<Volume> {
        Some(Volume { free_gb: 5.0, pct: Some(90.0) })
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
        self.machine.lock().unwrap().clone()
    }
}

async fn clear_and_wait(space: &Arc<DiskSpaceService<World, World, World>>, id: &str) -> Value {
    assert_eq!(space.clear_now(id), Choice::Started);
    while space.state()["measuring"] == true {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    space.state()["log"][0].clone()
}

fn npm_row(space: &DiskSpaceService<World, World, World>) -> Value {
    space.state()["entries"].as_array().unwrap().iter().find(|e| e["id"] == "npm").cloned().unwrap()
}

#[tokio::test]
async fn nothing_goes_until_someone_chooses() {
    let world = World::new("unchosen");
    let space = world.service();
    space.measure_all().await;
    world.now.fetch_add(30 * DAY, Ordering::SeqCst);
    assert!(!space.auto_next().await);
    assert_eq!(npm_row(&space)["auto"], false);
    assert_eq!(npm_row(&space)["lastClear"], Value::Null);
    assert_eq!(world.ran(), 0);
}

#[tokio::test]
async fn a_chosen_entry_is_cleared_once_a_day_across_a_restart_and_never_leaves_the_list() {
    let world = World::new("daily");
    let space = world.service();
    assert_eq!(space.set_auto("npm", true), Choice::Saved);
    assert!(space.auto_next().await);
    let row = npm_row(&space);
    assert_eq!((&row["bytes"], &row["auto"], &row["shownOnly"]), (&json!(0), &json!(true), &Value::Null));
    assert_eq!((&row["lastClear"]["result"], &row["lastClear"]["freedBytes"], &row["lastClear"]["by"]), (&json!("cleared"), &json!(5000), &json!("auto")));
    let command = world.commands.lock().unwrap()[0].clone();
    assert!(command.contains(&format!("--cache={}", world.root.join("npm").display())), "{command:?}");
    assert!(!world.service().auto_next().await);
    // Nothing left to clear: it says so, and stays.
    let line = clear_and_wait(&space, "npm").await;
    assert_eq!((&line["result"], &line["freedBytes"]), (&json!("not-here"), &json!(0)));
    world.now.fetch_add(DAY, Ordering::SeqCst);
    let restarted = world.service();
    assert!(restarted.auto_next().await);
    assert_eq!(restarted.set_auto("npm", false), Choice::Saved);
    world.now.fetch_add(DAY, Ordering::SeqCst);
    assert!(!restarted.auto_next().await);
    assert_eq!(npm_row(&restarted)["auto"], false);
}

#[tokio::test]
async fn what_does_not_come_back_or_is_only_shown_cannot_be_cleared_nor_turned_on() {
    let world = World::new("shown");
    let keeps = SpaceEntry { id: "keeps", regenerates: false, ..World::entry("npm") };
    // A project where the pip cache should be: not recognized.
    let entries = vec![keeps, World::entry("npx"), World::entry("npm")];
    make(&world.root, "npm/_cacache/notes");
    let space = world.service_in("data", entries);
    space.measure_all().await;
    assert_eq!(npm_row(&space)["shownOnly"], "not-recognized");
    assert_eq!(npm_row(&space)["command"], Value::Null);
    for id in ["keeps", "npx", "npm"] {
        assert_eq!(space.clear_now(id), Choice::ShownOnly, "{id}");
        assert_eq!(space.set_auto(id, true), Choice::ShownOnly, "{id}");
    }
    assert_eq!(space.clear_now("nope"), Choice::Unknown);
    assert_eq!(world.ran(), 0);
}

#[tokio::test]
async fn in_use_or_in_doubt_it_stays() {
    let held = |dir: &Path| MachineUse { held_paths: vec![dir.join("npm/_cacache/x").display().to_string()], ..idle() };
    let running = |command: &str| MachineUse { commands: vec![RunningCommand { command: command.into(), lately: false }], ..idle() };
    let world = World::new("busy");
    let readings = [(Some(held(&world.root)), "in-use"), (Some(running("npm install")), "in-use"), (None, "use-unknown")];
    for (reading, result) in readings {
        *world.machine.lock().unwrap() = reading;
        let line = clear_and_wait(&world.service(), "npm").await;
        assert_eq!((&line["result"], &line["freedBytes"]), (&json!(result), &json!(0)));
    }
    *world.machine.lock().unwrap() = Some(idle());
    // A tool that does not answer, and an entry with no rule on its tool.
    *world.npm.lock().unwrap() = (ToolOutcome::Failed, world.root.join("npm"));
    assert_eq!(clear_and_wait(&world.service(), "npm").await["result"], "tool-silent");
    *world.npm.lock().unwrap() = (ToolOutcome::Ok, world.root.join("npm"));
    let new_tool = SpaceEntry { id: "new-tool", ..World::entry("npm") };
    assert_eq!(clear_and_wait(&world.service_in("data", vec![new_tool]), "new-tool").await["result"], "in-use");
    assert_eq!(world.ran(), 0);
}

#[tokio::test]
async fn an_entry_left_in_use_is_asked_again_an_hour_later() {
    let world = World::new("retry");
    let space = world.service();
    space.set_auto("npm", true);
    *world.machine.lock().unwrap() = None;
    assert!(space.auto_next().await);
    *world.machine.lock().unwrap() = Some(idle());
    assert!(!space.auto_next().await);
    world.now.fetch_add(HOUR, Ordering::SeqCst);
    assert!(space.auto_next().await);
    assert_eq!(space.state()["log"][0]["result"], "cleared");
}

#[tokio::test]
async fn an_unreadable_choice_means_nothing_is_on_and_a_full_disk_still_clears() {
    let world = World::new("saved");
    make(&world.root, "data");
    for written in ["{ half", r#"{"auto":"npm"}"#, r#"{"auto":[1,null]}"#, "null"] {
        std::fs::write(world.root.join("data/disk-space.json"), written).unwrap();
        let space = world.service();
        assert_eq!(npm_row(&space)["auto"], false, "{written}");
        assert!(!space.auto_next().await);
    }
    std::fs::write(world.root.join("full"), "").unwrap();
    let space = world.service_in("full/data", vec![World::entry("npm")]);
    assert_eq!(space.set_auto("npm", true), Choice::NotSaved);
    assert_eq!(npm_row(&space)["auto"], false);
    let line = clear_and_wait(&space, "npm").await;
    assert_eq!((&line["result"], &line["freedBytes"]), (&json!("cleared"), &json!(5000)));
}

#[tokio::test]
async fn a_failed_command_and_an_unread_size_are_written_as_such() {
    let world = World::new("lines");
    *world.clean.lock().unwrap() = ToolOutcome::Failed;
    let line = clear_and_wait(&world.service(), "npm").await;
    assert_eq!((&line["result"], &line["freedBytes"]), (&json!("command-failed"), &json!(0)));
    *world.clean.lock().unwrap() = ToolOutcome::Ok;
    *world.size.lock().unwrap() = None;
    assert_eq!(clear_and_wait(&world.service_in("other", vec![World::entry("npm")]), "npm").await["result"], "cleared");
}

#[tokio::test]
async fn busy_readings_go_oldest_first_never_overlap_and_a_size_not_read_is_retried_sooner() {
    let world = World::new("readings");
    let entries = vec![World::entry("npm"), World::entry("npx"), World::entry("pnpm")];
    make(&world.root, "npm/_npx");
    let space = world.service_in("data", entries.clone());
    *world.size.lock().unwrap() = None;
    space.measure_next().await;
    assert_eq!(npm_row(&space)["bytes"], Value::Null);
    *world.size.lock().unwrap() = Some(100);
    tokio::join!(space.measure_all(), space.measure_all());
    assert_eq!(world.sized.load(Ordering::SeqCst), 3);
    // A tool that is not installed leaves the list.
    let ids: Vec<Value> = space.state()["entries"].as_array().unwrap().iter().map(|e| e["id"].clone()).collect();
    assert_eq!(ids, [json!("npm"), json!("npx")]);
    *world.size.lock().unwrap() = None;
    space.measure_all().await;
    let sized = world.sized.load(Ordering::SeqCst);
    world.now.fetch_add(HOUR - 1, Ordering::SeqCst);
    space.measure_next().await;
    assert_eq!(world.sized.load(Ordering::SeqCst), sized);
    world.now.fetch_add(1, Ordering::SeqCst);
    space.measure_next().await;
    assert_eq!(world.sized.load(Ordering::SeqCst), sized + 1);
}

#[test]
fn only_a_folder_that_is_that_cache_alone_can_be_cleared() {
    let root = temp("rule");
    make(&root, "disk/_cacache/index-v5/ab");
    symlink(root.join("disk"), root.join("link")).unwrap();
    let target = clear_target(&root.join("link"), ClearRule::Npm).unwrap();
    assert_eq!(target.dir, root.join("disk/_cacache"));
    assert!(target.argv.contains(&format!("--cache={}", root.join("disk").display())));
    make(&root, "go/ab");
    let go = clear_target(&root.join("go"), ClearRule::GoBuild).unwrap();
    assert!(go.env.contains(&("GOCACHE".into(), root.join("go").display().to_string())));
    make(&root, "pip/selfcheck");
    assert!(clear_target(&root.join("pip"), ClearRule::Pip).is_some());
    for (n, names) in [&["src", "package.json", ".git"][..], &["http-v2", "notes"], &["wheels/ours-1.0.whl"], &["selfcheck.json"]].iter().enumerate() {
        for name in *names {
            make(&root, &format!("p{n}/{name}"));
        }
        assert!(clear_target(&root.join(format!("p{n}")), ClearRule::Pip).is_none(), "{names:?}");
    }
    // A link inside, a cache that is itself a link, a folder that is not there.
    make(&root, "far");
    make(&root, "l");
    make(&root, "n");
    symlink(root.join("far"), root.join("l/http-v2")).unwrap();
    symlink(root.join("far"), root.join("n/_cacache")).unwrap();
    assert!(clear_target(&root.join("l"), ClearRule::Pip).is_none());
    assert!(clear_target(&root.join("n"), ClearRule::Npm).is_none());
    assert!(clear_target(&root.join("nowhere"), ClearRule::Pip).is_none());
    // Others may write: shared with programs that cannot be read.
    let shared = make(&root, "s/http-v2");
    assert!(clear_target(&root.join("s"), ClearRule::Pip).is_some());
    std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o777)).unwrap();
    assert!(clear_target(&root.join("s"), ClearRule::Pip).is_none());
}

#[test]
fn who_is_using_what() {
    let held = |path: &str| MachineUse { held_paths: vec![path.into()], ..idle() };
    assert!(!is_held("/a/cache", &held("/a/cache-old/x")));
    assert!(is_held("/a/cache", &held("/a/cache/x")));
    let running = |command: &str, lately| MachineUse { commands: vec![RunningCommand { command: command.into(), lately }], ..idle() };
    for (id, command, busy) in [
        ("npm", "npm ci --no-audit", true),
        ("npm", "node /x/lib/npm-cli.js install", true),
        ("npm", "npm audit fix", true),
        ("npm", "npm exec vite --port 5317", false),
        ("npm", "npm run dev", false),
        ("npm", "claude --print run npm install when done with it", false),
        ("pip", "/usr/bin/python3 -I -m pip wheel x", true),
        ("pip", "python3 server.py", false),
        ("go-build", "go build ./...", true),
        ("go-build", "go run .", false),
    ] {
        assert_eq!(is_tool_busy(id, &running(command, false)), busy, "{command}");
    }
    assert!(is_tool_busy("npm", &running("npm exec vite", true)));
    assert!(is_tool_busy("uv", &idle()));
}

/// A runner that answers `ps` and `lsof` with canned text.
struct Canned {
    ps: Vec<&'static str>,
    lsof: Option<(String, i32)>,
    asked: AtomicUsize,
}

impl Runner for Canned {
    async fn run(&self, argv: Vec<String>, _: SpawnOptions) -> BoundedResult {
        if argv[0].ends_with("lsof") {
            return match &self.lsof {
                Some((stdout, code)) => BoundedResult { stdout: stdout.clone(), exit_code: Some(*code), ..Default::default() },
                None => BoundedResult { timed_out: true, ..Default::default() },
            };
        }
        let n = self.asked.fetch_add(1, Ordering::SeqCst).min(self.ps.len() - 1);
        BoundedResult { stdout: self.ps[n].into(), exit_code: Some(0), ..Default::default() }
    }
}

#[tokio::test]
async fn a_list_cut_short_or_missing_one_of_ours_is_no_reading() {
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    let row: &'static str = Box::leak(format!("  1 {uid} S    01:02 /bin/a b\n    2 {uid} Z 00:01 gone\n").into_boxed_str());
    let read = |lsof: Option<(&str, i32)>| {
        let canned = Canned { ps: vec![row], lsof: lsof.map(|(t, c)| (t.to_string(), c)), asked: AtomicUsize::new(0) };
        async move { read_machine_use(&canned).await }
    };
    let whole = read(Some(("p1\nn/x\\xc3\\xa8\n", 0))).await.unwrap();
    assert_eq!(whole.held_paths, ["/xè"]);
    assert_eq!(whole.commands[0], RunningCommand { command: "/bin/a b".into(), lately: true });
    for lsof in [None, Some(("p1\nn/x\n", 1)), Some(("p1\nn/hal", 0)), Some(("p7\nn/x\n", 0))] {
        assert!(read(lsof).await.is_none(), "{lsof:?}");
    }
}

#[tokio::test]
async fn the_real_reading_of_this_machine_sees_a_held_file() {
    let root = temp("real");
    let path = root.join("held");
    std::fs::write(&path, "x").unwrap();
    let runner = topics_server_fleet::wiring::Processes;
    let tools = SystemTools { runner: topics_server_fleet::wiring::Processes, home: root.clone() };
    assert_eq!(tools.run(&["no-such-tool-here"], RunOptions::default()).await.outcome, ToolOutcome::Missing);
    assert_eq!(tools.run(&["false"], RunOptions::default()).await.outcome, ToolOutcome::Failed);
    if tools.run(&["lsof", "-v"], RunOptions::default()).await.outcome == ToolOutcome::Missing {
        // Without lsof nothing can be said, so nothing is cleared.
        assert!(read_machine_use(&runner).await.is_none());
        return;
    }
    let mut child = std::process::Command::new("tail").arg("-f").arg(&path).stdout(std::process::Stdio::null()).spawn().unwrap();
    let mut seen = false;
    for _ in 0..20 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        seen = read_machine_use(&runner).await.is_some_and(|m| is_held(&root.display().to_string(), &m));
        if seen {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    assert!(seen);
}

#[test]
fn an_entry_without_a_command_says_why_and_the_home_is_never_a_cache() {
    for entry in SPACE_ENTRIES {
        assert_eq!(entry.command.is_none(), entry.shown_only.is_some(), "{}", entry.id);
        assert!(entry.regenerates || entry.command.is_none(), "{}", entry.id);
    }
    let root = temp("home");
    let home = root.join("home");
    for path in [&home, &root, Path::new("/"), Path::new("relative")] {
        assert!(usable_cache_dir(&path.display().to_string(), &home).is_none(), "{path:?}");
    }
}

/// The folders Bun reads from variables because the tool is not asked.
#[tokio::test]
async fn caches_found_without_their_tool_follow_the_variables() {
    let w = World::new("variables");
    for dir in ["bc", "bi/install/cache", "xdg/.bun/install/cache", "ch/registry", "home"] {
        make(&w.root, dir);
    }
    let found = |id: &'static str, name: &'static str, dir: &str| {
        let env = [(name.to_string(), w.root.join(dir).to_string_lossy().into_owned())].into();
        let places = Places { home: w.root.join("home"), media_dir: w.root.join("media"), env, rust: None };
        let w = w.clone();
        async move {
            match topics_server_fleet::nodes::disk_entries::locate(&World::entry(id), &places, &w, &[]).await {
                Located::Found { paths, .. } => paths,
                _ => Vec::new(),
            }
        }
    };
    let there = |dir: &str| vec![std::fs::canonicalize(w.root.join(dir)).unwrap()];
    assert_eq!(found("bun", "BUN_INSTALL_CACHE_DIR", "bc").await, there("bc"));
    assert_eq!(found("bun", "BUN_INSTALL", "bi").await, there("bi/install/cache"));
    assert_eq!(found("bun", "XDG_CACHE_HOME", "xdg").await, there("xdg/.bun/install/cache"));
    assert_eq!(found("cargo", "CARGO_HOME", "ch").await, there("ch/registry"));
}
