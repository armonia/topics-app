//! Background update: download and swap while the app keeps running, relaunch
//! only once the person has been away long enough (card fb689cd0).
//!
//! Two decisions live here and nowhere else:
//!   1. STAGE: fetch the signed release and install it over the bundle on disk.
//!      The running process is not touched, so no window closes.
//!   2. RELAUNCH: restart into the staged version when the machine has seen no
//!      input for `idle_minutes` (a setting, default 10, 0 = never on its own).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::server_launch::UPDATING;
use crate::sidecar_boot::{log_hot_reload_decision, user_config_dir, BUNDLE_IDENTIFIER};

/// Default minutes of inactivity before a staged update relaunches the app.
pub(crate) const DEFAULT_IDLE_MINUTES: u32 = 10;
const SETTINGS_FILE: &str = "updater-settings.json";
const BOOT_DELAY: Duration = Duration::from_secs(30);
const RECHECK: Duration = Duration::from_secs(6 * 60 * 60);
const TICK: Duration = Duration::from_secs(30);

static IDLE_MINUTES: AtomicU32 = AtomicU32::new(DEFAULT_IDLE_MINUTES);
static LAST_ACTIVITY: AtomicU64 = AtomicU64::new(0);
static STAGING: AtomicBool = AtomicBool::new(false);
static STAGED: Mutex<Option<String>> = Mutex::new(None);

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Version of the update already on disk and waiting for a relaunch, if any.
pub(crate) fn staged_version() -> Option<String> {
    STAGED.lock().ok().and_then(|g| g.clone())
}

/// The installed release shell is the only one that updates by itself: a
/// debug build is a developer's own compile and is never swapped for CI's.
/// `TOPICS_AUTO_UPDATE` forces it either way.
pub(crate) fn background_update_enabled() -> bool {
    // On Windows `install()` runs the installer and exits the process, which
    // would close the window; only the macOS swap leaves the app running.
    if !cfg!(target_os = "macos") {
        return false;
    }
    if let Ok(v) = std::env::var("TOPICS_AUTO_UPDATE") {
        match v.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => return true,
            "0" | "false" | "no" | "off" => return false,
            _ => {}
        }
    }
    !cfg!(debug_assertions)
}

/// May a staged update relaunch now? `threshold_minutes == 0` means never.
pub(crate) fn idle_long_enough(idle_secs: u64, threshold_minutes: u32) -> bool {
    threshold_minutes > 0 && idle_secs >= u64::from(threshold_minutes) * 60
}

/// Seconds since the last input anywhere on the machine, falling back to the
/// last activity the webview reported where the OS gives no answer.
fn idle_seconds() -> u64 {
    let reported = now_secs().saturating_sub(LAST_ACTIVITY.load(Ordering::Relaxed));
    #[cfg(target_os = "macos")]
    {
        // kCGEventSourceStateCombinedSessionState = 0, kCGAnyInputEventType = !0
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
        }
        let os = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
        if os.is_finite() && os >= 0.0 {
            return (os as u64).min(reported);
        }
    }
    reported
}

fn settings_path() -> Option<std::path::PathBuf> {
    user_config_dir().map(|d| d.join(BUNDLE_IDENTIFIER).join(SETTINGS_FILE))
}

pub(crate) fn load_settings() {
    let minutes = settings_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("idleMinutes").and_then(|x| x.as_u64()))
        .map(|m| m.min(24 * 60) as u32)
        .unwrap_or(DEFAULT_IDLE_MINUTES);
    IDLE_MINUTES.store(minutes, Ordering::Relaxed);
    LAST_ACTIVITY.store(now_secs(), Ordering::Relaxed);
}

/// Download and swap the bundle, leaving the running process alone. Returns
/// once the new version is on disk and recorded as staged.
pub(crate) async fn stage(update: &tauri_plugin_updater::Update) -> Result<(), String> {
    if STAGING.swap(true, Ordering::SeqCst) {
        return Err("a download is already running".into());
    }
    let result = async {
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
        // On Windows the installer ends the server and then this process: not a failure of the server.
        UPDATING.store(true, Ordering::SeqCst);
        let installed = update.install(bytes).map_err(|e| e.to_string());
        UPDATING.store(false, Ordering::SeqCst);
        installed
    }
    .await;
    STAGING.store(false, Ordering::SeqCst);
    result?;
    if let Ok(mut g) = STAGED.lock() {
        *g = Some(update.version.clone());
    }
    Ok(())
}

pub(crate) fn spawn(app: tauri::AppHandle) {
    load_settings();
    let checker = app.clone();
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_updater::UpdaterExt;
        sleep_async(BOOT_DELAY).await;
        loop {
            if staged_version().is_none() {
                match checker.updater() {
                    Ok(updater) => match updater.check().await {
                        Ok(Some(update)) => {
                            let v = update.version.clone();
                            log_hot_reload_decision(&format!("auto-update: staging {v}"));
                            match stage(&update).await {
                                Ok(()) => log_hot_reload_decision(&format!(
                                    "auto-update: {v} on disk, relaunch waits for idle"
                                )),
                                Err(e) => log_hot_reload_decision(&format!(
                                    "auto-update: staging {v} failed ({e})"
                                )),
                            }
                        }
                        Ok(None) => log_hot_reload_decision("auto-update: up to date"),
                        Err(e) => log_hot_reload_decision(&format!("auto-update: check failed ({e})")),
                    },
                    Err(e) => log_hot_reload_decision(&format!("auto-update: no updater ({e})")),
                }
            }
            // Wait out the recheck period, relaunching as soon as idle allows.
            let mut waited = Duration::ZERO;
            while waited < RECHECK {
                sleep_async(TICK).await;
                waited += TICK;
                if let Some(v) = staged_version() {
                    if idle_long_enough(idle_seconds(), IDLE_MINUTES.load(Ordering::Relaxed)) {
                        log_hot_reload_decision(&format!("auto-update: idle, relaunching into {v}"));
                        checker.restart();
                    }
                }
            }
        }
    });
}

async fn sleep_async(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

/// The webview reports input here, throttled on its side.
#[tauri::command]
pub(crate) fn updater_note_activity() {
    LAST_ACTIVITY.store(now_secs(), Ordering::Relaxed);
}

#[tauri::command]
pub(crate) fn updater_get_idle_minutes() -> u32 {
    IDLE_MINUTES.load(Ordering::Relaxed)
}

#[tauri::command]
pub(crate) fn updater_set_idle_minutes(minutes: u32) -> Result<(), String> {
    let minutes = minutes.min(24 * 60);
    let path = settings_path().ok_or("no config dir")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::json!({ "idleMinutes": minutes }).to_string())
        .map_err(|e| e.to_string())?;
    IDLE_MINUTES.store(minutes, Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::idle_long_enough;

    #[test]
    fn relaunches_only_after_the_threshold() {
        assert!(!idle_long_enough(599, 10));
        assert!(idle_long_enough(600, 10));
    }

    #[test]
    fn zero_minutes_never_relaunches() {
        assert!(!idle_long_enough(u64::MAX, 0));
    }
}
