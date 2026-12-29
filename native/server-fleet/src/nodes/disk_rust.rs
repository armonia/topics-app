//! THE BUILD FOLDERS OF RUST (`lib/disk-space-rust.ts`): the `debug` part of
//! every `target` Cargo made for a project Topics knows. Same rule as
//! [`crate::nodes::disk_target`], one folder at a time.
//!
//! What is different here is who may be using it. Cargo locks the folder while
//! it builds, and `cargo clean` does NOT take that lock: run during a build, it
//! breaks it. So the lock is taken here and kept until the command has ended; a
//! build that arrives meanwhile waits, then starts from nothing.
//!
//! `release` is never touched: programs people installed run from there.
//! THE LIMIT: a program that opens a file of `debug`, reads it and closes it
//! leaves no sign. The quiet hours are what covers it, and the entry says so.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use crate::nodes::disk_entries::normalize;
use crate::nodes::disk_target::{only_ours, ClearTarget};

/// Where Rust may have been built for the projects Topics knows.
#[derive(Clone)]
pub struct RustPlaces {
    /// The checkouts of the known projects and of their worktrees.
    pub checkouts: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// The build folders the agents of a project share.
    pub shared: Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>,
    /// Where the empty package Cargo asks for is kept.
    pub package_dir: PathBuf,
}

/// What Cargo writes at the top of `debug`. A built program stands next to its
/// own `.d`; any other name is a person's.
fn cargo_folder(name: &str) -> bool {
    matches!(name, ".fingerprint" | "build" | "deps" | "examples" | "incremental")
}

fn cargo_lock(name: &str) -> bool {
    name.strip_prefix(".cargo-").and_then(|n| n.strip_suffix("lock")).is_some_and(|n| n.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
}

fn stem(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((stem, "d" | "rlib" | "rmeta" | "a" | "so" | "dylib" | "dSYM" | "exe" | "pdb")) => stem,
        _ => name,
    }
}

fn modified_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64)
}

/// The locks of `debug` and the time it was last built.
#[derive(Debug, PartialEq, Eq)]
struct Built {
    locks: Vec<PathBuf>,
    last_built: i64,
}

/// `None` when it is not certain to be Cargo's alone.
fn read_built(debug: &Path) -> Option<Built> {
    let meta = std::fs::symlink_metadata(debug).ok()?;
    if std::fs::canonicalize(debug).ok()? != debug || !only_ours(&meta) {
        return None;
    }
    let tag = std::fs::read(debug.parent()?.join("CACHEDIR.TAG")).ok()?;
    if !String::from_utf8_lossy(&tag).contains("created by cargo") {
        return None;
    }
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(debug).ok()?.collect::<Result<_, _>>().ok()?;
    let names: Vec<(String, std::fs::FileType)> = entries
        .iter()
        .map(|e| Some((e.file_name().into_string().ok()?, e.file_type().ok()?)))
        .collect::<Option<_>>()?;
    let built: HashSet<&str> = names.iter().filter(|(n, kind)| kind.is_file() && n.ends_with(".d")).map(|(n, _)| stem(n)).collect();
    let mut locks = Vec::new();
    let mut last_built = modified_ms(&meta);
    for (name, kind) in &names {
        let path = debug.join(name);
        if cargo_lock(name) && kind.is_file() {
            locks.push(path);
        } else if cargo_folder(name) && kind.is_dir() {
            last_built = last_built.max(modified_ms(&std::fs::symlink_metadata(&path).ok()?));
        } else if !built.contains(stem(name)) {
            // On macOS a program's `.dSYM` is a link into `deps`: the command
            // removes the link, not what it points to.
            return None;
        }
    }
    locks.sort();
    (!locks.is_empty()).then_some(Built { locks, last_built })
}

/// The lock Cargo takes, in hand until dropped. `files` are held by us, not by a
/// user of the folder.
pub struct Hold {
    pub files: Vec<String>,
    _open: Vec<File>,
}

/// Takes the lock Cargo takes, without waiting.
#[cfg(unix)]
fn take(path: &Path) -> Result<File, &'static str> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new().read(true).write(true).custom_flags(libc::O_NOFOLLOW).open(path).map_err(|_| "use-unknown")?;
    // SAFETY: the descriptor belongs to `file`, which is alive for the call.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("in-use");
    }
    Ok(file)
}

#[cfg(not(unix))]
fn take(_: &Path) -> Result<File, &'static str> {
    Err("use-unknown")
}

/// Everything is read again with the lock in hand: what was true when the folder
/// was measured may no longer be. The error is why it is left alone.
pub fn hold(debug: &Path, quiet_ms: i64, now: i64) -> Result<Hold, &'static str> {
    if cfg!(windows) {
        return Err("use-unknown");
    }
    let before = read_built(debug).ok_or("shown-only")?;
    let open = before.locks.iter().map(|path| take(path)).collect::<Result<Vec<_>, _>>()?;
    let held = read_built(debug).filter(|held| held.locks == before.locks).ok_or("in-use")?;
    if now - held.last_built < quiet_ms {
        return Err("used-recently");
    }
    Ok(Hold { files: held.locks.iter().map(|p| p.to_string_lossy().into_owned()).collect(), _open: open })
}

/// `cargo clean` wants a package to speak for: an empty one, so no project's own
/// settings are read.
pub fn empty_package(dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let manifest = dir.join("Cargo.toml");
    std::fs::write(&manifest, "[package]\nname = \"empty\"\nversion = \"0.0.0\"\nedition = \"2021\"\n[lib]\npath = \"lib.rs\"\n[workspace]\n")?;
    std::fs::write(dir.join("lib.rs"), "")?;
    Ok(manifest)
}

/// The `debug` of the build folder at `named`, or `None` when it cannot be shown
/// to be Cargo's.
pub fn rust_target(named: &Path, manifest: &Path) -> Option<ClearTarget> {
    let target = std::fs::canonicalize(named).ok()?;
    let dir = target.join("debug");
    read_built(&dir)?;
    let target = target.to_str()?;
    // The configuration may keep the intermediate files elsewhere, in a folder
    // nobody checked: both are named.
    let build_dir = format!("build.build-dir={}", serde_json::to_string(target).ok()?);
    let argv = ["cargo", "clean", "--offline", "--profile", "dev", "--manifest-path", manifest.to_str()?, "--target-dir", target, "--config", &build_dir];
    Some(ClearTarget { dir, argv: argv.map(String::from).to_vec(), env: Vec::new(), cargo_lock: true })
}

/// `path.resolve(base, dir)`.
fn resolve(base: &Path, dir: &str) -> PathBuf {
    normalize(&base.join(dir))
}

/// `build.target-dir` of one Cargo configuration folder; a relative one starts
/// from the folder that contains `.cargo`.
fn configured_target(cargo_dir: &Path, base: &Path) -> Option<PathBuf> {
    ["config", "config.toml"].into_iter().find_map(|name| {
        // Not there, or not readable: Cargo says so to whoever builds.
        let parsed: toml::Table = std::fs::read_to_string(cargo_dir.join(name)).ok()?.parse().ok()?;
        let dir = parsed.get("build")?.get("target-dir")?.as_str()?;
        (!dir.is_empty()).then(|| resolve(base, dir))
    })
}

/// The folders of a checkout that hold a `Cargo.toml`, from git's own index: the
/// disk is not walked.
async fn crate_folders(root: &Path) -> Vec<PathBuf> {
    let run = tokio::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "-z", "--", ":(glob)**/Cargo.toml"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let mut folders = vec![root.to_path_buf()];
    if let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(10), run).await {
        if output.status.success() {
            let listed = String::from_utf8_lossy(&output.stdout);
            folders.extend(listed.split('\0').filter(|f| !f.is_empty()).filter_map(|f| Some(normalize(&root.join(f)).parent()?.to_path_buf())));
        }
    }
    folders
}

/// Every place Cargo may have put a build folder: beside each `Cargo.toml` of
/// the known checkouts, in the folder the environment or a Cargo configuration
/// names, and in the shared ones Topics gives its agents.
pub async fn build_folders(roots: &[PathBuf], shared: &[PathBuf], cargo_home: &Path, env: &HashMap<String, String>) -> Vec<PathBuf> {
    let mut named: Vec<PathBuf> = shared.to_vec();
    for variable in ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"] {
        if let Some(dir) = env.get(variable).map(PathBuf::from).filter(|dir| dir.is_absolute()) {
            named.push(dir);
        }
    }
    named.extend(configured_target(cargo_home, cargo_home.parent().unwrap_or(cargo_home)));
    let mut seen = HashSet::new();
    for root in roots {
        for crate_dir in crate_folders(root).await {
            named.push(crate_dir.join("target"));
            let mut dir = Some(crate_dir.as_path());
            while let Some(at) = dir.filter(|at| seen.insert(at.to_path_buf())) {
                named.extend(configured_target(&at.join(".cargo"), at));
                dir = at.parent();
            }
        }
    }
    // The ones never built do not resolve.
    let mut once = HashSet::new();
    named.iter().filter_map(|dir| std::fs::canonicalize(dir).ok()).filter(|dir| once.insert(dir.clone())).collect()
}
