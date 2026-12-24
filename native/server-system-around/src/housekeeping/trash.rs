//! `lib/trash.ts`: deleting means moving to the trash, never `rm`.
//!
//! `topics_server_files` carries a private copy that only says ok or an error;
//! here are the parts the cleanups and their tests need: where it went, the
//! manual path alone, the names.

use std::path::{Path, PathBuf};

use serde::Serialize;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_files::{exec, paths};

/// Absolute paths: under launchd the PATH is minimal.
const SYSTEM_TRASH: [(&str, Option<&str>); 4] = [
    ("/usr/bin/trash", None),
    ("/usr/bin/gio", Some("trash")),
    ("/usr/local/bin/trash", None),
    ("/opt/homebrew/bin/trash", None),
];

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TrashResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl TrashResult {
    fn refused(error: String) -> Self {
        TrashResult { error: Some(error), ..Default::default() }
    }
}

/// The trash folder of this user, if the system has one.
pub fn home_trash_dir(platform: &str, home: Option<&str>, xdg_data_home: Option<&str>) -> Option<PathBuf> {
    let home = Path::new(home.filter(|h| !h.is_empty())?);
    if platform == "darwin" {
        return Some(paths::join(home, ".Trash"));
    }
    let base = xdg_data_home.filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| paths::join(home, ".local/share"));
    Some(paths::join(&base, "Trash"))
}

/// A free name inside the trash folder.
pub fn unique_trash_name(dir: &Path, name: &str, exists: impl Fn(&Path) -> bool) -> String {
    if !exists(&dir.join(name)) {
        return name.to_owned();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    (2..1000)
        .map(|i| format!("{stem} {i}{ext}"))
        .find(|candidate| !exists(&dir.join(candidate)))
        .unwrap_or_else(|| format!("{stem} {}-{}{ext}", std::process::id(), now_ms()))
}

/// The manual move, into a given trash root. `xdg` adds `files/` and `info/`.
pub fn move_to_trash_dir(path: &Path, root: &Path, xdg: bool) -> TrashResult {
    let target = paths::resolve(path);
    let files = if xdg { root.join("files") } else { root.to_path_buf() };
    let moved = std::fs::create_dir_all(&files).and_then(|_| {
        let base = target.file_name().unwrap_or_default().to_string_lossy();
        let name = unique_trash_name(&files, &base, |p| p.exists());
        let dest = files.join(&name);
        std::fs::rename(&target, &dest).map(|_| (name, dest))
    });
    match moved {
        Ok((name, dest)) => {
            if xdg {
                // The file is already safe: a missing `.trashinfo` only hides "restore".
                let info = root.join("info");
                let at = iso_time(now_ms());
                let at = at.split('.').next().unwrap_or(&at);
                let _ = std::fs::create_dir_all(&info).and_then(|_| {
                    std::fs::write(info.join(format!("{name}.trashinfo")), format!("[Trash Info]\nPath={}\nDeletionDate={at}\n", target.display()))
                });
            }
            TrashResult { ok: true, via: Some("manual"), target: Some(dest.to_string_lossy().into_owned()), error: None }
        }
        Err(error) => {
            let extra = if error.kind() == std::io::ErrorKind::CrossesDevices { " (il file è su un altro disco: svuotalo dal Finder)" } else { "" };
            TrashResult {
                error: Some(format!("Non sono riuscito a spostarlo nel cestino: {error}{extra}")),
                target: target.parent().map(|p| p.to_string_lossy().into_owned()),
                ..Default::default()
            }
        }
    }
}

fn system_trash(target: &Path) -> Option<TrashResult> {
    for (bin, verb) in SYSTEM_TRASH {
        if !Path::new(bin).exists() {
            continue;
        }
        let target = target.to_string_lossy();
        let argv: Vec<&str> = [Some(bin), verb, Some(&*target)].into_iter().flatten().collect();
        let Ok(done) = exec::run(&argv, exec::Run::default(), exec::WRITE) else { continue };
        let name = Path::new(bin).file_name().unwrap_or_default().to_string_lossy().into_owned();
        return Some(match done.code {
            Some(0) => TrashResult { ok: true, via: Some("system"), ..Default::default() },
            _ if done.timed_out => TrashResult::refused(format!("{name} non ha risposto in tempo")),
            code if done.stderr.trim().is_empty() => TrashResult::refused(format!("{name} è uscito con {}", code.unwrap_or(-1))),
            _ => TrashResult::refused(done.stderr.trim().to_owned()),
        });
    }
    None
}

/// Moves a path to the trash. `system: false` skips the trash binaries (tests).
/// No containment check: the caller has already resolved and bounded the path.
pub fn move_to_trash(path: &Path, system: bool) -> TrashResult {
    let target = paths::resolve(path);
    if !target.exists() {
        return TrashResult::refused("Il file non esiste".into());
    }
    if system {
        if let Some(done) = system_trash(&target) {
            return done;
        }
    }
    let var = |name: &str| std::env::var(name).ok();
    let platform = if cfg!(target_os = "macos") { "darwin" } else if cfg!(windows) { "win32" } else { "linux" };
    let Some(root) = home_trash_dir(platform, var("HOME").as_deref(), var("XDG_DATA_HOME").as_deref()) else {
        return TrashResult::refused("Nessun cestino disponibile su questo sistema".into());
    };
    move_to_trash_dir(&target, &root, platform != "darwin")
}
