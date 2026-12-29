//! Pane downloads: staging, delivery into the Downloads folder, and the event
//! and progress queues behind the toolbar's Download menu.

use super::*;

// ── Downloads ────────────────────────────────────────────────────────────────
// wry exposes WKWebView's download delegate via WebviewBuilder::on_download, but
// gives only Requested + Finished (no progress, and on macOS the final path is
// empty). The save path is the one wry proposes (system Downloads folder +
// suggested filename + `(n)` on collision) — see the comment on Requested for why
// rewriting it broke downloads outright. We queue start/done events the client
// drains (browser_take_download_events) to drive the toolbar's Download menu —
// a start spinner then a done check, no %.
#[derive(Clone, Serialize)]
pub(crate) struct DownloadEventMsg {
    pub(crate) kind: String, // "start" | "done"
    pub(crate) id: String,
    pub(crate) url: String,
    pub(crate) filename: String,
    pub(crate) success: bool,
    pub(crate) state: String, // done: "completed" | "interrupted"
    #[serde(rename = "savedPath")]
    pub(crate) saved_path: String,
    /// Empty, or DOWNLOAD_NOTE_FOLDER_DENIED: the client words it.
    pub(crate) note: String,
    // Pane this download belongs to. The queue is a single GLOBAL Vec shared by
    // every open browser webview, so draining it whole (the old behaviour) let
    // whichever pane's Download menu happened to poll first steal every other pane's
    // events. Internal bookkeeping only — not serialized to the client, which
    // already scoped its poll by passing its own contextId.
    #[serde(skip)]
    pub(crate) pane_id: String,
}

pub(crate) static DOWNLOAD_EVENTS: std::sync::Mutex<Vec<DownloadEventMsg>> = std::sync::Mutex::new(Vec::new());
/// A download between its Requested and its Finished.
#[derive(Clone, Debug)]
pub(crate) struct DownloadPending {
    pub(crate) url: String,
    pub(crate) id: i64,
    /// Where WKDownload is writing right now (the staged path on macOS).
    pub(crate) saved: String,
    pub(crate) pane_id: String,
    pub(crate) filename: String,
    /// The folder the finished file is moved into, when it was staged first.
    pub(crate) deliver_to: Option<std::path::PathBuf>,
}

pub(crate) static DOWNLOAD_PENDING: std::sync::Mutex<Vec<DownloadPending>> = std::sync::Mutex::new(Vec::new());
pub(crate) static DOWNLOAD_ID: AtomicI64 = AtomicI64::new(1);

/// `note` of a done event whose file could not be moved into the Downloads
/// folder: the file is complete, but it stayed in the staging folder.
pub(crate) const DOWNLOAD_NOTE_FOLDER_DENIED: &str = "downloads-folder-denied";

// WHY A DOWNLOAD IS STAGED BEFORE IT REACHES ~/Downloads (card 1d74f506).
//
// On macOS the Downloads folder is TCC protected, and the app is signed ad hoc:
// every new build is a new identity, so the first download after an update asks
// "allow access to the Downloads folder?" again. WebKit asks while issuing the
// sandbox extension for the destination, INSIDE the completion handler wry calls
// on the main thread, and the call blocks until the dialog is answered. Measured
// with a wry 0.57.1 probe: the main thread parked in `_sandbox_extension_issue`,
// tccd logged AUTHREQ_PROMPTING for SystemPolicyDownloadsFolder, no Finished ever
// came, and the same probe writing to /tmp finished in under a second. So the
// download menu spun forever and the file never arrived.
//
// WebKit therefore writes into a folder of the app's own, which needs no
// permission, and the finished file is moved into Downloads off the main
// thread. A pending or refused permission now costs a background thread, never
// the UI, and a refusal ends as a done event that says where the file is.

/// Per-download staging folder: one folder per id, so two downloads with the
/// same name never collide (WKDownload refuses to overwrite).
pub(crate) fn download_staging_dir(root: &std::path::Path, id: i64) -> std::path::PathBuf {
    root.join("downloads-staging").join(id.to_string())
}

/// Point `destination` into the staging folder `staging`, keeping the file
/// name wry proposed. Returns the folder the file has to be delivered to, or
/// None when staging is not possible (the destination is left untouched).
pub(crate) fn stage_download_destination(
    staging: &std::path::Path,
    destination: &mut std::path::PathBuf,
) -> Option<std::path::PathBuf> {
    let name = destination.file_name()?.to_os_string();
    let deliver_to = destination.parent()?.to_path_buf();
    std::fs::create_dir_all(staging).ok()?;
    *destination = staging.join(name);
    Some(deliver_to)
}

/// First free `name`, `name (1).ext`, `name (2).ext`... in `dir`: the same
/// rule wry applies when it proposes a destination.
pub(crate) fn free_download_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let (base, ext) = name
        .split_once('.')
        .map(|(b, e)| (b.to_string(), format!(".{e}")))
        .unwrap_or_else(|| (name.to_string(), String::new()));
    let mut candidate = dir.join(name);
    let mut counter = 1;
    while candidate.symlink_metadata().is_ok() {
        candidate = dir.join(format!("{base} ({counter}){ext}"));
        counter += 1;
    }
    candidate
}

/// Move a finished staged file into `dir`. Rename first (same volume, atomic);
/// copy and remove when the two folders sit on different volumes.
pub(crate) fn deliver_download(staged: &std::path::Path, dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    let name = staged
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".to_string());
    let target = free_download_path(dir, &name);
    if std::fs::rename(staged, &target).is_err() {
        std::fs::copy(staged, &target)?;
        let _ = std::fs::remove_file(staged);
    }
    if let Some(folder) = staged.parent() {
        // Only the per-id folder, and only when empty: remove_dir refuses otherwise.
        let _ = std::fs::remove_dir(folder);
    }
    Ok(target)
}

/// Push a download event, bounded like every per-pane queue in this file.
pub(crate) fn push_download_event(msg: DownloadEventMsg) {
    let mut v = DOWNLOAD_EVENTS.lock().unwrap_or_else(|e| e.into_inner());
    if v.len() >= 64 {
        let overflow = v.len() - 63;
        v.drain(0..overflow);
    }
    v.push(msg);
}

/// The Finished path: match the pending entry, deliver the staged file, queue
/// the done event. It may block on the file move (a permission dialog), so the
/// webview callback runs it on its own thread, never on the main one.
pub(crate) fn finish_download(url: &str, success: bool, fallback_pane: &str) {
    let pending = {
        let mut p = DOWNLOAD_PENDING.lock().unwrap_or_else(|e| e.into_inner());
        p.iter().position(|d| d.url == url).map(|pos| p.remove(pos))
    };
    let Some(d) = pending else {
        push_download_event(DownloadEventMsg {
            kind: "done".into(),
            id: DOWNLOAD_ID.fetch_add(1, Ordering::SeqCst).to_string(),
            url: url.to_string(),
            filename: String::new(),
            success,
            state: if success { "completed".into() } else { "interrupted".into() },
            saved_path: String::new(),
            note: String::new(),
            pane_id: fallback_pane.to_string(),
        });
        return;
    };
    let mut saved = d.saved.clone();
    let mut note = String::new();
    if success {
        if let Some(dir) = &d.deliver_to {
            match deliver_download(std::path::Path::new(&d.saved), dir) {
                Ok(target) => saved = target.to_string_lossy().to_string(),
                Err(e) => {
                    eprintln!("[download] {} not moved into {}: {e}", d.saved, dir.display());
                    note = DOWNLOAD_NOTE_FOLDER_DENIED.to_string();
                }
            }
        }
    }
    let filename = std::path::Path::new(&saved)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or(d.filename);
    push_download_event(DownloadEventMsg {
        kind: "done".into(),
        id: d.id.to_string(),
        url: d.url,
        filename,
        success,
        state: if success { "completed".into() } else { "interrupted".into() },
        saved_path: saved,
        note,
        pane_id: d.pane_id,
    });
}

/// Drain queued download start/done events for `id`'s Download menu to apply.
/// Scoped to that pane — other panes' events stay queued for their own poll.
// ENGINES: wkwebview, webview2, webkitgtk - portable: the wry download handler feeds this queue on the three engines.
#[tauri::command]
pub(crate) fn browser_take_download_events(id: String) -> Vec<DownloadEventMsg> {
    match DOWNLOAD_EVENTS.lock() {
        Ok(mut v) => {
            let (mine, rest): (Vec<_>, Vec<_>) = v.drain(..).partition(|e| e.pane_id == id);
            *v = rest;
            mine
        }
        Err(_) => Vec::new(),
    }
}

/// Live byte counts for this pane's in-flight downloads, so the Download menu can
/// show progress instead of an indeterminate spinner until the file lands.
///
/// wry surfaces Requested and Finished and NOTHING in between: no progress
/// callback, no total. What Requested does give us is the destination path, and
/// WKDownload writes to that path progressively, so the file's own size on disk
/// is the received byte count. No second request to the server, which is what
/// rules out the obvious alternative of a HEAD to read Content-Length: a download
/// URL is often single-use or non-idempotent, and asking twice can spend it.
///
/// The total is the hard half, and this is the honest state of it. WebKit knows
/// `expectedContentLength` but never hands it to wry's callback, so we try to
/// read it back off the FILE: macOS tags a file being downloaded with the
/// `com.apple.progress.fractionCompleted` extended attribute (the one Finder's
/// progress pie is drawn from), and received / fraction recovers the total.
/// That attribute is OPPORTUNISTIC — it is not part of any WKDownload contract.
/// When it is missing (chunked response, non-macOS, a WebKit that stops writing
/// it) `total` stays -1 and the client shows transferred bytes. A made-up
/// percentage would be worse than no percentage.
#[derive(Clone, Serialize)]
pub(crate) struct DownloadProgressMsg {
    pub(crate) id: String,
    pub(crate) received: i64,
    pub(crate) total: i64,
}

// ENGINES: wkwebview, webview2, webkitgtk - portable: stats the files the wry download handler recorded.
#[tauri::command]
pub(crate) fn browser_download_progress(id: String) -> Vec<DownloadProgressMsg> {
    // Copy out under the lock, then stat: a filesystem call per pending download
    // must not be made while holding a mutex the download callbacks also take.
    let pending: Vec<(i64, String)> = match DOWNLOAD_PENDING.lock() {
        Ok(p) => p
            .iter()
            .filter(|d| d.pane_id == id)
            .map(|d| (d.id, d.saved.clone()))
            .collect(),
        Err(_) => return Vec::new(),
    };
    pending
        .into_iter()
        .map(|(did, saved)| {
            let received = std::fs::metadata(&saved).map(|m| m.len() as i64).unwrap_or(-1);
            DownloadProgressMsg {
                id: did.to_string(),
                received,
                total: download_total_bytes(&saved, received),
            }
        })
        .collect()
}

/// Total size of the download at `path`, or -1 when it cannot be known without
/// asking the server again. See browser_download_progress for why we do not ask.
pub(crate) fn download_total_bytes(path: &str, received: i64) -> i64 {
    #[cfg(target_os = "macos")]
    if received > 0 {
        if let Some(f) = progress_fraction_xattr(path) {
            // 1.0 or beyond means the write finished, so what is on disk IS the
            // total; at or below 0 the attribute carries no information at all
            // and dividing by it would invent a number.
            if f >= 1.0 {
                return received;
            }
            if f > 0.0 {
                return (received as f64 / f).round() as i64;
            }
        }
    }
    let _ = (path, received);
    -1
}

/// Read `com.apple.progress.fractionCompleted` off `path` as a raw double.
/// None when the attribute is absent or is not the 8 bytes we expect, which is
/// the case this must fail cleanly in: the attribute is a Finder convention, not
/// a guarantee, so an unexpected payload means "unknown", never a guess.
#[cfg(target_os = "macos")]
pub(crate) fn progress_fraction_xattr(path: &str) -> Option<f64> {
    use std::ffi::CString;
    extern "C" {
        fn getxattr(
            path: *const std::os::raw::c_char,
            name: *const std::os::raw::c_char,
            value: *mut std::ffi::c_void,
            size: usize,
            position: u32,
            options: std::os::raw::c_int,
        ) -> isize;
    }
    let p = CString::new(path).ok()?;
    let name = CString::new("com.apple.progress.fractionCompleted").ok()?;
    let mut buf = [0u8; 8];
    let got = unsafe {
        getxattr(
            p.as_ptr(),
            name.as_ptr(),
            buf.as_mut_ptr() as *mut std::ffi::c_void,
            buf.len(),
            0,
            0,
        )
    };
    if got != 8 {
        return None;
    }
    let f = f64::from_le_bytes(buf);
    if f.is_finite() {
        Some(f)
    } else {
        None
    }
}
