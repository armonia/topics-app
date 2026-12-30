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

/// A window giving up its last tab, whose picture is being taken or is on its way. Its
/// page has nothing left and asks to close it, and closing keeps the main thread busy
/// just while the picture flies: the main window could not draw the chat under it.
/// Each belongs to its own flight: two can be in the air half a second apart.
#[cfg(any(target_os = "macos", test))]
struct Held {
    flight: u64,
    window: usize,
    /// The main window has the tab, and its picture has set off.
    flying: bool,
    /// Its page has asked to close it.
    closing: bool,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct Hold(Vec<Held>);

#[cfg(any(target_os = "macos", test))]
impl Hold {
    fn take(&mut self, flight: u64, window: usize) {
        self.0.push(Held { flight, window, flying: false, closing: false });
    }
    fn has(&self, window: usize) -> bool {
        self.0.iter().any(|h| h.window == window)
    }
    fn sets_off(&mut self, flight: u64) {
        self.0.iter_mut().filter(|h| h.flight == flight).for_each(|h| h.flying = true);
    }
    fn closes(&mut self, window: usize) {
        self.0.iter_mut().filter(|h| h.window == window).for_each(|h| h.closing = true);
    }
    /// This flight is over: its window, and no other, may close.
    fn let_go(&mut self, flight: u64) {
        self.0.retain(|h| h.flight != flight);
    }
    /// It has waited enough: it may close, whatever its flight is doing.
    fn forget(&mut self, window: usize) {
        self.0.retain(|h| h.window != window);
    }
    /// Nobody took the tab in time. The window to show again, unless it is closing: it
    /// would be seen empty for a frame.
    fn give_back(&mut self, flight: u64) -> Option<usize> {
        let at = self.0.iter().position(|h| h.flight == flight && !h.flying)?;
        let held = self.0.remove(at);
        (!held.closing).then_some(held.window)
    }
}

#[cfg(target_os = "macos")]
static HELD: std::sync::Mutex<Hold> = std::sync::Mutex::new(Hold(Vec::new()));

#[cfg(target_os = "macos")]
fn held() -> std::sync::MutexGuard<'static, Hold> {
    HELD.lock().unwrap_or_else(|e| e.into_inner())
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
        if last {
            held().take(flight, source);
        }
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
        if ready == Some(0) {
            held().let_go(flight);
            GONE.store(flight, Ordering::SeqCst);
            diary::close(flight, "no flight: no picture");
            return None;
        }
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
                    // The window first: the picture goes from over it, not from over nothing.
                    let back = held().give_back(flight);
                    if let Some(window) = back {
                        unsafe { picture::see_through(window, false) };
                    }
                    if unsafe { picture::remove_unflown(flight) } {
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
        held().let_go(flight);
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
                    // A busy main thread can get here after the picture has left.
                    if away && !unsafe { picture::is_there(flight) } {
                        return Ok(());
                    }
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
    held().has(source)
}

/// Off the main thread, before closing a held window.
#[cfg(target_os = "macos")]
pub(crate) fn wait_for_flight(source: usize) {
    let asked = std::time::Instant::now();
    held().closes(source);
    while is_held(source) && asked.elapsed() < CLOSE_LIMIT {
        std::thread::sleep(Duration::from_millis(8));
    }
    held().forget(source);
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
        held().let_go(flight);
        diary::close(flight, "no flight: the tab is out of sight");
        return false;
    };
    if picture::bend(flight, place) {
        return true;
    }
    if !picture::fly(flight, place, motion) {
        return false;
    }
    held().sets_off(flight);
    diary::note(flight, "off");
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs_f64(motion.duration / 1000.0) + REMOVE_AFTER);
        let _ = app.run_on_main_thread(move || {
            let _ = super::no_abort("window_flight_end", || {
                unsafe { picture::remove(flight) };
                held().let_go(flight);
                diary::note(flight, "over");
                diary::close(flight, "flew");
                Ok(())
            });
        });
    });
    true
}

#[cfg(target_os = "macos")]
#[path = "window_flight_picture.rs"]
pub(crate) mod picture;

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
    fn the_end_of_a_flight_lets_go_of_its_own_window_only() {
        let mut held = Hold::default();
        held.take(1, 0xa);
        held.sets_off(1);
        held.take(2, 0xb);
        held.let_go(1);
        assert!(!held.has(0xa) && held.has(0xb), "the second window waits for its own picture");
        held.forget(0xb);
        assert!(!held.has(0xb), "a window that waited too long closes, and does not wait again");
    }

    #[test]
    fn a_window_nobody_took_the_tab_of_is_given_back() {
        let mut held = Hold::default();
        held.take(1, 0xa);
        held.take(2, 0xb);
        assert_eq!(held.give_back(1), Some(0xa), "also when a newer flight has taken over");
        held.sets_off(2);
        assert_eq!(held.give_back(2), None, "its tab is in the main window");
        held.take(3, 0xc);
        held.closes(0xc);
        assert_eq!(held.give_back(3), None, "it is closing: not shown empty");
        assert!(!held.has(0xc), "and it can close");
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
