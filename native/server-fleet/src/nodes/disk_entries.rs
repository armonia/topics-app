//! The registry of what takes disk space (`lib/disk-space-entries.ts`). A tool
//! cache is located by asking the tool: a tool that is not installed has no
//! entry, one that does not answer is asked again later. What may be cleared,
//! and how, is [`crate::nodes::disk_target`]; every other entry is only shown,
//! with the reason.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::api::processes::SpawnOptions;
use crate::nodes::disk_rust::{build_folders, empty_package, rust_target, RustPlaces};
use crate::nodes::disk_target::{clear_target, ClearRule, ClearTarget, NPM_KEEP_LOGS};
use crate::ports::nodes::Runner;

/// Clearing hundreds of thousands of files on a busy disk takes minutes.
pub const CLEAR_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// `Missing`: not installed. `Failed`: installed, with no good answer in time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Ok,
    Missing,
    Failed,
}

pub struct ToolAnswer {
    pub outcome: Outcome,
    pub stdout: String,
}

#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    pub timeout: Option<Duration>,
    pub env: Vec<(String, String)>,
    pub low_priority: bool,
}

pub trait RunTool: Send + Sync {
    fn run(&self, argv: &[&str], options: RunOptions) -> impl Future<Output = ToolAnswer> + Send;
}

/// The real tools, through the bounded spawn of the processes area.
pub struct SystemTools<R> {
    pub runner: R,
    pub home: PathBuf,
}

/// `Bun.which`: the file the name starts, on `PATH`.
fn which(name: &str, path: &str) -> Option<PathBuf> {
    let endings: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ""] } else { &[""] };
    std::env::split_paths(path).flat_map(|dir| endings.iter().map(move |e| dir.join(format!("{name}{e}")))).find(|file| runnable(file))
}

#[cfg(unix)]
fn runnable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn runnable(file: &Path) -> bool {
    file.is_file()
}

impl<R: Runner> RunTool for SystemTools<R> {
    async fn run(&self, argv: &[&str], options: RunOptions) -> ToolAnswer {
        let answer = |outcome| ToolAnswer { outcome, stdout: String::new() };
        let Some((name, rest)) = argv.split_first() else { return answer(Outcome::Missing) };
        let Some(binary) = which(name, &std::env::var("PATH").unwrap_or_default()) else { return answer(Outcome::Missing) };
        let mut env: HashMap<String, String> = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        // A corepack shim must answer from what is installed.
        env.insert("COREPACK_ENABLE_NETWORK".into(), "0".into());
        env.extend(options.env);
        let mut command: Vec<String> = Vec::new();
        if options.low_priority && !cfg!(windows) {
            command.extend(["nice", "-n", "19"].map(String::from));
        }
        command.push(binary.to_string_lossy().into_owned());
        command.extend(rest.iter().map(|a| a.to_string()));
        // A question about the machine must not pick up a project's configuration.
        let spawn = SpawnOptions { cwd: Some(self.home.clone()), env: Some(env), timeout: options.timeout.unwrap_or(Duration::from_secs(20)), ..Default::default() };
        let result = self.runner.run(command, spawn).await;
        let ok = !result.spawn_failed && !result.timed_out && result.exit_code == Some(0);
        ToolAnswer { outcome: if ok { Outcome::Ok } else { Outcome::Failed }, stdout: crate::nodes::jsval::trim(&result.stdout).to_string() }
    }
}

/// `path.resolve` on an absolute path: `.` and `..` removed, no link followed.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn folded(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

/// The folder to measure, resolved: `du` on a link would weigh the link. `None`
/// when it does not exist, or when it is or contains the home folder.
pub fn usable_cache_dir(path: &str, home: &Path) -> Option<PathBuf> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let dir = std::fs::canonicalize(path).ok()?;
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| normalize(home));
    if folded(&home).starts_with(folded(&dir)) {
        return None;
    }
    std::fs::metadata(&dir).ok().filter(|m| m.is_dir()).map(|_| dir)
}

/// Where an entry is now. `Absent`: the tool is not installed. `Empty`: it is,
/// and has no cache, as right after a clearing. `Silent`: it is, and did not
/// say. `Found` with no path: there is a folder, and it is not one to measure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Located {
    Absent,
    Empty,
    Silent,
    /// `targets`: only the folders that pass the rule now. `refused` counts those found and not
    /// recognized, when an entry has several; `why` says why an entry is only shown.
    Found { paths: Vec<PathBuf>, targets: Vec<ClearTarget>, refused: Option<usize>, why: Option<&'static str> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locate {
    /// The folder the tool prints, cleared by the rule when it passes it.
    AskToClear(&'static [&'static str], ClearRule),
    /// The last line the tool prints, plus a subfolder; only shown.
    Ask(&'static [&'static str], Option<&'static str>),
    Bun,
    Cargo,
    Deno,
    Playwright,
    Attachments,
    TopicsTemp,
    RustBuilds,
}

#[derive(Debug, Clone, Copy)]
pub struct SpaceEntry {
    pub id: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub effect: &'static str,
    pub regenerates: bool,
    /// The tool's documented command; `None` when the entry is only shown.
    pub command: Option<&'static [&'static str]>,
    pub shown_only: Option<&'static str>,
    pub managed_by: Option<&'static str>,
    /// Hours without use before it may go, until a person says otherwise: an entry whose use can leave no sign.
    pub quiet_hours: Option<u32>,
    /// What the check cannot see, for the client to word next to the switch.
    pub limit: Option<&'static str>,
    pub locate: Locate,
}

const fn cache(id: &'static str, label: &'static str, effect: &'static str, command: &'static [&'static str], locate: Locate) -> SpaceEntry {
    SpaceEntry { id, label, kind: "tool-cache", effect, regenerates: true, command: Some(command), shown_only: None, managed_by: None, quiet_hours: None, limit: None, locate }
}

const fn shown(id: &'static str, label: &'static str, regenerates: bool, why: &'static str, locate: Locate) -> SpaceEntry {
    SpaceEntry { id, label, kind: "tool-cache", effect: "redownload", regenerates, command: None, shown_only: Some(why), managed_by: None, quiet_hours: None, limit: None, locate }
}

pub const RUST_QUIET_HOURS: u32 = 6;

const NPM_CACHE: &[&str] = &["npm", "config", "get", "cache", NPM_KEEP_LOGS];

pub const SPACE_ENTRIES: &[SpaceEntry] = &[
    cache("npm", "npm", "redownload", &["npm", "cache", "clean", "--force"], Locate::AskToClear(NPM_CACHE, ClearRule::Npm)),
    cache("pip", "pip", "redownload", &["pip3", "cache", "purge"], Locate::AskToClear(&["pip3", "cache", "dir"], ClearRule::Pip)),
    cache("go-build", "Go", "rebuild", &["go", "clean", "-cache"], Locate::AskToClear(&["go", "env", "GOCACHE"], ClearRule::GoBuild)),
    // A day of builds can leave tens of GB, and a wrong guess costs a slower build: hours, not days.
    SpaceEntry { quiet_hours: Some(RUST_QUIET_HOURS), limit: Some("brief-reads"), ..cache("rust-builds", "Rust", "rebuild", &["cargo", "clean", "--profile", "dev"], Locate::RustBuilds) },
    // A program started with npx runs from here, and may rename its process.
    shown("npx", "npx", true, "programs-run-from-here", Locate::Ask(NPM_CACHE, Some("_npx"))),
    // With no `node_modules`, `bun file.ts` runs its packages from here.
    shown("bun", "bun", true, "programs-run-from-here", Locate::Bun),
    // `uvx` programs and linked `.venv` run from here.
    shown("uv", "uv", true, "programs-run-from-here", Locate::Ask(&["uv", "cache", "dir"], None)),
    // `pnpm dlx` programs link into the store.
    shown("pnpm", "pnpm", true, "programs-run-from-here", Locate::Ask(&["pnpm", "store", "path"], None)),
    shown("cargo", "Cargo", true, "tool-cleans-itself", Locate::Cargo),
    shown("homebrew", "Homebrew", true, "command-removes-more", Locate::Ask(&["brew", "--cache"], None)),
    shown("deno", "Deno", false, "command-removes-more", Locate::Deno),
    shown("playwright", "Playwright", false, "needed-at-run-time", Locate::Playwright),
    SpaceEntry { id: "attachments", label: "attachments", kind: "topics", effect: "trash", regenerates: false, command: None, shown_only: Some("own-rule"), managed_by: Some("/api/media-cleanup"), quiet_hours: None, limit: None, locate: Locate::Attachments },
    SpaceEntry { id: "topics-temp", label: "topics-temp", kind: "topics", effect: "none", regenerates: true, command: None, shown_only: Some("own-rule"), managed_by: None, quiet_hours: None, limit: None, locate: Locate::TopicsTemp },
];

/// What locating needs from this machine.
pub struct Places {
    pub home: PathBuf,
    pub media_dir: PathBuf,
    /// The variables as the process sees them.
    pub env: HashMap<String, String>,
    /// `None` leaves the Rust entry with no folder of any project.
    pub rust: Option<RustPlaces>,
}

impl Places {
    fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|v| !v.is_empty())
    }

    /// An entry that is only shown: those of its folders that can be measured, and nothing to clear.
    fn shown(&self, paths: &[PathBuf]) -> Located {
        let there: Vec<PathBuf> = paths.iter().filter_map(|p| usable_cache_dir(&p.to_string_lossy(), &self.home)).collect();
        if !there.is_empty() || paths.iter().any(|p| p.exists()) {
            Located::Found { paths: there, targets: Vec::new(), refused: None, why: None }
        } else {
            Located::Empty
        }
    }
}

/// The path a tool prints on its last line (some print a notice above it).
async fn named(argv: &[&str], tools: &impl RunTool) -> Result<PathBuf, Located> {
    let answer = tools.run(argv, RunOptions::default()).await;
    let path = crate::nodes::jsval::trim(answer.stdout.split('\n').next_back().unwrap_or(""));
    match answer.outcome {
        Outcome::Missing => Err(Located::Absent),
        Outcome::Failed => Err(Located::Silent),
        Outcome::Ok if path.is_empty() => Err(Located::Silent),
        // `GOCACHE=off`: the tool answered, and it has no cache.
        Outcome::Ok if !Path::new(path).is_absolute() => Err(Located::Empty),
        Outcome::Ok => Ok(PathBuf::from(path)),
    }
}

/// For a cache found without asking its tool: with no folder, only the tool
/// says whether it is installed.
async fn of_tool(tool: &str, found: Located, tools: &impl RunTool) -> Located {
    if found == Located::Empty && tools.run(&[tool, "--version"], RunOptions::default()).await.outcome == Outcome::Missing {
        return Located::Absent;
    }
    found
}

/// Asked again every time: `target` is there only while the folder passes the
/// rule. `temp_folders` belongs to the temp rule.
pub async fn locate(entry: &SpaceEntry, places: &Places, tools: &impl RunTool, temp_folders: &[PathBuf]) -> Located {
    let home = &places.home;
    match entry.locate {
        Locate::AskToClear(argv, rule) => match named(argv, tools).await {
            Err(located) => located,
            Ok(path) => match clear_target(&path, rule) {
                Some(target) => Located::Found { paths: vec![target.dir.clone()], targets: vec![target], refused: None, why: None },
                None => places.shown(&[rule.folder().map_or_else(|| path.clone(), |f| path.join(f))]),
            },
        },
        Locate::Ask(argv, part) => match named(argv, tools).await {
            Err(located) => located,
            Ok(path) => places.shown(&[part.map_or_else(|| path.clone(), |p| path.join(p))]),
        },
        // `bun pm cache` refuses outside a project: its variables and default are read.
        Locate::Bun => {
            let path = places.var("BUN_INSTALL_CACHE_DIR").map(PathBuf::from).unwrap_or_else(|| {
                let base = places.var("BUN_INSTALL").map(PathBuf::from);
                base.unwrap_or_else(|| places.var("XDG_CACHE_HOME").map_or_else(|| home.clone(), PathBuf::from).join(".bun")).join("install").join("cache")
            });
            of_tool("bun", places.shown(&[path]), tools).await
        }
        Locate::Cargo => {
            let base = places.var("CARGO_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".cargo"));
            of_tool("cargo", places.shown(&[base.join("registry"), base.join("git")]), tools).await
        }
        Locate::Deno => {
            let answer = tools.run(&["deno", "info", "--json"], RunOptions::default()).await;
            if answer.outcome == Outcome::Missing {
                return Located::Absent;
            }
            match serde_json::from_str::<Value>(&answer.stdout) {
                Ok(info) => places.shown(&[PathBuf::from(info["denoDir"].as_str().unwrap_or(""))]),
                Err(_) => Located::Silent,
            }
        }
        Locate::Playwright => {
            let dir = match places.var("PLAYWRIGHT_BROWSERS_PATH").filter(|c| *c != "0") {
                Some(custom) => PathBuf::from(custom),
                None if cfg!(target_os = "macos") => home.join("Library").join("Caches").join("ms-playwright"),
                None => home.join(".cache").join("ms-playwright"),
            };
            // Projects bring their own Playwright: with no folder and no global command it is not here.
            of_tool("playwright", places.shown(&[dir]), tools).await
        }
        Locate::Attachments => places.shown(std::slice::from_ref(&places.media_dir)),
        Locate::TopicsTemp => places.shown(temp_folders),
        Locate::RustBuilds => rust_folders(places, tools).await,
    }
}

async fn rust_folders(places: &Places, tools: &impl RunTool) -> Located {
    let Some(rust) = places.rust.clone() else { return Located::Empty };
    let cargo_home = places.var("CARGO_HOME").map(PathBuf::from).unwrap_or_else(|| places.home.join(".cargo"));
    let (env, from) = (places.env.clone(), rust.clone());
    // Git and the database are asked off the async threads.
    let built = tokio::task::spawn_blocking(move || {
        let mut found = build_folders(&(from.checkouts)(), &(from.shared)(), &env, &cargo_home);
        found.retain(|dir| dir.join("debug").exists());
        found
    });
    let Ok(built) = built.await else { return Located::Silent };
    let cargo = tools.run(&["cargo", "--version"], RunOptions::default()).await.outcome;
    if built.is_empty() {
        return if cargo == Outcome::Missing { Located::Absent } else { Located::Empty };
    }
    if cargo == Outcome::Failed {
        return Located::Silent;
    }
    let Ok(manifest) = empty_package(&rust.package_dir) else { return Located::Silent };
    let targets: Vec<ClearTarget> = built.iter().filter_map(|dir| rust_target(dir, &manifest)).collect();
    let paths = targets.iter().map(|t| t.dir.clone()).collect();
    if cargo == Outcome::Missing {
        return Located::Found { paths, targets: Vec::new(), refused: None, why: Some("tool-missing") };
    }
    let refused = Some(built.len() - targets.len());
    Located::Found { paths, targets, refused, why: None }
}
