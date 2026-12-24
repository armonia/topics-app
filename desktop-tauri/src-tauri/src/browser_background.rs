//! Keeping a pane's page "visible" while nobody is looking at the app.
//!
//! A card tab hosted in the background (client `backgroundPaneHost`) lives in a
//! view parked off-screen. WebKit ignores the rect, but two things still freeze
//! the page when Topics is behind other windows or the screen is locked: window
//! occlusion detection turns it `hidden`, and App Nap stops its timers and the
//! executor socket. This command switches both off for as long as the hold lasts.

/// `NSActivityUserInitiated` without `NSActivityIdleSystemSleepDisabled`: no App
/// Nap, but the Mac still goes to sleep on its own.
#[cfg(target_os = "macos")]
const ACTIVITY_OPTIONS: u64 = 0x00EF_FFFF;

/// The activity token of each held pane, as a retained pointer.
#[cfg(target_os = "macos")]
fn activities() -> &'static std::sync::Mutex<std::collections::HashMap<String, usize>> {
    static HELD: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, usize>>> =
        std::sync::OnceLock::new();
    HELD.get_or_init(Default::default)
}

#[cfg(target_os = "macos")]
fn hold_app_nap(id: &str, hold: bool) {
    use crate::mac::*;
    let Ok(mut held) = activities().lock() else { return };
    unsafe {
        let info: id = msg_send![class!(NSProcessInfo), processInfo];
        if info == nil {
            return;
        }
        if hold {
            if held.contains_key(id) {
                return;
            }
            let reason = objc2_foundation::NSString::from_str("background browser pane");
            let token: id = msg_send![info, beginActivityWithOptions: ACTIVITY_OPTIONS, reason: &*reason];
            if token != nil {
                let token: id = msg_send![token, retain];
                held.insert(id.to_string(), token as usize);
            }
        } else if let Some(token) = held.remove(id) {
            let token = token as id;
            let _: () = msg_send![info, endActivity: token];
            let _: () = msg_send![token, release];
        }
    }
}

// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: occlusion and App Nap are macOS only, a no-op elsewhere.
#[tauri::command]
pub(crate) fn browser_background_hold(app: tauri::AppHandle, id: String, hold: bool) -> Result<(), String> {
    crate::browser_panes::no_abort("browser_background_hold", move || {
        #[cfg(target_os = "macos")]
        {
            use tauri::Manager;
            let webview = app.get_webview(&crate::browser_panes::browser_label(&id));
            // Never held for a pane that is gone: no later call would end it.
            // Released either way: the token outlives a closed pane.
            if webview.is_some() || !hold {
                hold_app_nap(&id, hold);
            }
            let Some(wv) = webview else {
                return if hold { Err("no such browser pane".into()) } else { Ok(()) };
            };
            wv.with_webview(move |platform| unsafe {
                use crate::mac::*;
                let view = platform.inner() as id;
                // Private WKWebView property: asked first, absent means the old behaviour.
                let setter = sel!(_setWindowOcclusionDetectionEnabled:);
                let known: bool = msg_send![view, respondsToSelector: setter];
                if known {
                    let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: !hold];
                }
            })
            .map_err(|e| e.to_string())?;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app, id, hold);
        Ok(())
    })
}
