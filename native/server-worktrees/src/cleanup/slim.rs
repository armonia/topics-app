//! `scripts/lib/git/worktree-slim.ts`: the folder of a worktree stays, what can
//! be built again goes. A folder goes only when its NAME is a known artifact, git
//! ignores it, and git tracks nothing inside.

use std::collections::HashSet;
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use serde::Serialize;
use topics_server_files::exec;

use super::disk::Env;
use crate::api::LONG;
use crate::ports::WorktreePorts;

pub const SLIM_DIR_NAMES: [&str; 12] = [
    "node_modules", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".vite", ".astro", "__pycache__",
    ".pytest_cache", "test-results", "playwright-report",
];
/// An ambiguous name counts only with this file inside.
const MARKED: (&str, &str) = ("target", "CACHEDIR.TAG");
/// Or with this file beside it, when the caller asks for it.
const BESIDE: (&str, &str) = ("dist", "package.json");
const MAX_DEPTH: usize = 5;

pub type Skip = HashSet<String>;

pub fn parse_slim_skip(raw: Option<&str>) -> Skip {
    raw.unwrap_or("").split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

/// The names no slimming of the server takes: what an operator exempts, and what a run of
/// tests showed. Whoever reviews a card looks at it, for as long as the card is open.
pub fn slim_skip(env: Env) -> Skip {
    let mut skip = parse_slim_skip(env("TOPICS_WORKTREE_SLIM_SKIP").as_deref());
    skip.extend(SHOWN.iter().cloned());
    skip
}

/// Whether the ignored path `git status` names is what a run of tests showed.
pub(super) fn shown_by_tests(path: &str) -> bool {
    SHOWN.contains(path.trim_end_matches('/').rsplit('/').next().unwrap_or_default())
}

pub fn is_slimmable_dir_name(name: &str, has_marker: impl Fn(&str) -> bool, skip: &Skip) -> bool {
    !skip.contains(name) && (SLIM_DIR_NAMES.contains(&name) || (name == MARKED.0 && has_marker(MARKED.1)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum SlimRefusal {
    #[serde(rename = "non ignorato da git")]
    NotIgnored,
    #[serde(rename = "contiene file tracciati")]
    Tracked,
    #[serde(rename = "git non ha risposto")]
    GitSilent,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refused {
    pub rel_path: String,
    pub reason: SlimRefusal,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SlimVerdict {
    pub purge: Vec<String>,
    pub refused: Vec<Refused>,
}

pub fn pick_slim_targets(candidates: &[String], ignored: &HashSet<String>, tracked_under: &HashSet<String>) -> SlimVerdict {
    let mut out = SlimVerdict::default();
    for path in candidates {
        let reason = if tracked_under.contains(path) {
            SlimRefusal::Tracked
        } else if !ignored.contains(path) {
            SlimRefusal::NotIgnored
        } else {
            out.purge.push(path.clone());
            continue;
        };
        out.refused.push(Refused { rel_path: path.clone(), reason });
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum SlimVia {
    #[serde(rename = "cargo clean")]
    Cargo,
    #[serde(rename = "rm")]
    Remove,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slimmed {
    pub rel_path: String,
    pub bytes: u64,
    pub via: SlimVia,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlimError {
    pub rel_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SlimResult {
    pub removed: Vec<Slimmed>,
    pub bytes: u64,
    pub refused: Vec<Refused>,
    pub errors: Vec<SlimError>,
}

#[derive(Debug, Clone, Default)]
pub struct SlimOptions {
    /// Also take `dist` next to a `package.json`, unless something precious is inside.
    pub sibling_proofs: bool,
    /// The cargo to clean a `target` with; `None` removes the folder.
    pub cargo: Option<String>,
}

fn git_with(cwd: &Path, args: &[&str], stdin: Option<Vec<u8>>) -> (i32, String) {
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    match exec::run(&argv, exec::Run { cwd: Some(cwd.to_path_buf()), stdin, ..exec::Run::default() }, LONG) {
        Ok(out) => (out.code.unwrap_or(128), out.stdout),
        Err(_) => (128, String::new()),
    }
}

/// Empties a cargo target through cargo itself: true only when it is gone.
fn cargo_clean(cargo: &str, target: &Path) -> bool {
    let Some(crate_dir) = target.parent() else { return false };
    let manifest = crate_dir.join("Cargo.toml");
    if target.file_name().is_none_or(|n| n != "target") || !manifest.exists() {
        return false;
    }
    let (manifest, dir) = (manifest.to_string_lossy(), target.to_string_lossy());
    let argv = [cargo, "clean", "--offline", "--manifest-path", &manifest, "--target-dir", &dir];
    let run = exec::Run { cwd: Some(crate_dir.to_path_buf()), ..exec::Run::default() };
    exec::run(&argv, run, exec::WRITE).is_ok_and(|out| out.ok()) && !target.exists()
}

fn contains_precious(ports: &dyn WorktreePorts, dir: &Path) -> bool {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        // Unreadable is never "nothing inside".
        let Ok(entries) = std::fs::read_dir(&current) else { return true };
        for entry in entries {
            let Ok(entry) = entry else { return true };
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => stack.push(entry.path()),
                Ok(_) if !ports.is_precious(&entry.file_name().to_string_lossy()) => {}
                _ => return true,
            }
        }
    }
    false
}

struct Scan<'a> {
    /// Who says what is precious, when `dist` beside a `package.json` may go too.
    siblings: Option<&'a dyn WorktreePorts>,
    skip: &'a Skip,
    found: Vec<String>,
}

impl Scan<'_> {
    fn walk(&mut self, dir: &Path, prefix: &str, depth: usize) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                continue;
            }
            let path = entry.path();
            let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let beside = self.siblings.is_some_and(|ports| {
                name == BESIDE.0 && !self.skip.contains(&name) && dir.join(BESIDE.1).exists() && !contains_precious(ports, &path)
            });
            if beside || is_slimmable_dir_name(&name, |marker| path.join(marker).exists(), self.skip) {
                self.found.push(relative);
            } else if depth < MAX_DEPTH {
                self.walk(&path, &relative, depth + 1);
            }
        }
    }
}

/// Bytes on disk below a folder, links not followed.
pub fn directory_size_bytes(dir: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&current) else { continue };
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                stack.push(entry.path());
            } else if let Ok(meta) = std::fs::symlink_metadata(entry.path()) {
                #[cfg(unix)]
                let size = std::os::unix::fs::MetadataExt::blocks(&meta) * 512;
                #[cfg(not(unix))]
                let size = meta.len();
                total += size;
            }
        }
    }
    total
}

fn refuse_all(candidates: Vec<String>, reason: SlimRefusal) -> SlimResult {
    let refused = candidates.into_iter().map(|rel_path| Refused { rel_path, reason }).collect();
    SlimResult { refused, ..SlimResult::default() }
}

pub fn slim_worktree(ports: &dyn WorktreePorts, root: &Path, skip: &Skip, options: &SlimOptions) -> SlimResult {
    slim(options.sibling_proofs.then_some(ports), root, skip, options.cargo.as_deref())
}

/// What a run of tests showed: another run shows another day, and a card points at these files.
static SHOWN: LazyLock<Skip> = LazyLock::new(|| ["test-results", "playwright-report"].map(str::to_owned).into());

/// Only the folders known by their name, but for what a run of tests showed: for a folder
/// that goes in Topics' own Trash.
pub(super) fn slim_by_name(root: &Path) -> SlimResult {
    slim(None, root, &SHOWN, None)
}

/// Whether the folder `at` has a name `slim_by_name` takes. Git is not asked.
pub(super) fn goes_by_name(at: &Path) -> bool {
    let name = at.file_name().unwrap_or_default().to_string_lossy();
    is_slimmable_dir_name(&name, |marker| at.join(marker).exists(), &SHOWN)
}

fn slim(siblings: Option<&dyn WorktreePorts>, root: &Path, skip: &Skip, cargo: Option<&str>) -> SlimResult {
    if !root.exists() {
        return SlimResult::default();
    }
    let mut scan = Scan { siblings, skip, found: Vec::new() };
    scan.walk(root, "", 1);
    let candidates = scan.found;
    if candidates.is_empty() {
        return SlimResult::default();
    }
    let (code, out) = git_with(root, &["check-ignore", "-z", "--stdin"], Some(candidates.join("\0").into_bytes()));
    if code != 0 && code != 1 {
        return refuse_all(candidates, SlimRefusal::NotIgnored);
    }
    let paths = |text: &str| -> Vec<String> {
        text.split('\0').filter(|p| !p.is_empty()).map(|p| if cfg!(windows) { p.replace('\\', "/") } else { p.to_owned() }).collect()
    };
    let ignored: HashSet<String> = paths(&out).into_iter().collect();
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(candidates.iter().map(String::as_str));
    // A git that does not answer must not read as "nothing tracked in here".
    let (code, out) = git_with(root, &args, None);
    if code != 0 {
        return refuse_all(candidates, SlimRefusal::GitSilent);
    }
    let tracked = paths(&out);
    let holds = |dir: &String| tracked.iter().any(|f| f.strip_prefix(dir.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')));
    let tracked_under = candidates.iter().filter(|c| holds(c)).cloned().collect();
    let verdict = pick_slim_targets(&candidates, &ignored, &tracked_under);
    let mut result = SlimResult { refused: verdict.refused, ..SlimResult::default() };
    for rel_path in verdict.purge {
        let path = root.join(&rel_path);
        let bytes = directory_size_bytes(&path);
        let via = if cargo.is_some_and(|cargo| cargo_clean(cargo, &path)) {
            SlimVia::Cargo
        } else {
            match std::fs::remove_dir_all(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    result.errors.push(SlimError { rel_path, message: error.to_string() });
                    continue;
                }
            }
            SlimVia::Remove
        };
        result.bytes += bytes;
        result.removed.push(Slimmed { rel_path, bytes, via });
    }
    result
}

pub fn format_mb(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1_048_576.0)
}

/// `weighFolders` of `worktree-gc-dryrun.ts`: `du -sk`, a few at a time, within a
/// budget. What is not measured in time stays `None`.
pub fn weigh_folders(paths: &[String], budget: Duration, parallel: usize) -> Vec<Option<u64>> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let end = std::time::Instant::now() + budget;
    let next = AtomicUsize::new(0);
    let sizes = std::sync::Mutex::new(vec![None; paths.len()]);
    let lane = || loop {
        let at = next.fetch_add(1, Ordering::Relaxed);
        let left = end.saturating_duration_since(std::time::Instant::now());
        let Some(path) = paths.get(at).filter(|_| !left.is_zero()) else { return };
        let timeout = left.clamp(Duration::from_secs(1), Duration::from_secs(15));
        let Ok(out) = exec::run(&["du", "-sk", path], exec::Run::default(), timeout) else { continue };
        let kilobytes = out.stdout.split_whitespace().next().and_then(|n| n.parse::<u64>().ok());
        if let (Ok(mut sizes), Some(kilobytes)) = (sizes.lock(), kilobytes) {
            sizes[at] = Some(kilobytes * 1024);
        }
    };
    std::thread::scope(|scope| {
        for _ in 0..parallel.min(paths.len()) {
            scope.spawn(lane);
        }
    });
    sizes.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner())
}
