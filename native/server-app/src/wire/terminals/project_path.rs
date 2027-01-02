//! `resolveProjectPath` of `server/utils.ts`, asked for the folder a paired device
//! wants a terminal in: the boundary of `server-files`, with its refusal logged.

use topics_server_files::{paths, Host};

/// The path as written (resolved) when its REAL path is inside a known project.
pub(super) fn resolve(host: &dyn Host, input: &str) -> Option<String> {
    let found = topics_server_files::project_path(host, input);
    if found.is_none() && !input.is_empty() {
        eprintln!("[Security] Project path denied: {input}");
    }
    found.map(|resolved| paths::text(&resolved))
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
