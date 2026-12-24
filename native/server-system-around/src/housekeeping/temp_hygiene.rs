//! `services/temp-hygiene-service.ts`: cleanup of throwaway folders that regrow.
//! Off until someone turns it on; only direct children with a listed prefix.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use topics_server_files::exec;

use super::util::{join_text, js_len, mtime_ms, names};

pub const EVERY: Duration = Duration::from_secs(60 * 60);
pub const FIRST_ROUND: Duration = Duration::from_secs(10 * 60);
const RULE_FILE: &str = "temp-hygiene-rule.json";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub dir: String,
    pub prefixes: Vec<String>,
    pub older_than_days: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Rule {
    pub enabled: bool,
    pub targets: Vec<Target>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub removed: Vec<String>,
    pub freed_bytes: u64,
    pub skipped_open: u64,
}

fn default_rule(tmp: &str) -> Rule {
    Rule { enabled: false, targets: vec![Target { dir: tmp.to_owned(), prefixes: vec!["topics-test-data-".into(), "primary-switch-probe-".into()], older_than_days: 3.0 }] }
}

/// Anything unusable is dropped, so a bad write never widens what gets deleted.
pub fn normalize_rule(raw: &Value) -> Rule {
    let targets = raw.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(|t| {
        let prefixes: Vec<String> = t.get("prefixes").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).filter(|p| js_len(p) >= 3).map(str::to_owned).collect();
        let older_than_days = t.get("olderThanDays").and_then(Value::as_f64).filter(|d| (1.0..=3650.0).contains(d)).map_or(3.0, f64::floor);
        let dir = t.get("dir").and_then(Value::as_str).filter(|d| d.starts_with('/') && d.len() > 1)?;
        (!prefixes.is_empty()).then(|| Target { dir: dir.to_owned(), prefixes, older_than_days })
    });
    Rule { enabled: raw.get("enabled") == Some(&Value::Bool(true)), targets: targets.collect() }
}

/// The stored rule, or the default one (`tmp` is the system temporary folder).
pub fn read_rule(data_dir: &Path, tmp: &str) -> Rule {
    std::fs::read(data_dir.join(RULE_FILE)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).map_or_else(|| default_rule(tmp), |v| normalize_rule(&v))
}

/// The children the rule names, old or not. Listing removes nothing.
pub fn folders(data_dir: &Path, tmp: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for t in read_rule(data_dir, tmp).targets {
        let Ok(entries) = std::fs::read_dir(&t.dir) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if e.file_type().is_ok_and(|k| k.is_dir()) && t.prefixes.iter().any(|p| name.starts_with(p)) {
                out.push(join_text(Path::new(&t.dir), &name));
            }
        }
    }
    out
}

/// Newest mtime and total size; symlinks are measured, not followed.
fn measure(path: &Path, newest: &mut f64, bytes: &mut u64) {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    *newest = newest.max(mtime_ms(&meta));
    if meta.is_dir() {
        for name in names(path).unwrap_or_default() {
            measure(&path.join(name), newest, bytes);
        }
    } else {
        *bytes += meta.len();
    }
}

/// True when some process may have a file open under `dir`. Fail closed.
pub fn holds_open_file(dir: &Path) -> bool {
    let dir = dir.to_string_lossy();
    let Ok(done) = exec::run(&["lsof", "+D", &dir], exec::Run::default(), Duration::from_secs(30)) else { return true };
    open_verdict(done.code, done.timed_out, &done.stdout)
}

/// What `lsof`'s end says: anything but a clean "nothing open" reads as open.
pub fn open_verdict(code: Option<i32>, timed_out: bool, stdout: &str) -> bool {
    match code {
        _ if timed_out => true,
        None => true,
        Some(0) => !stdout.trim().is_empty(),
        Some(code) => code != 1,
    }
}

pub fn run(rule: &Rule, now: f64, is_open: impl Fn(&Path) -> bool, remove: impl Fn(&Path) -> std::io::Result<()>) -> Report {
    let mut report = Report::default();
    if !rule.enabled {
        return report;
    }
    for t in &rule.targets {
        let dir = Path::new(&t.dir);
        let cutoff = now - t.older_than_days * 86_400_000.0;
        let Ok(entries) = names(dir) else { continue };
        for name in entries {
            if !t.prefixes.iter().any(|p| name.starts_with(p)) {
                continue;
            }
            let path = join_text(dir, &name);
            if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                continue;
            }
            let (mut newest, mut bytes) = (0.0, 0);
            measure(&path, &mut newest, &mut bytes);
            if newest >= cutoff {
                continue;
            }
            if is_open(&path) {
                report.skipped_open += 1;
                continue;
            }
            if remove(&path).is_ok() {
                report.removed.push(path.to_string_lossy().into_owned());
                report.freed_bytes += bytes;
            }
        }
    }
    report
}
