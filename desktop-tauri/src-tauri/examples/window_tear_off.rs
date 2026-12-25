//! Checks window_tear_off.rs on real Tauri webviews: a real drag, started in the
//! page and moved by posted mouse events, released outside, on a second window,
//! inside, cancelled with Esc, released while the app is busy, released before
//! the shell began to follow it, and with keys pressed around it.
//!
//! It MOVES THE POINTER, so it runs only on a CI runner (`CI` set).
//! Exit 0 = every case as expected; 1 = one was not; 2 = this machine does not
//! let a process post mouse events, nothing was proved.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
mod mac {
    pub use objc2::runtime::AnyClass as Class;
    pub use objc2::{class, msg_send, sel};
    pub use objc2_foundation::{NSPoint, NSRect, NSSize};
    #[allow(non_camel_case_types)]
    pub type id = *mut objc2::runtime::AnyObject;
    #[allow(non_upper_case_globals)]
    pub const nil: id = std::ptr::null_mut();
}
#[cfg(target_os = "macos")]
fn no_abort<T>(_: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    f()
}
#[cfg(target_os = "macos")]
#[path = "../src/window_tear_off.rs"]
#[allow(dead_code, unused_imports)]
mod window_tear_off;

#[cfg(target_os = "macos")]
const PAGE: &str = "document.body.innerHTML='<div id=t draggable=true style=\"position:fixed;left:40px;top:80px;width:200px;height:60px;background:#ccc\">tab</div>';\
document.title='s0 e0 down0 move0';let s=0,e=0,d=0,m=0,at='';const say=()=>{document.title=`s${s} e${e} down${d} move${m} ${at}`};\
document.addEventListener('mousedown',(ev)=>{d++;at=ev.clientX+','+ev.clientY+' '+ev.target.id;say()},true);\
document.addEventListener('mousemove',()=>{m++;say()},true);\
document.addEventListener('dragstart',(ev)=>{ev.dataTransfer.setData('text/plain','tab');s++;say()});\
document.addEventListener('dragend',()=>{e++;say()});";

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightPostEventAccess() -> bool;
    fn CGEventCreateMouseEvent(source: *const std::ffi::c_void, kind: u32, at: mac::NSPoint, button: u32) -> *mut std::ffi::c_void;
    fn CGEventCreateKeyboardEvent(source: *const std::ffi::c_void, key: u16, down: bool) -> *mut std::ffi::c_void;
    fn CGEventPost(tap: u32, event: *mut std::ffi::c_void);
}

/// Past this a drag never closed: a failure, not a slow machine.
#[cfg(target_os = "macos")]
const DRAG_CLOSE_LIMIT: std::time::Duration = std::time::Duration::from_secs(20);

#[cfg(target_os = "macos")]
fn mouse(kind: u32, x: f64, y: f64) {
    unsafe { CGEventPost(0, CGEventCreateMouseEvent(std::ptr::null(), kind, mac::NSPoint::new(x, y), 0)) };
    std::thread::sleep(std::time::Duration::from_millis(25));
}

#[cfg(target_os = "macos")]
fn key(code: u16, held: std::time::Duration) {
    for down in [true, false] {
        unsafe { CGEventPost(0, CGEventCreateKeyboardEvent(std::ptr::null(), code, down)) };
        std::thread::sleep(if down { held } else { std::time::Duration::from_millis(60) });
    }
}
#[cfg(target_os = "macos")]
const ESC: u16 = 53;
#[cfg(target_os = "macos")]
const SHIFT: u16 = 56;
#[cfg(target_os = "macos")]
const LETTER_A: u16 = 0;

#[cfg(target_os = "macos")]
fn main() {
    use mac::*;
    use std::time::Duration;
    use tauri::Manager;

    if std::env::var_os("CI").is_none() {
        println!("this check moves the pointer: it runs on a CI runner only");
        std::process::exit(2);
    }
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.tear-off-check".into();
    tauri::Builder::default()
        .setup(|app| {
            println!("post-event access: {}", unsafe { CGPreflightPostEventAccess() });
            for (label, x, w) in [("main", 60.0, 420.0), ("space-check", 540.0, 260.0)] {
                tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::External("about:blank".parse()?))
                    .title(label)
                    .inner_size(w, 300.0)
                    .position(x, 80.0)
                    .disable_drag_drop_handler()
                    .build()?;
            }
            let app = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(3));
                let main = app.get_webview_window("main").unwrap();
                let _ = main.with_webview(|platform| unsafe {
                    let script = objc2_foundation::NSString::from_str(PAGE);
                    let done: Option<&block2::Block<dyn Fn(id, id)>> = None;
                    let _: () = msg_send![platform.inner() as id, evaluateJavaScript: &*script, completionHandler: done];
                });
                std::thread::sleep(Duration::from_secs(1));
                let title = || {
                    let (tx, rx) = std::sync::mpsc::channel();
                    let _ = main.with_webview(move |platform| unsafe {
                        let title: id = msg_send![platform.inner() as id, title];
                        let _ = tx.send((*title.cast::<objc2_foundation::NSString>()).to_string());
                    });
                    rx.recv_timeout(Duration::from_secs(5)).unwrap_or_default()
                };
                let sf = main.scale_factor().unwrap_or(1.0);
                let origin = main.outer_position().unwrap().to_logical::<f64>(sf);
                // The page starts under a 32 point title bar.
                let from = (origin.x + 100.0, origin.y + 32.0 + 110.0);
                // The first click only brings a window forward: spend it here.
                mouse(5, origin.x + 300.0, origin.y + 250.0);
                mouse(1, origin.x + 300.0, origin.y + 250.0);
                mouse(2, origin.x + 300.0, origin.y + 250.0);
                std::thread::sleep(Duration::from_millis(500));
                println!("after the first click: {}", title());
                let cases = [
                    ("outside", "outside", (from.0 + 100.0, 410.0)),
                    ("window", "window", (650.0, 240.0)),
                    ("inside", "inside", (from.0 + 60.0, from.1 + 90.0)),
                    ("cancelled", "cancelled", (from.0 + 100.0, 410.0)),
                    // The app is busy from the start of the drag until after the release.
                    ("busy", "window", (650.0, 240.0)),
                    // The shell comes to it after the release: the pointer still there, moved on, pressed again.
                    ("late", "window", (650.0, 240.0)),
                    ("late-moved", "cancelled", (650.0, 240.0)),
                    // Esc down and up before the shell looks even once.
                    ("late-esc", "cancelled", (650.0, 240.0)),
                    // A letter before the drag and one after the release, Shift during it.
                    ("late-keys", "window", (650.0, 240.0)),
                    // Another key, held long enough for the shell to see which one it is.
                    ("other-key", "outside", (from.0 + 100.0, 410.0)),
                    // Last: its click outside leaves the main window behind, and the next
                    // press would only bring it forward.
                    ("late-pressed", "cancelled", (650.0, 240.0)),
                ];
                for (n, (case, expected, to)) in cases.into_iter().enumerate() {
                    if case == "late-keys" { key(LETTER_A, Duration::ZERO); }
                    mouse(5, from.0, from.1);
                    mouse(1, from.0, from.1);
                    for i in 1..=5 { mouse(6, from.0 + 3.0 * i as f64, from.1); }
                    let text = window_tear_off::DragText {
                        title: "Menu: larghezze uguali".into(),
                        release_new: "Rilascia per aprire una finestra qui".into(),
                        release_there: "Rilascia per spostarla in questa finestra".into(),
                        esc: "Esc".into(),
                        esc_hint: "la tab torna al suo posto".into(),
                    };
                    if case == "busy" {
                        // The drag has to be under way: a busy app would not start one.
                        let asked = std::time::Instant::now();
                        while !title().starts_with(&format!("s{} ", n + 1)) && asked.elapsed() < Duration::from_secs(5) {
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        std::thread::sleep(Duration::from_millis(300));
                        let _ = app.run_on_main_thread(|| std::thread::sleep(Duration::from_secs(6)));
                    }
                    let late = case.starts_with("late");
                    let started_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0;
                    let window = app.get_window("main").unwrap();
                    let track = move || std::thread::spawn(move || tauri::async_runtime::block_on(window_tear_off::window_drag_track(window, text, Some(started_at))));
                    let mut track = Some(track);
                    let mut answer = if late { None } else { track.take().map(|t| t()) };
                    for i in 1..=20 {
                        let t = i as f64 / 20.0;
                        mouse(6, from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t);
                    }
                    std::thread::sleep(Duration::from_millis(400));
                    if let Some(dir) = std::env::var_os("TEAR_OFF_SHOTS") {
                        let _ = std::process::Command::new("screencapture").arg("-x").arg(std::path::Path::new(&dir).join(format!("{case}.png"))).status();
                    }
                    match case {
                        "cancelled" => key(ESC, Duration::from_millis(60)),
                        "late-esc" => key(ESC, Duration::ZERO),
                        "late-keys" => key(SHIFT, Duration::from_millis(60)),
                        "other-key" => key(LETTER_A, Duration::from_millis(800)),
                        _ => {}
                    }
                    mouse(2, to.0, to.1);
                    let released = std::time::Instant::now();
                    if late {
                        std::thread::sleep(Duration::from_millis(300));
                        if case == "late-keys" { key(LETTER_A, Duration::ZERO); }
                        if case == "late-moved" || case == "late-pressed" { mouse(5, 700.0, 600.0); }
                        if case == "late-pressed" { mouse(1, 700.0, 600.0); }
                        answer = track.take().map(|t| t());
                        std::thread::sleep(Duration::from_millis(300));
                        if case == "late-pressed" { mouse(2, 700.0, 600.0); }
                    }
                    let got = answer.unwrap().join().unwrap().unwrap();
                    // macOS closes a drag after the release (3.5 s on the Intel runner,
                    // 50 ms on Apple Silicon) and holds the mouse meanwhile: a gesture made
                    // before the page's `dragend` reaches it late and starts no drag.
                    let drags = format!("s{} e{} ", n + 1, n + 1);
                    let mut seen = title();
                    while !seen.starts_with(&drags) && released.elapsed() < DRAG_CLOSE_LIMIT {
                        std::thread::sleep(Duration::from_millis(50));
                        seen = title();
                    }
                    let waited = released.elapsed().as_millis();
                    if n == 0 && !seen.starts_with("s1") {
                        println!("the page saw no drag ({seen}): posted events do not reach it here");
                        std::process::exit(2);
                    }
                    println!("{case}: {got:?}, page {seen}, {waited} ms after the release");
                    let mut wrong = Vec::new();
                    if got.kind != expected { wrong.push(format!("the shell answered {}", got.kind)); }
                    if !seen.starts_with(&drags) { wrong.push(format!("the page counts \"{seen}\" instead of \"{drags}\" (s = dragstart, e = dragend)")); }
                    if expected == "window" && got.label.as_deref() != Some("space-check") { wrong.push(format!("the window under the pointer is {:?}", got.label)); }
                    if expected == "outside" && ((got.x + window_tear_off::GRAB.0 - to.0).abs() >= 2.0 || (got.y + window_tear_off::GRAB.1 - to.1).abs() >= 2.0) {
                        wrong.push(format!("the new window goes to {},{} for a release at {},{}", got.x, got.y, to.0, to.1));
                    }
                    if !wrong.is_empty() {
                        println!("FAILED {case}: {}", wrong.join("; "));
                        // The next gestures cannot be read after a drag that did not close.
                        std::process::exit(1);
                    }
                }
                println!("all {} cases as expected", cases.len());
                std::process::exit(0);
            });
            Ok(())
        })
        .run(context)
        .expect("the check windows open");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
