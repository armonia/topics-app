use super::*;
use std::path::{Path, PathBuf};

/// A fresh folder per test: the queues are process-global, so every test
/// also uses its own pane id and URL.
fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dl-finish-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("Downloads")).unwrap();
    dir
}

/// What the Requested callback does: stage, write the bytes WKDownload
/// would write, register the pending entry.
fn requested(root: &Path, id: i64, url: &str, pane: &str, name: &str) -> String {
    let mut destination = root.join("Downloads").join(name);
    let deliver_to = stage_download_destination(&download_staging_dir(root, id), &mut destination);
    assert_eq!(deliver_to.as_deref(), Some(root.join("Downloads").as_path()));
    std::fs::write(&destination, b"payload").unwrap();
    let saved = destination.to_string_lossy().to_string();
    DOWNLOAD_PENDING.lock().unwrap().push(DownloadPending {
        url: url.into(),
        id,
        saved: saved.clone(),
        pane_id: pane.into(),
        filename: name.into(),
        deliver_to,
    });
    saved
}

#[test]
fn finished_delivers_the_file_into_downloads_and_reports_where() {
    let root = scratch("ok");
    let staged = requested(&root, 9001, "https://x.test/report.zip", "pane-ok", "report.zip");
    assert!(!staged.starts_with(&*root.join("Downloads").to_string_lossy()));
    finish_download("https://x.test/report.zip", true, "pane-ok");
    let ev = browser_take_download_events("pane-ok".into());
    assert_eq!(ev.len(), 1);
    let done = &ev[0];
    assert_eq!((done.kind.as_str(), done.success, done.state.as_str()), ("done", true, "completed"));
    let final_path = root.join("Downloads").join("report.zip");
    assert_eq!(done.saved_path, final_path.to_string_lossy());
    assert_eq!(done.filename, "report.zip");
    assert!(done.note.is_empty());
    assert_eq!(std::fs::read(&final_path).unwrap(), b"payload");
    assert!(!download_staging_dir(&root, 9001).exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_name_already_in_downloads_gets_a_counter() {
    let root = scratch("dup");
    std::fs::write(root.join("Downloads").join("report.zip"), b"old").unwrap();
    requested(&root, 9002, "https://x.test/dup.zip", "pane-dup", "report.zip");
    finish_download("https://x.test/dup.zip", true, "pane-dup");
    let ev = browser_take_download_events("pane-dup".into());
    assert!(ev[0].saved_path.ends_with("report (1).zip"));
    assert_eq!(std::fs::read(root.join("Downloads").join("report.zip")).unwrap(), b"old");
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn a_refused_downloads_folder_ends_the_spinner_and_says_where_the_file_is() {
    use std::os::unix::fs::PermissionsExt;
    let root = scratch("denied");
    let downloads = root.join("Downloads");
    let staged = requested(&root, 9003, "https://x.test/denied.pdf", "pane-denied", "denied.pdf");
    std::fs::set_permissions(&downloads, std::fs::Permissions::from_mode(0o555)).unwrap();
    finish_download("https://x.test/denied.pdf", true, "pane-denied");
    std::fs::set_permissions(&downloads, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ev = browser_take_download_events("pane-denied".into());
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0].state, "completed");
    assert_eq!(ev[0].note, DOWNLOAD_NOTE_FOLDER_DENIED);
    assert_eq!(ev[0].saved_path, staged);
    assert!(Path::new(&staged).exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_failed_download_is_interrupted_and_not_moved() {
    let root = scratch("fail");
    let staged = requested(&root, 9004, "https://x.test/fail.bin", "pane-fail", "fail.bin");
    finish_download("https://x.test/fail.bin", false, "pane-fail");
    let ev = browser_take_download_events("pane-fail".into());
    assert_eq!((ev[0].success, ev[0].state.as_str()), (false, "interrupted"));
    assert_eq!(ev[0].saved_path, staged);
    assert!(!root.join("Downloads").join("fail.bin").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_finished_without_its_request_still_closes_an_entry() {
    finish_download("https://x.test/orphan", true, "pane-orphan");
    let ev = browser_take_download_events("pane-orphan".into());
    assert_eq!(ev.len(), 1);
    assert_eq!((ev[0].kind.as_str(), ev[0].state.as_str()), ("done", "completed"));
}
