//! `lib/log-retention.ts`, `lib/media-retention.ts`, `lib/file-mtimes.ts`:
//! which files are old. Nothing here deletes.

use super::util::{js_number, mtime_ms};

const DAY_MS: f64 = 86_400_000.0;

#[derive(Debug, Clone, PartialEq)]
pub struct FileStat {
    pub id: String,
    pub mtime_ms: f64,
}

fn days(raw: Option<&str>, fallback: f64) -> f64 {
    let n = raw.map_or(f64::NAN, js_number);
    if n.is_finite() && n > 0.0 {
        n
    } else {
        fallback
    }
}

/// `TOPICS_LOG_RETENTION_DAYS`, default 14.
pub fn log_retention_days(raw: Option<&str>) -> f64 {
    days(raw, 14.0)
}

/// `TOPICS_MEDIA_RETENTION_DAYS`, default 0 (keep everything).
pub fn media_retention_days(raw: Option<&str>) -> f64 {
    days(raw, 0.0)
}

fn older(files: &[FileStat], now: f64, retention: f64) -> Vec<String> {
    let cutoff = now - retention * DAY_MS;
    files.iter().filter(|f| f.mtime_ms < cutoff).map(|f| f.id.clone()).collect()
}

pub fn expired_log_files(files: &[FileStat], now: f64, retention: f64) -> Vec<String> {
    older(files, now, retention)
}

pub fn expired_media_files(files: &[FileStat], now: f64, retention: f64) -> Vec<String> {
    if retention <= 0.0 {
        return Vec::new();
    }
    older(files, now, retention)
}

/// Stats paths listed a moment earlier; a vanished one is dropped, any other failure is returned.
pub fn file_mtimes(paths: &[String]) -> std::io::Result<Vec<FileStat>> {
    let mut out = Vec::new();
    for path in paths {
        match std::fs::metadata(path) {
            Ok(meta) => out.push(FileStat { id: path.clone(), mtime_ms: mtime_ms(&meta) }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(out)
}
