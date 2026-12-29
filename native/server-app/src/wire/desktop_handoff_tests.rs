// The cases of `desktop-handoff.test.ts`, «handing a link to the desktop app».
// Which socket counts as the shell is `server-rs/src/solo_hub.rs`; that the
// frame reaches it alone is a test of `server-hub`.
use std::sync::Mutex;

use super::*;

#[derive(Default)]
struct App {
    windows: usize,
    sent: Mutex<Vec<Value>>,
}

impl Shells for App {
    fn connected(&self) -> usize {
        self.windows
    }
    fn send(&self, frame: &Value) {
        self.sent.lock().unwrap().push(frame.clone());
    }
}

struct Slugs;

impl TaskSlug for Slugs {
    fn task_id_from_segment(&self, segment: &str) -> String {
        segment.to_string()
    }
}

async fn ask(shells: &App, path: &str, here: bool, activates: bool) -> (u16, Value) {
    let body = json!({ "path": path }).to_string();
    let answer = open_in_desktop_app(body.as_bytes(), here, shells, &Slugs, async move { activates }).await;
    let status = answer.status().as_u16();
    let bytes = axum::body::to_bytes(answer.into_body(), 4096).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn the_running_app_of_this_machine_gets_the_link() {
    let app = App { windows: 1, ..App::default() };
    assert_eq!(ask(&app, "/task/abc", true, true).await, (200, json!({ "opened": true })));
    assert_eq!(*app.sent.lock().unwrap(), [json!({ "type": "open-tab", "path": "/tab/task/abc" })]);
}

#[tokio::test]
async fn the_browser_keeps_the_page() {
    // App closed or on another machine, caller elsewhere, activation failed.
    for (windows, here, activates) in [(0, true, true), (1, false, true), (1, true, false)] {
        let app = App { windows, ..App::default() };
        assert_eq!(ask(&app, "/topic/abc", here, activates).await, (200, json!({ "opened": false })));
        assert!(app.sent.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn only_a_topics_permalink_is_forwarded() {
    let app = App::default();
    assert_eq!(ask(&app, "/api/topics", true, true).await.0, 400);
    let answer = open_in_desktop_app(b"not json", true, &app, &Slugs, async { true }).await;
    assert_eq!(answer.status().as_u16(), 400);
}

#[test]
fn this_machine_is_loopback_or_one_of_its_own_addresses_never_a_lan_neighbour() {
    let own = || vec!["192.168.1.10".parse().unwrap()];
    let here = |address: &str| is_this_machine(address.parse().unwrap(), own);
    assert!(here("::1"));
    assert!(here("::ffff:192.168.1.10"));
    assert!(!here("192.168.1.11"));
}

#[cfg(unix)]
#[test]
fn the_interfaces_of_this_machine_are_read() {
    assert!(own_addresses().iter().any(|a| a.is_loopback()), "{:?}", own_addresses());
}
