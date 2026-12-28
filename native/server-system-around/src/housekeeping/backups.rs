//! Expiry of the automatic database copies (`lib/backup-retention.ts` decides,
//! `lib/backup-prune.ts` moves). Nothing is deleted outright: an expired copy
//! goes to `<home>/trash/<day>` and stays there [`TRASH_DAYS`] days.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use topics_server_core::js::iso_time;

use super::util::{js_number, join_text, names};

pub const TRASH_DAYS: i64 = 7;
pub const DEFAULT_KEEP: f64 = 3.0;
/// Floor for a positive `TOPICS_BACKUP_KEEP`.
pub const MIN_KEEP: f64 = 3.0;
const MIN_AGE_DAYS: f64 = 7.0;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, PartialEq)]
pub struct BackupEntry {
    pub id: String,
    pub name: String,
}

/// `TOPICS_BACKUP_KEEP`; zero or negative disables pruning.
pub fn backup_keep_count(raw: Option<&str>) -> f64 {
    let Some(raw) = raw.filter(|r| !r.is_empty()) else { return DEFAULT_KEEP };
    let n = js_number(raw);
    if !n.is_finite() {
        return DEFAULT_KEEP;
    }
    let k = n.floor();
    if k > 0.0 {
        k.max(MIN_KEEP)
    } else {
        k
    }
}

fn automatic_copy() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^topics-pre-[0-9a-f]{7,40}(?:-[0-9a-f]{7,40})?-([0-9]{8})(?:-([0-9]{4,6}))?\.db(?:-wal|-shm)?$").expect("static pattern"))
}

fn restart_copy() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^topics-([0-9]{4})-([0-9]{2})-([0-9]{2})-([0-9]{4})-pre-[0-9a-f]{7,40}\.db(?:\.zst|-wal|-shm)?$").expect("static pattern"))
}

fn copy_stamp(name: &str) -> Option<String> {
    let m = automatic_copy().captures(name)?;
    let time = m.get(2).map_or("", |g| g.as_str());
    Some(format!("{}{time:0<6}", &m[1]))
}

/// `YYYYMMDDhhmmss` of a pre-restart copy.
pub fn restart_copy_stamp(name: &str) -> Option<String> {
    let m = restart_copy().captures(name)?;
    Some(format!("{}{}{}{}00", &m[1], &m[2], &m[3], &m[4]))
}

fn copy_name(name: &str) -> &str {
    name.strip_suffix("-wal").or_else(|| name.strip_suffix("-shm")).unwrap_or(name)
}

fn restart_copy_name(name: &str) -> &str {
    [".zst", "-wal", "-shm"].iter().find_map(|s| name.strip_suffix(s)).unwrap_or(name)
}

/// `Date.UTC` of a stamp, out-of-range fields carried over as JavaScript does.
fn stamp_ms(stamp: &str) -> i64 {
    let n = |a: usize, b: usize| stamp.get(a..b).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    let (mut year, month0) = (n(0, 4), n(4, 6) - 1);
    if (0..=99).contains(&year) {
        year += 1900;
    }
    let (year, month) = (year + month0.div_euclid(12), month0.rem_euclid(12) + 1);
    // Days from civil (Howard Hinnant), day 1 of the month.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468 + n(6, 8) - 1;
    days * DAY_MS + n(8, 10) * 3_600_000 + n(10, 12) * 60_000 + n(12, 14) * 1000
}

fn expired_by_stamp(entries: &[BackupEntry], keep: f64, now: i64, min_age_days: f64, stamp_of: fn(&str) -> Option<String>, key_of: fn(&str) -> &str) -> Vec<String> {
    if keep <= 0.0 {
        return Vec::new();
    }
    // Insertion order, as a JavaScript Map.
    let mut copies: Vec<(String, String, Vec<String>)> = Vec::new();
    let mut at = std::collections::HashMap::new();
    for e in entries {
        let Some(stamp) = stamp_of(&e.name) else { continue };
        let key = key_of(&e.name).to_owned();
        let i = *at.entry(key.clone()).or_insert_with(|| {
            copies.push((key, stamp, Vec::new()));
            copies.len() - 1
        });
        copies[i].2.push(e.id.clone());
    }
    let cutoff = now as f64 - min_age_days * DAY_MS as f64;
    copies.sort_by(|a, b| b.1.cmp(&a.1));
    copies.into_iter().skip(keep as usize).filter(|c| stamp_ms(&c.1) as f64 <= cutoff).flat_map(|c| c.2).collect()
}

pub fn expired_backup_entries(entries: &[BackupEntry], keep: f64, now: i64, min_age_days: Option<f64>) -> Vec<String> {
    expired_by_stamp(entries, keep, now, min_age_days.unwrap_or(MIN_AGE_DAYS), copy_stamp, copy_name)
}

pub fn expired_restart_copies(entries: &[BackupEntry], keep: f64, now: i64, min_age_days: Option<f64>) -> Vec<String> {
    expired_by_stamp(entries, keep, now, min_age_days.unwrap_or(MIN_AGE_DAYS), restart_copy_stamp, restart_copy_name)
}

fn day_stamp(now: i64) -> String {
    iso_time(now).chars().take(10).filter(|c| *c != '-').collect()
}

fn files_in(dir: &Path) -> std::io::Result<Vec<BackupEntry>> {
    Ok(names(dir)?
        .into_iter()
        .filter_map(|name| {
            let id = join_text(dir, &name);
            std::fs::metadata(&id).ok().filter(|m| m.is_file())?;
            Some(BackupEntry { id: id.to_string_lossy().into_owned(), name })
        })
        .collect())
}

/// Every kept automatic copy exists and is not empty. A kept entry that cannot
/// be statted is an error, as `statSync` throws.
fn kept_copies_are_readable(dir: &Path, expired: &HashSet<&str>, all: &[String]) -> std::io::Result<bool> {
    let mut any = false;
    for name in all {
        if !(name.starts_with("topics-pre-") && name.ends_with(".db")) {
            continue;
        }
        let path = join_text(dir, name);
        if expired.contains(path.to_string_lossy().as_ref()) {
            continue;
        }
        any = true;
        if std::fs::metadata(path)?.len() == 0 {
            return Ok(false);
        }
    }
    Ok(any)
}

fn move_to_day_folder(home: &Path, dir: &Path, paths: Vec<String>, now: i64, dry_run: bool) -> std::io::Result<Vec<String>> {
    if dry_run {
        return Ok(paths);
    }
    let trash = home.join("trash").join(day_stamp(now));
    std::fs::create_dir_all(&trash)?;
    Ok(paths
        .into_iter()
        .filter(|path| {
            let Some(name) = Path::new(path).strip_prefix(dir).ok() else { return false };
            std::fs::rename(path, trash.join(name)).is_ok()
        })
        .collect())
}

/// `<home>/db-backups` beyond the newest copies, moved to the trash. Returns the original paths.
pub fn prune_old_backups(home: &Path, keep_env: Option<&str>, now: i64, dry_run: bool) -> std::io::Result<Vec<String>> {
    let dir: PathBuf = home.join("db-backups");
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let all = names(&dir)?;
    let expired = expired_backup_entries(&files_in(&dir)?, backup_keep_count(keep_env), now, None);
    if expired.is_empty() || !kept_copies_are_readable(&dir, &expired.iter().map(String::as_str).collect(), &all)? {
        return Ok(Vec::new());
    }
    move_to_day_folder(home, &dir, expired, now, dry_run)
}

/// The pre-restart copies in `backups_dir`, moved to the trash like the others.
pub fn prune_restart_copies(backups_dir: &Path, home: &Path, keep_env: Option<&str>, now: i64, dry_run: bool) -> std::io::Result<Vec<String>> {
    if !backups_dir.exists() {
        return Ok(Vec::new());
    }
    let entries = files_in(backups_dir)?;
    let expired = expired_restart_copies(&entries, backup_keep_count(keep_env), now, None);
    if expired.is_empty() {
        return Ok(Vec::new());
    }
    let gone: HashSet<&str> = expired.iter().map(String::as_str).collect();
    let mut any = false;
    for e in &entries {
        let sidecar = e.name.ends_with("-wal") || e.name.ends_with("-shm");
        if gone.contains(e.id.as_str()) || restart_copy_stamp(&e.name).is_none() || sidecar {
            continue;
        }
        any = true;
        if std::fs::metadata(&e.id)?.len() == 0 {
            return Ok(Vec::new());
        }
    }
    if !any {
        return Ok(Vec::new());
    }
    move_to_day_folder(home, backups_dir, expired, now, dry_run)
}

/// Removes the day folders under `<home>/trash` older than [`TRASH_DAYS`].
pub fn purge_trash(home: &Path, now: i64, dry_run: bool) -> std::io::Result<Vec<String>> {
    let root = home.join("trash");
    if !root.exists() {
        return Ok(Vec::new());
    }
    let cutoff = day_stamp(now - TRASH_DAYS * DAY_MS);
    Ok(names(&root)?
        .into_iter()
        .filter(|name| name.len() == 8 && name.bytes().all(|b| b.is_ascii_digit()) && *name < cutoff)
        .filter(|name| {
            if dry_run {
                return true;
            }
            // `rmSync({recursive, force})`: a plain file or a symlink is removed itself.
            let path = root.join(name);
            match std::fs::symlink_metadata(&path) {
                Ok(m) if m.is_dir() => std::fs::remove_dir_all(&path).is_ok(),
                _ => std::fs::remove_file(&path).is_ok(),
            }
        })
        .collect())
}
