//! The main window put away: closed with its red button, or hidden with the app (Cmd+H).
//!
//! Ordered out, a window is not visible for WebKit whatever its occlusion says, and the
//! page in it is suspended: a chat at work comes back late, with a queue of events to
//! work off. Measured on macOS 27.3: a page that ticks 5 times a second ticks about 0.5
//! in a window ordered out (`inactiveSchedulingPolicy` set from birth included), and 5 in
//! one that stays ordered in, fully transparent.
//!
//! So while something holds the app awake (`browser_background`) the window put away is
//! transparent, deaf to the mouse and behind the others; with nothing held it is ordered
//! out, and sleeps as it always did. Showing it again undoes all of it.
//!
//! Cmd+H takes every window with it but the ones that say they cannot hide, and it asks
//! after `NSApplicationWillHide`: the window says so there, and only there.

#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicBool, Ordering};

/// The person closed the main window and has not asked for it again.
#[cfg(target_os = "macos")]
static CLOSED: AtomicBool = AtomicBool::new(false);
/// We keep the window in an app that is hidden.
#[cfg(target_os = "macos")]
static KEPT_HIDDEN: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub(crate) fn is_away() -> bool {
    CLOSED.load(Ordering::SeqCst) || KEPT_HIDDEN.load(Ordering::SeqCst)
}

/// The red button. In full screen the window owns a whole Space, and a transparent one
/// would leave an empty screen: there it is ordered out, as before.
pub(crate) fn put_away(win: &tauri::Window) {
    #[cfg(target_os = "macos")]
    if !win.is_fullscreen().unwrap_or(false) {
        if let Ok(window) = win.ns_window() {
            CLOSED.store(true, Ordering::SeqCst);
            unsafe {
                cocoa::veil(window as crate::mac::id);
                cocoa::place(window as crate::mac::id, crate::browser_background::anything_held());
            }
            return;
        }
    }
    let _ = win.hide();
}

/// Called by whatever brings a window in front of the person, and by the focus itself: a
/// window that takes the keyboard is never an invisible one.
pub(crate) fn bring_back(win: &tauri::Window) {
    #[cfg(target_os = "macos")]
    if win.label() == "main" && is_away() {
        CLOSED.store(false, Ordering::SeqCst);
        KEPT_HIDDEN.store(false, Ordering::SeqCst);
        if let Ok(window) = win.ns_window() {
            unsafe { cocoa::unveil(window as crate::mac::id) };
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = win;
}

/// The first hold or the last release. Main thread.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn settle(window: crate::mac::id, held: bool) {
    if held && cocoa::app_is_hidden() {
        keep_in_hidden_app(window);
    }
    if is_away() {
        cocoa::place(window, held);
    }
}

/// A minimised window is in the dock and a full-screen one in its Space: both stay there.
#[cfg(target_os = "macos")]
unsafe fn keep_in_hidden_app(window: crate::mac::id) {
    if !cocoa::can_be_kept(window) {
        return;
    }
    if !is_away() {
        cocoa::veil(window);
    }
    KEPT_HIDDEN.store(true, Ordering::SeqCst);
}

/// Follows Cmd+H for as long as the app runs. Call once, from the main thread.
#[cfg(target_os = "macos")]
pub(crate) fn watch_app_hiding(app: &tauri::AppHandle) {
    use crate::mac::*;
    use tauri::Manager;
    let main = |app: &tauri::AppHandle| app.get_window("main").and_then(|w| w.ns_window().ok()).map(|w| w as id);
    let (hiding, shown) = (app.clone(), app.clone());
    let will_hide = block2::RcBlock::new(move |_: id| {
        let held = crate::browser_background::anything_held();
        if let Some(window) = main(&hiding).filter(|_| held) {
            unsafe {
                keep_in_hidden_app(window);
                if KEPT_HIDDEN.load(Ordering::SeqCst) {
                    cocoa::place(window, true);
                }
            }
        }
    });
    let did_unhide = block2::RcBlock::new(move |_: id| {
        if !KEPT_HIDDEN.swap(false, Ordering::SeqCst) {
            return;
        }
        let Some(window) = main(&shown) else { return };
        unsafe {
            let _: () = msg_send![window, setCanHide: true];
            // Closed before the app was hidden: it stays closed.
            if !is_away() {
                cocoa::unveil(window);
                let _: () = msg_send![window, makeKeyAndOrderFront: nil];
            }
        }
    });
    unsafe {
        let center: id = msg_send![class!(NSNotificationCenter), defaultCenter];
        for (name, block) in [("NSApplicationWillHideNotification", &will_hide), ("NSApplicationDidUnhideNotification", &did_unhide)] {
            let name = objc2_foundation::NSString::from_str(name);
            let _: id = msg_send![center, addObserverForName: &*name, object: nil, queue: nil, usingBlock: &**block];
        }
    }
}

// NSWindowCollectionBehavior
#[cfg(any(target_os = "macos", test))]
const MANAGED: usize = 1 << 2;
#[cfg(any(target_os = "macos", test))]
const TRANSIENT: usize = 1 << 3;
#[cfg(any(target_os = "macos", test))]
const STATIONARY: usize = 1 << 4;
#[cfg(any(target_os = "macos", test))]
const PARTICIPATES_IN_CYCLE: usize = 1 << 5;
#[cfg(any(target_os = "macos", test))]
const IGNORES_CYCLE: usize = 1 << 6;

/// Out of Mission Control and of Cmd+`. AppKit throws on two bits of the same group, so
/// the ones these replace go first.
#[cfg(any(target_os = "macos", test))]
fn behavior_away(shown: usize) -> usize {
    (shown & !(MANAGED | STATIONARY | PARTICIPATES_IN_CYCLE)) | TRANSIENT | IGNORES_CYCLE
}

#[cfg(target_os = "macos")]
mod cocoa {
    use crate::mac::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// The behaviour of the window before it was put away.
    static SHOWN_BEHAVIOR: AtomicUsize = AtomicUsize::new(0);

    pub(super) unsafe fn app_is_hidden() -> bool {
        let app: id = msg_send![class!(NSApplication), sharedApplication];
        msg_send![app, isHidden]
    }

    pub(super) unsafe fn can_be_kept(window: id) -> bool {
        const FULL_SCREEN: usize = 1 << 14;
        let style: usize = msg_send![window, styleMask];
        let minimised: bool = msg_send![window, isMiniaturized];
        !minimised && style & FULL_SCREEN == 0
    }

    pub(super) unsafe fn veil(window: id) {
        let behavior: usize = msg_send![window, collectionBehavior];
        SHOWN_BEHAVIOR.store(behavior, Ordering::SeqCst);
        let _: () = msg_send![window, setAlphaValue: 0.0_f64];
        let _: () = msg_send![window, setIgnoresMouseEvents: true];
        let _: () = msg_send![window, setCollectionBehavior: super::behavior_away(behavior)];
        // Gives the keyboard up, which going behind the others does not.
        let _: () = msg_send![window, orderOut: nil];
    }

    /// Where a window put away stays: behind the others, or off the screen.
    pub(super) unsafe fn place(window: id, held: bool) {
        let _: () = msg_send![window, setCanHide: !held];
        if held {
            let _: () = msg_send![window, orderBack: nil];
        } else {
            let _: () = msg_send![window, orderOut: nil];
        }
    }

    pub(super) unsafe fn unveil(window: id) {
        let _: () = msg_send![window, setCanHide: true];
        let _: () = msg_send![window, setCollectionBehavior: SHOWN_BEHAVIOR.load(Ordering::SeqCst)];
        let _: () = msg_send![window, setIgnoresMouseEvents: false];
        let _: () = msg_send![window, setAlphaValue: 1.0_f64];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_away_keeps_its_other_behaviours_and_never_two_of_one_group() {
        const FULL_SCREEN_PRIMARY: usize = 1 << 7;
        let away = behavior_away(MANAGED | PARTICIPATES_IN_CYCLE | FULL_SCREEN_PRIMARY);
        assert_eq!(away, TRANSIENT | IGNORES_CYCLE | FULL_SCREEN_PRIMARY);
        assert_eq!(behavior_away(STATIONARY), TRANSIENT | IGNORES_CYCLE);
        assert_eq!(behavior_away(0), TRANSIENT | IGNORES_CYCLE);
    }
}
