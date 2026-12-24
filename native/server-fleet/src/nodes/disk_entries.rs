//! The registry of what takes disk space and comes back by itself
//! (`lib/disk-space-entries.ts`). A tool cache is located by asking the tool or
//! by its documented variable.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::api::processes::SpawnOptions;
use crate::ports::nodes::Runner;

pub struct ToolAnswer {
    pub ok: bool,
    pub stdout: String,
}

pub trait RunTool: Send + Sync {
    fn run(&self, argv: &[&str]) -> impl Future<Output = ToolAnswer> + Send;
}

/// The real tools, through the bounded spawn of the processes area.
pub struct SystemTools<R> {
    pub runner: R,
    pub home: PathBuf,
}

impl<R: Runner> RunTool for SystemTools<R> {
    async fn run(&self, argv: &[&str]) -> ToolAnswer {
        let mut env: HashMap<String, String> = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        // A corepack shim must answer from what is installed.
        env.insert("COREPACK_ENABLE_NETWORK".into(), "0".into());
        let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let options = SpawnOptions { cwd: Some(self.home.clone()), env: Some(env), timeout: Duration::from_secs(20), ..Default::default() };
        let result = self.runner.run(argv, options).await;
        ToolAnswer {
            ok: !result.spawn_failed && !result.timed_out && result.exit_code == Some(0),
            stdout: crate::nodes::jsval::trim(&result.stdout).to_string(),
        }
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

/// A folder a tool names is believed only when it is an existing directory that
/// neither is nor contains the home folder.
pub fn usable_cache_dir(path: &str, home: &Path) -> Option<PathBuf> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let dir = normalize(path);
    if folded(&normalize(home)).starts_with(folded(&dir)) {
        return None;
    }
    std::fs::metadata(&dir).ok().filter(|m| m.is_dir()).map(|_| dir)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locate {
    /// The last line the tool prints, plus a subfolder.
    Ask(&'static [&'static str], Option<&'static str>),
    Bun,
    Cargo,
    Deno,
    Playwright,
    Attachments,
    TopicsTemp,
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
    pub locate: Locate,
}

const fn cache(id: &'static str, label: &'static str, effect: &'static str, command: &'static [&'static str], locate: Locate) -> SpaceEntry {
    SpaceEntry { id, label, kind: "tool-cache", effect, regenerates: true, command: Some(command), shown_only: None, managed_by: None, locate }
}

const fn shown(id: &'static str, label: &'static str, effect: &'static str, regenerates: bool, why: &'static str, locate: Locate) -> SpaceEntry {
    SpaceEntry { id, label, kind: "tool-cache", effect, regenerates, command: None, shown_only: Some(why), managed_by: None, locate }
}

pub const SPACE_ENTRIES: &[SpaceEntry] = &[
    cache("npm", "npm", "redownload", &["npm", "cache", "clean", "--force"], Locate::Ask(&["npm", "config", "get", "cache"], Some("_cacache"))),
    cache("npx", "npx", "redownload", &["npm", "cache", "npx", "rm"], Locate::Ask(&["npm", "config", "get", "cache"], Some("_npx"))),
    cache("pnpm", "pnpm", "redownload", &["pnpm", "store", "prune"], Locate::Ask(&["pnpm", "store", "path"], None)),
    cache("bun", "bun", "redownload", &["bun", "pm", "cache", "rm"], Locate::Bun),
    cache("uv", "uv", "redownload", &["uv", "cache", "prune"], Locate::Ask(&["uv", "cache", "dir"], None)),
    cache("pip", "pip", "redownload", &["pip3", "cache", "purge"], Locate::Ask(&["pip3", "cache", "dir"], None)),
    cache("go-build", "Go", "rebuild", &["go", "clean", "-cache"], Locate::Ask(&["go", "env", "GOCACHE"], None)),
    shown("cargo", "Cargo", "redownload", true, "tool-cleans-itself", Locate::Cargo),
    shown("homebrew", "Homebrew", "redownload", true, "command-removes-more", Locate::Ask(&["brew", "--cache"], None)),
    shown("deno", "Deno", "redownload", false, "command-removes-more", Locate::Deno),
    shown("playwright", "Playwright", "redownload", false, "needed-at-run-time", Locate::Playwright),
    SpaceEntry { id: "attachments", label: "attachments", kind: "topics", effect: "trash", regenerates: false, command: None, shown_only: Some("own-rule"), managed_by: Some("/api/media-cleanup"), locate: Locate::Attachments },
    SpaceEntry { id: "topics-temp", label: "topics-temp", kind: "topics", effect: "none", regenerates: true, command: None, shown_only: Some("own-rule"), managed_by: None, locate: Locate::TopicsTemp },
];

/// What locating needs from this machine.
pub struct Places {
    pub home: PathBuf,
    pub media_dir: PathBuf,
    /// The variables as the process sees them.
    pub env: HashMap<String, String>,
}

impl Places {
    fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|v| !v.is_empty())
    }

    fn in_home(&self, parts: &[&str]) -> Option<PathBuf> {
        let path = parts.iter().fold(self.home.clone(), |p, part| p.join(part));
        usable_cache_dir(&path.to_string_lossy(), &self.home)
    }
}

/// The folders an entry occupies now. `temp_folders` belongs to the temp rule.
pub async fn locate(entry: &SpaceEntry, places: &Places, tools: &impl RunTool, temp_folders: &[PathBuf]) -> Vec<PathBuf> {
    let home = &places.home;
    let usable = |p: &Path| usable_cache_dir(&p.to_string_lossy(), home);
    match entry.locate {
        Locate::Ask(argv, part) => {
            let answer = tools.run(argv).await;
            // Some tools print a notice above the path.
            let base = if answer.ok { crate::nodes::jsval::trim(answer.stdout.split('\n').next_back().unwrap_or("")) } else { "" };
            if base.is_empty() || !Path::new(base).is_absolute() {
                return Vec::new();
            }
            let path = part.map_or_else(|| PathBuf::from(base), |p| Path::new(base).join(p));
            usable(&path).into_iter().collect()
        }
        // `bun pm cache` refuses outside a project: its variables and default are read.
        Locate::Bun => {
            let path = places.var("BUN_INSTALL_CACHE_DIR").map(PathBuf::from).unwrap_or_else(|| {
                places.var("BUN_INSTALL").map(PathBuf::from).unwrap_or_else(|| home.join(".bun")).join("install").join("cache")
            });
            usable(&path).into_iter().collect()
        }
        Locate::Cargo => {
            let base = places.var("CARGO_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".cargo"));
            ["registry", "git"].iter().filter_map(|name| usable(&base.join(name))).collect()
        }
        Locate::Deno => {
            let out = tools.run(&["deno", "info", "--json"]).await.stdout;
            let info: Value = serde_json::from_str(&out).unwrap_or(Value::Null);
            info["denoDir"].as_str().and_then(|dir| usable_cache_dir(dir, home)).into_iter().collect()
        }
        Locate::Playwright => {
            if let Some(custom) = places.var("PLAYWRIGHT_BROWSERS_PATH").filter(|c| *c != "0") {
                return usable_cache_dir(custom, home).into_iter().collect();
            }
            let found = if cfg!(target_os = "macos") {
                places.in_home(&["Library", "Caches", "ms-playwright"])
            } else {
                places.in_home(&[".cache", "ms-playwright"])
            };
            found.into_iter().collect()
        }
        Locate::Attachments => places.media_dir.exists().then(|| places.media_dir.clone()).into_iter().collect(),
        Locate::TopicsTemp => temp_folders.to_vec(),
    }
}

/// A reason found on this machine that turns a clearable entry into a shown one.
pub fn blocked_here(entry: &SpaceEntry, paths: &[PathBuf]) -> Option<&'static str> {
    // With bun's global virtual store every project links into `<cache>/links`.
    (entry.locate == Locate::Bun && paths.iter().any(|p| p.join("links").exists())).then_some("projects-link-here")
}
