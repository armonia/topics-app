//! Checks refresh_rate.rs on a real Tauri webview: the page's own frame count
//! with the setting on 60 and on Maximum, switched live both ways.
//! `cargo run --example refresh_rate`, on a Mac with a display above 60 Hz that is
//! awake. The window never takes focus and sits behind every other window.
//! Exit 0 = 60 held at 60 and Maximum went above 90; 1 = it did not; 2 = no such display.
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

/// The first display above 60 Hz, as an NSScreen.
#[cfg(target_os = "macos")]
fn fast_screen() -> Option<mac::id> {
    use mac::*;
    unsafe {
        let screens: id = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![screens, count];
        (0..count)
            .map(|i| -> id { msg_send![screens, objectAtIndex: i] })
            .find(|s| {
                let hz: isize = msg_send![*s, maximumFramesPerSecond];
                hz > 60
            })
    }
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
            if fast_screen().is_none() {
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
                let w = platform.ns_window() as id;
                if let Some(screen) = fast_screen() {
                    let frame: objc2_foundation::NSRect = msg_send![screen, visibleFrame];
                    let _: () = msg_send![w, setFrameOrigin: frame.origin];
                }
                let _: () = msg_send![w, orderBack: nil];
            })?;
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
