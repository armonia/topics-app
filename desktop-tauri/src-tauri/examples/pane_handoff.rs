//! Checks window_handoff.rs on real Tauri windows and a real WebKit page: a form
//! filled in and a counter running in the page, moved to another window, and
//! that window closed. The page must be the same one, not a reload.
//! Never takes the focus. Exit 0 = the page survived both ways; 1 = it did not.
#[cfg(target_os = "macos")]
#[path = "../src/window_handoff.rs"]
mod window_handoff;

#[cfg(target_os = "macos")]
const PANE: &str = "browserpane-check";

#[cfg(target_os = "macos")]
const PAGE: &str = "document.body.innerHTML='<form><input id=name><textarea id=note></textarea><input type=checkbox id=ok></form>';\
document.getElementById('name').value='Ada';document.getElementById('note').value='two lines';document.getElementById('ok').checked=true;\
window.born=Math.random().toString(36).slice(2);window.ticks=0;setInterval(()=>{window.ticks++},50);";

#[cfg(target_os = "macos")]
const READ: &str = "[window.born,window.ticks,(document.getElementById('name')||{}).value,(document.getElementById('note')||{}).value,(document.getElementById('ok')||{}).checked].join('|')";

#[cfg(target_os = "macos")]
fn main() {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;
    use std::time::Duration;
    use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl, WindowEvent};

    type Id = *mut AnyObject;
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
    fn is_pane(label: &str) -> bool {
        label.starts_with("browserpane-")
    }

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.handoff-check".into();
    tauri::Builder::default()
        .setup(|app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let window = |label: &str, x: f64| {
                tauri::window::WindowBuilder::new(app, label).inner_size(400.0, 300.0).position(x, 80.0).focused(false).build()
            };
            let main = window("main", 40.0)?;
            let torn = window("space-check", 480.0)?;
            main.add_child(
                tauri::webview::WebviewBuilder::new(PANE, WebviewUrl::External("about:blank".parse()?)),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(400.0, 260.0),
            )?;
            let handle = app.handle().clone();
            torn.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    window_handoff::close_handing_over(&handle, "space-check".into(), "main", is_pane, |_, moved| {
                        println!("moved on close: {moved:?}");
                    });
                }
            });
            let app = app.handle().clone();
            std::thread::spawn(move || {
                let view = || app.get_webview(PANE);
                std::thread::sleep(Duration::from_secs(2));
                run(&view().unwrap(), PAGE);
                std::thread::sleep(Duration::from_millis(600));
                let mut last = run(&view().unwrap(), READ);
                println!("in main: {last}");
                let mut ok = last.contains("|Ada|two lines|true");
                let mut check = |step: &str, host: &str| {
                    std::thread::sleep(Duration::from_millis(1200));
                    let Some(v) = view() else {
                        println!("{step}: the view is gone");
                        return false;
                    };
                    let now = run(&v, READ);
                    let part = |s: &str, i: usize| s.split('|').nth(i).unwrap_or("").to_string();
                    let ticks = |s: &str| part(s, 1).parse::<u64>().unwrap_or(0);
                    println!("{step}: {now} in {}", v.window().label());
                    let same = part(&now, 0) == part(&last, 0) && now.ends_with("|Ada|two lines|true") && ticks(&now) > ticks(&last) && v.window().label() == host;
                    last = now;
                    same
                };
                // Out, as a tab torn off takes its page along.
                let (tx, rx) = std::sync::mpsc::channel();
                let on_main = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _ = tx.send(window_handoff::hand_views_over(&on_main, "main", "space-check", is_pane));
                });
                println!("moved out: {:?}", rx.recv_timeout(Duration::from_secs(5)));
                ok &= check("torn off", "space-check");
                // Back, because its window closes.
                let _ = app.get_window("space-check").unwrap().close();
                ok &= check("window closed", "main");
                let closed = app.get_window("space-check").is_none();
                println!("window gone: {closed}");
                std::process::exit(if ok && closed { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("the check windows open");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
