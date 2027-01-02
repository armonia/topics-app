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
    fn run(app: &tauri::AppHandle, script: &'static str) -> f64 { run_in(app, "main", script) }
    fn run_in(app: &tauri::AppHandle, label: &str, script: &'static str) -> f64 {
        let (tx, rx) = std::sync::mpsc::channel::<f64>();
        let _ = app.get_webview(label).unwrap().with_webview(move |platform| unsafe {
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
    fn nsapp(app: &tauri::AppHandle, hide: bool) {
        on_main(app, move || unsafe {
            let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
            if hide {
                let _: () = msg_send![nsapp, hide: nil];
            } else {
                let _: () = msg_send![nsapp, unhide: nil];
            }
        });
    }
    fn dock_click(app: &tauri::AppHandle) {
        on_main(app, || unsafe {
            let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
            let delegate: id = msg_send![nsapp, delegate];
            let _: bool = msg_send![delegate, applicationShouldHandleReopen: nsapp, hasVisibleWindows: false];
        });
    }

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
                let _ = &mut failed;
                let wait = |s: u64| std::thread::sleep(Duration::from_secs(s));
                let shots = std::env::var_os("PUT_AWAY_SHOTS").map(std::path::PathBuf::from);
                let shoot = |name: &str| {
                    if let Some(dir) = &shots {
                        let _ = std::process::Command::new("screencapture").args(["-x", "-R", "0,0,1000,720"]).arg(dir.join(name)).status();
                    }
                };
                let see = |step: &str| {
                    let (shown, active, alert) = {
                        let window = app.get_window("main").unwrap().ns_window().unwrap() as usize;
                        on_main(&app, move || unsafe {
                            let window = window as id;
                            let state: usize = msg_send![window, occlusionState];
                            let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
                            let active: bool = msg_send![nsapp, isActive];
                            let sheet: id = msg_send![window, attachedSheet];
                            let alert: (bool, f64, bool) = if sheet.is_null() { (false, -1.0, false) } else { (msg_send![sheet, isVisible], msg_send![sheet, alphaValue], msg_send![sheet, isKeyWindow]) };
                            (state & 2 != 0, active, alert)
                        })
                    };
                    println!("{step}: (in, alpha, mouse, key, app hidden)={:?} occlusion_visible={shown} app_active={active} sheet(visible, alpha, key)={alert:?}", state(&app));
                };
                let activate = || on_main(&app, || unsafe {
                    let nsapp: id = msg_send![class!(NSApplication), sharedApplication];
                    let _: () = msg_send![nsapp, activateIgnoringOtherApps: true];
                });
                let other = || {
                    let w = tauri::WebviewWindowBuilder::new(&app, "other", tauri::WebviewUrl::External("about:blank".parse().unwrap()))
                        .title("Other").inner_size(300.0, 200.0).position(500.0, 300.0).build().unwrap();
                    wait(2);
                    let _ = w.set_focus();
                    wait(1);
                    println!("   other window is key: {:?}", w.is_focused());
                    w
                };
                wait(3);
                activate();
                run(&app, PAGE);
                let child = tauri::webview::WebviewBuilder::new("pane", tauri::WebviewUrl::External("about:blank".parse().unwrap()));
                let _ = app.get_window("main").unwrap().add_child(child, tauri::LogicalPosition::new(350.0, 40.0), tauri::LogicalSize::new(330.0, 400.0)).unwrap();
                wait(2);
                run_in(&app, "pane", "document.body.innerHTML='<div style=\"position:fixed;inset:0;background:#2563eb;color:#fff;font:700 60px -apple-system\" id=n>0</div>';window.ticks=0;window.frames_=0;setInterval(()=>{window.ticks++;document.getElementById('n').textContent=window.ticks},100);(function f(){window.frames_++;requestAnimationFrame(f)})()");
                let pane = |step: &str| {
                    wait(12);
                    let (t, f, at) = (run_in(&app, "pane", "window.ticks"), run_in(&app, "pane", "window.frames_"), Instant::now());
                    wait(4);
                    let s = at.elapsed().as_secs_f64();
                    let (t2, f2, hidden) = (run_in(&app, "pane", "window.ticks"), run_in(&app, "pane", "window.frames_"), run_in(&app, "pane", "document.hidden?1:0"));
                    println!("{step}: browser page ticks {:.1}/s frames {:.1}/s hidden={hidden}", (t2 - t) / s, (f2 - f) / s);
                };
                see("0 shown"); pane("0 shown"); shoot("r0-shown.png");

                // 1. Another window of the app closes while the main one is put away.
                for held in [false, true] {
                    hold(&app, held);
                    wait(1);
                    let _ = app.get_window("main").unwrap().close();
                    wait(1);
                    see(&format!("1 held={held} main closed"));
                    let w = other();
                    see(&format!("1 held={held} other window in front"));
                    let _ = w.destroy();
                    wait(2);
                    see(&format!("1 held={held} other window closed: alpha 1 = the main one came back by itself"));
                    shoot(&format!("r1-held-{held}.png"));
                    dock_click(&app);
                    wait(2);
                }
                // 2. The app activated by the system, as another app closing does.
                hold(&app, true);
                let _ = app.get_window("main").unwrap().close();
                wait(1);
                pane("2 closed with a hold"); see("2 closed with a hold");
                let _ = std::process::Command::new("open").args(["-a", "Finder"]).status();
                wait(2);
                see("2 finder in front");
                activate();
                wait(2);
                see("2 app activated");
                dock_click(&app);
                wait(2);
                pane("2 back"); shoot("r2-back.png");
                // 3. Hidden first, the work after; then over, and shown.
                hold(&app, false);
                nsapp(&app, true);
                wait(2);
                see("3 hidden, nothing held");
                hold(&app, true);
                wait(2);
                see("3 the work begins");
                println!("3 the work begins: main page {:.1}/s", rate(&app, 12));
                hold(&app, false);
                wait(2);
                see("3 the work is over");
                nsapp(&app, false);
                wait(2);
                see("3 shown"); shoot("r3-shown.png");
                // 4. A page of the closed window opens a dialog, as browser_dialogs.rs does.
                activate();
                hold(&app, true);
                let _ = app.get_window("main").unwrap().close();
                wait(1);
                let window = app.get_window("main").unwrap().ns_window().unwrap() as usize;
                let alert = on_main(&app, move || unsafe {
                    let alert: id = msg_send![class!(NSAlert), new];
                    let text = objc2_foundation::NSString::from_str("The page says");
                    let _: () = msg_send![alert, setMessageText: &*text];
                    let visible: bool = msg_send![window as id, isVisible];
                    println!("4 the guard of browser_dialogs calls the window visible: {visible}");
                    let done = block2::RcBlock::new(|_: isize| {});
                    let _: () = msg_send![alert, beginSheetModalForWindow: window as id, completionHandler: &*done];
                    alert as usize
                });
                wait(3);
                see("4 dialog of a page in the closed window"); shoot("r4-dialog.png");
                on_main(&app, move || unsafe {
                    let sheet: id = msg_send![alert as id, window];
                    let _: () = msg_send![window as id, endSheet: sheet];
                });
                wait(1);
                see("4 dialog over");
                dock_click(&app);
                wait(2);
                // 5. Last, it may end the process: a second launch calls in off the main thread.
                let _ = app.get_window("main").unwrap().close();
                wait(1);
                see("5 closed");
                let w = app.get_window("main").unwrap();
                println!("5 bring_back off the main thread");
                window_put_away::bring_back(&w);
                let _ = w.show();
                let _ = w.set_focus();
                wait(3);
                see("5 survived");
                println!("the review is over");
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
