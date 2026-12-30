//! "Riporta" seen from the screen (WINDOW-10): a picture of the torn-off window
//! flies to the place of its tab in the main window, shrinking on the way.
//!
//! A PICTURE, because the window itself may have to stay (it holds other tabs) and
//! a live one would be laid out again at every step. The chat is not in it: while
//! the picture flies, it is already drawn and alive in the main window.
//!
//! ONLY THE PICTURE COMES FIRST, for 60 ms at most: taken after the tab is asked
//! back it would be of a window that has let go of it. Whatever is missing after
//! that (the picture, the answer of the page) only means no flight.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// x, y, width, height in logical points, y growing down.
pub(crate) type Rect = (f64, f64, f64, f64);

/// The tab waits this long for the picture to be taken. One that comes later is
/// still used.
const PICTURE_FIRST: Duration = Duration::from_millis(60);
/// The main window comes forward once the picture is laid, or after this. Raising it
/// keeps the main thread busy for up to 500 ms (measured), and the picture laid after
/// that was the reason of the flights that never were.
const RAISE_LIMIT: Duration = Duration::from_millis(250);
/// The picture lies still over its window this long at most, waiting to be told
/// where the tab went.
const LANDING_LIMIT: Duration = Duration::from_millis(1000);
/// A window whose picture is flying waits this long at most to close.
const CLOSE_LIMIT: Duration = Duration::from_millis(2000);
/// The first panel an app makes costs its main thread 270 to 450 ms (measured), the
/// next ones 10 to 25. The first is made this long after a window is torn off, when
/// it has settled, and not at the click that brings it back.
const REHEARSE_AFTER: Duration = Duration::from_millis(1500);
/// Two frames: the picture is on the screen before its window goes from under it.
const COVERED: Duration = Duration::from_millis(34);
/// A window left see-through by a flight, and still there, is shown again.
const LEFT_BEHIND: Duration = Duration::from_millis(4000);
/// The picture is gone this long after it landed, whatever the animation did.
const REMOVE_AFTER: Duration = Duration::from_millis(80);

/// The flight whose picture is on the screen. One at a time: a newer one takes over.
static CURRENT: AtomicU64 = AtomicU64::new(0);

#[derive(serde::Deserialize, Debug, Clone, Copy, PartialEq)]
pub(crate) struct Landing {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// How wide the page thinks it is: a zoomed one counts in larger pixels.
    pub view: f64,
}

#[derive(serde::Deserialize, Debug, Clone, Copy)]
pub(crate) struct Motion {
    /// Milliseconds.
    pub duration: f64,
    /// The four numbers of a CSS `cubic-bezier`.
    pub curve: [f64; 4],
}

/// Where on the screen a place of the page is. `None` when it is outside the
/// window or has no size: there is nowhere to fly to.
pub(crate) fn landing_on_screen(page: Rect, to: Landing) -> Option<Rect> {
    let zoom = page.2 / to.view;
    let [x, y, w, h] = [to.x, to.y, to.w, to.h].map(|n| n * zoom);
    let inside = x >= -1.0 && y >= -1.0 && x + w <= page.2 + 1.0 && y + h <= page.3 + 1.0;
    ([x, y, w, h].iter().all(|n| n.is_finite()) && w >= 1.0 && h >= 1.0 && inside).then_some((page.0 + x, page.1 + y, w, h))
}

/// A motion the page may ask for. A long one would leave a picture on the screen.
pub(crate) fn fair(motion: Motion) -> bool {
    motion.duration > 0.0 && motion.duration <= 1000.0 && motion.curve.iter().all(|n| n.is_finite() && (-1.0..=2.0).contains(n))
}

/// The picture keeps its proportions at the width of the tab, its top edge on the
/// top of the tab: the row with the tabs ends up on the tab.
pub(crate) fn picture_size(from: Rect, width: f64) -> (f64, f64) {
    (width, if from.2 > 0.0 { from.3 * width / from.2 } else { 0.0 })
}

/// What the window that gives the tab back knows.
#[derive(serde::Deserialize, Debug, Clone, Copy)]
pub(crate) struct Asked {
    /// When the person asked, in ms since 1970.
    pub pressed: f64,
    /// It was its last tab: the window goes with the picture.
    pub last: bool,
}

/// The name of the next flight, asked for at `pressed` (ms since 1970). It retires
/// the one in the air.
pub(crate) fn announce(pressed: f64) -> u64 {
    let flight = CURRENT.fetch_add(1, Ordering::SeqCst) + 1;
    diary::open(flight, pressed);
    flight
}

/// One line per flight in `topics-window.log`: how long after the click each step
/// came, and why there was no flight. Kept in memory until the end: writing a file
/// at every step would slow what it times.
pub(crate) mod diary {
    use std::sync::Mutex;

    struct Page {
        flight: u64,
        pressed: f64,
        steps: Vec<String>,
    }
    static PAGE: Mutex<Option<Page>> = Mutex::new(None);

    pub(crate) fn now() -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
    }
    pub(crate) fn open(flight: u64, pressed: f64) {
        *PAGE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Page { flight, pressed, steps: Vec::new() });
        note(flight, "shell");
    }
    pub(crate) fn note(flight: u64, what: &str) {
        note_at(flight, what, now());
    }
    pub(crate) fn note_at(flight: u64, what: &str, at: f64) {
        if let Some(page) = PAGE.lock().unwrap_or_else(|e| e.into_inner()).as_mut().filter(|p| p.flight == flight) {
            let after = at - page.pressed;
            page.steps.push(format!("{what} {after:.0}"));
        }
    }
    /// The last word on a flight; whatever comes after it is not written.
    pub(crate) fn close(flight: u64, how: &str) {
        let mut slot = PAGE.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|p| p.flight == flight) {
            if let Some(page) = slot.take() {
                drop(slot);
                super::super::window_trace(&format!("[flight {flight}] {how} | ms after the click: {}", page.steps.join(", ")));
            }
        }
    }
}

/// The flight whose picture is over its window, and the one that got none.
static READY: AtomicU64 = AtomicU64::new(0);
static GONE: AtomicU64 = AtomicU64::new(0);

/// The window whose picture is being taken or is on its way. Its page has nothing
/// left and asks to close it, and closing keeps the main thread busy just while the
/// picture flies: the main window could not draw the chat under it.
#[cfg(target_os = "macos")]
static HELD: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(target_os = "macos")]
fn let_go() {
    HELD.store(0, Ordering::SeqCst);
}

/// A window has been torn off: make the first panel now, seen by nobody.
pub(crate) fn rehearse(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        static DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if DONE.swap(true, Ordering::SeqCst) {
            return;
        }
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(REHEARSE_AFTER);
            let _ = app.run_on_main_thread(|| {
                let _ = super::no_abort("window_flight_rehearse", || {
                    unsafe { picture::rehearse() };
                    Ok(())
                });
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, REHEARSE_AFTER, CLOSE_LIMIT);
}

/// A picture being taken of a window.
pub(crate) struct Shot {
    #[cfg(target_os = "macos")]
    source: usize,
    #[cfg(target_os = "macos")]
    photo: std::sync::mpsc::Receiver<usize>,
    #[cfg(target_os = "macos")]
    ready: Option<usize>,
}

/// Take the picture of `from`, on the main thread, before anybody is told that the
/// tab goes. `None`: a window that cannot fly.
pub(crate) fn shoot(from: &tauri::Window, flight: u64, last: bool) -> Option<Shot> {
    #[cfg(target_os = "macos")]
    {
        let source = from.ns_window().ok()? as usize;
        let number = super::no_abort("window_flight_shoot", || Ok(unsafe { picture::number_of(source) })).ok().flatten();
        let Some(number) = number else {
            GONE.store(flight, Ordering::SeqCst);
            diary::close(flight, "no flight: the window is not on the screen, or fills it");
            return None;
        };
        HELD.store(if last { source } else { 0 }, Ordering::SeqCst);
        let (tx, photo) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let taken = unsafe { picture::photo_of(number) };
            diary::note(flight, "photo");
            // Nobody listens any more: the picture is thrown away here.
            if let Err(unread) = tx.send(taken) {
                unsafe { picture::throw_away(unread.0) };
            }
        });
        let ready = photo.recv_timeout(PICTURE_FIRST).ok();
        Some(Shot { source, photo, ready })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (from, flight, last, PICTURE_FIRST);
        None
    }
}

/// Lay the picture over its window, then `raise` the main one: the other way round the
/// torn-off window would sink under it and come back up. On the main thread; a picture
/// that is late is laid when it comes, and only the raising waits for it.
pub(crate) fn cover(app: &tauri::AppHandle, shot: Shot, flight: u64, last: bool, raise: impl FnOnce() + Send + 'static) {
    #[cfg(target_os = "macos")]
    {
        let Shot { source, photo, ready } = shot;
        let app = app.clone();
        if let Some(ready) = ready {
            laid_over(&app, source, ready, flight, last);
            raise();
            diary::note(flight, "main window up");
        } else {
            let app = app.clone();
            std::thread::spawn(move || {
                let late = photo.recv_timeout(RAISE_LIMIT).unwrap_or(0);
                let on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    laid_over(&on_main, source, late, flight, last);
                    raise();
                    diary::note(flight, "main window up");
                });
            });
        }
        std::thread::spawn(move || {
            std::thread::sleep(LANDING_LIMIT);
            let _ = app.run_on_main_thread(move || {
                let _ = super::no_abort("window_flight_limit", || {
                    if unsafe { picture::remove_unflown(flight) } {
                        let_go();
                        diary::close(flight, "no flight: nobody said in time where the tab is");
                    }
                    Ok(())
                });
            });
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, shot, flight, last, RAISE_LIMIT, LANDING_LIMIT, COVERED, &READY, &GONE);
        raise();
    }
}

#[cfg(target_os = "macos")]
fn laid_over(app: &tauri::AppHandle, source: usize, photo: usize, flight: u64, last: bool) {
    let laid = super::no_abort("window_flight_lay", || Ok(unsafe { picture::lay(source, photo, flight) })).unwrap_or(false);
    diary::note(flight, "covered");
    if !laid {
        let_go();
        GONE.store(flight, Ordering::SeqCst);
        diary::close(flight, "no flight: no picture");
        return;
    }
    READY.store(flight, Ordering::SeqCst);
    if last {
        go_out_of_sight(app, source, flight);
    }
}

/// See-through and not hidden: its page has still to let go of the tab and close the
/// window, and WebKit slows a hidden page down. A window still there long after is
/// shown again.
#[cfg(target_os = "macos")]
fn go_out_of_sight(app: &tauri::AppHandle, source: usize, flight: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        for (after, away) in [(COVERED, true), (LEFT_BEHIND, false)] {
            std::thread::sleep(after);
            let _ = app.run_on_main_thread(move || {
                let _ = super::no_abort("window_flight_sight", || {
                    unsafe { picture::see_through(source, away) };
                    if away {
                        diary::note(flight, "window away");
                    }
                    Ok(())
                });
            });
        }
    });
}

/// Is this window waiting for its picture to be over?
#[cfg(target_os = "macos")]
pub(crate) fn is_held(source: usize) -> bool {
    source != 0 && HELD.load(Ordering::SeqCst) == source
}

/// Off the main thread, before closing a held window.
#[cfg(target_os = "macos")]
pub(crate) fn wait_for_flight(source: usize) {
    let asked = std::time::Instant::now();
    while is_held(source) {
        if asked.elapsed() > CLOSE_LIMIT {
            let_go();
        }
        std::thread::sleep(Duration::from_millis(8));
    }
}

/// The picture can still be on its way when the tab is already drawn.
#[cfg(target_os = "macos")]
fn wait_for_picture(flight: u64) -> bool {
    let asked = std::time::Instant::now();
    while asked.elapsed() < LANDING_LIMIT {
        if READY.load(Ordering::SeqCst) == flight {
            return true;
        }
        if GONE.load(Ordering::SeqCst) == flight || CURRENT.load(Ordering::SeqCst) != flight {
            return false;
        }
        std::thread::sleep(Duration::from_millis(4));
    }
    false
}

/// The page that took the tab says where it drew it: the picture goes there. Said
/// again while it flies, it bends towards the new place: the tabs before that one
/// can still be opening up.
/// `false`: no flight, the page shows its tab as it is.
#[tauri::command]
pub(crate) async fn window_fly_home(window: tauri::Window, flight: u64, to: Landing, motion: Motion, seen: std::collections::BTreeMap<String, f64>) -> bool {
    let mut seen: Vec<_> = seen.into_iter().collect();
    seen.sort_by(|a, b| a.1.total_cmp(&b.1));
    diary::note(flight, "asked");
    for (what, at) in seen {
        diary::note_at(flight, &format!("page {what}"), at);
    }
    #[cfg(target_os = "macos")]
    {
        let work = move || {
            if !wait_for_picture(flight) {
                return false;
            }
            let (tx, rx) = std::sync::mpsc::channel();
            let app = tauri::Manager::app_handle(&window).clone();
            let asked = app.clone().run_on_main_thread(move || {
                let flew = super::no_abort("window_fly_home", || Ok(unsafe { fly(&app, &window, flight, to, motion) })).unwrap_or(false);
                let _ = tx.send(flew);
            });
            asked.is_ok() && rx.recv_timeout(LANDING_LIMIT).unwrap_or(false)
        };
        tauri::async_runtime::spawn_blocking(work).await.unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, flight, landing_on_screen((0.0, 0.0, 0.0, 0.0), to), fair(motion), picture_size((0.0, 0.0, 0.0, 0.0), 0.0));
        let _ = (LEFT_BEHIND, REMOVE_AFTER, Ordering::SeqCst);
        false
    }
}

#[cfg(target_os = "macos")]
unsafe fn fly(app: &tauri::AppHandle, main: &tauri::Window, flight: u64, to: Landing, motion: Motion) -> bool {
    let place = main.ns_window().ok().and_then(|ns| landing_on_screen(picture::page_of(ns as super::mac::id), to));
    let Some(place) = place.filter(|_| fair(motion)) else {
        picture::remove_unflown(flight);
        let_go();
        diary::close(flight, "no flight: the tab is out of sight");
        return false;
    };
    if picture::bend(flight, place) {
        return true;
    }
    if !picture::fly(flight, place, motion) {
        return false;
    }
    diary::note(flight, "off");
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs_f64(motion.duration / 1000.0) + REMOVE_AFTER);
        let _ = app.run_on_main_thread(move || {
            let _ = super::no_abort("window_flight_end", || {
                unsafe { picture::remove(flight) };
                let_go();
                diary::note(flight, "over");
                diary::close(flight, "flew");
                Ok(())
            });
        });
    });
    true
}

/// The drawing, on the main thread only.
#[cfg(target_os = "macos")]
pub(crate) mod picture {
    use super::{picture_size, Motion, Rect, CURRENT};
    use crate::mac::*;
    use objc2::encode::{Encoding, RefEncode};
    use std::ffi::c_void;
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;

    /// CoreGraphics objects as `msg_send!` must describe them.
    #[repr(C)]
    pub struct CgImage(c_void);
    unsafe impl RefEncode for CgImage {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGImage", &[]));
    }
    #[repr(C)]
    pub struct CgPath(c_void);
    unsafe impl RefEncode for CgPath {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGPath", &[]));
    }
    #[repr(C)]
    pub struct CgColor(c_void);
    unsafe impl RefEncode for CgColor {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGColor", &[]));
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGImageRelease(image: *mut CgImage);
        fn CGPathCreateWithRoundedRect(rect: NSRect, rx: f64, ry: f64, transform: *const c_void) -> *mut CgPath;
        fn CGPathRelease(path: *mut CgPath);
    }
    extern "C" {
        fn dlsym(handle: *mut c_void, name: *const std::ffi::c_char) -> *mut c_void;
    }
    #[link(name = "QuartzCore", kind = "framework")]
    extern "C" {}

    const CORNER: f64 = 10.0;
    const LANDED_CORNER: f64 = 6.0;
    /// The picture is whole for this part of the way, then fades on the tab. The
    /// curve has it on the tab by then: what fades is a picture that has arrived.
    const FADE_FROM: f64 = 0.55;

    /// One panel per display, by address. A panel across two is drawn on one only
    /// where each display has spaces of its own.
    struct Laid {
        flight: u64,
        panels: Vec<(usize, NSRect)>,
        from: Rect,
        flying: bool,
        /// Where it is going, and when it will be there.
        to: Rect,
        lands: std::time::Instant,
        bends: u32,
    }
    static LAID: Mutex<Option<Laid>> = Mutex::new(None);

    fn laid() -> std::sync::MutexGuard<'static, Option<Laid>> {
        LAID.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The window as the screen shows it, its browser pages included. Looked up by
    /// name: a system without it means no flight, not an app that does not start.
    /// Any thread may ask: it is the window server that answers. An address, 0 for none.
    pub unsafe fn photo_of(number: u32) -> usize {
        type Capture = unsafe extern "C" fn(NSRect, u32, u32, u32) -> *mut CgImage;
        // -2: every library already loaded.
        let found = dlsym(-2isize as *mut c_void, c"CGWindowListCreateImage".as_ptr());
        if found.is_null() {
            return 0;
        }
        let capture: Capture = std::mem::transmute(found);
        // CGRectNull: the bounds of the window. 8: only this one. 1 | 8: without its
        // shadow, at the resolution of the display.
        let whole = NSRect { origin: NSPoint { x: f64::INFINITY, y: f64::INFINITY }, size: NSSize { width: 0.0, height: 0.0 } };
        capture(whole, 8, number, 1 | 8) as usize
    }

    unsafe fn primary_height() -> f64 {
        let screens: id = msg_send![class!(NSScreen), screens];
        let primary: id = msg_send![screens, firstObject];
        if primary == nil {
            return 0.0;
        }
        let frame: NSRect = msg_send![primary, frame];
        frame.size.height
    }

    /// The content of a window, y growing down from the top of the primary display.
    pub unsafe fn page_of(window: id) -> Rect {
        let view: id = msg_send![window, contentView];
        let bounds: NSRect = msg_send![view, bounds];
        let inside: NSRect = msg_send![view, convertRect: bounds, toView: nil];
        let r: NSRect = msg_send![window, convertRectToScreen: inside];
        (r.origin.x, primary_height() - r.origin.y - r.size.height, r.size.width, r.size.height)
    }

    /// `rect` inside a panel, y growing up.
    fn local(rect: Rect, primary: f64, panel: NSRect) -> NSRect {
        NSRect::new(
            NSPoint::new(rect.0 - panel.origin.x, primary - rect.1 - rect.3 - panel.origin.y),
            NSSize::new(rect.2, rect.3),
        )
    }

    unsafe fn rounded(size: NSSize, corner: f64) -> *mut CgPath {
        let corner = corner.min(size.width / 2.0).min(size.height / 2.0);
        CGPathCreateWithRoundedRect(NSRect::new(NSPoint::new(0.0, 0.0), size), corner, corner, std::ptr::null())
    }

    unsafe fn quietly(change: impl FnOnce()) {
        let _: () = msg_send![class!(CATransaction), begin];
        let _: () = msg_send![class!(CATransaction), setDisableActions: true];
        change();
        let _: () = msg_send![class!(CATransaction), commit];
    }

    /// Its number for the window server. `None` for a window nobody sees, and in full
    /// screen (1 << 14): there the system slides the whole display away, which is the
    /// movement, and a second one over it would fight it.
    pub unsafe fn number_of(window: usize) -> Option<u32> {
        clear(&mut laid());
        let window = window as id;
        let visible: bool = msg_send![window, isVisible];
        let away: bool = msg_send![window, isMiniaturized];
        let number: isize = msg_send![window, windowNumber];
        let style: usize = msg_send![window, styleMask];
        (visible && !away && number > 0 && style & (1 << 14) == 0).then_some(number as u32)
    }

    pub unsafe fn throw_away(photo: usize) {
        if photo != 0 {
            CGImageRelease(photo as *mut CgImage);
        }
    }

    /// Lay `photo` exactly over its window, and take care of it. `false`: no picture.
    pub unsafe fn lay(source: usize, photo: usize, flight: u64) -> bool {
        let photo = photo as *mut CgImage;
        if photo.is_null() {
            return false;
        }
        if CURRENT.load(Ordering::SeqCst) != flight || !alive(source) {
            CGImageRelease(photo);
            return false;
        }
        clear(&mut laid());
        let window = source as id;
        let primary = primary_height();
        let frame: NSRect = msg_send![window, frame];
        let from: Rect = (frame.origin.x, primary - frame.origin.y - frame.size.height, frame.size.width, frame.size.height);
        let mut panels = Vec::new();
        let screens: id = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        for i in 0..count {
            let screen: id = msg_send![screens, objectAtIndex: i];
            let area: NSRect = msg_send![screen, frame];
            let scale: f64 = msg_send![screen, backingScaleFactor];
            let panel = new_panel(area);
            if panel == nil {
                continue;
            }
            quietly(|| unsafe { put_layers(panel, photo, local(from, primary, area), scale) });
            let _: () = msg_send![panel, orderFrontRegardless];
            panels.push((panel as usize, area));
        }
        CGImageRelease(photo);
        let _: () = msg_send![class!(CATransaction), flush];
        let there = !panels.is_empty();
        *laid() = Some(Laid { flight, panels, from, flying: false, to: from, lands: std::time::Instant::now(), bends: 0 });
        there
    }

    unsafe fn new_panel(area: NSRect) -> id {
        let panel: id = msg_send![class!(NSPanel), alloc];
        // No border, and it never activates the app (1 << 7).
        let panel: id = msg_send![panel, initWithContentRect: area, styleMask: 1usize << 7, backing: 2usize, defer: false];
        if panel == nil {
            return nil;
        }
        let clear: id = msg_send![class!(NSColor), clearColor];
        let _: () = msg_send![panel, setBackgroundColor: clear];
        let _: () = msg_send![panel, setOpaque: false];
        let _: () = msg_send![panel, setHasShadow: false];
        let _: () = msg_send![panel, setReleasedWhenClosed: false];
        // A click goes to the tab, already in place underneath.
        let _: () = msg_send![panel, setIgnoresMouseEvents: true];
        let _: () = msg_send![panel, setHidesOnDeactivate: false];
        let _: () = msg_send![panel, setAnimationBehavior: 2isize];
        let _: () = msg_send![panel, setLevel: 101isize];
        // All spaces, still while they slide, not in the window cycle, over full screen.
        let _: () = msg_send![panel, setCollectionBehavior: (1usize << 0) | (1 << 4) | (1 << 6) | (1 << 8)];
        let root: id = msg_send![panel, contentView];
        let _: () = msg_send![root, setWantsLayer: true];
        panel
    }

    /// A shadow, in it a rounded frame that cuts, in it the picture held by its top.
    unsafe fn put_layers(panel: id, photo: *mut CgImage, at: NSRect, scale: f64) {
        let root: id = msg_send![panel, contentView];
        let host: id = msg_send![root, layer];
        let [shade, frame, image]: [id; 3] = std::array::from_fn(|_| msg_send![class!(CALayer), new]);
        let size = at.size;
        for layer in [shade, frame, image] {
            let _: () = msg_send![layer, setAnchorPoint: NSPoint::new(0.0, 1.0)];
            let _: () = msg_send![layer, setBounds: NSRect::new(NSPoint::new(0.0, 0.0), size)];
            let _: () = msg_send![layer, setContentsScale: scale];
        }
        let _: () = msg_send![shade, setPosition: NSPoint::new(at.origin.x, at.origin.y + size.height)];
        for inner in [frame, image] {
            let _: () = msg_send![inner, setPosition: NSPoint::new(0.0, size.height)];
        }
        let black: id = msg_send![class!(NSColor), blackColor];
        let black: *mut CgColor = msg_send![black, CGColor];
        let _: () = msg_send![shade, setShadowColor: black];
        let _: () = msg_send![shade, setShadowOpacity: 0.3f32];
        let _: () = msg_send![shade, setShadowRadius: 18.0f64];
        let _: () = msg_send![shade, setShadowOffset: NSSize::new(0.0, -8.0)];
        let path = rounded(size, CORNER);
        let _: () = msg_send![shade, setShadowPath: path];
        CGPathRelease(path);
        let _: () = msg_send![frame, setMasksToBounds: true];
        let _: () = msg_send![frame, setCornerRadius: CORNER];
        // The light edge the system draws around a dark window: without it a dark picture
        // is lost on the dark window it flies over. On a light one it is not seen.
        let edge: id = msg_send![class!(NSColor), colorWithWhite: 1.0f64, alpha: 0.28f64];
        let edge: *mut CgColor = msg_send![edge, CGColor];
        let _: () = msg_send![frame, setBorderColor: edge];
        let _: () = msg_send![frame, setBorderWidth: 1.0f64];
        let _: () = msg_send![image, setContents: photo.cast::<objc2::runtime::AnyObject>()];
        let _: () = msg_send![host, addSublayer: shade];
        let _: () = msg_send![shade, addSublayer: frame];
        let _: () = msg_send![frame, addSublayer: image];
        for layer in [shade, frame, image] {
            let _: () = msg_send![layer, release];
        }
    }

    /// `msg_send!` has no way to write a selector whose arguments have no name.
    unsafe fn curve_of(c: [f64; 4]) -> id {
        type Make = unsafe extern "C-unwind" fn(*const Class, Sel, f32, f32, f32, f32) -> id;
        let make: Make = std::mem::transmute(objc2::ffi::objc_msgSend as unsafe extern "C-unwind" fn());
        let [a, b, c, d] = c.map(|n| n as f32);
        make(class!(CAMediaTimingFunction), Sel::register(c"functionWithControlPoints::::"), a, b, c, d)
    }

    unsafe fn number(n: f64) -> id {
        msg_send![class!(NSNumber), numberWithDouble: n]
    }
    unsafe fn point(x: f64, y: f64) -> id {
        msg_send![class!(NSValue), valueWithPoint: NSPoint::new(x, y)]
    }
    unsafe fn bounds(size: NSSize) -> id {
        msg_send![class!(NSValue), valueWithRect: NSRect::new(NSPoint::new(0.0, 0.0), size)]
    }

    /// Moves one property to its end and leaves it there.
    unsafe fn animate(layer: id, key: &str, from: id, to: id, seconds: f64, curve: id, begin: f64) {
        let key = nsstring(key);
        let move_: id = msg_send![class!(CABasicAnimation), animationWithKeyPath: &*key];
        let _: () = msg_send![move_, setFromValue: from];
        let _: () = msg_send![move_, setToValue: to];
        let _: () = msg_send![move_, setDuration: seconds];
        let _: () = msg_send![move_, setTimingFunction: curve];
        let _: () = msg_send![move_, setRemovedOnCompletion: false];
        let _: () = msg_send![move_, setFillMode: &*nsstring("both")];
        if begin > 0.0 {
            let _: () = msg_send![move_, setBeginTime: begin];
        }
        let _: () = msg_send![layer, addAnimation: move_, forKey: &*key];
    }

    /// Off it goes. `false`: there is no picture to send.
    pub unsafe fn fly(flight: u64, to: Rect, motion: Motion) -> bool {
        let mut slot = laid();
        let Some(laid) = slot.as_mut().filter(|l| l.flight == flight && !l.flying && !l.panels.is_empty()) else { return false };
        laid.flying = true;
        laid.to = to;
        laid.lands = std::time::Instant::now() + std::time::Duration::from_secs_f64(motion.duration / 1000.0);
        let primary = primary_height();
        let seconds = motion.duration / 1000.0;
        let curve = curve_of(motion.curve);
        let straight: id = msg_send![class!(CAMediaTimingFunction), functionWithName: &*nsstring("linear")];
        let small = picture_size(laid.from, to.2);
        for &(panel, area) in &laid.panels {
            let shade = shade_of(panel);
            if shade == nil {
                continue;
            }
            let frame: id = msg_send![shade, sublayers];
            let frame: id = msg_send![frame, firstObject];
            let image: id = msg_send![frame, sublayers];
            let image: id = msg_send![image, firstObject];
            let (a, b) = (local(laid.from, primary, area), local(to, primary, area));
            let image_end = NSSize::new(small.0, small.1);
            animate(shade, "position", point(a.origin.x, a.origin.y + a.size.height), point(b.origin.x, b.origin.y + b.size.height), seconds, curve, 0.0);
            for (layer, end) in [(shade, b.size), (frame, b.size), (image, image_end)] {
                animate(layer, "bounds", bounds(a.size), bounds(end), seconds, curve, 0.0);
            }
            for layer in [frame, image] {
                animate(layer, "position", point(0.0, a.size.height), point(0.0, b.size.height), seconds, curve, 0.0);
            }
            animate(frame, "cornerRadius", number(CORNER), number(LANDED_CORNER), seconds, curve, 0.0);
            let (wide, tight) = (rounded(a.size, CORNER), rounded(b.size, LANDED_CORNER));
            animate(shade, "shadowPath", wide.cast(), tight.cast(), seconds, curve, 0.0);
            CGPathRelease(wide);
            CGPathRelease(tight);
            extern "C" {
                fn CACurrentMediaTime() -> f64;
            }
            let now: f64 = msg_send![shade, convertTime: CACurrentMediaTime(), fromLayer: nil];
            animate(shade, "opacity", number(1.0), number(0.0), seconds * (1.0 - FADE_FROM), straight, now + seconds * FADE_FROM);
        }
        let _: () = msg_send![class!(CATransaction), flush];
        true
    }

    /// Its tab moved while the picture is on the way: the difference is added over the
    /// time left, on top of the flight, which goes on without a jerk. `false`: it is
    /// not flying.
    pub unsafe fn bend(flight: u64, to: Rect) -> bool {
        let mut slot = laid();
        let Some(laid) = slot.as_mut().filter(|l| l.flight == flight && l.flying) else { return false };
        let (dx, dy) = (to.0 - laid.to.0, to.1 - laid.to.1);
        let left = laid.lands.saturating_duration_since(std::time::Instant::now()).as_secs_f64();
        if left < 0.02 || (dx.abs() < 0.5 && dy.abs() < 0.5) {
            return true;
        }
        laid.to = (to.0, to.1, laid.to.2, laid.to.3);
        laid.bends += 1;
        let ease: id = msg_send![class!(CAMediaTimingFunction), functionWithName: &*nsstring("easeOut")];
        for &(panel, _) in &laid.panels {
            let shade = shade_of(panel);
            if shade == nil {
                continue;
            }
            // By `transform`: an addition to `position` is lost under the flight, which
            // sets it (measured, whatever the order they are added in).
            for (axis, by) in [("x", dx), ("y", -dy)] {
                let more: id = msg_send![class!(CABasicAnimation), animationWithKeyPath: &*nsstring(&format!("transform.translation.{axis}"))];
                let _: () = msg_send![more, setAdditive: true];
                let _: () = msg_send![more, setFromValue: number(0.0)];
                let _: () = msg_send![more, setToValue: number(by)];
                let _: () = msg_send![more, setDuration: left];
                let _: () = msg_send![more, setTimingFunction: ease];
                let _: () = msg_send![more, setRemovedOnCompletion: false];
                let _: () = msg_send![more, setFillMode: &*nsstring("both")];
                let _: () = msg_send![shade, addAnimation: more, forKey: &*nsstring(&format!("bend-{}-{axis}", laid.bends))];
            }
        }
        true
    }

    /// The outermost layer of the picture in a panel.
    unsafe fn shade_of(panel: usize) -> id {
        let root: id = msg_send![panel as id, contentView];
        let host: id = msg_send![root, layer];
        let sublayers: id = msg_send![host, sublayers];
        msg_send![sublayers, lastObject]
    }

    /// Is `window` still one of the app's? Its address may be of a closed one.
    unsafe fn alive(window: usize) -> bool {
        let app: id = msg_send![class!(NSApplication), sharedApplication];
        let windows: id = msg_send![app, windows];
        let count: usize = msg_send![windows, count];
        (0..count).any(|i| {
            let w: id = msg_send![windows, objectAtIndex: i];
            w as usize == window
        })
    }

    pub unsafe fn see_through(window: usize, on: bool) {
        if !alive(window) {
            return;
        }
        if on {
            // No closing animation of the system's own, of a window already gone.
            let _: () = msg_send![window as id, setAnimationBehavior: 2isize];
        }
        let _: () = msg_send![window as id, setAlphaValue: if on { 0.0f64 } else { 1.0 }];
        let _: () = msg_send![window as id, setIgnoresMouseEvents: on];
    }

    unsafe fn clear(slot: &mut Option<Laid>) {
        let Some(old) = slot.take() else { return };
        for (panel, _) in old.panels {
            let _: () = msg_send![panel as id, orderOut: nil];
            let _: () = msg_send![panel as id, close];
            let _: () = msg_send![panel as id, release];
        }
    }

    pub unsafe fn rehearse() {
        let away = NSRect::new(NSPoint::new(-20000.0, -20000.0), NSSize::new(64.0, 64.0));
        let panel = new_panel(away);
        if panel == nil {
            return;
        }
        let _: () = msg_send![panel, setAlphaValue: 0.0f64];
        let _: () = msg_send![panel, orderFrontRegardless];
        let _: () = msg_send![class!(CATransaction), flush];
        let _: () = msg_send![panel, orderOut: nil];
        let _: () = msg_send![panel, close];
        let _: () = msg_send![panel, release];
    }

    /// This flight is over. A newer one has its own picture on the screen.
    pub unsafe fn remove(flight: u64) {
        let mut slot = laid();
        if slot.as_ref().is_some_and(|l| l.flight == flight) {
            clear(&mut slot);
        }
    }

    /// Nobody said where the tab went: the picture leaves the window as it is.
    pub unsafe fn remove_unflown(flight: u64) -> bool {
        let mut slot = laid();
        let waiting = slot.as_ref().is_some_and(|l| l.flight == flight && !l.flying);
        if waiting {
            clear(&mut slot);
        }
        waiting
    }

    #[allow(dead_code)]
    pub unsafe fn clear_all() {
        clear(&mut laid());
    }

    /// Where the flying picture is right now, for the check on real windows.
    #[allow(dead_code)]
    pub unsafe fn seen() -> Option<(Rect, f64)> {
        let slot = laid();
        let laid = slot.as_ref()?;
        let &(panel, area) = laid.panels.first()?;
        let shade = shade_of(panel);
        let shown: id = msg_send![shade, presentationLayer];
        if shown == nil {
            return None;
        }
        let r: NSRect = msg_send![shown, frame];
        let opacity: f32 = msg_send![shown, opacity];
        Some(((area.origin.x + r.origin.x, primary_height() - area.origin.y - r.origin.y - r.size.height, r.size.width, r.size.height), opacity as f64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: Rect = (-829.0, -1410.0, 1720.0, 1410.0);

    #[test]
    fn the_landing_is_the_tab_wherever_the_main_window_is() {
        // The main window on a display above and to the left of the primary one.
        let tab = Landing { x: 300.0, y: 5.0, w: 160.0, h: 30.0, view: 1720.0 };
        assert_eq!(landing_on_screen(PAGE, tab), Some((-529.0, -1405.0, 160.0, 30.0)));
        // The page at 200%: it counts half as many pixels.
        let zoomed = Landing { x: 150.0, y: 2.5, w: 80.0, h: 15.0, view: 860.0 };
        assert_eq!(landing_on_screen(PAGE, zoomed), landing_on_screen(PAGE, tab));
    }

    #[test]
    fn a_tab_out_of_sight_is_no_landing() {
        for to in [
            Landing { x: 1700.0, y: 5.0, w: 160.0, h: 30.0, view: 1720.0 },
            Landing { x: 10.0, y: -200.0, w: 160.0, h: 30.0, view: 1720.0 },
            Landing { x: 10.0, y: 5.0, w: 0.0, h: 30.0, view: 1720.0 },
            Landing { x: f64::NAN, y: 5.0, w: 160.0, h: 30.0, view: 1720.0 },
        ] {
            assert_eq!(landing_on_screen(PAGE, to), None, "{to:?}");
        }
    }

    #[test]
    fn the_picture_is_not_squashed_into_the_shape_of_a_tab() {
        let (w, h) = picture_size((0.0, 0.0, 1720.0, 1084.0), 160.0);
        assert_eq!(w, 160.0);
        assert!((w / h - 1720.0 / 1084.0).abs() < 1e-9);
    }

    #[test]
    fn a_motion_that_would_stay_on_the_screen_is_refused() {
        let curve = [0.32, 0.72, 0.0, 1.0];
        assert!(fair(Motion { duration: 400.0, curve }));
        assert!(!fair(Motion { duration: 60_000.0, curve }));
        assert!(!fair(Motion { duration: 0.0, curve }));
        assert!(!fair(Motion { duration: 400.0, curve: [f64::NAN, 0.0, 0.0, 1.0] }));
    }
}
