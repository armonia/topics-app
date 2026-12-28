//! Deleting means moving to the trash (`server/lib/trash.ts`). Never `rm`.

use std::path::{Path, PathBuf};

use crate::exec::{self, Run};

/// Absolute paths: under launchd the PATH is minimal.
const SYSTEM_TRASH: [(&str, Option<&str>); 4] = [
    ("/usr/bin/trash", None),
    ("/usr/bin/gio", Some("trash")),
    ("/usr/local/bin/trash", None),
    ("/opt/homebrew/bin/trash", None),
];

fn system_trash(target: &Path) -> Option<Result<(), String>> {
    for (bin, verb) in SYSTEM_TRASH {
        if !Path::new(bin).exists() {
            continue;
        }
        let target = target.to_string_lossy();
        let argv: Vec<&str> = [Some(bin), verb, Some(&*target)].into_iter().flatten().collect();
        let Ok(done) = exec::run(&argv, Run::default(), exec::WRITE) else { continue };
        let name = Path::new(bin).file_name().unwrap_or_default().to_string_lossy().into_owned();
        return Some(match done.code {
            Some(0) => Ok(()),
            _ if done.timed_out => Err(format!("{name} non ha risposto in tempo")),
            code if done.stderr.trim().is_empty() => Err(format!("{name} è uscito con {}", code.unwrap_or(-1))),
            _ => Err(done.stderr.trim().to_owned()),
        });
    }
    None
}

fn trash_root() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)?;
    if cfg!(target_os = "macos") {
        return Some(home.join(".Trash"));
    }
    let base = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".local/share"));
    Some(base.join("Trash"))
}

fn free_name(dir: &Path, name: &str) -> String {
    if !dir.join(name).exists() {
        return name.to_owned();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    (2..1000)
        .map(|i| format!("{stem} {i}{ext}"))
        .find(|candidate| !dir.join(candidate).exists())
        .unwrap_or_else(|| format!("{stem} {}-{}{ext}", std::process::id(), now_ms()))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// `YYYY-MM-DDTHH:MM:SS`, UTC (civil from days, Howard Hinnant's algorithm).
fn iso_seconds() -> String {
    let secs = (now_ms() / 1000) as i64;
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}", rest / 3600, rest / 60 % 60, rest % 60)
}

/// Whether somebody can see and empty a Trash here. A headless Linux has the XDG
/// path but nobody to open it: folders moved there would fill the disk unseen. The
/// folder already in use, or a desktop session, says there is one. The e2e server
/// says no: its folders must not fill the Trash of whoever runs it.
pub fn has_trash(env: &dyn Fn(&str) -> Option<String>) -> bool {
    let set = |name: &str| env(name).filter(|v| !v.is_empty());
    if env("TOPICS_E2E").as_deref() == Some("1") {
        return false;
    }
    if cfg!(target_os = "macos") {
        return true;
    }
    if !cfg!(target_os = "linux") {
        return false;
    }
    let Some(home) = set("HOME") else { return false };
    let base = set("XDG_DATA_HOME").map_or_else(|| Path::new(&home).join(".local/share"), PathBuf::from);
    base.join("Trash").exists() || ["XDG_CURRENT_DESKTOP", "DISPLAY", "WAYLAND_DISPLAY"].iter().any(|name| set(name).is_some())
}

/// The move by hand into a Trash folder given by the caller; `xdg` is the Linux
/// layout (`files/` and `info/`), else a flat folder as on macOS.
pub fn move_to_trash_dir(target: &Path, root: &Path, xdg: bool) -> Result<(), String> {
    let files = if xdg { root.join("files") } else { root.to_path_buf() };
    let moved = std::fs::create_dir_all(&files).and_then(|_| {
        let name = free_name(&files, &target.file_name().unwrap_or_default().to_string_lossy());
        std::fs::rename(target, files.join(&name)).map(|_| name)
    });
    match moved {
        Ok(name) => {
            if xdg {
                // The file is already safe: a missing .trashinfo only hides "restore".
                let info = root.join("info");
                let _ = std::fs::create_dir_all(&info).and_then(|_| {
                    std::fs::write(info.join(format!("{name}.trashinfo")), format!("[Trash Info]\nPath={}\nDeletionDate={}\n", target.display(), iso_seconds()))
                });
            }
            Ok(())
        }
        Err(error) => Err(format!("Non sono riuscito a spostarlo nel cestino: {error}")),
    }
}

pub fn move_to_trash(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Err("Il file non esiste".into());
    }
    if let Some(done) = system_trash(path) {
        return done;
    }
    let root = trash_root().ok_or("Nessun cestino disponibile su questo sistema")?;
    move_to_trash_dir(path, &root, !cfg!(target_os = "macos"))
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn a_desktop_session_is_what_allows_a_trash_that_does_not_exist_yet() {
        let with = |extra: Option<&'static str>| {
            move |name: &str| match name {
                "HOME" => Some("/nowhere".to_string()),
                n if Some(n) == extra => Some("yes".to_string()),
                _ => None,
            }
        };
        assert!(!has_trash(&with(None)));
        for name in ["XDG_CURRENT_DESKTOP", "DISPLAY", "WAYLAND_DISPLAY"] {
            assert!(has_trash(&with(Some(name))), "{name}");
        }
    }
}
