//! Checks window_put_away.rs on a real window with a real WebKit page that counts:
//! closed with its red button and hidden with Cmd+H while a chat works, the page goes
//! on counting, nothing of the window is seen, and it comes back whole from the dock
//! and with the app. With nothing held it is off the screen.
//!
//! The events are wired as in sidecar_boot.rs. Cmd+H and Cmd+Tab are sent as the calls
//! the system makes for them: a runner may not press keys.
//! It shows windows, so it runs only on a CI runner (`CI` set).
//! Exit 0 = as expected; 1 = something was not.
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
mod mac {
    pub use objc2::runtime::{AnyClass as Class, Sel};
    pub use objc2::{class, msg_send, sel};
    #[allow(non_camel_case_types)]
    pub type id = *mut objc2::runtime::AnyObject;
    #[allow(non_upper_case_globals)]
    pub const nil: id = std::ptr::null_mut();
}
/// The hold, switched by the check in place of the server.
#[cfg(target_os = "macos")]
mod browser_background {
    use std::sync::atomic::{AtomicBool, Ordering};
    pub static HELD: AtomicBool = AtomicBool::new(false);
    pub(crate) fn anything_held() -> bool {
        HELD.load(Ordering::SeqCst)
    }
}
#[cfg(target_os = "macos")]
#[path = "../src/window_put_away.rs"]
mod window_put_away;

#[cfg(target_os = "macos")]
const PAGE: &str = "document.body.innerHTML='<div style=\"position:fixed;inset:0;background:#e11d48;color:#fff;font:700 90px -apple-system;display:grid;place-items:center\" id=n>0</div>';\
window.ticks=0;setInterval(()=>{window.ticks++;document.getElementById('n').textContent=window.ticks},100);";

#[cfg(target_os = "macos")]
fn main() {
    use mac::*;
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};
    use tauri::{Manager, WindowEvent};

    if std::env::var_os("CI").is_none() {
        eprintln!("it opens windows: only on a CI runner");
        std::process::exit(2);
    }
    fn on_main<T: Send + 'static>(app: &tauri::AppHandle, f: impl FnOnce() -> T + Send + 'static) -> T {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || { let _ = tx.send(f()); }).unwrap();
        rx.recv_timeout(Duration::from_secs(20)).expect("the main thread answers")
    }
    fn run(app: &tauri::AppHandle, script: &'static str) -> f64 {
        let (tx, rx) = std::sync::mpsc::channel::<f64>();
        let _ = app.get_webview("main").unwrap().with_webview(move |platform| unsafe {
            let script = objc2_foundation::NSString::from_str(script);
            let done = block2::RcBlock::new(move |value: id, _error: id| {
                let n: f64 = if value.is_null() { -1.0 } else { msg_send![value, doubleValue] };
                let _ = tx.send(n);
            });
            let _: () = msg_send![platform.inner() as id, evaluateJavaScript: &*script, completionHandler: &*done];
        });
        rx.recv_timeout(Duration::from_secs(10)).unwrap_or(-1.0)
    }
    fn hold(app: &tauri::AppHandle, held: bool) {
        browser_background::HELD.store(held, Ordering::SeqCst);
        let _ = app.get_webview("main").unwrap().with_webview(move |platform| unsafe {
            let view = platform.inner() as id;
            let window: id = msg_send![view, window];
            window_put_away::settle(window, held);
            let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: !held];
            let center: id = msg_send![class!(NSNotificationCenter), defaultCenter];
            let name = objc2_foundation::NSString::from_str("NSWindowDidChangeOcclusionStateNotification");
            let _: () = msg_send![center, postNotificationName: &*name, object: window];
        });
    }
    /// (ordered in, opacity, takes the mouse, is the key window, the app is hidden)
    fn state(app: &tauri::AppHandle) -> (bool, f64, bool, bool, bool) {
        let window = app.get_window("main").unwrap().ns_window().unwrap() as usize;
        on_main(app, move || unsafe {
            let window = window as id;
            let ignores: bool = msg_send![window, ignoresMouseEvents];
            let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
            (msg_send![window, isVisible], msg_send![window, alphaValue], !ignores, msg_send![window, isKeyWindow], msg_send![nsapp, isHidden])
        })
    }
    /// How far the page counts in a second, read after WebKit has had the time to suspend it.
    fn rate(app: &tauri::AppHandle, settle: u64) -> f64 {
        std::thread::sleep(Duration::from_secs(settle));
        let (from, start) = (run(app, "window.ticks"), Instant::now());
        std::thread::sleep(Duration::from_secs(5));
        // The time first: reading the page is what wakes a suspended one.
        let seconds = start.elapsed().as_secs_f64();
        (run(app, "window.ticks") - from) / seconds
    }
    /// What the system asks of the app, from the run loop: called inside a turn of Tauri's own
    /// loop, the answer waits for that turn and never comes.
    fn from_the_run_loop(app: &tauri::AppHandle, ask: impl Fn(id) + Send + 'static) {
        on_main(app, move || unsafe {
            let block = block2::RcBlock::new(move |_timer: id| {
                let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
                ask(nsapp);
            });
            let _: id = msg_send![class!(NSTimer), scheduledTimerWithTimeInterval: 0.05_f64, repeats: false, block: &*block];
        });
    }
    fn nsapp(app: &tauri::AppHandle, hide: bool) {
        from_the_run_loop(app, move |nsapp| unsafe {
            if hide {
                let _: () = msg_send![nsapp, hide: nil];
            } else {
                let _: () = msg_send![nsapp, unhide: nil];
            }
        });
    }
    fn dock_click(app: &tauri::AppHandle) {
        from_the_run_loop(app, |nsapp| unsafe {
            let delegate: id = msg_send![nsapp, delegate];
            let _: bool = msg_send![delegate, applicationShouldHandleReopen: nsapp, hasVisibleWindows: false];
        });
    }

    // A check that breaks ends, instead of leaving its window open for ever.
    let told = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        told(info);
        std::process::exit(1);
    }));
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.put-away-check".into();
    tauri::Builder::default()
        .setup(|app| {
            let main = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External("about:blank".parse()?))
                .title("Topics")
                .inner_size(700.0, 480.0)
                .position(120.0, 120.0)
                .build()?;
            let of_events = main.clone();
            main.on_window_event(move |event| match event {
                WindowEvent::Focused(true) => window_put_away::bring_back(&of_events.as_ref().window()),
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window_put_away::put_away(&of_events.as_ref().window());
                }
                _ => {}
            });
            window_put_away::watch_app_hiding(app.handle());
            let app = app.handle().clone();
            std::thread::spawn(move || {
                let mut failed: Vec<String> = Vec::new();
                let shots = std::env::var_os("PUT_AWAY_SHOTS").map(std::path::PathBuf::from);
                let shoot = |name: &str| {
                    if let Some(dir) = &shots {
                        let _ = std::process::Command::new("screencapture").args(["-x", "-R", "0,0,1000,720"]).arg(dir.join(name)).status();
                    }
                };
                let mut expect = |step: &str, ok: bool, seen: String| {
                    println!("{} {step}: {seen}", if ok { "ok  " } else { "FAIL" });
                    if !ok { failed.push(step.into()); }
                };
                std::thread::sleep(Duration::from_secs(3));
                run(&app, PAGE);
                let shown = rate(&app, 1);
                expect("the page counts in view", shown > 4.0, format!("{shown:.1} a second"));
                shoot("1-shown.png");
                let going = |now: f64| now > shown * 0.7;
                let unseen = |s: (bool, f64, bool, bool, bool)| s.0 && s.1 == 0.0 && !s.2 && !s.3;
                let whole = |s: (bool, f64, bool, bool, bool)| s.0 && s.1 == 1.0 && s.2 && !s.4;

                hold(&app, true);
                let _ = app.get_window("main").unwrap().close();
                let now = rate(&app, 15);
                expect("closed with a chat at work, the page goes on", going(now), format!("{now:.1} a second"));
                let s = state(&app);
                expect("closed, nothing of it is seen or takes a click", unseen(s), format!("{s:?}"));
                shoot("2-closed.png");

                dock_click(&app);
                std::thread::sleep(Duration::from_secs(2));
                let s = state(&app);
                expect("the dock brings it back whole", whole(s), format!("{s:?}"));
                shoot("3-back-from-the-dock.png");

                nsapp(&app, true);
                let now = rate(&app, 15);
                expect("hidden with a chat at work, the page goes on", going(now), format!("{now:.1} a second"));
                let s = state(&app);
                expect("hidden, nothing of it is seen or takes a click", unseen(s), format!("{s:?}"));
                shoot("4-hidden.png");
                nsapp(&app, false);
                std::thread::sleep(Duration::from_secs(2));
                let s = state(&app);
                expect("the app shown again has its window whole", whole(s), format!("{s:?}"));
                shoot("5-shown-again.png");

                let _ = app.get_window("main").unwrap().close();
                std::thread::sleep(Duration::from_secs(1));
                nsapp(&app, true);
                std::thread::sleep(Duration::from_secs(2));
                nsapp(&app, false);
                std::thread::sleep(Duration::from_secs(2));
                let s = state(&app);
                expect("closed before the app was hidden, it stays closed", s.1 == 0.0 && !s.2, format!("{s:?}"));

                hold(&app, false);
                let now = rate(&app, 15);
                let s = state(&app);
                expect("the work over, it is off the screen", !s.0, format!("{s:?}"));
                expect("the work over, the page sleeps", now < shown * 0.5, format!("{now:.1} a second"));
                shoot("6-asleep.png");
                dock_click(&app);
                let now = rate(&app, 2);
                let s = state(&app);
                expect("back from the sleep, whole and counting", whole(s) && going(now), format!("{s:?}, {now:.1} a second"));
                shoot("7-back-from-the-sleep.png");

                println!("{}", if failed.is_empty() { "all as expected".into() } else { format!("not as expected: {}", failed.join("; ")) });
                std::process::exit(i32::from(!failed.is_empty()));
            });
            Ok(())
        })
        .build(context)
        .expect("the check window opens")
        .run(|app, event| {
            if let tauri::RunEvent::Reopen { .. } = event {
                // As `ensure_window_visible`.
                let Some(window) = app.get_window("main") else { return };
                window_put_away::bring_back(&window);
                let _ = window.show();
                let _ = window.set_focus();
            }
        });
}

#[cfg(not(target_os = "macos"))]
fn main() {}
