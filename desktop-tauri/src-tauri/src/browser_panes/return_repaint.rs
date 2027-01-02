//! A pane shown again is woken and resized, and the log says whether it drew (NATIVERETURN-01).
//!
//! The report: after a tab switch a page stays black until the window is resized. The client does the same for its
//! own tabs (`lib/shell/nativePaneReturn`); this covers every other caller of `browser_set_visible`. The one-point
//! bounce of `browser_set_bounds_inner` does not: it runs while the returning view is still hidden.
//!
//! One second after the return the shell also reads, without changing anything, how many surfaces the page's layers
//! hold, how many of them the system emptied, and whether WebKit says the page is suspended. The calls that answer
//! are private ones, looked up by name: a system without them writes nothing about them.
//!
//! What it read goes to the SERVER LOG, the one the client's own line is in: the stderr of the installed app is
//! /dev/null. One line for a return, and only for a page that was not drawn or was suspended, or whose pane changed
//! size right after: the gesture that cures a black page, and the reading then says whether it was black.

use super::*;
use std::collections::HashMap;
use std::ffi::{c_char, c_void};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SHRINK_PT: f64 = 4.0;
const HOLD: Duration = Duration::from_millis(50);
const CHECK: Duration = Duration::from_secs(1);
/// An answer later than this moves nothing: what is on screen by then is another story.
const LAST_ANSWER: Duration = Duration::from_secs(60);
/// An answer slower than this is written down.
const SLOW_ANSWER: Duration = Duration::from_millis(700);
/// How long after the check a change of size is still about this return, and how often it is looked for.
const WATCH: Duration = Duration::from_secs(14);
const LOOK: Duration = Duration::from_millis(250);
/// A pane back where it was within this was moved by a hand.
const BACK: Duration = Duration::from_secs(5);
/// A change under this is not one: the returns themselves take `SHRINK_PT` off.
const RESIZE_PT: f64 = 8.0;

/// How many times each pane was shown or hidden: a late step of an older return does nothing.
static TURNS: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

fn turn(id: &str, step: u64) -> u64 {
    let mut turns = TURNS.lock().unwrap_or_else(|p| p.into_inner());
    let n = turns
        .get_or_insert_with(HashMap::new)
        .entry(id.to_string())
        .or_insert(0);
    *n += step;
    *n
}

fn last_rect(id: &str) -> Option<(f64, f64, f64, f64)> {
    let cache = browser_bounds_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    cache.get(id).copied()
}

/// The place of a pane that is still the one shown and is on screen: never one that was hidden or shown again
/// since, never placed, or parked.
pub(crate) fn on_screen_rect(
    current: bool,
    rect: Option<(f64, f64, f64, f64)>,
) -> Option<(f64, f64, f64, f64)> {
    rect.filter(|r| current && r.0 > PARKED_X_THRESHOLD && r.2 >= 64.0 && r.3 >= 64.0)
}

/// The geometry commands run on the main thread: a rect read and applied there cannot be overtaken by one of them.
fn on_main(wv: &tauri::Webview, step: impl FnOnce(&tauri::Webview) + Send + 'static) {
    use tauri::Manager;
    let view = wv.clone();
    let _ = wv.app_handle().run_on_main_thread(move || step(&view));
}

pub(crate) fn after_visibility(wv: &tauri::Webview, id: &str, visible: bool) {
    let mine = turn(id, 1);
    if !visible {
        return;
    }
    resize_on_answer(wv, id.to_string(), mine);
    let (wv, id) = (wv.clone(), id.to_string());
    std::thread::spawn(move || {
        std::thread::sleep(CHECK);
        let place = || on_screen_rect(turn(&id, 0) == mine, last_rect(&id));
        let Some(start) = place() else { return };
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as u64);
        let (tell, told) = std::sync::mpsc::channel();
        let _ = wv.with_webview(move |platform| unsafe {
            let _ = tell.send(read_drawing(platform.inner() as crate::mac::id));
        });
        let Ok(Some(drawing)) = told.recv_timeout(LAST_ANSWER) else {
            return;
        };
        let mut moved = Moved::default();
        let read = Instant::now();
        while read.elapsed() < WATCH && turn(&id, 0) == mine {
            std::thread::sleep(LOOK);
            // Parked while a divider is dragged: the size that counts is the one it comes back with.
            if let Some(r) = place() {
                moved.note(r.2 - start.2, r.3 - start.3, read.elapsed());
            }
        }
        if let Some(line) = log_line(&id, at, &drawing, &moved) {
            let _ = crate::tray_menu_actions::daemon_exchange(
                "/api/client-trace",
                &line,
                "x-client-id: shell\r\n",
            );
        }
    });
}

/// What the page held one second after its return. `None` is a system that does not say.
struct Drawing {
    /// All of them, the emptied ones, the ones the system may empty.
    surfaces: Option<(u32, u32, u32)>,
    suspended: Option<bool>,
}

/// How far the pane went from the size it had at the check, and whether it also came back.
#[derive(Default)]
struct Moved {
    far: f64,
    left: Option<Duration>,
    back: bool,
}

impl Moved {
    fn note(&mut self, dw: f64, dh: f64, now: Duration) {
        let d = dw.abs().max(dh.abs());
        self.far = self.far.max(d);
        if self.far < RESIZE_PT {
            return;
        }
        let left = *self.left.get_or_insert(now);
        // A hand does not land on the exact point it left.
        self.back |= d <= self.far / 4.0 && now.saturating_sub(left) <= BACK;
    }
}

/// The body of the one line of a return, or `None` when there is nothing to say. No address and no title.
fn log_line(id: &str, at: u64, drawing: &Drawing, moved: &Moved) -> Option<serde_json::Value> {
    let blank = drawing
        .surfaces
        .is_some_and(|(all, empty, _)| all == 0 || empty > 0);
    let resized = moved.far >= RESIZE_PT;
    if !blank && drawing.suspended != Some(true) && !resized {
        return None;
    }
    Some(serde_json::json!({ "events": [{
        "at": at,
        "event": "browser page drawing",
        "fields": {
            "contextId": id,
            "surfaces": drawing.surfaces.map(|s| s.0),
            "empty": drawing.surfaces.map(|s| s.1),
            "volatile": drawing.surfaces.map(|s| s.2),
            "suspended": drawing.suspended,
            "movedPt": if resized { moved.far.round() as u64 } else { 0 },
            "resizedByHand": moved.back,
        },
    }] }))
}

/// An evaluation wakes a suspended page, and its answer says the page is there to draw the new size: the resize
/// waits for it, however long within `LAST_ANSWER`, instead of guessing a delay.
fn resize_on_answer(wv: &tauri::Webview, id: String, mine: u64) {
    let view = wv.clone();
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let page = platform.inner() as id;
        if page == nil {
            return;
        }
        let asked = Instant::now();
        // WebKit calls this on the main thread, where the geometry commands run.
        let answered = block2::RcBlock::new(move |_result: id, _error: id| {
            let waited = asked.elapsed();
            if waited > SLOW_ANSWER {
                eprintln!(
                    "[browser_return] {id}: answered after {} ms",
                    waited.as_millis()
                );
            }
            let current = waited <= LAST_ANSWER && turn(&id, 0) == mine;
            let Some(r) = on_screen_rect(current, last_rect(&id)) else {
                return;
            };
            let _ = view.set_size(tauri::LogicalSize::new(r.2, r.3 - SHRINK_PT));
            restore_later(view.clone(), id.clone());
        });
        let script = nsstring("void 0");
        let _: () = msg_send![page, evaluateJavaScript: &*script, completionHandler: &*answered];
    });
}

/// Back to the size last asked for, whatever happened since: a view is never left short.
fn restore_later(wv: tauri::Webview, id: String) {
    std::thread::spawn(move || {
        std::thread::sleep(HOLD);
        on_main(&wv, move |wv| {
            if let Some(r) = last_rect(&id) {
                let _ = wv.set_size(tauri::LogicalSize::new(r.2.max(1.0), r.3.max(1.0)));
            }
        });
    });
}

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn CFGetTypeID(cf: *const c_void) -> usize;
}

type TypeIdFn = unsafe extern "C" fn() -> usize;
type SurfaceOfFn = unsafe extern "C" fn(*const c_void) -> *mut c_void;
type PurgeableFn = unsafe extern "C" fn(*mut c_void, u32, *mut u32) -> i32;

/// `RTLD_DEFAULT` of `<dlfcn.h>` on macOS.
const ANY_IMAGE: *mut c_void = -2isize as *mut c_void;
/// `IOSurfacePurgeabilityState`: volatile, empty, and "tell me, change nothing".
const VOLATILE: u32 = 1;
const EMPTY: u32 = 2;
const KEEP_CURRENT: u32 = 3;

struct Surfaces {
    surface_type: usize,
    wrapper_type: usize,
    unwrap: SurfaceOfFn,
    purgeable: PurgeableFn,
    all: u32,
    empty: u32,
    volatile: u32,
}

impl Surfaces {
    unsafe fn find() -> Option<Self> {
        let get = |name: &std::ffi::CStr| {
            let p = dlsym(ANY_IMAGE, name.as_ptr());
            (!p.is_null()).then_some(p)
        };
        let surface_type: TypeIdFn = std::mem::transmute(get(c"IOSurfaceGetTypeID")?);
        let wrapper_type: TypeIdFn = std::mem::transmute(get(c"CAIOSurfaceGetTypeID")?);
        Some(Self {
            surface_type: surface_type(),
            wrapper_type: wrapper_type(),
            unwrap: std::mem::transmute::<*mut c_void, SurfaceOfFn>(get(
                c"CAIOSurfaceGetIOSurface",
            )?),
            purgeable: std::mem::transmute::<*mut c_void, PurgeableFn>(get(
                c"IOSurfaceSetPurgeable",
            )?),
            all: 0,
            empty: 0,
            volatile: 0,
        })
    }

    unsafe fn count(&mut self, layer: crate::mac::id, depth: usize) {
        use crate::mac::*;
        if layer == nil || depth > 24 {
            return;
        }
        let contents: id = msg_send![layer, contents];
        if contents != nil {
            let cf = contents as *const c_void;
            let kind = CFGetTypeID(cf);
            let surface = if kind == self.surface_type {
                contents as *mut c_void
            } else if kind == self.wrapper_type {
                (self.unwrap)(cf)
            } else {
                std::ptr::null_mut()
            };
            let mut state = 0u32;
            if !surface.is_null() && (self.purgeable)(surface, KEEP_CURRENT, &mut state) == 0 {
                self.all += 1;
                self.empty += u32::from(state == EMPTY);
                self.volatile += u32::from(state == VOLATILE);
            }
        }
        let children: id = msg_send![layer, sublayers];
        if children != nil {
            let n: usize = msg_send![children, count];
            for i in 0..n {
                let child: id = msg_send![children, objectAtIndex: i];
                self.count(child, depth + 1);
            }
        }
    }
}

/// Main thread. Reads only.
unsafe fn read_drawing(view: crate::mac::id) -> Option<Drawing> {
    use crate::mac::*;
    if view == nil {
        return None;
    }
    let known: bool = msg_send![view, respondsToSelector: sel!(_isSuspended)];
    let suspended = if known {
        let answer: bool = msg_send![view, _isSuspended];
        Some(answer)
    } else {
        None
    };
    let surfaces = Surfaces::find().map(|mut s| {
        let layer: id = msg_send![view, layer];
        s.count(layer, 0);
        (s.all, s.empty, s.volatile)
    });
    Some(Drawing {
        surfaces,
        suspended,
    })
}

#[cfg(test)]
mod tests {
    use super::{log_line, on_screen_rect, Drawing, Moved};
    use std::time::Duration;

    #[test]
    fn only_the_pane_still_shown_and_on_screen_is_resized() {
        let on = (10.0, 20.0, 800.0, 600.0);
        assert_eq!(on_screen_rect(true, Some(on)), Some(on));
        assert_eq!(on_screen_rect(false, Some(on)), None);
        assert_eq!(on_screen_rect(true, None), None);
        assert_eq!(
            on_screen_rect(true, Some((-100000.0, 0.0, 800.0, 600.0))),
            None
        );
        assert_eq!(on_screen_rect(true, Some((10.0, 20.0, 800.0, 40.0))), None);
    }

    const DRAWN: Drawing = Drawing {
        surfaces: Some((12, 0, 3)),
        suspended: Some(false),
    };

    fn moved(steps: &[(f64, u64)]) -> Moved {
        let mut m = Moved::default();
        for (width, ms) in steps {
            m.note(*width, 0.0, Duration::from_millis(*ms));
        }
        m
    }

    #[test]
    fn a_page_that_is_drawn_and_left_alone_writes_nothing() {
        // Four points and back are the returns' own.
        let own = moved(&[(-4.0, 250), (0.0, 500)]);
        assert_eq!(log_line("pane", 1, &DRAWN, &own), None);
        let unknown = Drawing {
            surfaces: None,
            suspended: None,
        };
        assert_eq!(log_line("pane", 1, &unknown, &Moved::default()), None);
    }

    #[test]
    fn an_empty_or_suspended_page_writes_one_line() {
        let emptied = Drawing {
            surfaces: Some((12, 5, 3)),
            suspended: Some(false),
        };
        assert_eq!(
            log_line("pane", 7, &emptied, &Moved::default()),
            Some(serde_json::json!({ "events": [{
                "at": 7,
                "event": "browser page drawing",
                "fields": {
                    "contextId": "pane", "surfaces": 12, "empty": 5, "volatile": 3,
                    "suspended": false, "movedPt": 0, "resizedByHand": false,
                },
            }] }))
        );
        let undrawn = Drawing {
            surfaces: Some((0, 0, 0)),
            suspended: None,
        };
        assert!(log_line("pane", 7, &undrawn, &Moved::default()).is_some());
        let suspended = Drawing {
            suspended: Some(true),
            ..DRAWN
        };
        assert!(log_line("pane", 7, &suspended, &Moved::default()).is_some());
    }

    #[test]
    fn a_resize_right_after_says_whether_it_came_back() {
        let said = |steps: &[(f64, u64)]| {
            let line = log_line("pane", 7, &DRAWN, &moved(steps)).expect("a line");
            let fields = &line["events"][0]["fields"];
            (
                fields["movedPt"].as_u64(),
                fields["resizedByHand"].as_bool(),
            )
        };
        assert_eq!(said(&[(200.0, 1_000)]), (Some(200), Some(false)));
        let hand = [(90.0, 1_000), (200.0, 1_250), (10.0, 3_000)];
        assert_eq!(said(&hand), (Some(200), Some(true)));
        let late = [(200.0, 1_000), (0.0, 9_000)];
        assert_eq!(said(&late), (Some(200), Some(false)));
    }
}
