//! The ceiling of the cargo folder the working copies of a project share.
//!
//! Each copy marks its own crates apart (`RUSTC_WORKSPACE_WRAPPER`, `for_agent.rs`),
//! so the folder gains the crates of every copy and cargo never takes one out.
//! Everything in it is made again by a build: what goes is deleted, not moved to
//! the Trash.

use std::collections::HashMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::CACHE_FOLDER;

/// Used within this time, a piece goes only when no cargo is at work.
const IN_USE: Duration = Duration::from_secs(24 * 3600);
/// Whoever builds holds one of these, in the folder of the profile.
const CARGO_LOCKS: [&str; 3] = [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"];
/// The fingerprints first: a round cut in the middle leaves files cargo makes
/// again, never a fingerprint that vouches for a file that is gone.
const UNIT_FOLDERS: [&str; 5] = [".fingerprint", "build", "deps", "examples", "incremental"];

/// What one round did to the folder of one project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CargoTrim {
    pub folder: PathBuf,
    pub before: u64,
    pub after: u64,
}

/// What cargo built for one crate in one way: it goes whole or not at all.
struct Unit {
    paths: Vec<PathBuf>,
    bytes: u64,
    used: SystemTime,
}

/// The file behind a name: cargo puts a second name on what it hands over.
type FileId = (u64, u64);

#[cfg(unix)]
fn on_disk(meta: &fs::Metadata) -> (u64, Option<FileId>) {
    use std::os::unix::fs::MetadataExt;
    (meta.blocks() * 512, Some((meta.dev(), meta.ino())))
}

#[cfg(not(unix))]
fn on_disk(meta: &fs::Metadata) -> (u64, Option<FileId>) {
    (meta.len(), None)
}

/// The sixteen digits of `name-0123456789abcdef.rmeta`, which cargo tells its units apart with.
fn unit_hash(name: &str) -> Option<&str> {
    let (_, hash) = name.split('.').next()?.rsplit_once('-')?;
    (hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hash)
}

fn children(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir).map(|entries| entries.flatten().map(|e| e.path()).collect()).unwrap_or_default()
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// A real folder, not a link to one: nothing outside is ever walked.
fn is_folder(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|meta| meta.is_dir())
}

#[derive(Default)]
struct Units {
    all: Vec<Unit>,
    by_key: HashMap<String, usize>,
    by_file: HashMap<FileId, usize>,
}

impl Units {
    fn add(&mut self, key: String, path: PathBuf) {
        // A second name of a file that is already in a unit goes with that unit.
        let file = path.symlink_metadata().ok().filter(|meta| meta.is_file()).and_then(|meta| on_disk(&meta).1);
        let known = file.and_then(|file| self.by_file.get(&file).copied());
        let at = known.unwrap_or_else(|| {
            *self.by_key.entry(key).or_insert_with(|| {
                self.all.push(Unit { paths: Vec::new(), bytes: 0, used: SystemTime::UNIX_EPOCH });
                self.all.len() - 1
            })
        });
        self.weigh(at, &path);
        self.all[at].paths.push(path);
    }

    /// Cargo reads the fingerprint of a unit at each build that needs it, so the last
    /// read says the last use. A disk that notes reads once a day, or never, makes a
    /// unit look older than it is: it is built again, nothing worse.
    fn weigh(&mut self, at: usize, path: &Path) {
        let Ok(meta) = path.symlink_metadata() else { return };
        if meta.is_dir() {
            children(path).iter().for_each(|child| self.weigh(at, child));
            return;
        }
        let (bytes, file) = on_disk(&meta);
        let unit = &mut self.all[at];
        unit.used = [meta.accessed(), meta.modified()].into_iter().flatten().fold(unit.used, SystemTime::max);
        if file.is_none_or(|file| self.by_file.insert(file, at).is_none()) {
            unit.bytes += bytes;
        }
    }

    /// Both layouts of cargo: `build/<crate>/<hash>/`, and the older one with the
    /// pieces of a unit in `deps`, `.fingerprint` and `build` under one hash.
    fn of_profile(&mut self, profile: &Path) {
        for folder in UNIT_FOLDERS {
            for child in children(&profile.join(folder)) {
                let name = name_of(&child);
                match unit_hash(&name) {
                    Some(hash) => self.add(format!("{}/{hash}", profile.display()), child),
                    None if folder == "build" && is_folder(&child) => {
                        children(&child).into_iter().for_each(|unit| self.add(unit.display().to_string(), unit));
                    }
                    None => self.add(child.display().to_string(), child),
                }
            }
        }
        // What cargo hands over, beside the folders: the programs and the libraries.
        for child in children(profile) {
            let name = name_of(&child);
            if !UNIT_FOLDERS.contains(&name.as_str()) && !CARGO_LOCKS.contains(&name.as_str()) {
                self.add(child.display().to_string(), child);
            }
        }
    }
}

/// `<folder>/<profile>` and `<folder>/<system>/<profile>`: where cargo leaves its lock.
fn profiles_of(folder: &Path) -> Vec<PathBuf> {
    let is_profile = |dir: &PathBuf| dir.join(CARGO_LOCKS[0]).is_file();
    let (mut profiles, others): (Vec<_>, Vec<_>) = children(folder).into_iter().filter(|dir| is_folder(dir)).partition(is_profile);
    profiles.extend(others.iter().flat_map(|dir| children(dir)).filter(|dir| is_folder(dir) && is_profile(dir)));
    profiles
}

/// The locks of a profile, as cargo takes them: a build that starts meanwhile waits
/// for us. `None`: somebody is building there.
fn lock_profile(profile: &Path) -> Option<Vec<File>> {
    let there = CARGO_LOCKS.iter().map(|name| profile.join(name)).filter(|path| path.is_file());
    there.map(|path| File::options().read(true).write(true).open(path).ok().filter(|file| file.try_lock().is_ok())).collect()
}

fn remove(unit: &Unit) {
    for path in &unit.paths {
        // A failure leaves a piece behind: the next round finds it again.
        let _ = if is_folder(path) {
            let _ = fs::remove_dir_all(path.join("fingerprint"));
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
    }
}

fn bytes_of(units: &Units) -> u64 {
    units.all.iter().map(|unit| unit.bytes).sum()
}

fn read_units(profiles: &[PathBuf]) -> Units {
    let mut units = Units::default();
    profiles.iter().for_each(|profile| units.of_profile(profile));
    units
}

/// Brings one cargo folder under `max` bytes, the pieces unused for longest first.
/// One used in the last day goes only when `cargo_at_work` says nobody builds: a
/// `cargo test` gives its lock back before it starts the programs it has built.
/// `None`: it was under already.
pub fn trim_cargo_folder(folder: &Path, max: u64, now: SystemTime, cargo_at_work: &dyn Fn() -> bool) -> Option<CargoTrim> {
    let profiles = profiles_of(folder);
    let before = bytes_of(&read_units(&profiles));
    if before <= max {
        return None;
    }
    let (locks, free): (Vec<_>, Vec<_>) = profiles.iter().filter_map(|profile| Some((lock_profile(profile)?, profile.clone()))).unzip();
    // Read again under the locks: a build may have ended in between.
    let mut units = read_units(&free).all;
    units.sort_by_key(|unit| unit.used);
    let mut held = before;
    let mut at_work = None;
    for unit in &units {
        if held <= max {
            break;
        }
        let in_use = now.duration_since(unit.used).is_ok_and(|idle| idle < IN_USE) || unit.used > now;
        if in_use && *at_work.get_or_insert_with(cargo_at_work) {
            break;
        }
        remove(unit);
        held = held.saturating_sub(unit.bytes);
    }
    drop(locks);
    Some(CargoTrim { folder: folder.to_path_buf(), before, after: bytes_of(&read_units(&profiles)) })
}

/// The ceiling over the cargo folder of every project, under each of the roots.
pub fn trim_cargo_folders(roots: &[PathBuf], max: u64, cargo_at_work: &dyn Fn() -> bool) -> Vec<CargoTrim> {
    let mut folders: Vec<PathBuf> = roots.iter().flat_map(|root| children(&root.join(CACHE_FOLDER).join("cargo"))).filter(|dir| is_folder(dir)).collect();
    folders.sort();
    folders.dedup();
    folders.iter().filter_map(|folder| trim_cargo_folder(folder, max, SystemTime::now(), cargo_at_work)).collect()
}
