//! The way out for the trial of the built app (`scripts/app-trial`): a file that,
//! when it appears, quits the app the way the tray's quit does. A runner has no
//! other quit that is the same on macOS, Windows and Linux. Off without
//! `TOPICS_QUIT_FILE`.

use std::sync::atomic::Ordering;

pub(crate) fn watch(app: tauri::AppHandle) {
    let Some(file) = std::env::var_os("TOPICS_QUIT_FILE").map(std::path::PathBuf::from) else {
        return;
    };
    let _ = std::thread::Builder::new().name("quit-file".into()).spawn(move || {
        while !file.exists() {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        eprintln!("[quit-file] {} is there: quitting", file.display());
        crate::QUITTING.store(true, Ordering::Relaxed);
        app.exit(0);
    });
}
