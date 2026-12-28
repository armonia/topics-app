//! Checks browser_identity.rs on real Tauri windows and a real WebKit page, with
//! a server of its own on loopback that writes down who asked:
//!   - the first request of a pane is signed like Safari, and so is its popup's;
//!   - the popup keeps its opener and answers it (a sign-in window does this);
//!   - clearing an emulated device goes back to the signature;
//!   - the pane's initialization scripts still run, and stores stay apart;
//!   - the ground is off until a page arrives, then on.
//! Never takes the focus. Exit 0 = all of it. `--before` builds the panes the way
//! they were before, and must exit 1.
#[cfg(target_os = "macos")]
#[path = "../src/browser_identity.rs"]
mod browser_identity;

/// The two things of the app the module leans on.
#[cfg(target_os = "macos")]
mod mac {
    pub use objc2::{class, msg_send, sel};
    #[allow(non_camel_case_types)]
    pub type id = *mut objc2::runtime::AnyObject;
    #[allow(non_upper_case_globals)]
    pub const nil: id = std::ptr::null_mut();
}
#[cfg(target_os = "macos")]
mod browser_panes {
    pub unsafe fn ns_string_to_rust(obj: crate::mac::id) -> String {
        if obj.is_null() { String::new() } else { (*obj.cast::<objc2_foundation::NSString>()).to_string() }
    }
}

#[cfg(target_os = "macos")]
fn main() {
    use mac::*;
    use objc2_foundation::NSString;
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
    use tauri::{LogicalPosition, LogicalSize, Manager, WebviewUrl};

    const STORE_A: [u8; 16] = *b"pane-c\x4bh\x80eckAAAA";
    const STORE_B: [u8; 16] = *b"pane-c\x4bh\x80eckBBBB";

    let before = std::env::args().any(|a| a == "--before");

    // (path, user agent, cookie) of every request.
    let seen: Arc<Mutex<Vec<(String, String, String)>>> = Arc::default();
    let server = std::net::TcpListener::bind("127.0.0.1:0").expect("a loopback port");
    let origin = format!("http://{}", server.local_addr().unwrap());
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut stream in server.incoming().flatten() {
            let log = log.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let field = |name: &str| {
                    head.lines()
                        .find_map(|l| l.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.to_string()))
                        .unwrap_or_default()
                };
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push((path.clone(), field("user-agent"), field("cookie")));
                if path == "/slow" {
                    std::thread::sleep(Duration::from_millis(1500));
                }
                let body = if path == "/popup" { "<script>opener.postMessage('signed in','*')</script>" } else { "<h1>page</h1>" };
                let cookie = if path == "/login" { "set-cookie: session=1; Max-Age=600\r\n" } else { "" };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n{cookie}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });

    fn eval(view: &tauri::Webview, script: &str) -> String {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let script = script.to_string();
        let _ = view.with_webview(move |platform| unsafe {
            let script = NSString::from_str(&script);
            let done = block2::RcBlock::new(move |value: id, _error: id| {
                let text = if value.is_null() { String::new() } else { browser_panes::ns_string_to_rust(msg_send![value, description]) };
                let _ = tx.send(text);
            });
            let _: () = msg_send![platform.inner() as id, evaluateJavaScript: &*script, completionHandler: &*done];
        });
        rx.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| "no answer".into())
    }
    fn ground(view: &tauri::Webview) -> Option<bool> {
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let _ = view.with_webview(move |platform| unsafe {
            let key = NSString::from_str("drawsBackground");
            let value: id = msg_send![platform.inner() as id, valueForKey: &*key];
            let on: bool = msg_send![value, boolValue];
            let _ = tx.send(on);
        });
        rx.recv_timeout(Duration::from_secs(10)).ok()
    }

    /// A pane, the way `browser_open` builds it.
    fn open(app: &tauri::AppHandle, label: &str, url: &str, store: [u8; 16], before: bool) -> tauri::Result<tauri::Webview> {
        let popups = app.clone();
        let mut builder = WebviewBuilder::new(label, WebviewUrl::External(url.parse().unwrap()))
            .initialization_script("window.fromInit='ran'")
            .on_page_load(move |view, load| {
                if !before && matches!(load.event(), PageLoadEvent::Started) {
                    browser_identity::set_ground(&view, true);
                }
            })
            .on_new_window(move |_url, features| {
                let built = tauri::WebviewWindowBuilder::new(&popups, "popup", WebviewUrl::External("about:blank".parse().unwrap()))
                    .window_features(features)
                    .position(-20000.0, -20000.0)
                    .focused(false)
                    .build();
                match built {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(_) => NewWindowResponse::Deny,
                }
            });
        builder = match browser_identity::pane_configuration(Some(store)) {
            Some(config) if !before => builder.with_webview_configuration(config),
            _ => builder.data_store_identifier(store),
        };
        let window = app.get_window("main").expect("the check window");
        let view = window.add_child(builder, LogicalPosition::new(0.0, 0.0), LogicalSize::new(400.0, 300.0))?;
        if !before {
            browser_identity::set_ground(&view, false);
        }
        Ok(view)
    }

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.identity-check".into();
    tauri::Builder::default()
        .setup(move |app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            // Beyond any screen, and never focused.
            tauri::window::WindowBuilder::new(app, "main").inner_size(500.0, 400.0).position(-20000.0, -20000.0).focused(false).build()?;
            let app = app.handle().clone();
            std::thread::spawn(move || {
                let mut ok = true;
                let mut check = |what: &str, good: bool, got: String| {
                    println!("{} {what}: {got}", if good { "ok " } else { "RED" });
                    ok &= good;
                };
                let on_main = |label: &'static str, path: &str, store: [u8; 16]| {
                    let (tx, rx) = std::sync::mpsc::channel();
                    let (handle, url) = (app.clone(), format!("{origin}{path}"));
                    let _ = app.run_on_main_thread(move || {
                        let _ = tx.send(open(&handle, label, &url, store, before));
                    });
                    rx.recv_timeout(Duration::from_secs(20)).expect("the main thread").expect("the pane")
                };
                let asked = |path: &str| {
                    for _ in 0..100 {
                        if let Some(r) = seen.lock().unwrap().iter().find(|r| r.0 == path) {
                            return r.clone();
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    (path.to_string(), "never asked".to_string(), String::new())
                };
                let signed = |ua: &str| ua.contains(" Version/") && ua.ends_with(" Safari/605.1.15");

                let pane = on_main("pane", "/slow", STORE_A);
                let ua = asked("/slow").1;
                check("first request signed like Safari", signed(&ua), ua);
                let g = ground(&pane);
                check("no ground while the page is on its way", g == Some(false), format!("{g:?}"));
                std::thread::sleep(Duration::from_millis(3000));
                let g = ground(&pane);
                check("ground back once the page is here", g == Some(true), format!("{g:?}"));
                let init = eval(&pane, "window.fromInit");
                check("initialization scripts run", init == "ran", init);

                eval(&pane, "window.addEventListener('message',e=>{window.answer=e.data});window.open('/popup','signin','width=300,height=300');1");
                let ua = asked("/popup").1;
                check("the popup's request signed like Safari", signed(&ua), ua);
                std::thread::sleep(Duration::from_millis(1500));
                let answer = eval(&pane, "window.answer||'nothing'");
                check("the popup answers its opener", answer == "signed in", answer);

                let _ = pane.with_webview(|platform| unsafe {
                    let view = platform.inner() as id;
                    let phone = NSString::from_str("phone");
                    let _: () = msg_send![view, setCustomUserAgent: &*phone];
                    let _: () = msg_send![view, setCustomUserAgent: nil];
                });
                let ua = eval(&pane, "navigator.userAgent");
                check("signature back after a device emulation", signed(&ua), ua);

                on_main("login", "/login", STORE_A);
                asked("/login");
                std::thread::sleep(Duration::from_millis(1500));
                on_main("same", "/same-store", STORE_A);
                on_main("other", "/other-store", STORE_B);
                let (same, other) = (asked("/same-store").2, asked("/other-store").2);
                check("one store, one sign-in", same == "session=1", same);
                check("another store knows nothing", other.is_empty(), format!("{other:?}"));

                println!("{}", if ok { "all good" } else { "something is red" });
                std::process::exit(if ok { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("the check window opens");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
