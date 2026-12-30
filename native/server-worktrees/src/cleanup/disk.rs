//! Small questions to the filesystem shared by the cleanup.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use topics_server_files::{exec, paths};

use crate::lifecycle::canonical_path;

pub const HOUR_MS: i64 = 3_600_000;
pub const DAY_MS: i64 = 24 * HOUR_MS;

/// An environment to read: the process one, or the one of a test.
pub type Env<'a> = &'a (dyn Fn(&str) -> Option<String> + Sync);

pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// A variable that is set and not empty.
pub fn filled(env: Env, name: &str) -> Option<String> {
    env(name).filter(|v| !v.is_empty())
}

/// Only "not found" is absence: an unreadable path counts as there.
pub fn surely_absent(path: &Path) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == ErrorKind::NotFound)
}

pub fn canonical_text(path: &str) -> String {
    paths::text(&canonical_path(path))
}

/// The real path, or the text as given when it cannot be resolved.
pub fn real_text(path: &str) -> String {
    paths::real(Path::new(path)).map_or_else(|_| path.to_owned(), |p| paths::text(&p))
}

pub fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

pub fn inside(candidate: &str, dir: &str) -> bool {
    paths::is_inside(Path::new(candidate), Path::new(dir))
}

pub fn ms(time: SystemTime) -> f64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs_f64() * 1000.0,
        Err(before) => -before.duration().as_secs_f64() * 1000.0,
    }
}

/// Modification time in milliseconds, 0 when it cannot be read.
pub fn mtime_ms(path: &Path) -> f64 {
    std::fs::metadata(path).and_then(|m| m.modified()).map_or(0.0, ms)
}

/// The entries of a folder by name, `None` when it cannot be read.
pub fn names_in(dir: &Path) -> Option<Vec<String>> {
    let entries = std::fs::read_dir(dir).ok()?;
    entries.map(|entry| Some(entry.ok()?.file_name().to_string_lossy().into_owned())).collect()
}

/// `topicsHome` of an environment.
pub fn topics_home(env: Env) -> PathBuf {
    filled(env, "TOPICS_HOME").map_or_else(|| exec::home_dir().join(".topics"), PathBuf::from)
}

/// Milliseconds of an ISO date, or of one with an offset. `None` for anything
/// else, a local time without a zone included: Topics never writes one.
pub fn parse_date(text: &str) -> Option<i64> {
    let date = topics_server_js::parse_iso_day(text).filter(|date| date.is_real_day())?;
    date.instant_or(|_| None)
}

/// The exit code and trimmed output of a git question that takes no lock.
pub fn quiet_git(cwd: &str, args: &[&str]) -> (i32, String) {
    let mut argv = vec!["--no-optional-locks"];
    argv.extend_from_slice(args);
    let out = crate::api::git(Path::new(cwd), &argv);
    (out.code, out.stdout.trim().to_owned())
}
