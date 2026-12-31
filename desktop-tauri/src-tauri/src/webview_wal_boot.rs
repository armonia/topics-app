//! Runs the WAL guard (`webview_wal.rs`) at launch, before the first webview.
//!
//! A plugin because of WHEN plugins are set up: after the single-instance one,
//! which ends a duplicate launch there and then, and before the windows of the
//! config are built, which is what opens the database.

/// WebKit's file, so macOS: elsewhere the plugin does nothing.
#[cfg(target_os = "macos")]
#[path = "webview_wal.rs"]
mod webview_wal;

#[cfg(target_os = "macos")]
pub use mac::plugin;

#[cfg(not(target_os = "macos"))]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("webview-wal").build()
}

#[cfg(target_os = "macos")]
mod mac {
    use super::webview_wal::{self, Outcome};
    use std::io::Write;
    use std::path::Path;
    use tauri::{Manager, Runtime};

    const DEFAULT_LIMIT_MB: u64 = 200;
    const LIMIT_ENV: &str = "TOPICS_WEBVIEW_WAL_LIMIT_MB";
    /// `{"walLimitMb": 200}` in the app config folder. An app started from the Dock
    /// gets no environment, so the file is the way a person changes the limit.
    const LIMIT_FILE: &str = "webview-storage.json";

    /// The limit in bytes, or `None` when it is set to 0 (guard off).
    fn limit_bytes(env: Option<String>, config_dir: Option<&Path>) -> Option<u64> {
        let from_file = || {
            let text = std::fs::read_to_string(config_dir?.join(LIMIT_FILE)).ok()?;
            serde_json::from_str::<serde_json::Value>(&text).ok()?.get("walLimitMb")?.as_u64()
        };
        let mb = env.and_then(|v| v.trim().parse().ok()).or_else(from_file).unwrap_or(DEFAULT_LIMIT_MB);
        (mb > 0).then(|| mb.saturating_mul(1024 * 1024))
    }

    fn log(line: &str) {
        eprintln!("[webview-wal] {line}");
        let Some(home) = std::env::var_os("HOME") else { return };
        let path = Path::new(&home).join("Library/Logs/Topics-webview-wal.log");
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "[epoch {at}] {line}");
        }
    }

    fn run(identifier: &str, config_dir: Option<&Path>) {
        let Some(limit) = limit_bytes(std::env::var(LIMIT_ENV).ok(), config_dir) else { return };
        let Some(home) = std::env::var_os("HOME") else { return };
        let root = Path::new(&home).join("Library/WebKit").join(identifier).join("WebsiteData/Default");
        for db in webview_wal::find_databases(&root) {
            let started = std::time::Instant::now();
            match webview_wal::guard_database(&db, limit) {
                Outcome::UnderLimit => {}
                outcome => log(&format!("{} in {:?}: {outcome:?}", db.display(), started.elapsed())),
            }
        }
    }

    pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
        tauri::plugin::Builder::new("webview-wal")
            .setup(|app, _| {
                let identifier = app.config().identifier.clone();
                let config_dir = app.path().app_config_dir().ok();
                // Never in the way of the launch: a panic here is logged and left behind.
                if std::panic::catch_unwind(|| run(&identifier, config_dir.as_deref())).is_err() {
                    log("the guard panicked, launching anyway");
                }
                Ok(())
            })
            .build()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn limit_comes_from_env_then_file_then_default() {
            let dir = std::env::temp_dir().join(format!("wal-limit-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            assert_eq!(limit_bytes(None, Some(&dir)), Some(200 * 1024 * 1024));
            std::fs::write(dir.join(LIMIT_FILE), r#"{"walLimitMb": 50}"#).unwrap();
            assert_eq!(limit_bytes(None, Some(&dir)), Some(50 * 1024 * 1024));
            assert_eq!(limit_bytes(Some("10".into()), Some(&dir)), Some(10 * 1024 * 1024));
            assert_eq!(limit_bytes(Some("0".into()), Some(&dir)), None);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
