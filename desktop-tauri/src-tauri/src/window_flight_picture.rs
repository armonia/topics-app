//! The picture of a window on its way (`window_flight.rs`): how it is taken, laid on
//! the screen and moved. The drawing is on the main thread only.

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

/// Is the picture of this flight on the screen?
pub unsafe fn is_there(flight: u64) -> bool {
    laid().as_ref().is_some_and(|l| l.flight == flight)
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
