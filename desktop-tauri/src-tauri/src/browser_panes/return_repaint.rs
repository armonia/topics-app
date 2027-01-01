//! A pane shown again is woken and resized, and the log says whether it drew (NATIVERETURN-01).
//!
//! The report: after a tab switch a page stays black until the window is resized. The client does the same for its
//! own tabs (`lib/shell/nativePaneReturn`); this covers every other caller of `browser_set_visible`. The one-point
//! bounce of `browser_set_bounds_inner` does not: it runs while the returning view is still hidden.
//!
//! One second after the return the shell also reads, without changing anything, how many surfaces the page's layers
//! hold, how many of them the system emptied, and whether WebKit says the page is suspended. The calls that answer
//! are private ones, looked up by name: a system without them writes nothing about them.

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
        if on_screen_rect(turn(&id, 0) == mine, last_rect(&id)).is_none() {
            return;
        }
        let _ = wv.with_webview(move |platform| unsafe {
            log_drawing(platform.inner() as crate::mac::id, &id)
        });
    });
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
unsafe fn log_drawing(view: crate::mac::id, id: &str) {
    use crate::mac::*;
    if view == nil {
        return;
    }
    let known: bool = msg_send![view, respondsToSelector: sel!(_isSuspended)];
    let suspended = if known {
        let answer: bool = msg_send![view, _isSuspended];
        if answer {
            "yes"
        } else {
            "no"
        }
    } else {
        "unknown"
    };
    let drawing = match Surfaces::find() {
        Some(mut s) => {
            let layer: id = msg_send![view, layer];
            s.count(layer, 0);
            format!(
                "surfaces={} empty={} volatile={}",
                s.all, s.empty, s.volatile
            )
        }
        None => "surfaces=unknown".to_string(),
    };
    eprintln!("[browser_return] {id}: {drawing} suspended={suspended}");
}

#[cfg(test)]
mod tests {
    use super::on_screen_rect;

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
}
