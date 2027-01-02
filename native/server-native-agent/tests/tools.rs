//! What the parity test cannot see: the unwired defaults, the parts that talk to
//! other ports, and the death of a command's tree when its caller goes away.

#[path = "support/process_tree.rs"]
mod process_tree;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use topics_server_native_agent::api::{AbortSignal, ToolContext, ToolResult};
use topics_server_native_agent::ports::{CommandRegistry, HeavyLease, HeavySlots, NativeCommand};
use topics_server_native_agent::image_views;
use topics_server_native_agent::tools::{deps, execute_tool, execute_tool_with, glob_files, ToolDeps};
use topics_server_shared::server::freeze_cause::FreezeCause;

struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("topics-tools-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("ws")).unwrap();
        Scratch(dir)
    }

    fn ws(&self) -> PathBuf {
        self.0.join("ws")
    }

    fn ctx(&self) -> ToolContext {
        ToolContext { workspace: self.ws().to_string_lossy().into_owned(), ..ToolContext::default() }
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A guard that lets commands through and declares no extra root.
struct Open;

impl deps::Guards for Open {
    fn guarded_command(&self, command: &str, _: &Path) -> Option<String> {
        Some(command.into())
    }
    fn resolve_search_root(&self, _: &Path, root: &Path) -> deps::SearchRoot {
        deps::SearchRoot::Ok { root: root.into(), home: String::new() }
    }
    fn write_roots(&self, _: &Path) -> Option<Vec<String>> {
        Some(Vec::new())
    }
}

fn open() -> ToolDeps {
    ToolDeps { guards: Arc::new(Open), processes: Arc::new(process_tree::KillDescendants), ..ToolDeps::default() }
}

fn input(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap()
}

async fn run(deps: &ToolDeps, name: &str, args: Value, ctx: &ToolContext) -> ToolResult {
    execute_tool_with(deps, name, &input(args), ctx).await
}

#[tokio::test]
async fn unwired_nothing_runs_and_nothing_is_written_outside() {
    let s = Scratch::new("closed");
    let ctx = s.ctx();
    let outside = s.0.join("outside.txt");
    for (name, args) in [
        ("bash", json!({"command": format!("touch '{}'", outside.display())})),
        ("write_file", json!({"path": outside, "content": "x"})),
        ("edit_file", json!({"path": outside, "old": "a", "new": "b"})),
        ("grep", json!({"pattern": "x"})),
        ("glob", json!({"pattern": "*"})),
    ] {
        // The process-wide wiring is the closed one too.
        let got = execute_tool(name, &input(args), &ctx).await;
        assert_eq!(got.is_error, Some(true), "{name}: {}", got.content);
    }
    assert!(!outside.exists());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&s.0, s.ws().join("up")).unwrap();
        let got = run(&ToolDeps::default(), "write_file", json!({"path": "up/outside.txt", "content": "x"}), &ctx).await;
        assert_eq!(got.content, "percorso fuori dalla workspace: up/outside.txt");
        assert!(!outside.exists());
    }
    let inside = run(&ToolDeps::default(), "write_file", json!({"path": "in.txt", "content": "x"}), &ctx).await;
    assert_eq!(inside.content, "creato in.txt (1 byte)");
    let again = run(&ToolDeps::default(), "write_file", json!({"path": "in.txt", "content": "y"}), &ctx).await;
    assert_eq!(again.content, "scritto in.txt (1 byte)");
}

#[tokio::test]
async fn dropping_the_call_kills_the_whole_tree() {
    let s = Scratch::new("drop");
    let ctx = s.ctx();
    let command = "(sleep 1; echo late > late) & echo > started; sleep 30";
    let deps = open();
    let args = json!({ "command": command });
    let call = run(&deps, "bash", args, &ctx);
    assert!(tokio::time::timeout(Duration::from_millis(500), call).await.is_err());
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(s.ws().join("started").exists());
    assert!(!s.ws().join("late").exists(), "a child outlived the dropped call");
}

#[tokio::test]
async fn an_abort_kills_a_child_that_left_the_group() {
    let s = Scratch::new("setsid");
    let mut ctx = s.ctx();
    let signal = AbortSignal::default();
    ctx.signal = Some(signal.clone());
    let later = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        signal.abort(None);
    });
    let got = run(&open(), "bash", json!({"command": "setsid sh -c 'sleep 2; echo late > late' & sleep 30"}), &ctx).await;
    later.await.unwrap();
    assert!(got.content.contains("turno è stato annullato"), "{}", got.content);
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert!(!s.ws().join("late").exists());
}

type Held = Arc<Mutex<Vec<NativeCommand>>>;

struct Registry(Held, Arc<Mutex<u32>>);

impl CommandRegistry for Registry {
    fn register(&self, command: NativeCommand) -> Box<dyn FnOnce() + Send> {
        self.0.lock().unwrap().push(command);
        let forgotten = self.1.clone();
        Box::new(move || *forgotten.lock().unwrap() += 1)
    }
}

struct Lease(Arc<Mutex<Vec<&'static str>>>);

impl HeavyLease for Lease {}

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.lock().unwrap().push("released");
    }
}

struct Line(Arc<Mutex<Vec<&'static str>>>);

#[async_trait]
impl HeavySlots for Line {
    async fn acquire(&self, _: &str, _: Option<AbortSignal>) -> Option<Box<dyn HeavyLease>> {
        self.0.lock().unwrap().push("acquired");
        Some(Box::new(Lease(self.0.clone())))
    }
}

/// A brake that is not about swap says its own cause.
#[tokio::test]
async fn each_brake_says_its_own_cause() {
    for (cause, said) in [
        (FreezeCause::Cpu, "[fermo 2 s: Topics lo ha congelato perche' i suoi lavori usavano troppo processore, poi e' ripreso]"),
        (FreezeCause::Heat, "[fermo 2 s: Topics lo ha congelato perche' il computer era troppo carico, poi e' ripreso]"),
    ] {
        let s = Scratch::new("freeze-cause");
        let mut ctx = s.ctx();
        ctx.session_key = Some("topic:t".into());
        let held: Held = Arc::default();
        let deps = ToolDeps { commands: Arc::new(Registry(held.clone(), Arc::default())), ..open() };
        let freezer = tokio::spawn(async move {
            while held.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            (held.lock().unwrap()[0].on_freeze)();
            (held.lock().unwrap()[0].on_thaw)(2000, cause);
        });
        let got = run(&deps, "bash", json!({"command": "sleep 1"}), &ctx).await;
        freezer.await.unwrap();
        assert!(got.content.contains(said) && !got.content.contains("swap"), "{}", got.content);
    }
}

#[tokio::test]
async fn a_freeze_pauses_the_deadline_and_the_thaw_says_so() {
    let s = Scratch::new("freeze");
    let mut ctx = s.ctx();
    ctx.session_key = Some("topic:t".into());
    let held: Held = Arc::default();
    let forgotten = Arc::new(Mutex::new(0));
    let line = Arc::new(Mutex::new(Vec::new()));
    let deps = ToolDeps { commands: Arc::new(Registry(held.clone(), forgotten.clone())), heavy: Arc::new(Line(line.clone())), ..open() };
    let freezer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        (held.lock().unwrap()[0].on_freeze)();
        tokio::time::sleep(Duration::from_millis(2000)).await;
        (held.lock().unwrap()[0].on_thaw)(2000, FreezeCause::Swap);
    });
    // 3 s of deadline, 3.5 s of command: it survives only because 2 of them were frozen.
    // The room left is for a shell that takes a second to start, as on Windows.
    let got = run(&deps, "bash", json!({"command": "sleep 3.5; echo done", "timeout": 3000}), &ctx).await;
    freezer.await.unwrap();
    assert!(got.content.contains("done") && got.content.contains("[fermo 2 s: Topics lo ha congelato con il Mac in swap,"), "{}", got.content);
    assert_eq!(got.is_error, None);
    assert_eq!(*forgotten.lock().unwrap(), 1);
    assert_eq!(*line.lock().unwrap(), ["acquired", "released"]);
}

#[test]
fn a_cancelled_walk_says_so() {
    let s = Scratch::new("walk");
    std::fs::write(s.ws().join("a"), "").unwrap();
    let signal = AbortSignal::default();
    signal.abort(None);
    let options = glob_files::GlobOptions { signal: Some(signal), ..Default::default() };
    assert_eq!(glob_files::glob_files(&Open, &s.ws(), "*", &options), Err("search cancelled".into()));
}

/// What `bash` hands to the registry: `(pid, keep)` of each process left running.
#[cfg(unix)]
struct Left(Arc<Mutex<Vec<(u32, bool)>>>);

#[cfg(unix)]
impl CommandRegistry for Left {
    fn register(&self, _: NativeCommand) -> Box<dyn FnOnce() + Send> {
        Box::new(|| {})
    }
    fn record_processes(&self, _: &str, list: &[topics_server_native_agent::chat_procs::ChatProcess]) {
        self.0.lock().unwrap().extend(list.iter().map(|p| (p.pid, p.keep)));
    }
}

/// A registry that knows what a chat builds with.
#[cfg(unix)]
struct Builds;

#[cfg(unix)]
impl CommandRegistry for Builds {
    fn register(&self, _: NativeCommand) -> Box<dyn FnOnce() + Send> {
        Box::new(|| {})
    }
    fn build_env(&self, session: &str) -> Vec<(String, String)> {
        vec![("CARGO_TARGET_DIR".into(), format!("/shared/{session}"))]
    }
}

/// @covers WORKTREE-STD-04
#[cfg(unix)]
#[tokio::test]
async fn bash_builds_in_the_cargo_folder_of_its_chat() {
    let s = Scratch::new("builds");
    let mut ctx = s.ctx();
    ctx.session_key = Some("app".into());
    let deps = ToolDeps { commands: Arc::new(Builds), ..open() };
    let got = run(&deps, "bash", json!({"command": "echo \"$CARGO_TARGET_DIR\""}), &ctx).await;
    assert_eq!(got.content.trim(), "/shared/app");
}

/// Where the system hides a program's environment (macOS), only the command's
/// process group says it is the chat's. `env -i` shows the same blindness here.
#[cfg(unix)]
#[tokio::test]
async fn a_program_whose_environment_shows_nothing_is_still_recorded() {
    let s = Scratch::new("left");
    let mut ctx = s.ctx();
    ctx.session_key = Some("topic:left".into());
    let left: Arc<Mutex<Vec<(u32, bool)>>> = Arc::default();
    let deps = ToolDeps { commands: Arc::new(Left(left.clone())), ..open() };
    for (prefix, keep) in [("", false), ("TOPICS_KEEP=1; ", true)] {
        let command = format!("{prefix}nohup env -i /bin/sleep 300 >/dev/null 2>&1 & echo $!");
        let got = run(&deps, "bash", json!({"command": command}), &ctx).await;
        let pid: u32 = got.content.trim().parse().unwrap();
        let listed = left.lock().unwrap().clone();
        let _ = std::process::Command::new("/bin/kill").args(["-9", &pid.to_string()]).status();
        assert!(listed.contains(&(pid, keep)), "{pid} {keep} {listed:?}");
    }
}

#[tokio::test]
async fn an_image_read_counts_the_looks_and_the_ninth_is_refused() {
    let dir = Scratch::new("image-views");
    // A PNG signature and an IHDR of 3x4: the header is all the reader looks at.
    let mut png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
    png.extend_from_slice(&[0, 0, 0, 3, 0, 0, 0, 4, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
    std::fs::write(dir.ws().join("a.png"), &png).unwrap();
    let id = image_views::content_id(&png);

    let at = |views: usize| ToolContext { image_views: Some(Arc::new(move |_: &str| views)), ..dir.ctx() };
    let first = run(&open(), "read_file", json!({"path":"a.png"}), &at(0)).await;
    assert_eq!(first.content, format!("a.png (3x4, image attached)\n{}", image_views::view_note(&id, 0)));
    assert!(first.images.is_some());

    let ninth = run(&open(), "read_file", json!({"path":"a.png"}), &at(image_views::MAX_IMAGE_VIEWS)).await;
    assert_eq!(ninth.content, image_views::refusal("a.png"));
    assert_eq!(ninth.is_error, Some(true));
    assert!(ninth.images.is_none());
}
