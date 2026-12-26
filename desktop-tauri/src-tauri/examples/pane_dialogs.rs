//! Checks browser_dialogs.rs on a real Tauri window and a real WebKit page:
//! `confirm`, `alert` and `prompt` put a sheet on the window, its buttons are
//! pressed, and the page reads the answer. A webview never adopted stays silent.
//! Never takes the focus. Exit 0 = every answer reached the page.
#[cfg(target_os = "macos")]
#[path = "../src/browser_dialogs.rs"]
mod browser_dialogs;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;
    use std::time::Duration;
    use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl};

    type Id = *mut AnyObject;
    const PANE: &str = "browserpane-check";

    fn run(view: &tauri::Webview, script: &str) -> String {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let script = script.to_string();
        let _ = view.with_webview(move |platform| unsafe {
            let script = NSString::from_str(&script);
            let done = block2::RcBlock::new(move |value: Id, _error: Id| {
                let text = if value.is_null() {
                    String::new()
                } else {
                    let d: Id = msg_send![value, description];
                    (*d.cast::<NSString>()).to_string()
                };
                let _ = tx.send(text);
            });
            let _: () = msg_send![platform.inner() as Id, evaluateJavaScript: &*script, completionHandler: &*done];
        });
        rx.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|_| "no answer".into())
    }

    /// The first control under `view` whose title is `title`.
    unsafe fn button(view: Id, title: &str) -> Option<Id> {
        let is_button: bool = msg_send![view, isKindOfClass: objc2::class!(NSButton)];
        if is_button {
            let text: Id = msg_send![view, title];
            if (*text.cast::<NSString>()).to_string() == title {
                return Some(view);
            }
        }
        let children: Id = msg_send![view, subviews];
        let count: usize = msg_send![children, count];
        (0..count).find_map(|i| {
            let child: Id = msg_send![children, objectAtIndex: i];
            button(child, title)
        })
    }

    /// Press `title` on the sheet of the pane's window. False = no sheet, or no
    /// such button.
    fn press(view: &tauri::Webview, title: &'static str, typed: Option<&'static str>) -> bool {
        let (tx, rx) = std::sync::mpsc::channel();
        let _ = view.with_webview(move |platform| unsafe {
            let window: Id = msg_send![platform.inner() as Id, window];
            let sheet: Id = msg_send![window, attachedSheet];
            if sheet.is_null() {
                let _ = tx.send(false);
                return;
            }
            let content: Id = msg_send![sheet, contentView];
            if let Some(typed) = typed {
                // The accessory field is the first responder: type over it.
                let editor: Id = msg_send![sheet, firstResponder];
                let _: () = msg_send![editor, insertText: &*NSString::from_str(typed)];
            }
            let Some(found) = button(content, title) else {
                let _ = tx.send(false);
                return;
            };
            let _: () = msg_send![found, performClick: std::ptr::null_mut::<AnyObject>()];
            let _ = tx.send(true);
        });
        rx.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|e| {
            println!("DBG press: {e}");
            let out = std::process::Command::new("/usr/bin/sample").args([&std::process::id().to_string(), "1"]).output();
            if let Ok(out) = out {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    println!("{line}");
                }
            }
            std::process::exit(2);
        })
    }

    /// Call `expression` in the page, press the button, read what it returned.
    fn ask(view: &tauri::Webview, expression: &str, title: &'static str, typed: Option<&'static str>) -> (bool, String) {
        run(view, &format!("window.r='pending';setTimeout(()=>{{window.r=String({expression})}},0);1"));
        std::thread::sleep(Duration::from_millis(1200));
        let pressed = press(view, title, typed);
        std::thread::sleep(Duration::from_millis(800));
        (pressed, run(view, "window.r"))
    }

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.dialogs-check".into();
    tauri::Builder::default()
        .setup(|app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            std::thread::spawn(|| {
                std::thread::sleep(Duration::from_secs(120));
                println!("DBG watchdog: stuck");
                std::process::exit(3);
            });
            unsafe {
                println!("DBG warm-up start");
                let started = std::time::Instant::now();
                let workspace: Id = msg_send![objc2::class!(NSWorkspace), sharedWorkspace];
                let _: Id = msg_send![workspace, iconForFile: &*NSString::from_str("/Applications")];
                println!("DBG warm-up done in {:?}", started.elapsed());
            }
            let main = tauri::window::WindowBuilder::new(app, "main").inner_size(500.0, 400.0).focused(false).build()?;
            main.add_child(
                tauri::webview::WebviewBuilder::new(PANE, WebviewUrl::External("about:blank".parse()?)),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(500.0, 360.0),
            )?;
            let app = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                let view = app.get_webview(PANE).unwrap();
                let mut ok = true;
                let mut check = |step: &str, got: (bool, String), pressed: bool, answer: &str| {
                    println!("{step}: sheet pressed={} page read={}", got.0, got.1);
                    ok &= got == (pressed, answer.to_string());
                };
                check("not adopted", ask(&view, "confirm('a')", "OK", None), false, "false");
                let _ = view.with_webview(|platform| unsafe { browser_dialogs::adopt(platform.inner() as Id) });
                check("confirm OK", ask(&view, "confirm('b')", "OK", None), true, "true");
                check("confirm Cancel", ask(&view, "confirm('c')", "Cancel", None), true, "false");
                check("alert", ask(&view, "alert('d')", "OK", None), true, "undefined");
                check("prompt default", ask(&view, "prompt('e','preset')", "OK", None), true, "preset");
                check("prompt typed", ask(&view, "prompt('f','preset')", "OK", Some("typed")), true, "typed");
                check("prompt Cancel", ask(&view, "prompt('g')", "Cancel", None), true, "null");
                // Tick the box a repeated dialog carries: the next one is silent.
                check("mute", ask(&view, "confirm('h')", "Stop this page from opening dialogs", None), true, "pending");
                let pressed = press(&view, "OK", None);
                std::thread::sleep(Duration::from_millis(800));
                check("muted answer", (pressed, run(&view, "window.r")), true, "true");
                check("muted", ask(&view, "confirm('i')", "OK", None), false, "false");
                std::process::exit(if ok { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("the check window opens");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
