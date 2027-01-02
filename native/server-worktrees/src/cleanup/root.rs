//! Where worktrees live and how full that disk is: `server/services/worktree-root.ts`,
//! `scripts/lib/git/worktree-disk.ts` and `server/lib/worktree-roots.ts`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use topics_server_files::{exec, paths};

use super::disk::{filled, topics_home, Env};
use super::ledger::past_roots_from_rows;

const WORKTREE_ROOT_FOLDER: &str = "worktrees";

/// The root in use: the environment, then the setting (already normalized), then the default.
pub fn worktree_root_dir(env: Env, setting: Option<&str>) -> PathBuf {
    match (filled(env, "TOPICS_WORKTREES_DIR"), setting.filter(|s| !s.trim().is_empty())) {
        (Some(root), _) => PathBuf::from(root),
        (None, Some(root)) => PathBuf::from(root),
        (None, None) => default_worktree_root_dir(env),
    }
}

pub fn default_worktree_root_dir(env: Env) -> PathBuf {
    filled(env, "TOPICS_WORKTREES_DIR").map_or_else(|| topics_home(env).join(WORKTREE_ROOT_FOLDER), PathBuf::from)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedRoots {
    pub root: String,
    pub extra_roots: Vec<String>,
}

impl OwnedRoots {
    pub fn all(&self) -> Vec<String> {
        std::iter::once(&self.root).chain(&self.extra_roots).cloned().collect()
    }
}

/// The current root, the default one and the past ones the rows prove.
pub fn owned_worktree_roots(rows: &[String], project_slugs: &HashSet<String>, env: Env, setting: Option<&str>) -> OwnedRoots {
    let root = paths::text(&paths::resolve(worktree_root_dir(env, setting)));
    let mut extra_roots: Vec<String> = Vec::new();
    for other in std::iter::once(default_worktree_root_dir(env)).chain(past_roots_from_rows(rows, project_slugs)) {
        let other = paths::text(&paths::resolve(other));
        if other != root && !extra_roots.contains(&other) {
            extra_roots.push(other);
        }
    }
    OwnedRoots { root, extra_roots }
}

/// The roots whose disk counts: the current one and the past ones.
pub fn worktree_disk_roots(current: &Path, rows: &[String], project_slugs: &HashSet<String>) -> Vec<String> {
    let mut roots = Vec::new();
    for root in std::iter::once(current.to_path_buf()).chain(past_roots_from_rows(rows, project_slugs)) {
        let root = paths::text(&paths::resolve(root));
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

pub fn node_worktree_free_gb(current: &Path, rows: &[String], project_slugs: &HashSet<String>) -> Option<f64> {
    fullest_worktree_volume(&worktree_disk_roots(current, rows, project_slugs), &volume_stat).map(|v| v.free_gb)
}

/// The fields of `statfs` a reading uses.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct DiskStat {
    pub bsize: f64,
    pub bavail: f64,
    pub blocks: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumeReading {
    pub root: String,
    pub free_gb: f64,
    pub pct: Option<i64>,
}

#[cfg(unix)]
pub fn volume_stat(path: &Path) -> Option<DiskStat> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `name` is a C string and `stat` is written whole when the call answers 0.
    let stat = unsafe {
        if libc::statfs(name.as_ptr(), stat.as_mut_ptr()) != 0 {
            return None;
        }
        stat.assume_init()
    };
    Some(DiskStat { bsize: stat.f_bsize as f64, bavail: stat.f_bavail as f64, blocks: stat.f_blocks as f64 })
}

#[cfg(windows)]
pub fn volume_stat(path: &Path) -> Option<DiskStat> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, available: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let (mut available, mut total, mut free) = (0u64, 0u64, 0u64);
    // SAFETY: a NUL-terminated string and three writable integers.
    let answered = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut free) } != 0;
    answered.then_some(DiskStat { bsize: 1.0, bavail: available as f64, blocks: total as f64 })
}

pub type StatFs<'a> = &'a dyn Fn(&Path) -> Option<DiskStat>;

/// The volume of `path`, or of its nearest folder that exists. `None` is "not
/// measured", never zero.
pub fn read_volume(path: &str, stat: StatFs) -> Option<VolumeReading> {
    let resolved = paths::resolve(path);
    let found = resolved.ancestors().find_map(stat)?;
    let free = found.bsize * found.bavail;
    let total = found.bsize * found.blocks;
    let pct = (total > 0.0).then(|| ((total - free) / total * 100.0 + 0.5).floor() as i64);
    free.is_finite().then(|| VolumeReading { root: path.to_owned(), free_gb: free / 1e9, pct })
}

/// The volume with the least free space: the one that runs out first.
pub fn fullest_worktree_volume(roots: &[String], stat: StatFs) -> Option<VolumeReading> {
    let mut fullest: Option<VolumeReading> = None;
    for reading in roots.iter().filter_map(|root| read_volume(root, stat)) {
        if fullest.as_ref().is_none_or(|known| reading.free_gb < known.free_gb) {
            fullest = Some(reading);
        }
    }
    fullest
}

/// Path to the main checkout of its repository; `None` when it is not a linked worktree.
static MAIN_CHECKOUTS: LazyLock<Mutex<HashMap<String, Option<String>>>> = LazyLock::new(Mutex::default);
const LOOKUPS_AT_ONCE: usize = 4;

fn main_checkout_of(path: &str) -> Option<String> {
    let known = |map: &HashMap<String, Option<String>>| map.get(path).cloned();
    if let Some(found) = MAIN_CHECKOUTS.lock().ok().and_then(|map| known(&map)) {
        return found;
    }
    let args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    let out = exec::git(Path::new(path), &args, Duration::from_secs(2)).ok().filter(exec::Output::ok);
    let main = out.and_then(|out| {
        let common = Path::new(out.stdout.trim()).to_path_buf();
        if common.file_name()? != ".git" {
            return None;
        }
        common.parent().map(paths::text).filter(|main| main != path)
    });
    if let Ok(mut map) = MAIN_CHECKOUTS.lock() {
        map.insert(path.to_owned(), main.clone());
    }
    main
}

/// Linked worktree to the known project it belongs to.
pub fn worktree_roots_for(asked: &[String], known_projects: &HashSet<String>) -> BTreeMap<String, String> {
    let mut seen = HashSet::new();
    let unique: Vec<&String> = asked.iter().filter(|p| seen.insert(p.as_str())).collect();
    let next = AtomicUsize::new(0);
    let out = Mutex::new(BTreeMap::new());
    std::thread::scope(|scope| {
        for _ in 0..LOOKUPS_AT_ONCE.min(unique.len()) {
            scope.spawn(|| {
                while let Some(path) = unique.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let main = main_checkout_of(path).filter(|main| known_projects.contains(main));
                    if let (Some(main), Ok(mut out)) = (main, out.lock()) {
                        out.insert((*path).clone(), main);
                    }
                }
            });
        }
    });
    out.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner())
}
