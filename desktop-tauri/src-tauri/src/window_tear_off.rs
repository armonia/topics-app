//! Dragging a tab out of its window (WINDOW-01): where the pointer is, what is
//! under it and how the drag ended, all read from macOS.
//!
//! Never from the page: WKWebView loses `dragend`, or reports it at 0,0, and a
//! decision taken on it used to close the tab during a split.

#[cfg(target_os = "macos")]
use super::mac::*;
#[cfg(target_os = "macos")]
use super::no_abort;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub(crate) type Rect = (f64, f64, f64, f64);

/// Our windows: system window number to label.
pub(crate) type Names = std::collections::HashMap<i64, String>;

/// A window as the system lists it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Listed {
    pub number: i64,
    pub rect: Rect,
}

/// A window on screen, front to back. `label` is set only for one of ours.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct OnScreen {
    pub label: Option<String>,
    pub rect: Rect,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Zone {
    /// Over the window the drag started from: the page's own drop targets decide.
    Inside,
    /// Over another Topics window that can hold the tab.
    Window(String, Rect),
    Outside,
}

#[derive(serde::Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DragOutcome {
    /// `inside`, `window`, `outside`, `cancelled` or `unsupported`.
    pub kind: &'static str,
    pub label: Option<String>,
    /// Where the new window's top-left corner goes, in logical points.
    pub x: f64,
    pub y: f64,
}

/// The sentences of the preview, already in the user's language.
#[derive(serde::Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DragText {
    pub title: String,
    pub release_new: String,
    pub release_there: String,
    pub esc: String,
    pub esc_hint: String,
}

/// The pointer keeps this offset inside the preview and inside the new window.
pub(crate) const GRAB: (f64, f64) = (145.0, 28.0);

/// Windows that run the live pane store. A `detach-` pop-out does not: a tab
/// dropped there would be lost when it closes.
fn holds_tabs(label: &str) -> bool {
    label == "main" || label.starts_with("space-")
}

pub(crate) fn zone_at(point: (f64, f64), front_to_back: &[OnScreen], source: &str) -> Zone {
    let hit = front_to_back.iter().find(|w| {
        let (x, y, width, height) = w.rect;
        point.0 >= x && point.0 < x + width && point.1 >= y && point.1 < y + height
    });
    match hit.and_then(|w| w.label.as_deref().map(|l| (l, w.rect))) {
        Some((label, _)) if label == source => Zone::Inside,
        Some((label, rect)) if holds_tabs(label) => Zone::Window(label.to_string(), rect),
        _ => Zone::Outside,
    }
}

/// Without the names nothing can be told apart, and a drop must not become a
/// new window by mistake: the drag counts as inside.
pub(crate) fn zone_of(point: (f64, f64), listed: &[Listed], names: Option<&Names>, source: &str) -> Zone {
    let Some(names) = names.filter(|n| !n.is_empty()) else { return Zone::Inside };
    let front_to_back: Vec<OnScreen> =
        listed.iter().map(|w| OnScreen { label: names.get(&w.number).cloned(), rect: w.rect }).collect();
    zone_at(point, &front_to_back, source)
}

/// The drop, from the pointer and the windows as they were at the release. A
/// busy app gives the names late: `late` waits for them, the place is settled.
pub(crate) fn settle(point: (f64, f64), listed: &[Listed], known: Option<Names>, late: impl FnOnce() -> Option<Names>, source: &str) -> DragOutcome {
    let names = known.or_else(late);
    outcome_of(&zone_of(point, listed, names.as_ref(), source), point)
}

/// Where a release happened. The system says where the pointer is NOW: once it
/// moved on, the last place seen with the button held stands for the release,
/// and with none seen the place is not known.
pub(crate) fn release_point(now: (f64, f64), held: Option<(f64, f64)>, moved_on: bool) -> Option<(f64, f64)> {
    if moved_on { held } else { Some(now) }
}

/// `None` while the drag goes on. Esc wins over a release seen in the same look.
pub(crate) fn drag_end(pressed: bool, cancelled: bool) -> Option<bool> {
    if cancelled { Some(false) } else if pressed { None } else { Some(true) }
}

/// Was the last key pressed during the drag? All in seconds ago; `released` is
/// `None` while the button is held. A press shorter than the time between two
/// looks leaves only this trace, and it does not say which key it was.
pub(crate) fn key_in_drag(key: f64, start: f64, released: Option<f64>) -> bool {
    key < start && released.map_or(true, |up| key > up)
}

pub(crate) fn outcome_of(zone: &Zone, point: (f64, f64)) -> DragOutcome {
    let (kind, label) = match zone {
        Zone::Inside => ("inside", None),
        Zone::Window(l, _) => ("window", Some(l.clone())),
        Zone::Outside => ("outside", None),
    };
    DragOutcome { kind, label, x: point.0 - GRAB.0, y: point.1 - GRAB.1 }
}

fn ended(kind: &'static str) -> DragOutcome {
    DragOutcome { kind, label: None, x: 0.0, y: 0.0 }
}

/// Which drag is being followed. A newer one retires the older follower.
static CURRENT: AtomicU64 = AtomicU64::new(0);
static CANCELLED: AtomicBool = AtomicBool::new(false);

/// Follows the drag that just started in `window` and answers when it is over.
#[tauri::command]
pub(crate) async fn window_drag_track(
    window: tauri::Window,
    text: DragText,
    // When the page saw the drag start, in ms since 1970: a busy app gets here late.
    started_at: Option<f64>,
) -> Result<DragOutcome, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || follow(&window, &text, started_at)).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, text, started_at, ended as fn(&'static str) -> DragOutcome);
        Ok(ended("unsupported"))
    }
}

/// The page saw its drag end. With the button still down that is Esc, which the
/// page can hear when the keyboard state does not show it.
#[tauri::command]
pub(crate) fn window_drag_ended() {
    #[cfg(target_os = "macos")]
    if button_down() {
        CANCELLED.store(true, Ordering::SeqCst);
    }
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreate(source: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGEventGetLocation(event: *const std::ffi::c_void) -> NSPoint;
    fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
    fn CGEventSourceSecondsSinceLastEventType(state: i32, kind: u32) -> f64;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> id;
}
#[cfg(target_os = "macos")]
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: *const std::ffi::c_void);
}

#[cfg(target_os = "macos")]
fn button_down() -> bool {
    // 0 = the combined session state, 0 = the left button.
    unsafe { CGEventSourceButtonState(0, 0) }
}

#[cfg(target_os = "macos")]
const ESC: u16 = 53;

/// A key that is neither Esc nor a modifier (54 to 63) is down right now.
#[cfg(target_os = "macos")]
fn other_key_down() -> bool {
    (0..128).any(|key| key != ESC && !(54..=63).contains(&key) && unsafe { CGEventSourceKeyState(0, key) })
}

/// Seconds since the left button went up (2), the pointer moved with no button
/// (5) or a key went down (10; a modifier alone does not count).
#[cfg(target_os = "macos")]
fn seconds_since(kind: u32) -> f64 {
    unsafe { CGEventSourceSecondsSinceLastEventType(0, kind) }
}

/// Global, logical, origin at the top left of the primary display: the space
/// `window_logical_geometry` uses.
#[cfg(target_os = "macos")]
fn pointer() -> (f64, f64) {
    unsafe {
        let event = CGEventCreate(std::ptr::null());
        if event.is_null() {
            return (0.0, 0.0);
        }
        let p = CGEventGetLocation(event);
        CFRelease(event);
        (p.x, p.y)
    }
}

#[cfg(target_os = "macos")]
fn number_of(dict: id, key: &str) -> f64 {
    unsafe {
        let key = objc2_foundation::NSString::from_str(key);
        let n: id = msg_send![dict, objectForKey: &*key];
        if n == nil { 0.0 } else { msg_send![n, doubleValue] }
    }
}

/// Every ordinary window on screen, front to back, other apps included: a
/// Topics window hidden behind another app is not what the pointer is over.
/// Panels, the Dock and the dragged image sit on other layers and are skipped.
#[cfg(target_os = "macos")]
fn windows_on_screen() -> Vec<Listed> {
    // On screen only (1) and without the desktop (16).
    let list = unsafe { CGWindowListCopyWindowInfo(1 | 16, 0) };
    if list == nil {
        return Vec::new();
    }
    let mut out = Vec::new();
    unsafe {
        let count: usize = msg_send![list, count];
        for i in 0..count {
            let w: id = msg_send![list, objectAtIndex: i];
            if number_of(w, "kCGWindowLayer") != 0.0 || number_of(w, "kCGWindowAlpha") == 0.0 {
                continue;
            }
            let key = objc2_foundation::NSString::from_str("kCGWindowBounds");
            let bounds: id = msg_send![w, objectForKey: &*key];
            if bounds == nil {
                continue;
            }
            out.push(Listed {
                number: number_of(w, "kCGWindowNumber") as i64,
                rect: (number_of(bounds, "X"), number_of(bounds, "Y"), number_of(bounds, "Width"), number_of(bounds, "Height")),
            });
        }
        CFRelease(list as *const std::ffi::c_void);
    }
    out
}

/// Only the main thread knows them, and it can be busy for seconds.
#[cfg(target_os = "macos")]
fn our_window_numbers(app: &tauri::AppHandle) -> std::sync::mpsc::Receiver<Names> {
    use tauri::Manager;
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let mut map = Names::new();
        for (label, w) in handle.windows() {
            if let Ok(ns) = w.ns_window() {
                let n: isize = unsafe { msg_send![ns as id, windowNumber] };
                map.insert(n as i64, label);
            }
        }
        let _ = tx.send(map);
    });
    rx
}

/// After a release, how long the names may take before the tab stays where it was.
#[cfg(target_os = "macos")]
const NAMES_LIMIT: std::time::Duration = std::time::Duration::from_secs(10);

#[cfg(target_os = "macos")]
fn follow(window: &tauri::Window, text: &DragText, started_at: Option<f64>) -> DragOutcome {
    use tauri::Manager;
    let mine = CURRENT.fetch_add(1, Ordering::SeqCst) + 1;
    CANCELLED.store(false, Ordering::SeqCst);
    let app = window.app_handle().clone();
    let source = window.label().to_string();
    let started = std::time::Instant::now();
    // Released and pressed again before we got here: the button held now is
    // another gesture, and where this one ended nobody saw.
    let age = started_at.and_then(|at| {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?;
        Some(now.as_secs_f64() - at / 1000.0)
    });
    if button_down() && age.is_some_and(|age| seconds_since(2) < age) {
        return ended("cancelled");
    }
    let mut held = None;
    let numbers = our_window_numbers(&app);
    let mut names: Option<Names> = None;
    // Up to here the last key pressed is known not to be Esc.
    let mut other_key: Option<std::time::Instant> = None;
    let mut shown = Zone::Inside;
    let outcome = loop {
        let mut esc = CANCELLED.load(Ordering::SeqCst) || unsafe { CGEventSourceKeyState(0, ESC) };
        // The key before the button: a press after the release is not of this drag.
        let key = seconds_since(10);
        let pressed = button_down();
        let start = other_key.map_or(age.unwrap_or(0.0) + started.elapsed().as_secs_f64(), |at| at.elapsed().as_secs_f64());
        if !esc && key_in_drag(key, start, (!pressed).then(|| seconds_since(2))) {
            // Seen while it is down, another key goes on with the drag (Ctrl+arrow
            // changes space). Not seen, it may be Esc: a tab that stays loses nothing.
            if other_key_down() {
                other_key = Some(std::time::Instant::now());
            } else {
                esc = true;
            }
        }
        let retired = CURRENT.load(Ordering::SeqCst) != mine || started.elapsed().as_secs() > 300;
        let end = drag_end(pressed, esc || retired);
        let at = pointer();
        let listed = objc2::rc::autoreleasepool(|_| windows_on_screen());
        if names.is_none() {
            names = numbers.try_recv().ok();
        }
        match end {
            Some(true) => break match release_point(at, held, seconds_since(5) < seconds_since(2)) {
                Some(at) => settle(at, &listed, names, || numbers.recv_timeout(NAMES_LIMIT).ok(), &source),
                None => ended("cancelled"),
            },
            Some(false) => break ended("cancelled"),
            None => {}
        }
        let zone = zone_of(at, &listed, names.as_ref(), &source);
        if std::mem::discriminant(&zone) != std::mem::discriminant(&shown) {
            tell_page(&app, &source, zone != Zone::Inside);
        }
        if zone == Zone::Outside || zone != shown {
            draw_preview(&app, zone.clone(), at, text.clone());
        }
        shown = zone;
        held = Some(at);
        std::thread::sleep(std::time::Duration::from_millis(16));
    };
    draw_preview(&app, Zone::Inside, (0.0, 0.0), text.clone());
    tell_page(&app, &source, false);
    outcome
}

/// The page leaves an outline where the tab was while it is out of the window.
#[cfg(target_os = "macos")]
fn tell_page(app: &tauri::AppHandle, label: &str, away: bool) {
    use tauri::Manager;
    if let Some(page) = app.get_webview(label) {
        let _ = page.eval(format!("window.dispatchEvent(new CustomEvent('topics:drag-away',{{detail:{{away:{away}}}}}))"));
    }
}

const PREVIEW: (f64, f64) = (400.0, 280.0);
const HINT: (f64, f64) = (400.0, 70.0);
const HINT_GAP: f64 = 16.0;

/// The panel's frame and, inside it, the outline and the hint, y growing down.
fn preview_layout(zone: &Zone, at: (f64, f64)) -> Option<(Rect, Rect, Rect)> {
    match zone {
        Zone::Inside => None,
        Zone::Outside => Some((
            (at.0 - GRAB.0, at.1 - GRAB.1, PREVIEW.0, PREVIEW.1 + HINT_GAP + HINT.1),
            (0.0, 0.0, PREVIEW.0, PREVIEW.1),
            (0.0, PREVIEW.1 + HINT_GAP, HINT.0, HINT.1),
        )),
        Zone::Window(_, r) => {
            let width = HINT.0.min(r.2 - 24.0).max(0.0);
            Some((*r, (0.0, 0.0, r.2, r.3), ((r.2 - width) / 2.0, r.3 - HINT.1 - 24.0, width, HINT.1)))
        }
    }
}

/// The one panel of the preview, by address: made once, on the main thread.
#[cfg(target_os = "macos")]
static PANEL: std::sync::Mutex<usize> = std::sync::Mutex::new(0);

#[cfg(target_os = "macos")]
fn draw_preview(app: &tauri::AppHandle, zone: Zone, at: (f64, f64), text: DragText) {
    let _ = app.run_on_main_thread(move || {
        let _ = no_abort("tear_off_preview", || {
            unsafe { paint(&zone, at, &text) };
            Ok(())
        });
    });
}

#[cfg(target_os = "macos")]
unsafe fn paint(zone: &Zone, at: (f64, f64), text: &DragText) {
    let mut slot = PANEL.lock().unwrap_or_else(|e| e.into_inner());
    let Some((frame, outline, hint)) = preview_layout(zone, at) else {
        if *slot != 0 {
            let _: () = msg_send![*slot as id, orderOut: nil];
        }
        return;
    };
    let screens: id = msg_send![class!(NSScreen), screens];
    let primary: id = msg_send![screens, firstObject];
    if primary == nil {
        return;
    }
    let screen: NSRect = msg_send![primary, frame];
    // AppKit counts from the bottom, the pointer from the top.
    let place = NSRect::new(
        NSPoint::new(frame.0, screen.size.height - frame.1 - frame.3),
        NSSize::new(frame.2, frame.3),
    );
    if *slot == 0 {
        let panel: id = msg_send![class!(NSPanel), alloc];
        // No border, and it never activates the app (1 << 7).
        let panel: id = msg_send![panel, initWithContentRect: place, styleMask: 1usize << 7, backing: 2usize, defer: false];
        if panel == nil {
            return;
        }
        let clear: id = msg_send![class!(NSColor), clearColor];
        let _: () = msg_send![panel, setBackgroundColor: clear];
        let _: () = msg_send![panel, setOpaque: false];
        let _: () = msg_send![panel, setHasShadow: false];
        let _: () = msg_send![panel, setReleasedWhenClosed: false];
        // The drop must reach the window underneath.
        let _: () = msg_send![panel, setIgnoresMouseEvents: true];
        let _: () = msg_send![panel, setHidesOnDeactivate: false];
        let _: () = msg_send![panel, setLevel: 101isize];
        // All spaces, transient, not in the window cycle, over full screen.
        let _: () = msg_send![panel, setCollectionBehavior: (1usize << 0) | (1 << 3) | (1 << 6) | (1 << 8)];
        *slot = panel as usize;
    }
    let panel = *slot as id;
    let visible: bool = msg_send![panel, isVisible];
    let now: NSRect = msg_send![panel, frame];
    let same_shape = visible && now.size.width == place.size.width && now.size.height == place.size.height;
    let _: () = msg_send![panel, setFrame: place, display: false];
    if !same_shape {
        fill(panel, zone, frame.3, outline, hint, text);
    }
    if !visible {
        let _: () = msg_send![panel, orderFrontRegardless];
    }
}

#[cfg(target_os = "macos")]
unsafe fn fill(panel: id, zone: &Zone, height: f64, outline: Rect, hint: Rect, text: &DragText) {
    let from_top = |r: Rect| NSRect::new(NSPoint::new(r.0, height - r.1 - r.3), NSSize::new(r.2, r.3));
    let root: id = msg_send![class!(NSView), new];
    let there = matches!(zone, Zone::Window(..));
    let frame_card = card(from_top(outline), !there, 2.0);
    let hint_card = card(from_top(hint), true, 1.0);
    if !there {
        label(frame_card, &text.title, 13.0, true, NSRect::new(NSPoint::new(18.0, outline.3 - 34.0), NSSize::new(outline.2 - 36.0, 18.0)));
    }
    let first = if there { &text.release_there } else { &text.release_new };
    label(hint_card, first, 12.0, true, NSRect::new(NSPoint::new(14.0, 40.0), NSSize::new(hint.2 - 28.0, 16.0)));
    let esc = format!("{}  {}", text.esc, text.esc_hint);
    label(hint_card, &esc, 12.0, false, NSRect::new(NSPoint::new(14.0, 14.0), NSSize::new(hint.2 - 28.0, 16.0)));
    for view in [frame_card, hint_card] {
        let _: () = msg_send![root, addSubview: view];
        let _: () = msg_send![view, release];
    }
    let _: () = msg_send![panel, setContentView: root];
    let _: () = msg_send![root, release];
}

/// A rounded box in the system's own colours, so it follows light and dark.
#[cfg(target_os = "macos")]
unsafe fn card(frame: NSRect, filled: bool, border: f64) -> id {
    let view: id = msg_send![class!(NSBox), alloc];
    let view: id = msg_send![view, initWithFrame: frame];
    // Custom box, no title.
    let _: () = msg_send![view, setBoxType: 4usize];
    let _: () = msg_send![view, setTitlePosition: 0usize];
    let _: () = msg_send![view, setCornerRadius: 10.0f64];
    let _: () = msg_send![view, setBorderWidth: border];
    let _: () = msg_send![view, setContentViewMargins: NSSize::new(0.0, 0.0)];
    let edge: id = if border > 1.0 {
        // `primary-ink`, #1447e6.
        msg_send![class!(NSColor), colorWithSRGBRed: 0.078f64, green: 0.278f64, blue: 0.902f64, alpha: 1.0f64]
    } else {
        msg_send![class!(NSColor), separatorColor]
    };
    let _: () = msg_send![view, setBorderColor: edge];
    let fill: id = if filled { msg_send![class!(NSColor), windowBackgroundColor] } else { msg_send![class!(NSColor), clearColor] };
    let _: () = msg_send![view, setFillColor: fill];
    view
}

#[cfg(target_os = "macos")]
unsafe fn label(parent: id, text: &str, size: f64, strong: bool, frame: NSRect) {
    let text = objc2_foundation::NSString::from_str(text);
    let field: id = msg_send![class!(NSTextField), labelWithString: &*text];
    let font: id = if strong {
        msg_send![class!(NSFont), boldSystemFontOfSize: size]
    } else {
        msg_send![class!(NSFont), systemFontOfSize: size]
    };
    let _: () = msg_send![field, setFont: font];
    // Cut at the end, on one line.
    let _: () = msg_send![field, setLineBreakMode: 4usize];
    let _: () = msg_send![field, setFrame: frame];
    let _: () = msg_send![parent, addSubview: field];
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(label: Option<&str>, rect: Rect) -> OnScreen {
        OnScreen { label: label.map(str::to_string), rect }
    }

    #[test]
    fn the_frontmost_window_under_the_pointer_decides() {
        let stack = [
            win(Some("space-1"), (900.0, 0.0, 500.0, 500.0)),
            win(None, (1500.0, 0.0, 400.0, 400.0)),
            win(Some("main"), (0.0, 0.0, 1000.0, 800.0)),
            win(Some("space-2"), (1500.0, 0.0, 400.0, 400.0)),
        ];
        assert_eq!(zone_at((10.0, 10.0), &stack, "main"), Zone::Inside);
        assert_eq!(zone_at((950.0, 10.0), &stack, "main"), Zone::Window("space-1".into(), stack[0].rect));
        // Another app covers space-2: the pointer is over that app.
        assert_eq!(zone_at((1600.0, 10.0), &stack, "main"), Zone::Outside);
        assert_eq!(zone_at((5000.0, 10.0), &stack, "main"), Zone::Outside);
    }

    #[test]
    fn names_that_come_after_the_release_still_decide_the_drop() {
        let listed = [
            Listed { number: 7, rect: (0.0, 0.0, 400.0, 300.0) },
            Listed { number: 9, rect: (500.0, 0.0, 400.0, 300.0) },
        ];
        let names = || Some(Names::from([(7, "main".to_string()), (9, "space-1".to_string())]));
        let there = settle((600.0, 10.0), &listed, None, names, "main");
        assert_eq!((there.kind, there.label.as_deref()), ("window", Some("space-1")));
        assert_eq!(settle((450.0, 10.0), &listed, None, names, "main").kind, "outside");
        assert_eq!(settle((10.0, 10.0), &listed, None, names, "main").kind, "inside");
        // Known already: nobody waits.
        assert_eq!(settle((600.0, 10.0), &listed, names(), || panic!("waited"), "main").kind, "window");
    }

    #[test]
    fn without_names_the_tab_stays() {
        let listed = [Listed { number: 9, rect: (0.0, 0.0, 400.0, 300.0) }];
        assert_eq!(settle((900.0, 10.0), &listed, None, || None, "main").kind, "inside");
        assert_eq!(settle((900.0, 10.0), &listed, Some(Names::new()), || None, "main").kind, "inside");
    }

    #[test]
    fn a_pointer_that_moved_on_does_not_say_where_the_release_was() {
        assert_eq!(release_point((5.0, 5.0), None, false), Some((5.0, 5.0)));
        assert_eq!(release_point((900.0, 5.0), Some((5.0, 5.0)), true), Some((5.0, 5.0)));
        assert_eq!(release_point((900.0, 5.0), None, true), None);
    }

    #[test]
    fn a_pop_out_that_keeps_nothing_is_not_a_target() {
        let stack = [win(Some("detach-1"), (0.0, 0.0, 100.0, 100.0))];
        assert_eq!(zone_at((5.0, 5.0), &stack, "main"), Zone::Outside);
    }

    #[test]
    fn displays_left_of_the_primary_have_negative_points() {
        let stack = [win(Some("space-1"), (-1900.0, -200.0, 800.0, 600.0))];
        assert!(matches!(zone_at((-1500.0, -100.0), &stack, "main"), Zone::Window(..)));
    }

    #[test]
    fn esc_wins_and_a_held_button_goes_on() {
        assert_eq!(drag_end(true, false), None);
        assert_eq!(drag_end(false, false), Some(true));
        assert_eq!(drag_end(true, true), Some(false));
        assert_eq!(drag_end(false, true), Some(false));
    }

    #[test]
    fn a_key_nobody_saw_cancels_only_if_it_was_pressed_during_the_drag() {
        // Seconds ago: the drag began 2.0 ago.
        assert!(key_in_drag(0.05, 2.0, None), "between two looks, button held");
        assert!(key_in_drag(0.5, 2.0, Some(0.3)), "between two looks, released since");
        assert!(!key_in_drag(2.5, 2.0, None), "before the drag");
        assert!(!key_in_drag(2.5, 2.0, Some(0.3)), "before the drag, released since");
        assert!(!key_in_drag(0.1, 2.0, Some(0.3)), "after the release");
        // A modifier alone is no key press: the last one is still an old one, or none.
        assert!(!key_in_drag(f64::MAX, 2.0, Some(0.3)), "no key at all");
    }

    #[test]
    fn the_new_window_opens_where_the_preview_was() {
        let out = outcome_of(&Zone::Outside, (1000.0, 500.0));
        let (panel, _, _) = preview_layout(&Zone::Outside, (1000.0, 500.0)).unwrap();
        assert_eq!((out.kind, out.x, out.y), ("outside", panel.0, panel.1));
        assert!(preview_layout(&Zone::Inside, (0.0, 0.0)).is_none());
    }
}
