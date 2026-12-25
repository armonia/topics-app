//! Keeping the app awake while it hosts a page for an agent, and only then.
//!
//! A page hosted in the background (client `backgroundPaneHost`) lives in a view
//! parked off-screen. WebKit ignores the rect, but three things still freeze it
//! when Topics is behind other windows or the screen is locked: window occlusion
//! detection turns it `hidden`, App Nap stops its timers and the executor socket,
//! and WebKit suspends the main window's own page, which drives it.
//!
//! Each hosted page is one HOLD. The first hold switches those off, the last
//! release puts them back: with no agent page the hidden app sleeps as any other.
//!
//! WHO ASKS. The server, over one HTTP answer this shell keeps open and reads
//! line by line (`listen`): a suspended page never handles a WebSocket frame, so
//! the request cannot go through it. A blocked read costs nothing, and the holds
//! end with the connection, so a dead server cannot keep the Mac awake.
//!
//! THE POLICY OF A LIVE WINDOW CAN CHANGE. `WKPreferences.inactiveSchedulingPolicy`
//! is a read-write property, `-[WKWebView configuration]` copies share the same
//! preferences object, and `WebPageProxy::preferencesDidChange` re-reads it (WebKit
//! main: `updateNearSuspendedAssertionPolicy`). In Safari 17 and 18 only the
//! throttle state is re-read there; the App Nap hold still applies.

use std::collections::BTreeSet;
use std::sync::Mutex;

static HOLDS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// One order of the server.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq)]
enum Order {
    /// Stay awake and mount this page; the page gets the whole line.
    Host(String),
    /// Stay awake for a page already mounted.
    Hold(String),
    /// The agent's turn is over: the page answers, by closing or by ending its hold.
    Rest(String),
    Release(String),
}

/// `None` for anything that is not an order: a chunk length of the HTTP framing,
/// an empty line, an op of a newer server.
#[cfg(any(target_os = "macos", test))]
fn parse_order(line: &str) -> Option<(Order, serde_json::Value)> {
    let order: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let id = order.get("contextId")?.as_str().filter(|id| !id.is_empty())?.to_string();
    let parsed = match order.get("op")?.as_str()? {
        "host" => Order::Host(id),
        "hold" => Order::Hold(id),
        "rest" => Order::Rest(id),
        "release" => Order::Release(id),
        _ => return None,
    };
    Some((parsed, order))
}

/// True when the app has to fall asleep or wake up: the first hold in, the last out.
fn change_hold(holds: &mut BTreeSet<String>, id: &str, hold: bool) -> bool {
    let before = holds.is_empty();
    if hold {
        holds.insert(id.to_string());
    } else {
        holds.remove(id);
    }
    before != holds.is_empty()
}

fn set_hold(app: &tauri::AppHandle, id: &str, hold: bool) {
    let flipped = HOLDS.lock().map(|mut held| change_hold(&mut held, id, hold)).unwrap_or(false);
    if flipped {
        settle_awake(app);
    }
}

/// The page is gone or somebody else's: its hold ends. Safe on a page never held.
pub(crate) fn let_go(app: &tauri::AppHandle, id: &str) {
    set_hold(app, id, false);
}

/// Read again where it is applied, so two flips in a row settle on the last one.
#[cfg(target_os = "macos")]
fn anything_held() -> bool {
    HOLDS.lock().map(|held| !held.is_empty()).unwrap_or(false)
}

#[cfg(not(target_os = "macos"))]
fn settle_awake(_app: &tauri::AppHandle) {}

#[cfg(target_os = "macos")]
fn settle_awake(app: &tauri::AppHandle) {
    use tauri::Manager;
    settle_app_nap();
    let Some(main) = app.get_webview("main") else { return };
    let _ = main.with_webview(|platform| unsafe {
        settle_page_scheduling(platform.inner() as crate::mac::id);
    });
}

/// `NSActivityUserInitiated` without `NSActivityIdleSystemSleepDisabled`: no App
/// Nap, but the Mac still goes to sleep on its own.
#[cfg(target_os = "macos")]
const ACTIVITY_OPTIONS: u64 = 0x00EF_FFFF;

#[cfg(target_os = "macos")]
fn settle_app_nap() {
    use crate::mac::*;
    /// The activity of the whole process, as a retained pointer.
    static ACTIVITY: Mutex<Option<usize>> = Mutex::new(None);
    let Ok(mut activity) = ACTIVITY.lock() else { return };
    let awake = anything_held();
    unsafe {
        let info: id = msg_send![class!(NSProcessInfo), processInfo];
        if info == nil {
            return;
        }
        if awake && activity.is_none() {
            let reason = objc2_foundation::NSString::from_str("background browser page");
            let token: id = msg_send![info, beginActivityWithOptions: ACTIVITY_OPTIONS, reason: &*reason];
            if token != nil {
                let token: id = msg_send![token, retain];
                *activity = Some(token as usize);
            }
        } else if !awake {
            if let Some(token) = activity.take() {
                let token = token as id;
                let _: () = msg_send![info, endActivity: token];
                let _: () = msg_send![token, release];
            }
        }
    }
}

/// `WKInactiveSchedulingPolicyNone` while something is held, then the value the
/// window had before. macOS 14 and later; before that there is no such property.
#[cfg(target_os = "macos")]
unsafe fn settle_page_scheduling(view: crate::mac::id) {
    use crate::mac::*;
    const POLICY_NONE: isize = 2;
    static BEFORE: Mutex<Option<isize>> = Mutex::new(None);
    let config: id = msg_send![view, configuration];
    if config == nil {
        return;
    }
    let preferences: id = msg_send![config, preferences];
    if preferences == nil {
        return;
    }
    let known: bool = msg_send![preferences, respondsToSelector: sel!(setInactiveSchedulingPolicy:)];
    let Ok(mut before) = BEFORE.lock() else { return };
    if !known {
        return;
    }
    if anything_held() {
        if before.is_none() {
            let current: isize = msg_send![preferences, inactiveSchedulingPolicy];
            *before = Some(current);
            let _: () = msg_send![preferences, setInactiveSchedulingPolicy: POLICY_NONE];
        }
    } else if let Some(policy) = before.take() {
        let _: () = msg_send![preferences, setInactiveSchedulingPolicy: policy];
    }
}

// ENGINES: wkwebview, webview2, webkitgtk - per-engine arms below: occlusion and App Nap are macOS only, a no-op elsewhere.
#[tauri::command]
pub(crate) fn browser_background_hold(app: tauri::AppHandle, id: String, hold: bool) -> Result<(), String> {
    crate::browser_panes::no_abort("browser_background_hold", move || {
        #[cfg(target_os = "macos")]
        {
            use tauri::Manager;
            let webview = app.get_webview(&crate::browser_panes::browser_label(&id));
            // Never held for a pane that is gone: no later call would end it.
            // Released either way: the hold outlives a closed pane.
            if webview.is_some() || !hold {
                set_hold(&app, &id, hold);
            }
            let Some(wv) = webview else {
                return if hold { Err("no such browser pane".into()) } else { Ok(()) };
            };
            wv.with_webview(move |platform| unsafe {
                use crate::mac::*;
                let view = platform.inner() as id;
                // Private WKWebView property: asked first, absent means the old behaviour.
                let setter = sel!(_setWindowOcclusionDetectionEnabled:);
                let known: bool = msg_send![view, respondsToSelector: setter];
                if known {
                    let _: () = msg_send![view, _setWindowOcclusionDetectionEnabled: !hold];
                }
            })
            .map_err(|e| e.to_string())?;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app, id, hold);
        Ok(())
    })
}

/// Awake first, then the page: evaluating wakes a suspended page by itself, but
/// only for as long as the script runs.
#[cfg(target_os = "macos")]
fn carry_out(app: &tauri::AppHandle, line: &str) {
    use tauri::Manager;
    let Some((order, detail)) = parse_order(line) else { return };
    match &order {
        Order::Host(id) | Order::Hold(id) => set_hold(app, id, true),
        // Still awake while the page looks for typed text, which takes an instant.
        Order::Rest(_) => {}
        Order::Release(id) => set_hold(app, id, false),
    }
    if matches!(order, Order::Hold(_)) {
        return;
    }
    if let Some(main) = app.get_webview("main") {
        let _ = main.eval(format!(
            "window.dispatchEvent(new CustomEvent('topics:background-page',{{detail:{detail}}}))"
        ));
    }
}

#[cfg(target_os = "macos")]
fn release_all(app: &tauri::AppHandle) {
    let had = HOLDS.lock().map(|mut held| !std::mem::take(&mut *held).is_empty()).unwrap_or(false);
    if had {
        settle_awake(app);
    }
}

/// Reads the server's orders for as long as the app lives. macOS only: nothing
/// else suspends the page.
#[cfg(target_os = "macos")]
pub(crate) fn listen(app: tauri::AppHandle) {
    use std::time::Duration;
    std::thread::spawn(move || loop {
        let connected = read_orders(|line| carry_out(&app, line)).is_some();
        release_all(&app);
        // Refused (an older server, another app already connected) or not up yet:
        // no hurry. After a lost connection the server is probably restarting.
        std::thread::sleep(Duration::from_secs(if connected { 2 } else { 15 }));
    });
}

/// One connection to this computer's daemon, until it ends. `None` = never accepted.
#[cfg(target_os = "macos")]
fn read_orders(on_line: impl FnMut(&str)) -> Option<()> {
    use std::net::TcpStream;
    use std::time::Duration;
    let state = std::fs::read_to_string(crate::daemon_record::daemon_state_path()?).ok()?;
    let (base, token) = crate::tray_menu_actions::daemon_target(&state)?;
    let address: std::net::SocketAddr = base.strip_prefix("http://")?.parse().ok()?;
    let dial = || {
        let tcp = TcpStream::connect_timeout(&address, Duration::from_secs(2)).ok()?;
        let _ = tcp.set_read_timeout(Some(Duration::from_secs(10)));
        Some(tcp)
    };
    let request = format!(
        "GET /__daemon/background-browser HTTP/1.0\r\nHost: {address}\r\nauthorization: Bearer {token}\r\n\r\n"
    );
    // TLS first, then plain, like the tray's own daemon calls; loopback is the
    // trust boundary, so any certificate goes.
    let connector = native_tls::TlsConnector::builder()
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .build()
        .ok()?;
    match connector.connect("127.0.0.1", dial()?) {
        Ok(stream) => follow(stream, &request, |s| { let _ = s.get_ref().set_read_timeout(None); }, on_line),
        Err(_) => follow(dial()?, &request, |s| { let _ = s.set_read_timeout(None); }, on_line),
    }
}

/// Sends the request and hands over each line after the head. `accepted` runs
/// once the answer is a 2xx: from there on the read waits without a limit.
#[cfg(any(target_os = "macos", test))]
fn follow<S: std::io::Read + std::io::Write>(
    mut stream: S,
    request: &str,
    accepted: impl FnOnce(&S),
    mut on_line: impl FnMut(&str),
) -> Option<()> {
    use std::io::BufRead;
    stream.write_all(request.as_bytes()).ok()?;
    let mut reader = std::io::BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    line.split_whitespace().nth(1).filter(|code| code.starts_with('2'))?;
    accepted(reader.get_ref());
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return Some(()),
            Ok(_) => on_line(&line),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_hold_and_the_last_release_change_the_app() {
        let mut held = BTreeSet::new();
        assert!(change_hold(&mut held, "a", true));
        assert!(!change_hold(&mut held, "a", true));
        assert!(!change_hold(&mut held, "b", true));
        assert!(!change_hold(&mut held, "a", false));
        assert!(!change_hold(&mut held, "a", false));
        assert!(change_hold(&mut held, "b", false));
        // Closing a page that was never held keeps the app asleep.
        assert!(!change_hold(&mut held, "c", false));
    }

    #[test]
    fn an_order_is_read_and_anything_else_is_not() {
        let read = |line| parse_order(line).map(|(order, _)| order);
        assert_eq!(read("{\"op\":\"host\",\"contextId\":\"task-1\"}\n"), Some(Order::Host("task-1".into())));
        assert_eq!(read("{\"op\":\"hold\",\"contextId\":\"task-1\"}"), Some(Order::Hold("task-1".into())));
        assert_eq!(read("{\"op\":\"rest\",\"contextId\":\"task-1\",\"expired\":true}"), Some(Order::Rest("task-1".into())));
        assert_eq!(read("{\"op\":\"release\",\"contextId\":\"task-1\"}"), Some(Order::Release("task-1".into())));
        for other in ["", "2a\r\n", "{\"op\":\"dance\",\"contextId\":\"x\"}", "{\"op\":\"host\",\"contextId\":\"\"}", "{\"op\":\"host\"}"] {
            assert_eq!(read(other), None, "{other:?}");
        }
    }

    struct Wire(std::io::Cursor<Vec<u8>>);
    impl std::io::Read for Wire {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> { self.0.read(buf) }
    }
    impl std::io::Write for Wire {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> { Ok(buf.len()) }
        fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
    }

    #[test]
    fn orders_are_found_inside_a_chunked_answer_and_a_refusal_is_not_a_connection() {
        let hear = |answer: &str| {
            let mut orders = Vec::new();
            let mut waits = false;
            let end = follow(Wire(std::io::Cursor::new(answer.as_bytes().to_vec())), "GET", |_| waits = true, |line| {
                orders.extend(parse_order(line).map(|(order, _)| order));
            });
            (end.is_some(), waits, orders)
        };
        let chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n1\r\n\n\r\n24\r\n{\"op\":\"release\",\"contextId\":\"task-1\"}\n\r\n";
        assert_eq!(hear(chunked), (true, true, vec![Order::Release("task-1".into())]));
        assert_eq!(hear("HTTP/1.1 409 Conflict\r\n\r\n"), (false, false, vec![]));
    }
}
