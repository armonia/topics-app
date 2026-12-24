//! `GET /api/version`: `server/lib/node-version-report.ts`, the worktree roots of
//! `server/services/worktree-root.ts` (with `pastRootsFromRows` of the ledger) and
//! the path checks of `server/lib/worktree-root-setting.ts`.

use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::machine::{self, CpuCounters};
use crate::{agents, js, sql};

/// A previous reading older than this no longer describes "now".
const MAX_DELTA_AGE: Duration = Duration::from_secs(300);
const FRESH_WINDOW: Duration = Duration::from_millis(500);
/// The file that marks a folder as a root Topics used.
const ROOT_SENTINEL: &str = ".topics-worktree-root";

/// `PINNED`, then the root `package.json`, then the version baked at build time.
pub fn app_version(root: &Path, pinned: Option<&str>, baked: Option<&str>) -> Value {
    if let Some(pinned) = pinned.map(js::trim).filter(|v| !v.is_empty()) {
        return Value::from(pinned);
    }
    let read = || -> Option<Value> {
        let package: Value = serde_json::from_slice(&std::fs::read(root.join("package.json")).ok()?).ok()?;
        Some(package.get("version").filter(|v| !v.is_null() && *v != "").cloned().unwrap_or_else(|| Value::from("0.0.0")))
    };
    read().unwrap_or_else(|| Value::from(baked.map(js::trim).filter(|v| !v.is_empty()).unwrap_or("0.0.0")))
}

/// The CPU reading of this process: the delta since the previous request, or a short window.
#[derive(Default)]
pub struct CpuBusy(Mutex<Option<(CpuCounters, Instant)>>);

fn percent(a: CpuCounters, b: CpuCounters) -> Option<u64> {
    let total = b.total.checked_sub(a.total).filter(|t| *t > 0)? as f64;
    let busy = b.busy as f64 - a.busy as f64;
    Some(js::round(busy / total * 100.0).clamp(0.0, 100.0) as u64)
}

impl CpuBusy {
    /// Blocks for half a second when there is no recent reading.
    pub fn read(&self) -> Option<u64> {
        let mut last = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut now = machine::cpu_counters()?;
        let previous = match *last {
            Some((previous, at)) if at.elapsed() <= MAX_DELTA_AGE && now.total > previous.total => previous,
            _ => {
                let first = now;
                std::thread::sleep(FRESH_WINDOW);
                now = machine::cpu_counters()?;
                first
            }
        };
        *last = Some((now, Instant::now()));
        percent(previous, now)
    }
}

/// `path.resolve` of one path: absolute, with `.` and `..` folded.
pub fn resolve(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut out = PathBuf::new();
    for part in absolute.components() {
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

pub struct Places<'a> {
    pub home: &'a Path,
    pub temp: PathBuf,
    pub windows: bool,
    pub var: &'a dyn Fn(&str) -> Option<String>,
}

/// `a` equals `b` or sits under it, case folded on Windows.
fn within(a: &Path, b: &Path, windows: bool) -> bool {
    if windows {
        Path::new(&a.to_string_lossy().to_lowercase()).starts_with(b.to_string_lossy().to_lowercase())
    } else {
        a.starts_with(b)
    }
}

/// The canonical form of the root typed in Settings; `None` when it is refused by its path.
pub fn normalize_root(raw: &str, places: &Places<'_>) -> Option<PathBuf> {
    let value = agents::expand_home(raw, places.home);
    if value.is_empty() || !Path::new(&value).is_absolute() {
        return None;
    }
    let abs = resolve(Path::new(&value));
    let home = resolve(places.home);
    let windows = places.windows;
    let same = |a: &Path, b: &Path| within(a, b, windows) && within(b, a, windows);
    if abs.parent().is_none() || same(&abs, &home) || within(&home, &abs, windows) {
        return None;
    }
    let temp = resolve(&places.temp);
    let mut temps = vec![temp.clone()];
    temps.extend(std::fs::canonicalize(&temp).ok());
    let (system, shared): (Vec<PathBuf>, &[&str]) = if windows {
        let dirs = ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"];
        (dirs.iter().filter_map(|v| (places.var)(v)).filter(|v| !v.is_empty()).map(|v| resolve(Path::new(&v))).collect(), &[])
    } else {
        temps.extend(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].map(PathBuf::from));
        let system = ["/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/dev", "/proc", "/sys", "/boot", "/private", "/var", "/Applications", "/cores"];
        (system.map(PathBuf::from).to_vec(), &["/Users", "/home", "/Volumes", "/mnt", "/media", "/opt", "/srv", "/root"])
    };
    let refused = temps.iter().chain(&system).any(|folder| within(&abs, folder, windows)) || shared.iter().any(|s| abs == Path::new(s));
    (!refused).then_some(abs)
}

/// The current worktree root, then the past ones the rows still point into.
pub fn disk_roots(db: &Connection, places: &Places<'_>) -> Vec<PathBuf> {
    let filled = |name: &str| (places.var)(name).filter(|v| !v.is_empty());
    let setting: Option<String> = db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get(0)).unwrap_or(None);
    let root = filled("TOPICS_WORKTREES_DIR")
        .map(PathBuf::from)
        .or_else(|| setting.as_deref().filter(|s| !js::trim(s).is_empty()).and_then(|s| normalize_root(s, places)))
        .unwrap_or_else(|| filled("TOPICS_HOME").map(PathBuf::from).unwrap_or_else(|| places.home.join(".topics")).join("worktrees"));
    let mut roots = vec![resolve(&root)];
    let column = |query: &str| -> rusqlite::Result<Vec<String>> {
        db.prepare(query)?.query_map([], |r| Ok(sql::text(r, 0).unwrap_or_default()))?.collect()
    };
    // A store that cannot list leaves the current root alone.
    let (Ok(slugs), Ok(paths)) = (column("SELECT slug FROM projects WHERE archived = 0"), column("SELECT abs_path FROM worktrees ORDER BY updated_at DESC")) else {
        return roots;
    };
    for path in paths {
        let Some(parent) = Path::new(&path).parent() else { continue };
        if !parent.file_name().is_some_and(|n| slugs.iter().any(|s| n == s.as_str())) {
            continue;
        }
        let Some(past) = parent.parent() else { continue };
        if !std::fs::symlink_metadata(past.join(ROOT_SENTINEL)).is_ok_and(|m| m.is_file()) {
            continue;
        }
        let past = resolve(past);
        if !roots.contains(&past) {
            roots.push(past);
        }
    }
    roots
}

/// The body of `GET /api/version`; an absent figure leaves its field out.
pub fn report(version: Value, hostname: &str, memory_mb: Option<u64>, free_gb: Option<f64>, cpu: Option<u64>) -> Value {
    let mut body = Map::new();
    body.insert("version".into(), version);
    body.insert("worktreeStandard".into(), json!(1));
    body.insert("hostname".into(), Value::from(hostname));
    if let Some(mb) = memory_mb {
        body.insert("freeMemoryMb".into(), json!(mb));
    }
    if let Some(gb) = free_gb {
        body.insert("freeDiskGb".into(), js::num(js::round(gb * 10.0) / 10.0));
    }
    if let Some(cpu) = cpu {
        body.insert("cpuBusyPercent".into(), json!(cpu));
    }
    body.insert("resourceReport".into(), json!(1));
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_root_is_refused_by_its_path() {
        let none = |_: &str| None;
        let places = Places { home: Path::new("/home/someone"), temp: PathBuf::from("/tmp"), windows: false, var: &none };
        for refused in ["", "relative", "/", "/home/someone", "/home", "/tmp/x", "/usr/local/x", "~"] {
            assert_eq!(normalize_root(refused, &places), None, "{refused}");
        }
        assert_eq!(normalize_root("~/trees/./a/..", &places), Some(PathBuf::from("/home/someone/trees")));
    }

    #[test]
    fn the_report_keeps_the_order_and_leaves_unmeasured_fields_out() {
        assert_eq!(report(json!("1.2.3"), "box", None, Some(10.04), Some(7)).to_string(), r#"{"version":"1.2.3","worktreeStandard":1,"hostname":"box","freeDiskGb":10,"cpuBusyPercent":7,"resourceReport":1}"#);
    }

    #[test]
    fn the_version_falls_back_to_the_baked_one() {
        assert_eq!(app_version(Path::new("/nowhere"), None, Some("9.9.9")), "9.9.9");
        assert_eq!(app_version(Path::new("/nowhere"), Some(" 1.0 "), None), "1.0");
    }
}
