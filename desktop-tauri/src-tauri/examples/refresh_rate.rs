//! Checks refresh_rate.rs on a real Tauri webview: the page's own frame count
//! with the setting on 60 and on Maximum, switched live both ways, and on which
//! displays the setting is offered.
//! `cargo run --example refresh_rate`, on a Mac with a display above 60 Hz that is
//! awake. The window never takes focus and sits behind every other window.
//! Exit 0 = 60 held at 60 and Maximum went above 90; 1 = it did not; 2 = nothing
//! to check (no such display, or Reduce Motion is on).
#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
mod mac {
    pub use objc2::runtime::AnyClass as Class;
    pub use objc2::{class, msg_send, sel};
    #[allow(non_camel_case_types)]
    pub type id = *mut objc2::runtime::AnyObject;
    #[allow(non_upper_case_globals)]
    pub const nil: id = std::ptr::null_mut();
}
/// The two names refresh_rate.rs takes from the shell, pointed at a folder of our own.
#[cfg(target_os = "macos")]
mod sidecar_boot {
    pub(crate) const BUNDLE_IDENTIFIER: &str = "topics-refresh-rate-check";
    pub(crate) fn user_config_dir() -> Option<std::path::PathBuf> {
        Some(std::env::temp_dir())
    }
}
#[cfg(target_os = "macos")]
#[path = "../src/refresh_rate.rs"]
#[allow(dead_code, unused_imports)]
mod refresh_rate;

#[cfg(target_os = "macos")]
const COUNTER: &str = "let n=0,t=0;const f=(now)=>{if(!t)t=now;else n++;if(now-t>=1000){document.title='fps '+(n*1000/(now-t)).toFixed(1);n=0;t=now}requestAnimationFrame(f)};requestAnimationFrame(f)";

/// The first display above 60 Hz (`fast`) or the first that stops there, as an NSScreen.
#[cfg(target_os = "macos")]
fn screen(fast: bool) -> Option<mac::id> {
    use mac::*;
    unsafe {
        let screens: id = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        (0..count)
            .map(|i| -> id { msg_send![screens, objectAtIndex: i] })
            .find(|s| {
                let hz: isize = msg_send![*s, maximumFramesPerSecond];
                (hz > 60) == fast
            })
    }
}

/// Puts the window on that kind of display, behind every other. False if there is none.
#[cfg(target_os = "macos")]
fn place(window: &tauri::WebviewWindow, fast: bool) -> bool {
    use mac::*;
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = window.with_webview(move |platform| unsafe {
        let found = screen(fast);
        if let Some(s) = found {
            let w = platform.ns_window() as id;
            let frame: objc2_foundation::NSRect = msg_send![s, visibleFrame];
            let _: () = msg_send![w, setFrameOrigin: frame.origin];
            let _: () = msg_send![w, orderBack: nil];
        }
        let _ = tx.send(found.is_some());
    });
    rx.recv().unwrap_or(false)
}

/// What the page is told, asked from this thread and from the main one.
#[cfg(target_os = "macos")]
fn offered(app: &tauri::AppHandle) -> [bool; 2] {
    use tauri::Manager;
    let webview = app.get_webview("main").expect("the check webview");
    let here = refresh_rate::refresh_rate_get(webview.clone()).is_some();
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = app.run_on_main_thread(move || {
        let _ = tx.send(refresh_rate::refresh_rate_get(webview).is_some());
    });
    [here, rx.recv().unwrap_or(false)]
}

#[cfg(target_os = "macos")]
fn main() {
    use mac::*;
    use refresh_rate::Mode;
    use std::time::Duration;

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.refresh-rate-check".into();
    tauri::Builder::default()
        .setup(|app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            if refresh_rate::reduce_motion() {
                println!("Reduce Motion is on: the app stays at 60 by design");
                std::process::exit(2);
            }
            if screen(true).is_none() {
                println!("no display above 60 Hz: nothing to check here");
                std::process::exit(2);
            }
            let window = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External("about:blank".parse()?))
                .inner_size(600.0, 400.0)
                .focused(false)
                .visible(false)
                .build()?;
            window.with_webview(|platform| unsafe {
                let view = platform.inner() as id;
                // Covered by other windows, WebKit would call the page hidden and stop it.
                let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: false];
            })?;
            place(&window, true);
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                // Straight to WebKit: Tauri never navigates to about:blank, so its own
                // scripts wait for a load that does not come.
                let _ = window.with_webview(|platform| unsafe {
                    let script = objc2_foundation::NSString::from_str(COUNTER);
                    let done: Option<&block2::Block<dyn Fn(id, id)>> = None;
                    let _: () = msg_send![platform.inner() as id, evaluateJavaScript: &*script, completionHandler: done];
                });
                let mut ok = true;
                if place(&window, false) {
                    std::thread::sleep(Duration::from_millis(500));
                    let shown = offered(&handle);
                    println!("setting offered on a 60 Hz display: {shown:?}");
                    ok &= shown == [false, false];
                }
                place(&window, true);
                std::thread::sleep(Duration::from_millis(500));
                let shown = offered(&handle);
                println!("setting offered above 60 Hz: {shown:?}");
                ok &= shown == [true, true];
                for mode in [Mode::Sixty, Mode::Max, Mode::Sixty, Mode::Max] {
                    refresh_rate::refresh_rate_set(handle.clone(), mode).expect("the setting is written");
                    std::thread::sleep(Duration::from_millis(3500));
                    let (tx, rx) = std::sync::mpsc::channel();
                    let _ = window.with_webview(move |platform| unsafe {
                        let title: id = msg_send![platform.inner() as id, title];
                        let _ = tx.send((*title.cast::<objc2_foundation::NSString>()).to_string());
                    });
                    let title = rx.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
                    let fps: f64 = title.trim_start_matches("fps ").parse().unwrap_or(0.0);
                    println!("{mode:?}: {fps} fps");
                    ok &= if mode == Mode::Max { fps > 90.0 } else { fps > 0.0 && fps < 66.0 };
                }
                std::process::exit(if ok { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("the check window opens");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
