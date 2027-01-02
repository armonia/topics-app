//! THE BUILD FOLDERS OF RUST (`lib/disk-space-rust.ts`): the `debug` part of every
//! `target` Cargo made for a project Topics knows.
//!
//! Cargo locks the folder while it builds, and `cargo clean` does NOT take that
//! lock: run during a build, it breaks it. So the lock is taken here and kept
//! until the command has ended. `release` is never touched.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::nodes::disk_target::{only_ours, ClearTarget};

/// What Cargo writes at the top of `debug`.
const CARGO_FOLDERS: [&str; 5] = [".fingerprint", "build", "deps", "examples", "incremental"];

/// Where the folders of the known projects are read from, at every look.
#[derive(Clone)]
pub struct RustPlaces {
    /// The checkouts of the known projects.
    pub checkouts: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    /// The build folders their agents share.
    pub shared: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    /// Where the empty package Cargo asks for is kept.
    pub package_dir: PathBuf,
}

fn is_cargo_lock(name: &str) -> bool {
    name.strip_prefix(".cargo-").and_then(|r| r.strip_suffix("lock")).is_some_and(|mid| mid.bytes().all(|b| b.is_ascii_lowercase() || b == b'-'))
}

/// A built program stands next to its own `.d`; any other name is a person's.
fn stem(name: &str) -> &str {
    ["d", "rlib", "rmeta", "a", "so", "dylib", "dSYM", "exe", "pdb"]
        .iter()
        .find_map(|ext| name.strip_suffix(ext).and_then(|rest| rest.strip_suffix('.')))
        .unwrap_or(name)
}

fn mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as i64)
}

struct Built {
    locks: Vec<PathBuf>,
    last_built: i64,
}

/// The locks of `debug` and the time it was last built; `None` when it is not certain to be Cargo's alone.
fn read_built(debug: &Path) -> Option<Built> {
    let meta = std::fs::symlink_metadata(debug).ok()?;
    if std::fs::canonicalize(debug).ok()? != debug || !only_ours(&meta) {
        return None;
    }
    if !std::fs::read_to_string(debug.parent()?.join("CACHEDIR.TAG")).ok()?.contains("created by cargo") {
        return None;
    }
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(debug).ok()?.collect::<Result<_, _>>().ok()?;
    let named: Vec<(String, std::fs::FileType)> =
        entries.iter().map(|e| Some((e.file_name().to_str()?.to_owned(), e.file_type().ok()?))).collect::<Option<_>>()?;
    let built: HashSet<&str> = named.iter().filter(|(n, k)| k.is_file() && n.ends_with(".d")).map(|(n, _)| stem(n)).collect();
    let (mut locks, mut last_built) = (Vec::new(), mtime_ms(&meta));
    for (name, kind) in &named {
        let path = debug.join(name);
        if is_cargo_lock(name) && kind.is_file() {
            locks.push(path);
        } else if CARGO_FOLDERS.contains(&name.as_str()) && kind.is_dir() {
            last_built = last_built.max(mtime_ms(&std::fs::symlink_metadata(&path).ok()?));
        } else if !built.contains(stem(name)) {
            return None;
        }
    }
    locks.sort();
    (!locks.is_empty()).then_some(Built { locks, last_built })
}

/// The tool's own lock, kept from the last look until the command has ended: it goes with the value.
pub struct Hold {
    pub files: Vec<String>,
    _open: Vec<File>,
}

/// Takes the lock Cargo takes, without waiting.
#[cfg(unix)]
fn lock_now(path: &Path) -> std::io::Result<Option<File>> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new().read(true).write(true).custom_flags(libc::O_NOFOLLOW).open(path)?;
    // SAFETY: the descriptor is open for as long as `file` lives.
    let taken = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0;
    Ok(taken.then_some(file))
}

#[cfg(not(unix))]
fn lock_now(_: &Path) -> std::io::Result<Option<File>> {
    Err(std::io::Error::other("no lock on this system"))
}

/// Everything is read again with the lock in hand: what was true when the folder was
/// measured may no longer be. `Err` is why the folder is left alone.
pub fn hold(debug: &Path, quiet_ms: i64, now_ms: i64) -> Result<Hold, &'static str> {
    if !cfg!(unix) {
        return Err("use-unknown");
    }
    let before = read_built(debug).ok_or("shown-only")?;
    let mut open = Vec::new();
    for path in &before.locks {
        open.push(lock_now(path).map_err(|_| "use-unknown")?.ok_or("in-use")?);
    }
    let held = read_built(debug).filter(|held| held.locks == before.locks).ok_or("in-use")?;
    if now_ms - held.last_built < quiet_ms {
        return Err("used-recently");
    }
    Ok(Hold { files: held.locks.iter().map(|p| p.to_string_lossy().into_owned()).collect(), _open: open })
}

/// `cargo clean` wants a package to speak for: an empty one, so no project's own settings are read.
pub fn empty_package(dir: &Path) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let manifest = dir.join("Cargo.toml");
    std::fs::write(&manifest, "[package]\nname = \"empty\"\nversion = \"0.0.0\"\nedition = \"2021\"\n[lib]\npath = \"lib.rs\"\n[workspace]\n")?;
    std::fs::write(dir.join("lib.rs"), "")?;
    Ok(manifest)
}

/// The `debug` of the build folder at `named`; `None` when it cannot be shown to be Cargo's.
pub fn rust_target(named: &Path, manifest: &Path) -> Option<ClearTarget> {
    let target = std::fs::canonicalize(named).ok()?;
    let dir = target.join("debug");
    read_built(&dir)?;
    let (target, manifest) = (target.to_str()?.to_owned(), manifest.to_str()?);
    // The configuration may keep the intermediate files elsewhere, in a folder nobody checked: both are named.
    let build_dir = format!("build.build-dir={}", serde_json::to_string(&target).ok()?);
    let argv = ["cargo", "clean", "--offline", "--profile", "dev", "--manifest-path", manifest, "--target-dir", &target, "--config", &build_dir];
    Some(ClearTarget { dir, argv: argv.map(String::from).to_vec(), env: Vec::new(), cargo_lock: true })
}

/// `build.target-dir` of one Cargo configuration folder; a relative one starts from the folder that contains `.cargo`.
fn configured_target(cargo_dir: &Path, base: &Path) -> Option<PathBuf> {
    ["config", "config.toml"].iter().find_map(|name| {
        let parsed: toml::Table = std::fs::read_to_string(cargo_dir.join(name)).ok()?.parse().ok()?;
        let dir = parsed.get("build")?.get("target-dir")?.as_str().filter(|d| !d.is_empty())?;
        Some(base.join(dir))
    })
}

/// The folders of a checkout that hold a `Cargo.toml`, from git's own index: the disk is not walked.
fn crate_folders(root: &Path) -> Vec<PathBuf> {
    let listed = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "-z", "--", ":(glob)**/Cargo.toml"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .ok()
        .filter(|out| out.status.success());
    let mut found = vec![root.to_path_buf()];
    if let Some(out) = listed {
        let files = String::from_utf8_lossy(&out.stdout).into_owned();
        found.extend(files.split('\0').filter(|f| !f.is_empty()).filter_map(|f| root.join(f).parent().map(Path::to_path_buf)));
    }
    found
}

/// Every place Cargo may have put a build folder: beside each `Cargo.toml` of the known
/// checkouts, in the folder the environment or a Cargo configuration names, and in the
/// shared ones Topics gives its agents.
pub fn build_folders(roots: &[String], shared: &[String], env: &HashMap<String, String>, cargo_home: &Path) -> Vec<PathBuf> {
    let mut named: BTreeSet<PathBuf> = shared.iter().map(PathBuf::from).collect();
    for variable in ["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR"] {
        named.extend(env.get(variable).map(PathBuf::from).filter(|d| d.is_absolute()));
    }
    named.extend(cargo_home.parent().and_then(|base| configured_target(cargo_home, base)));
    let mut seen = HashSet::new();
    for root in roots {
        for folder in crate_folders(Path::new(root)) {
            named.insert(folder.join("target"));
            for dir in folder.ancestors() {
                if !seen.insert(dir.to_path_buf()) {
                    break;
                }
                named.extend(configured_target(&dir.join(".cargo"), dir));
            }
        }
    }
    // A folder never built does not resolve.
    named.iter().filter_map(|d| std::fs::canonicalize(d).ok()).collect::<BTreeSet<_>>().into_iter().collect()
}
