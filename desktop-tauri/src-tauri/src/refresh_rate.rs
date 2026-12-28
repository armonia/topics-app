//! How often the app draws on a display faster than 60 Hz.
//!
//! WebKit holds a page near 60 frames per second even on a 120 Hz display
//! (`PreferPageRenderingUpdatesNear60FPSEnabled`). Only the private feature list
//! behind Safari's Feature Flags turns that off, so this is for direct
//! distribution only: the Mac App Store refuses private API. Every call sits
//! behind `respondsToSelector:`, and a WebKit without it stays at 60.
//!
//! The preference is a ceiling, not a loop: a still page asks for no frames at
//! any rate, so the faster rate is only paid while something moves. It is off
//! until someone turns it on, and never on under "Reduce motion".
//!
//! GOTCHA: a live page does not notice the new value. WebKit works out the
//! cadence again when the page becomes visible, so a change needs the view
//! hidden for a frame. Measured on macOS 27.3: hiding and showing in the same
//! turn does nothing, one hidden frame is enough.
//!
//! GOTCHA: that always works going up. Going back to 60 it does not once an
//! animation has run at the full rate: the page keeps it, whatever is done to
//! the animations or the view, until it is loaded again.

// Only the macOS shell acts on the setting; elsewhere just the tests reach it.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::sync::atomic::{AtomicU8, Ordering};

const SETTINGS_FILE: &str = "refresh-rate.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    /// Full rate on the power adapter, 60 on battery or in Low Power Mode.
    Auto,
    /// The default: the app draws as it did before this setting existed.
    Sixty,
    Max,
}

static MODE: AtomicU8 = AtomicU8::new(Mode::Sixty as u8);

fn mode() -> Mode {
    match MODE.load(Ordering::Relaxed) {
        x if x == Mode::Auto as u8 => Mode::Auto,
        x if x == Mode::Max as u8 => Mode::Max,
        _ => Mode::Sixty,
    }
}

/// Should WebKit hold the page near 60?
pub(crate) fn holds_sixty(mode: Mode, on_battery: bool, low_power: bool, reduce_motion: bool) -> bool {
    if reduce_motion {
        return true;
    }
    match mode {
        Mode::Sixty => true,
        Mode::Max => false,
        Mode::Auto => on_battery || low_power,
    }
}

/// An unreadable file means the default, never an error at boot.
fn parse(text: &str) -> Mode {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|v| serde_json::from_value(v.get("mode")?.clone()).ok())
        .unwrap_or(Mode::Sixty)
}

fn settings_path() -> Option<std::path::PathBuf> {
    crate::sidecar_boot::user_config_dir()
        .map(|d| d.join(crate::sidecar_boot::BUNDLE_IDENTIFIER).join(SETTINGS_FILE))
}

/// Reads the setting. Runs before the first window is registered.
pub(crate) fn load_settings() {
    let saved = settings_path().and_then(|p| std::fs::read_to_string(p).ok());
    MODE.store(saved.as_deref().map_or(Mode::Sixty, parse) as u8, Ordering::Relaxed);
}

/// Is the setting worth showing? At 60 Hz or below it would do nothing.
pub(crate) fn offered(supported: bool, display_hz: isize) -> bool {
    supported && display_hz > 60
}

/// The chosen mode, or `None` where changing it does nothing: a WebKit without
/// the feature, or the asking window on a display that stops at 60 Hz.
#[tauri::command]
pub(crate) fn refresh_rate_get(webview: tauri::Webview) -> Option<Mode> {
    #[cfg(target_os = "macos")]
    let shown = native::offered_to(&webview);
    #[cfg(not(target_os = "macos"))]
    let shown = {
        let _ = webview;
        false
    };
    shown.then(mode)
}

#[tauri::command]
pub(crate) fn refresh_rate_set(app: tauri::AppHandle, mode: Mode) -> Result<(), String> {
    let path = settings_path().ok_or("no config dir")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::json!({ "mode": mode }).to_string()).map_err(|e| e.to_string())?;
    MODE.store(mode as u8, Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    native::apply_everywhere(&app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) use native::{apply, watch_power};

#[cfg(target_os = "macos")]
mod native {
    use super::{holds_sixty, mode};
    use crate::mac::*;
    use std::ffi::c_void;
    use std::time::Duration;
    use tauri::Manager;

    const FEATURE: &str = "PreferPageRenderingUpdatesNear60FPSEnabled";
    /// Two frames at 60 Hz: one can fall between two display ticks.
    const HIDDEN_FOR: Duration = Duration::from_millis(34);

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> *const c_void;
        fn IOPSGetProvidingPowerSourceType(snapshot: *const c_void) -> id;
        fn IOPSNotificationCreateRunLoopSource(
            callback: extern "C" fn(*mut c_void),
            context: *mut c_void,
        ) -> *mut c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopCommonModes: *const c_void;
        fn CFRunLoopGetMain() -> *mut c_void;
        fn CFRunLoopAddSource(run_loop: *mut c_void, source: *mut c_void, mode: *const c_void);
        fn CFRelease(object: *const c_void);
    }

    /// The `_WKFeature` behind the 60 fps hold, or `nil`. WebKit kills the whole
    /// process when its list is read off the main thread, so there it is `nil` too.
    unsafe fn feature(preferences_class: &Class) -> id {
        let main_thread: bool = msg_send![class!(NSThread), isMainThread];
        if !main_thread {
            return nil;
        }
        let has_list: bool = msg_send![preferences_class, respondsToSelector: sel!(_features)];
        if !has_list {
            return nil;
        }
        let list: id = msg_send![preferences_class, _features];
        let count: usize = msg_send![list, count];
        for i in 0..count {
            let f: id = msg_send![list, objectAtIndex: i];
            let key: id = msg_send![f, key];
            if key != nil && (*key.cast::<objc2_foundation::NSString>()).to_string() == FEATURE {
                return f;
            }
        }
        nil
    }

    /// Has this preferences object both the switch and its reading?
    pub(super) unsafe fn can_switch(preferences: id) -> bool {
        [sel!(_setEnabled:forFeature:), sel!(_isEnabledForFeature:)]
            .into_iter()
            .all(|s| msg_send![preferences, respondsToSelector: s])
    }

    /// Writes the preference. `Ok(true)` when the value really changed.
    pub(super) unsafe fn set_hold(preferences_class: &Class, preferences: id, hold: bool) -> Result<bool, &'static str> {
        let f = feature(preferences_class);
        if f == nil {
            return Err("this WebKit has no such feature");
        }
        if !can_switch(preferences) {
            return Err("this WebKit cannot switch features");
        }
        let current: bool = msg_send![preferences, _isEnabledForFeature: f];
        if current == hold {
            return Ok(false);
        }
        let _: () = msg_send![preferences, _setEnabled: hold, forFeature: f];
        Ok(true)
    }

    /// `with_webview` runs on the main thread, where WebKit and the screen must be read.
    pub(super) fn offered_to(webview: &tauri::Webview) -> bool {
        let (tx, rx) = std::sync::mpsc::channel();
        let asked = webview.with_webview(move |platform| unsafe {
            let screen: id = msg_send![platform.ns_window() as id, screen];
            let hz: isize = if screen == nil { 0 } else { msg_send![screen, maximumFramesPerSecond] };
            let _ = tx.send(super::offered(feature(class!(WKPreferences)) != nil, hz));
        });
        asked.is_ok() && rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
    }

    fn on_battery() -> bool {
        unsafe {
            let info = IOPSCopyPowerSourcesInfo();
            if info.is_null() {
                return false;
            }
            let source = IOPSGetProvidingPowerSourceType(info);
            let battery = source != nil
                && (*source.cast::<objc2_foundation::NSString>()).to_string() == "Battery Power";
            CFRelease(info);
            battery
        }
    }

    fn low_power() -> bool {
        unsafe {
            let info: id = msg_send![class!(NSProcessInfo), processInfo];
            msg_send![info, isLowPowerModeEnabled]
        }
    }

    fn reduce_motion() -> bool {
        unsafe {
            let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
            msg_send![workspace, accessibilityDisplayShouldReduceMotion]
        }
    }

    /// Brings one UI webview to the rate the setting asks for.
    pub(crate) fn apply(webview: &tauri::Webview) {
        let hold = holds_sixty(mode(), on_battery(), low_power(), reduce_motion());
        let again = webview.clone();
        let _ = webview.with_webview(move |platform| unsafe {
            let view = platform.inner() as id;
            let configuration: id = msg_send![view, configuration];
            let preferences: id = msg_send![configuration, preferences];
            match set_hold(class!(WKPreferences), preferences, hold) {
                Err(why) => log::warn!("[topics] refresh rate stays at 60: {why}"),
                Ok(false) => {}
                Ok(true) => make_page_notice(view, again),
            }
        });
    }

    /// Hides the view for a frame, then gives back the keyboard focus AppKit
    /// takes from a hidden view. A view already hidden notices on its own.
    unsafe fn make_page_notice(view: id, webview: tauri::Webview) {
        let hidden: bool = msg_send![view, isHidden];
        if hidden {
            return;
        }
        let window: id = msg_send![view, window];
        let had_focus = window != nil && {
            let responder: id = msg_send![window, firstResponder];
            let is_view: bool = responder != nil && msg_send![responder, isKindOfClass: class!(NSView)];
            is_view && msg_send![responder, isDescendantOf: view]
        };
        let _: () = msg_send![view, setHidden: true];
        std::thread::spawn(move || {
            std::thread::sleep(HIDDEN_FOR);
            let _ = webview.with_webview(move |platform| {
                let view = platform.inner() as id;
                let _: () = msg_send![view, setHidden: false];
                let window: id = msg_send![view, window];
                if had_focus && window != nil {
                    let _: bool = msg_send![window, makeFirstResponder: view];
                }
            });
        });
    }

    /// Every window's own UI, never the browser panes inside it.
    pub(super) fn apply_everywhere(app: &tauri::AppHandle) {
        for (label, webview) in app.webviews() {
            if webview.window().label() == label {
                apply(&webview);
            }
        }
    }

    extern "C" fn power_changed(context: *mut c_void) {
        apply_everywhere(unsafe { &*context.cast::<tauri::AppHandle>() });
    }

    /// Follows the power adapter, Low Power Mode and Reduce Motion for as long as the app runs.
    /// Call once, from the main thread.
    pub(crate) fn watch_power(app: &tauri::AppHandle) {
        unsafe {
            let context = Box::into_raw(Box::new(app.clone())).cast::<c_void>();
            let source = IOPSNotificationCreateRunLoopSource(power_changed, context);
            if !source.is_null() {
                CFRunLoopAddSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes);
                CFRelease(source);
            }
            let handle = app.clone();
            // May arrive off the main thread; `with_webview` hops back to it.
            let changed = block2::RcBlock::new(move |_: id| apply_everywhere(&handle));
            let center: id = msg_send![class!(NSNotificationCenter), defaultCenter];
            let name = objc2_foundation::NSString::from_str("NSProcessInfoPowerStateDidChangeNotification");
            let _: id = msg_send![center, addObserverForName: &*name, object: nil, queue: nil, usingBlock: &*changed];
            // Accessibility changes are posted on the workspace's own center.
            let workspace: id = msg_send![class!(NSWorkspace), sharedWorkspace];
            let center: id = msg_send![workspace, notificationCenter];
            let name = objc2_foundation::NSString::from_str("NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification");
            let _: id = msg_send![center, addObserverForName: &*name, object: nil, queue: nil, usingBlock: &*changed];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{holds_sixty, offered, parse, Mode};

    #[test]
    fn automatic_draws_at_full_rate_only_on_the_adapter() {
        assert!(!holds_sixty(Mode::Auto, false, false, false));
        assert!(holds_sixty(Mode::Auto, true, false, false));
        assert!(holds_sixty(Mode::Auto, false, true, false));
    }

    #[test]
    fn an_explicit_choice_ignores_the_power_source() {
        for (battery, low_power) in [(false, false), (true, false), (false, true), (true, true)] {
            assert!(holds_sixty(Mode::Sixty, battery, low_power, false));
            assert!(!holds_sixty(Mode::Max, battery, low_power, false));
        }
    }

    #[test]
    fn reduce_motion_holds_sixty_whatever_was_chosen() {
        for mode in [Mode::Auto, Mode::Sixty, Mode::Max] {
            assert!(holds_sixty(mode, false, false, true));
        }
    }
    #[test]
    fn a_display_that_stops_at_sixty_is_offered_nothing() {
        assert!(offered(true, 120));
        assert!(!offered(true, 60));
        assert!(!offered(true, 0));
        assert!(!offered(false, 120));
    }

    #[test]
    fn no_setting_or_a_damaged_one_is_sixty() {
        assert_eq!(parse(r#"{"mode":"max"}"#), Mode::Max);
        assert_eq!(parse(r#"{"mode":"sixty"}"#), Mode::Sixty);
        for text in ["", "{}", "[]", r#"{"mode":"warp"}"#, r#"{"mode":3}"#] {
            assert_eq!(parse(text), Mode::Sixty);
        }
    }

    /// A WebKit without the private selectors: refuse with a reason, never call them.
    #[cfg(target_os = "macos")]
    #[test]
    fn without_the_selectors_the_rate_stays_at_sixty() {
        use crate::mac::*;
        unsafe {
            let object: id = msg_send![class!(NSObject), new];
            assert!(super::native::set_hold(class!(NSObject), object, false).is_err());
            // Tests run off the main thread: refused, where WebKit would end the process.
            assert!(super::native::set_hold(class!(WKPreferences), object, false).is_err());
            assert!(!super::native::can_switch(object));
            let _: () = msg_send![object, release];
        }
    }
}
