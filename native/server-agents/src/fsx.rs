//! Files as the Node calls of the routes read and write them.

use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// `readFileSync(path, "utf8")`.
pub fn text(path: &Path) -> std::io::Result<String> {
    std::fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// `JSON.parse(readFileSync(path))`; `None` where Bun would throw.
pub fn json(path: &Path) -> Option<Value> {
    serde_json::from_str(&text(path).ok()?).ok()
}

/// `path.join`: separators collapsed, `.` and `..` resolved.
pub fn join(base: &Path, more: &str) -> PathBuf {
    let mut out = PathBuf::new();
    let more = Path::new(more);
    for part in base.components().chain(more.components().filter(|c| !matches!(c, Component::RootDir | Component::Prefix(_)))) {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// `new Date().toISOString()`.
pub fn iso(now: SystemTime) -> String {
    let millis = now.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) as i64;
    let (days, rest) = (millis.div_euclid(86_400_000), millis.rem_euclid(86_400_000));
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let (h, m, s, ms) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000);
    format!("{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

/// `safeWrite` of `server/agents/config-files.ts`: backup, then atomic write.
pub fn safe_write(file: &Path, data: &str, home: &Path) -> std::io::Result<()> {
    let backups = home.join("backups");
    std::fs::create_dir_all(&backups)?;
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if file.exists() {
        let stamp = iso(SystemTime::now()).replace([':', '.'], "-");
        std::fs::copy(file, backups.join(format!("{name}.{stamp}")))?;
    }
    let tmp = file.with_file_name(format!("{name}.tmp-{}", std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn stamps_as_to_iso_string_does() {
        assert_eq!(iso(UNIX_EPOCH + Duration::from_millis(1_767_323_045_007)), "2026-01-02T03:04:05.007Z");
    }

    #[test]
    fn joins_as_node_does() {
        assert_eq!(join(Path::new("/a/b"), "../c/./d"), PathBuf::from("/a/c/d"));
        assert_eq!(join(Path::new("/a"), "/b"), PathBuf::from("/a/b"));
    }
}
