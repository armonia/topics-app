//! The main window put away with its red button.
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

use std::sync::atomic::{AtomicBool, Ordering};

/// The person closed the main window and has not asked for it again.
static AWAY: AtomicBool = AtomicBool::new(false);

pub(crate) fn is_away() -> bool {
    AWAY.load(Ordering::SeqCst)
}

/// The red button. In full screen the window owns a whole Space, and a transparent one
/// would leave an empty screen: there it is ordered out, as before.
pub(crate) fn put_away(win: &tauri::Window) {
    #[cfg(target_os = "macos")]
    if !win.is_fullscreen().unwrap_or(false) {
        if let Ok(window) = win.ns_window() {
            AWAY.store(true, Ordering::SeqCst);
            unsafe {
                cocoa::veil(window as crate::mac::id);
                cocoa::settle(window as crate::mac::id, crate::browser_background::anything_held());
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
    if win.label() == "main" && AWAY.swap(false, Ordering::SeqCst) {
        if let Ok(window) = win.ns_window() {
            unsafe { cocoa::unveil(window as crate::mac::id) };
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = win;
}

/// The first hold or the last release, while the window may be away. Main thread.
#[cfg(target_os = "macos")]
pub(crate) unsafe fn settle(window: crate::mac::id, held: bool) {
    if is_away() {
        cocoa::settle(window, held);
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

    pub(super) unsafe fn veil(window: id) {
        let behavior: usize = msg_send![window, collectionBehavior];
        SHOWN_BEHAVIOR.store(behavior, Ordering::SeqCst);
        let _: () = msg_send![window, setAlphaValue: 0.0_f64];
        let _: () = msg_send![window, setIgnoresMouseEvents: true];
        let _: () = msg_send![window, setCollectionBehavior: super::behavior_away(behavior)];
        // Gives the keyboard up, which going behind the others does not.
        let _: () = msg_send![window, orderOut: nil];
    }

    pub(super) unsafe fn settle(window: id, held: bool) {
        if held {
            let _: () = msg_send![window, orderBack: nil];
        } else {
            let _: () = msg_send![window, orderOut: nil];
        }
    }

    pub(super) unsafe fn unveil(window: id) {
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
