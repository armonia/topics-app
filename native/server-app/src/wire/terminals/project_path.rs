//! `resolveProjectPath` of `server/utils.ts`, asked for the folder a paired device
//! wants a terminal in. Composed from the public pieces of `server-files`, whose
//! own `project_path` is private: the two must stay the same.

use std::path::PathBuf;

use topics_server_files::{exec, paths, Host};

/// The path as written (resolved) when its REAL path is inside a known project.
pub(super) fn resolve(host: &dyn Host, input: &str) -> Option<String> {
    if input.is_empty() || input.contains('\0') {
        return None;
    }
    let expanded = match input.strip_prefix('~') {
        Some(rest) => {
            let home = exec::home_dir();
            if home.as_os_str().is_empty() {
                return None;
            }
            format!("{}{rest}", paths::text(&home))
        }
        None => input.to_string(),
    };
    let resolved = paths::resolve(&expanded);
    if paths::is_secret(&paths::text(&resolved)) {
        return None;
    }
    // The real path: a link inside a known project must not lead anywhere else.
    let real = paths::real_for_new_entry(&resolved)?;
    if paths::is_secret(&paths::text(&real)) {
        return None;
    }
    let inside = |dirs: Vec<PathBuf>| dirs.iter().any(|dir| paths::is_inside(&real, dir));
    // A list only five seconds old is read again before refusing.
    if !inside(host.project_dirs(false)) && !inside(host.project_dirs(true)) {
        eprintln!("[Security] Project path denied: {input} -> {}", real.display());
        return None;
    }
    Some(paths::text(&resolved))
}

#[cfg(all(test, unix))]
mod tests {
    use topics_server_files::host::ServerHost;

    #[test]
    fn a_folder_is_a_project_one_by_its_real_path() {
        let root = std::env::temp_dir().join(format!("s5-project-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for dir in ["home/known/sub", "home/other"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::os::unix::fs::symlink(root.join("home/other"), root.join("home/known/out")).unwrap();
        let known = root.join("home/known");
        let recorded = known.to_string_lossy().into_owned();
        let host = ServerHost::new(root.join("state"), root.join("data"), root.join("topics"), root.join("home"), move || vec![recorded.clone()]);
        let asked = |path: &str| super::resolve(&host, &root.join(path).to_string_lossy());
        assert!(asked("home/known/sub").is_some());
        assert!(asked("home/known/not-there-yet").is_some());
        assert_eq!(asked("home/other"), None);
        assert_eq!(asked("home/known/out"), None);
        assert_eq!(asked("home/known/../other"), None);
        assert_eq!(super::resolve(&host, ""), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
