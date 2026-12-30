//! Pane layer and geometry: implicit animations off, the bounds cache and the
//! rounding of the page's corners.

/// Disable the WKWebView layer's IMPLICIT Core Animation actions (position/bounds/
/// frame/…). A layer-backed NSView animates its frame over ~0.25s by default; for a
/// browser pane that the layout moves every frame — a divider drag, a PUSH-mode
/// sidebar slide, a window resize — those implicit animations STACK and the
/// WindowServer keeps recompositing for ~450ms after each push (the FPS drop).
/// Mapping the layer's actions to NSNull makes every set_position/set_size land
/// INSTANTLY: one discrete frame per push, no animation tail. Same intent as the
/// CATransaction(setDisableActions:YES) the vibrancy frost uses, but set ONCE at
/// open since the view persists. This is the structural fix — we do NOT hide the
/// pane during the move. macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn disable_layer_implicit_animations(wv: &tauri::Webview) {
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let view = platform.inner() as id;
        if view == nil {
            return;
        }
        let _: () = msg_send![view, setWantsLayer: YES];
        let layer: id = msg_send![view, layer];
        if layer == nil {
            return;
        }
        let null: id = msg_send![class!(NSNull), null];
        let dict: id = msg_send![class!(NSMutableDictionary), dictionary];
        // Geometry/visibility keys whose default action is an implicit animation.
        for key in [
            "position", "bounds", "frame", "contents", "hidden", "onOrderIn", "onOrderOut", "sublayers",
        ] {
            let k_ns = nsstring(key);
            let k: id = objc2::rc::Retained::as_ptr(&k_ns) as id;
            let _: () = msg_send![dict, setObject: null, forKey: k];
        }
        let _: () = msg_send![layer, setActions: dict];
    });
}

// NOTE — item 3 (mixed-content localhost) deferred: the WKPreferences KVC key
// `allowRunningOfInsecureContent` is NOT key-value-coding-compliant on current
// WebKit — `setValue:forKey:` throws NSUnknownKeyException and crashes the app the
// instant a browser pane opens. Enabling http-subresource loading from an https
// page needs a genuinely-supported private API (a `_set…` selector guarded by
// `respondsToSelector:`, or a WKNavigationDelegate policy), verified against the
// shipping WebKit — not the KVC guess. Left unimplemented rather than crash-prone.

/// Round the browser pane's WKWebView layer at the corners that are FLUSH with the
/// window's own rounded corners — otherwise the opaque native child webview paints a
/// square corner over the window's ~10pt radius (the "wrong border radius"
/// the user saw where a browser sits). Inner corners (where the pane abuts another
/// pane) stay square. We round the CHILD webview's layer, NOT the window content view
/// (that broke auto-resize + sidebar spacing). `win_w`/`win_h` are the window's
/// LOGICAL content size; the pane rect is window-relative logical. macOS only.
/// Per-pane cache of the last applied corner state (flip-independent 4-bit
/// visual code: tl|tr<<1|bl<<2|br<<3, plus the card radius in quarter-points).
/// browser_set_bounds runs every frame during a drag, but the pane stays flush
/// to the SAME window corner(s) — and in the same floating-card radius —
/// throughout, so this lets us skip the objc/with_webview work on every frame
/// except the one where it changes.
#[cfg(target_os = "macos")]
pub(crate) fn browser_corner_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, (u8, u16)>> {
    static C: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, (u8, u16)>>> =
        std::sync::OnceLock::new();
    C.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Per-pane cache of the LAST applied rect (x,y,w,h). `browser_set_bounds` is also
/// driven by the placeholder's bounds-tracking poll / ResizeObserver, which re-push
/// the SAME rect when nothing actually moved; setting identical bounds is a no-op, so
/// we skip the move FFI + the window-size FFI + the corner mask on those frames.
/// Every move goes through `browser_set_bounds`, so the cache stays in lockstep with
/// the real webview position. Cross-platform (the move calls aren't macOS-specific).
pub(crate) fn browser_bounds_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, (f64, f64, f64, f64)>> {
    static B: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, (f64, f64, f64, f64)>>,
    > = std::sync::OnceLock::new();
    B.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// The window's own corner radius (points) — the WKWebView pane must round its
/// window-flush corners to EXACTLY this, or the opaque webview corner pokes past
/// the window's rounded frame and reads as "no border radius". This is NOT a
/// constant: macOS 26 (Tahoe) enlarged the default window corner radius to ~16pt
/// (Liquid Glass), up from 10pt on Sequoia and earlier — a 10pt webview arc sits
/// INSIDE Tahoe's rounder window corner, leaving a visible square notch (the
/// regression Attilio saw after the OS upgrade — nothing in our code changed).
/// Read the live OS major version so a machine-independent binary matches its host.
#[cfg(target_os = "macos")]
pub(crate) fn window_corner_radius() -> f64 {
    use crate::mac::*;
    // NSProcessInfo.operatingSystemVersion → NSOperatingSystemVersion { major, minor, patch }.
    #[repr(C)]
    struct NSOperatingSystemVersion {
        major: i64,
        minor: i64,
        patch: i64,
    }
    // objc2's msg_send! type-checks the return encoding, so a struct returned
    // by value must declare its Objective-C encoding (three NSInteger = i64).
    unsafe impl objc2::Encode for NSOperatingSystemVersion {
        const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
            "_NSOperatingSystemVersion",
            &[
                <i64 as objc2::Encode>::ENCODING,
                <i64 as objc2::Encode>::ENCODING,
                <i64 as objc2::Encode>::ENCODING,
            ],
        );
    }
    let major = unsafe {
        let pi: *mut objc2::runtime::AnyObject = msg_send![class!(NSProcessInfo), processInfo];
        let v: NSOperatingSystemVersion = msg_send![pi, operatingSystemVersion];
        v.major
    };
    // Tahoe (macOS 26) and later use the larger Liquid-Glass window radius; earlier
    // macOS keeps the classic 10pt. (Windows-with-toolbars can be rounder still, but
    // 16pt matches the titlebar-only default our overlay-titlebar window presents.)
    if major >= 26 { 16.0 } else { 10.0 }
}

/// Which corners of a native page round, and to what radius (points). Pure, so
/// the rule is tested without a window.
///
/// Two regimes:
/// - **Island** (`card`, 25/11 «Isola, 4 angoli»): the client draws the page as
///   a card off the window's edges, like the column's islands, and declares its
///   radius (`data-native-card-radius`). All four corners round to it: the card
///   is the shape, wherever it sits.
/// - **Otherwise** Attilio's ruling of 2026-07-03 stands: the webview rounds ONLY
///   where it meets a WINDOW corner, never its own corners mid-screen. "Meets"
///   is tolerant: dividers/insets leave panes a few px short of the edge, and
///   ANY pane closer to the corner than the window radius still pokes past the
///   window's arc (the native view is NOT clipped by the window shape).
///
/// Returns the 4-bit visual code (tl | tr<<1 | bl<<2 | br<<3) and the radius.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn corner_plan(
    rect: (f64, f64, f64, f64),
    win: (f64, f64),
    window_radius: f64,
    card_radius: f64,
    card: bool,
) -> (u8, f64) {
    if card && card_radius > 0.0 {
        return (0b1111, card_radius);
    }
    let (x, y, w, h) = rect;
    let (win_w, win_h) = win;
    let eps: f64 = window_radius + 2.0;
    let flush_left = x <= eps;
    let flush_top = y <= eps;
    let flush_right = win_w > 0.0 && (x + w) >= (win_w - eps);
    let flush_bottom = win_h > 0.0 && (y + h) >= (win_h - eps);
    let tl = flush_left && flush_top;
    let tr = flush_right && flush_top;
    let bl = flush_left && flush_bottom;
    let br = flush_right && flush_bottom;
    let visual = (tl as u8) | ((tr as u8) << 1) | ((bl as u8) << 2) | ((br as u8) << 3);
    (visual, window_radius)
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_browser_corner_mask(wv: &tauri::Webview, id: &str, x: f64, y: f64, w: f64, h: f64, win_w: f64, win_h: f64, card_radius: f64, card: bool) {
    let (visual, radius) = corner_plan((x, y, w, h), (win_w, win_h), window_corner_radius(), card_radius, card);
    let (tl, tr, bl, br) = (visual & 1 != 0, visual & 2 != 0, visual & 4 != 0, visual & 8 != 0);
    // Skip the (main-thread) objc round-trip when the corner state is unchanged
    // for this pane — the common case on every drag frame after the first.
    let radius_key: u16 = (radius * 4.0).round() as u16;
    {
        let mut g = match browser_corner_cache().lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if g.get(id) == Some(&(visual, radius_key)) {
            return;
        }
        g.insert(id.to_string(), (visual, radius_key));
    }
    let _ = wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let view = platform.inner() as id;
        if view == nil {
            return;
        }
        let _: () = msg_send![view, setWantsLayer: YES];
        let layer: id = msg_send![view, layer];
        if layer == nil {
            return;
        }
        // The webview's content is hosted in a REMOTE layer context under the
        // first subview (WKFlippedView) — on macOS 26 it escapes an ANCESTOR's
        // masksToBounds, so masking only the WKWebView layer reads back fine
        // but never visually clips (TOPICS_CORNER_DEMO hierarchy dump). Apply
        // the same rounding to every direct subview's layer as well: clipping
        // at the layer that OWNS the remote content does bite.
        let mut targets: Vec<id> = vec![layer];
        let sv: id = msg_send![view, subviews];
        if sv != nil {
            let n: usize = msg_send![sv, count];
            for i in 0..n {
                let child: id = msg_send![sv, objectAtIndex: i];
                let _: () = msg_send![child, setWantsLayer: YES];
                let cl: id = msg_send![child, layer];
                if cl != nil {
                    targets.push(cl);
                }
            }
        }
        if !(tl || tr || bl || br) {
            // No corner coincides with a window corner → keep it square.
            for l in &targets {
                let _: () = msg_send![*l, setMasksToBounds: NO];
                let _: () = msg_send![*l, setCornerRadius: 0.0_f64];
            }
            return;
        }
        // CACornerMask bits depend on whether the layer geometry is flipped (web
        // content usually is): flipped → MinY is the VISUAL top.
        const MINX_MINY: u64 = 1;
        const MAXX_MINY: u64 = 2;
        const MINX_MAXY: u64 = 4;
        const MAXX_MAXY: u64 = 8;
        let flipped: bool = {
            let b: bool = msg_send![layer, isGeometryFlipped];
            b != NO
        };
        let (tl_bit, tr_bit, bl_bit, br_bit) = if flipped {
            (MINX_MINY, MAXX_MINY, MINX_MAXY, MAXX_MAXY)
        } else {
            (MINX_MAXY, MAXX_MAXY, MINX_MINY, MAXX_MINY)
        };
        let mut mask: u64 = 0;
        if tl {
            mask |= tl_bit;
        }
        if tr {
            mask |= tr_bit;
        }
        if bl {
            mask |= bl_bit;
        }
        if br {
            mask |= br_bit;
        }
        for l in &targets {
            let _: () = msg_send![*l, setCornerRadius: radius];
            let _: () = msg_send![*l, setMaskedCorners: mask];
            let _: () = msg_send![*l, setMasksToBounds: YES];
        }
        if std::env::var("TOPICS_CORNER_DEMO").is_ok() {
            let rback: f64 = msg_send![layer, cornerRadius];
            let mback: u64 = msg_send![layer, maskedCorners];
            let clips: bool = msg_send![layer, masksToBounds];
            eprintln!(
                "[corner-mask] tl{} tr{} bl{} br{} flipped={} mask={} -> radius={} maskedBack={} clips={}",
                tl as u8, tr as u8, bl as u8, br as u8, flipped as u8, mask, rback, mback, clips != NO
            );
            // Hierarchy dump: WHERE does WKWebView's content actually render?
            // (macOS 26 UI-side compositing hosts it in a remote layer that can
            // escape an ancestor's masksToBounds — find the real clip target.)
            unsafe fn dump_view(v: id, depth: usize) {
                if v == nil || depth > 4 {
                    return;
                }
                let cls: id = msg_send![v, className];
                let cstr: *const std::os::raw::c_char = msg_send![cls, UTF8String];
                let name = std::ffi::CStr::from_ptr(cstr).to_string_lossy().into_owned();
                let lay: id = msg_send![v, layer];
                let lname = if lay != nil {
                    let lc: id = msg_send![lay, className];
                    let lp: *const std::os::raw::c_char = msg_send![lc, UTF8String];
                    std::ffi::CStr::from_ptr(lp).to_string_lossy().into_owned()
                } else {
                    "nil".to_string()
                };
                let nsub: usize = if lay != nil {
                    let subs: id = msg_send![lay, sublayers];
                    if subs != nil { msg_send![subs, count] } else { 0 }
                } else {
                    0
                };
                eprintln!("[corner-dump] {}view={} layer={} sublayers={}", "  ".repeat(depth), name, lname, nsub);
                if lay != nil && nsub > 0 {
                    let subs: id = msg_send![lay, sublayers];
                    for i in 0..nsub.min(6) {
                        let sl: id = msg_send![subs, objectAtIndex: i];
                        let sc: id = msg_send![sl, className];
                        let sp: *const std::os::raw::c_char = msg_send![sc, UTF8String];
                        eprintln!(
                            "[corner-dump] {}  L{} {}",
                            "  ".repeat(depth),
                            i,
                            std::ffi::CStr::from_ptr(sp).to_string_lossy()
                        );
                    }
                }
                let sv: id = msg_send![v, subviews];
                if sv != nil {
                    let n: usize = msg_send![sv, count];
                    for i in 0..n.min(6) {
                        let child: id = msg_send![sv, objectAtIndex: i];
                        dump_view(child, depth + 1);
                    }
                }
            }
            dump_view(view, 0);
        }
    });
}

/// Window LOGICAL content size (points), for corner-flush math. macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn main_window_logical_size(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    use tauri::Manager;
    let win = app.get_window("main")?;
    let sf = win.scale_factor().ok()?;
    let is = win.inner_size().ok()?;
    Some((is.width as f64 / sf, is.height as f64 / sf))
}

/// Logical size of the window that actually HOSTS this webview — a pane in a
/// detached/pop-out window must do its corner-flush math against ITS window,
/// not "main" (against main, a full-bleed pop-out pane never looks flush and
/// stays square over the pop-out window's rounded corners). macOS only.
#[cfg(target_os = "macos")]
pub(crate) fn webview_window_logical_size(wv: &tauri::Webview) -> Option<(f64, f64)> {
    let win = wv.window();
    let sf = win.scale_factor().ok()?;
    let is = win.inner_size().ok()?;
    Some((is.width as f64 / sf, is.height as f64 / sf))
}
