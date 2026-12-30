//! Checks window_flight.rs on real windows: the picture lies exactly over the
//! torn-off window, goes to the tab without turning back, ends on it with no
//! opacity left and is taken away. Then the same flight, slowed down, in pictures.
//!
//! It shows windows, so it runs only on a CI runner (`CI` set).
//! Exit 0 = as expected; 1 = something was not.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
mod mac {
    pub use objc2::runtime::{AnyClass as Class, Sel};
    pub use objc2::{class, msg_send};
    pub use objc2_foundation::{NSPoint, NSRect, NSSize};
    #[allow(non_camel_case_types)]
    pub type id = *mut objc2::runtime::AnyObject;
    #[allow(non_upper_case_globals)]
    pub const nil: id = std::ptr::null_mut();
    pub fn nsstring(s: &str) -> objc2::rc::Retained<objc2_foundation::NSString> {
        objc2_foundation::NSString::from_str(s)
    }
}
#[cfg(target_os = "macos")]
fn window_trace(line: &str) {
    println!("{line}");
}
#[cfg(target_os = "macos")]
fn no_abort<T>(_: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    f()
}
#[cfg(target_os = "macos")]
#[path = "../src/window_flight.rs"]
#[allow(dead_code, unused_imports)]
mod window_flight;

#[cfg(target_os = "macos")]
const MAIN: &str = "document.body.innerHTML='<div style=\"position:fixed;inset:0;background:#f4f4f5;font:13px -apple-system\"><div style=\"position:absolute;left:240px;top:6px;width:170px;height:28px;border-radius:6px;background:#fff;box-shadow:0 0 0 1px #d4d4d8;line-height:28px;text-indent:12px\">Rifinire la landing</div><div style=\"position:absolute;left:0;top:0;bottom:0;width:220px;background:#e4e4e7\"></div><div style=\"position:absolute;left:260px;top:70px;color:#52525b\">La chat, viva, davanti nella finestra principale</div></div>'";
#[cfg(target_os = "macos")]
const TORN: &str = "document.body.innerHTML='<div style=\"position:fixed;inset:0;background:#fff;font:13px -apple-system\"><div style=\"height:40px;background:#dbeafe;line-height:40px;text-indent:80px\">Rifinire la landing</div><p style=\"margin:24px;color:#27272a\">Chat in una finestra sua</p><p style=\"margin:24px;color:#27272a\">Seconda riga della conversazione</p></div>'";
/// The tab drawn by `MAIN`.
#[cfg(target_os = "macos")]
const TAB: (f64, f64, f64, f64) = (240.0, 6.0, 170.0, 28.0);

#[cfg(target_os = "macos")]
fn main() {
    use std::time::{Duration, Instant};
    use tauri::Manager;
    use window_flight::{landing_on_screen, picture, Landing, Motion, Rect};

    if std::env::var_os("CI").is_none() {
        println!("this check shows windows: it runs on a CI runner only");
        std::process::exit(2);
    }
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.flight-check".into();
    tauri::Builder::default()
        .setup(|app| {
            for (label, x, y, w, h) in [("main", 40.0, 60.0, 620.0, 420.0), ("space-other", 380.0, 220.0, 520.0, 400.0), ("space-check", 420.0, 260.0, 520.0, 400.0)] {
                tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::External("about:blank".parse()?))
                    .title(label)
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .inner_size(w, h)
                    .position(x, y)
                    .build()?;
            }
            let app = app.handle().clone();
            std::thread::spawn(move || {
                fn on_main<T: Send + 'static>(app: &tauri::AppHandle, f: impl FnOnce() -> T + Send + 'static) -> T {
                    let (tx, rx) = std::sync::mpsc::channel();
                    app.run_on_main_thread(move || { let _ = tx.send(f()); }).unwrap();
                    rx.recv_timeout(Duration::from_secs(20)).expect("the main thread answers")
                }
                std::thread::sleep(Duration::from_secs(3));
                for (label, script) in [("main", MAIN), ("space-check", TORN)] {
                    let _ = app.get_webview_window(label).unwrap().with_webview(move |platform| unsafe {
                        use mac::*;
                        let script = nsstring(script);
                        let done: Option<&block2::Block<dyn Fn(id, id)>> = None;
                        let _: () = msg_send![platform.inner() as id, evaluateJavaScript: &*script, completionHandler: done];
                    });
                }
                std::thread::sleep(Duration::from_secs(1));
                let ns = |label: &str| app.get_window(label).unwrap().ns_window().unwrap() as usize;
                let (main, torn) = (ns("main"), ns("space-check"));
                let mut failed = Vec::new();
                let near = |a: Rect, b: Rect| (a.0 - b.0).abs() < 1.5 && (a.1 - b.1).abs() < 1.5 && (a.2 - b.2).abs() < 1.5 && (a.3 - b.3).abs() < 1.5;
                let curve = [0.32, 0.72, 0.0, 1.0];

                // The time it really takes.
                let asked = Instant::now();
                let lay = {
                    let app = app.clone();
                    move || {
                        let flight = window_flight::announce(window_flight::diary::now());
                        let number = on_main(&app, move || unsafe { picture::number_of(torn) }).expect("the window is on the screen");
                        let photo = unsafe { picture::photo_of(number) };
                        let laid = on_main(&app, move || unsafe { picture::lay(torn, photo, flight) });
                        (flight, laid)
                    }
                };
                let (flight, laid) = lay();
                println!("the picture was on the screen after {} ms (laid: {laid})", asked.elapsed().as_millis());
                let (page, window) = on_main(&app, move || unsafe { (picture::page_of(main as mac::id), picture::page_of(torn as mac::id)) });
                if !laid {
                    println!("FAILED: no picture of our own window");
                    std::process::exit(1);
                }
                std::thread::sleep(Duration::from_millis(120));
                let at_rest = on_main(&app, || unsafe { picture::seen() });
                println!("at rest: {at_rest:?}, window {window:?}");
                if !at_rest.is_some_and(|(r, o)| near(r, window) && o == 1.0) { failed.push("the picture is not over its window"); }
                let place = landing_on_screen(page, Landing { x: TAB.0, y: TAB.1, w: TAB.2, h: TAB.3, view: page.2 }).expect("the tab is in the window");
                let start = Instant::now();
                on_main(&app, move || unsafe {
                    assert!(picture::fly(flight, place, Motion { duration: 400.0, curve }), "it flies");
                    picture::see_through(torn, true);
                });
                let mut path = Vec::new();
                // Up to a reading taken after the end, however slow the machine: at 398 ms of
                // 400 the picture is on the tab and still a little there.
                let mut ended = false;
                while !ended && start.elapsed() < Duration::from_millis(1500) {
                    ended = start.elapsed() >= Duration::from_millis(440);
                    if let Some((r, o)) = on_main(&app, || unsafe { picture::seen() }) { path.push((start.elapsed().as_millis(), r, o)); }
                    std::thread::sleep(Duration::from_millis(12));
                }
                for (ms, r, o) in &path { println!("{ms:>4} ms  x {:7.1}  y {:7.1}  w {:6.1}  h {:6.1}  opacity {o:.2}", r.0, r.1, r.2, r.3); }
                if path.windows(2).any(|p| p[1].1.2 > p[0].1.2 + 0.5) { failed.push("it grew back on the way"); }
                if !path.last().is_some_and(|(_, r, o)| near(*r, place) && *o < 0.02) { failed.push("it did not end on the tab"); }
                if path.iter().any(|(_, r, o)| *o < 0.98 && (r.0 - place.0).abs() > 0.08 * (window.0 - place.0).abs()) { failed.push("it faded before it was there"); }
                on_main(&app, || unsafe { picture::clear_all() });
                if on_main(&app, || unsafe { picture::seen() }).is_some() { failed.push("the picture stayed on the screen"); }

                // The tab is pushed along while the picture is on the way.
                on_main(&app, move || unsafe { picture::see_through(torn, false) });
                let (flight, _) = lay();
                let moved: Rect = (place.0 + 120.0, place.1, place.2, place.3);
                on_main(&app, move || unsafe { assert!(picture::fly(flight, place, Motion { duration: 400.0, curve }), "it flies again") });
                std::thread::sleep(Duration::from_millis(100));
                on_main(&app, move || unsafe { picture::bend(flight, moved) });
                std::thread::sleep(Duration::from_millis(400));
                let end = on_main(&app, || unsafe { picture::seen() });
                println!("bent: {end:?}, tab {moved:?}");
                if !end.is_some_and(|(r, _)| near(r, moved)) { failed.push("it did not follow the tab"); }
                on_main(&app, || unsafe { picture::clear_all() });

                // The main window never takes the tab: the picture leaves, and its window is
                // there again at once, not seconds later.
                let sight = |app: &tauri::AppHandle, window: usize| on_main(app, move || unsafe {
                    use mac::*;
                    let alpha: f64 = msg_send![window as id, alphaValue];
                    (alpha, picture::seen().is_some())
                });
                let set_off = |label: &'static str| {
                    let flight = window_flight::announce(window_flight::diary::now());
                    let (win, on) = (app.get_window(label).unwrap(), app.clone());
                    on_main(&app, move || {
                        let shot = window_flight::shoot(&win, flight, true).expect("a window on the screen");
                        window_flight::cover(&on, shot, flight, true, || {});
                    });
                    flight
                };
                on_main(&app, move || unsafe { picture::see_through(torn, false) });
                set_off("space-check");
                let (start, mut went, mut nothing) = (Instant::now(), false, None);
                let mut longest = Duration::ZERO;
                while start.elapsed() < Duration::from_millis(5000) {
                    let (alpha, pictured) = sight(&app, torn);
                    went |= alpha == 0.0;
                    if alpha == 0.0 && !pictured {
                        longest = longest.max(nothing.get_or_insert_with(Instant::now).elapsed());
                    } else {
                        nothing = None;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                println!("nobody took the tab: neither picture nor window for {} ms", longest.as_millis());
                if !went { failed.push("the window did not go out of sight under its picture"); }
                if longest > Duration::from_millis(100) { failed.push("the window nobody took the tab of stayed out of sight"); }

                // Two windows brought back 250 ms apart: the end of the first flight does not
                // free the second window.
                let other = ns("space-other");
                let main_window = app.get_window("main").unwrap();
                let home = |flight: u64| {
                    let to = Landing { x: TAB.0, y: TAB.1, w: TAB.2, h: TAB.3, view: page.2 };
                    tauri::async_runtime::block_on(window_flight::window_fly_home(main_window.clone(), flight, to, Motion { duration: 400.0, curve }, Default::default()))
                };
                let first = set_off("space-other");
                let flew = home(first);
                std::thread::sleep(Duration::from_millis(250));
                let second = set_off("space-check");
                std::thread::sleep(Duration::from_millis(350));
                let (one, two) = (window_flight::is_held(other), window_flight::is_held(torn));
                println!("two at once: the first flew {flew}, held {one}; the second held {two}");
                if !flew || one { failed.push("the first window did not go"); }
                if !two { failed.push("the end of the first flight freed the second window"); }
                if !home(second) { failed.push("the second did not fly"); }
                std::thread::sleep(Duration::from_millis(600));
                if window_flight::is_held(torn) { failed.push("the second window is never freed"); }
                on_main(&app, || unsafe { picture::clear_all() });

                // Twenty times slower, to be looked at.
                if let Some(dir) = std::env::var_os("FLIGHT_SHOTS") {
                    let dir = std::path::PathBuf::from(dir);
                    let shoot = |name: String| {
                        let _ = std::process::Command::new("screencapture").args(["-x", "-R", "0,0,1000,720"]).arg(dir.join(name)).status();
                    };
                    on_main(&app, move || unsafe { picture::see_through(torn, false) });
                    std::thread::sleep(Duration::from_millis(500));
                    shoot("before.png".into());
                    let (flight, _) = lay();
                    std::thread::sleep(Duration::from_millis(300));
                    shoot("laid.png".into());
                    let start = Instant::now();
                    on_main(&app, move || unsafe {
                        if picture::fly(flight, place, Motion { duration: 8000.0, curve }) { picture::see_through(torn, true); }
                    });
                    while start.elapsed() < Duration::from_millis(8300) {
                        shoot(format!("flight-{:05}.png", start.elapsed().as_millis()));
                    }
                    on_main(&app, || unsafe { picture::clear_all() });
                    shoot("landed.png".into());
                }
                println!("{}", if failed.is_empty() { "flight: as expected".to_string() } else { format!("FAILED: {}", failed.join("; ")) });
                std::process::exit(if failed.is_empty() { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("the check runs");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
