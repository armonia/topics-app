//! Delegation, mirror and viewer count, over channels instead of sockets and a
//! fake browser. Time is paused: every wait is the timer the code armed.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::mpsc::{self, UnboundedReceiver};

use super::*;
use crate::{Frame, FrameMetadata, Screencast};

#[derive(Default)]
pub(super) struct Fake {
    calls: Mutex<Vec<String>>,
    cast: Mutex<Vec<mpsc::Sender<Frame>>>,
}

impl Fake {
    fn note(&self, call: String) {
        lock(&self.calls).push(call);
    }
    fn calls(&self) -> Vec<String> {
        lock(&self.calls).clone()
    }
    fn count(&self, prefix: &str) -> usize {
        self.calls().iter().filter(|c| c.starts_with(prefix)).count()
    }
}

#[async_trait]
impl PaneBrowser for Fake {
    fn nav_replay(&self, _: &str) -> Option<Value> {
        None
    }
    fn expect_url(&self, id: &str, url: &str) {
        self.note(format!("expect {id} {url}"));
    }
    fn url_of(&self, _: &str) -> Option<String> {
        None
    }
    fn broadcast_agent_active(&self, id: &str, active: bool) {
        self.note(format!("agent {id} {active}"));
    }
    async fn start_screencast(&self, id: &str) -> PaneResult<Screencast> {
        self.note(format!("start {id}"));
        let (tx, frames) = mpsc::channel(2);
        lock(&self.cast).push(tx);
        Ok(Screencast { viewer: lock(&self.cast).len() as u64, frames })
    }
    async fn stop_screencast(&self, id: &str, viewer: u64) {
        self.note(format!("stop {id} {viewer}"));
    }
    async fn navigate(&self, _: &str, url: &str) -> PaneResult<Option<String>> {
        self.note(format!("navigate {url}"));
        Ok(None)
    }
    async fn dispatch_input(&self, _: &str, action: &str, _: Value) -> PaneResult<()> {
        self.note(format!("input {action}"));
        Ok(())
    }
    async fn focused_field(&self, _: &str) -> Option<Value> {
        Some(json!({ "tag": "input" }))
    }
    async fn resize(&self, _: &str, width: u32, height: u32, _: Option<f64>) -> PaneResult<()> {
        self.note(format!("resize {width}x{height}"));
        Ok(())
    }
    async fn destroy_context(&self, id: &str) -> PaneResult<()> {
        self.note(format!("destroy {id}"));
        Ok(())
    }
    async fn flush_storage_state(&self, _: &str) {}
    async fn enable_dom_mode(&self, id: &str) -> PaneResult<Option<Vec<Value>>> {
        self.note(format!("dom {id}"));
        Ok(Some(vec![json!({ "type": 2 })]))
    }
    async fn set_dom_emit(&self, _: &str, on: bool) {
        self.note(format!("emit {on}"));
    }
    async fn target_id(&self, _: &str) -> Option<String> {
        None
    }
    async fn switch_engine(&self, _: &str, _: bool) -> PaneResult<()> {
        Err("no chromium".into())
    }
    fn extensions_count(&self) -> u64 {
        0
    }
}

pub(super) struct Peer {
    pub(super) socket: Arc<Socket>,
    out: UnboundedReceiver<Out>,
}

impl Peer {
    /// Everything queued since the last call.
    pub(super) fn take(&mut self) -> Vec<Value> {
        std::iter::from_fn(|| self.out.try_recv().ok())
            .filter_map(|m| match m {
                Out::Text(t) => serde_json::from_str(&t).ok(),
                Out::Close(code, _) => Some(json!({ "type": "closed", "code": code })),
                Out::Ping => None,
            })
            .collect()
    }
}

fn types(frames: &[Value]) -> Vec<&str> {
    frames.iter().filter_map(|f| f["type"].as_str()).collect()
}

pub(super) fn setup() -> (Arc<PaneHub>, Arc<Fake>) {
    let hub = PaneHub::new(StateStore::new(std::env::temp_dir().join(format!("topics-socket-{}", uuid()))), None);
    let fake = Arc::new(Fake::default());
    hub.attach(fake.clone());
    (hub, fake)
}

pub(super) fn open_with(hub: &PaneHub, info: Upgrade) -> Peer {
    let (tx, out) = mpsc::unbounded_channel();
    Peer { socket: hub.open(info, tx).expect("the hub is alive"), out }
}

fn viewer(hub: &PaneHub, device: &str) -> Peer {
    open_with(hub, Upgrade { context: "c".into(), device_id: Some(device.into()), remote: true, ..Default::default() })
}

pub(super) fn say(hub: &PaneHub, peer: &Peer, frame: Value) {
    hub.message(&peer.socket, frame.to_string().as_bytes());
}

fn executor(hub: &PaneHub) -> Peer {
    let pane = open_with(hub, Upgrade { context: "c".into(), expects_executor: true, ..Default::default() });
    say(hub, &pane, json!({ "type": "register_native_executor" }));
    pane
}

pub(super) async fn pass(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

#[tokio::test(start_paused = true)]
async fn the_count_is_of_the_others_and_is_sent_only_when_it_moves() {
    let (hub, _) = setup();
    let mut first = viewer(&hub, "a");
    assert_eq!(first.take(), [json!({ "type": "viewers", "count": 0 })]);
    let mut second = viewer(&hub, "b");
    assert_eq!(second.take(), [json!({ "type": "viewers", "count": 1 })]);
    assert_eq!(first.take(), [json!({ "type": "viewers", "count": 2 })]);
    say(&hub, &second, json!({ "type": "set_watching", "active": false }));
    say(&hub, &second, json!({ "type": "set_watching", "active": false }));
    assert_eq!(first.take(), [json!({ "type": "viewers", "count": 1 })]);
    assert_eq!(NativePanes::viewer_count(hub.as_ref(), "c"), 1);
    hub.close(&second.socket, 1000);
    assert_eq!(first.take(), Vec::<Value>::new());
}

/// @covers VIEWCNT-01
#[tokio::test(start_paused = true)]
async fn an_executor_is_no_viewer_and_no_screencast_starts_for_it() {
    let (hub, fake) = setup();
    let mut phone = viewer(&hub, "a");
    pass(400).await;
    let pane = executor(&hub);
    pass(400).await;
    assert_eq!(fake.count("start"), 1, "only the phone's: {:?}", fake.calls());
    assert_eq!(hub.viewer_count_except("c", None), 1);
    // The phone watches: its context stays.
    assert_eq!(fake.count("destroy"), 0);
    assert!(phone.take().iter().all(|f| f["count"] != 3));
    assert!(hub.pane_attached("c"));
    drop(pane);
}

#[tokio::test(start_paused = true)]
async fn a_pane_that_registers_after_the_screencast_started_takes_the_context_away() {
    let (hub, fake) = setup();
    let pane = open_with(&hub, Upgrade { context: "c".into(), ..Default::default() });
    assert!(hub.pane_attached("c"));
    pass(400).await;
    say(&hub, &pane, json!({ "type": "register_native_executor" }));
    pass(10).await;
    assert_eq!(fake.calls(), ["start c", "stop c 1", "destroy c"]);
}

/// @covers NATDEL-03
#[tokio::test(start_paused = true)]
async fn a_live_executor_is_not_replaced_and_answers_only_on_its_own_socket() {
    let (hub, _) = setup();
    let mut pane = executor(&hub);
    let mut thief = open_with(&hub, Upgrade { context: "c".into(), expects_executor: true, ..Default::default() });
    thief.take();
    say(&hub, &thief, json!({ "type": "register_native_executor" }));
    assert_eq!(types(&thief.take()), ["register_native_executor_rejected", "closed"]);
    hub.close(&thief.socket, 1008);
    pane.take();

    let delegates = hub.delegates().clone();
    let asked = tokio::spawn(async move { delegates.delegate_op("c", "browser_snapshot", json!({})).await });
    pass(1).await;
    let op = pane.take().into_iter().find(|f| f["type"] == "browser_op").expect("the op reaches the pane");
    let other = viewer(&hub, "a");
    say(&hub, &other, json!({ "type": "browser_op_result", "opId": op["opId"], "result": "forged" }));
    say(&hub, &pane, json!({ "type": "browser_op_result", "opId": op["opId"], "result": { "ok": 1 } }));
    assert_eq!(asked.await.expect("no panic"), json!({ "ok": 1 }));
}

/// @covers NATDEL-01
#[tokio::test(start_paused = true)]
async fn a_silent_op_times_out_and_a_broken_socket_is_waited_for_then_lost() {
    let (hub, _) = setup();
    let pane = executor(&hub);
    let delegates = hub.delegates().clone();
    assert_eq!(delegates.delegate_op("c", "browser_click", json!({})).await, json!({ "error": "native browser op 'browser_click' timed out" }));
    hub.close(&pane.socket, 1006);
    assert_eq!(delegates.pane_state("c"), Some(PaneState::Dropped));
    assert_eq!(delegates.await_return("c", None).await, PaneWait::Lost);
    assert_eq!(delegates.pane_state("c"), Some(PaneState::Lost));
    let _back = executor(&hub);
    assert!(delegates.take_return_notice("c"));
    assert_eq!(delegates.delegate_op("nobody", "x", json!({})).await, json!({ "error": "no native executor for context" }));
}

#[tokio::test(start_paused = true)]
async fn an_executor_that_answered_once_is_lost_after_fifteen_silent_seconds() {
    let (hub, _) = setup();
    let mut pane = executor(&hub);
    pass(5_100).await;
    assert!(pane.take().iter().any(|f| f["type"] == "host_ping"));
    say(&hub, &pane, json!({ "type": "host_pong" }));
    pass(15_100).await;
    assert!(pane.take().iter().any(|f| f["code"] == 1001));
    assert!(!hub.delegates().is_delegated("c"));
}

#[tokio::test(start_paused = true)]
async fn viewers_mirror_the_host_and_their_input_goes_to_it() {
    let (hub, fake) = setup();
    let mut pane = executor(&hub);
    say(&hub, &pane, json!({ "type": "native_dom_host" }));
    say(&hub, &pane, json!({ "type": "host_page", "url": "https://example.com/", "canGoBack": true }));
    pane.take();
    let mut phone = viewer(&hub, "phone");
    pass(400).await;
    assert_eq!(fake.count("start"), 0, "no screencast under a host");
    let seen = phone.take();
    assert_eq!(types(&seen), ["viewers", "render_mode", "nav"]);
    assert_eq!(seen[1], json!({ "type": "render_mode", "mode": "dom", "host": "native" }));
    assert_eq!(pane.take().into_iter().filter(|f| f["type"] == "host_dom_start").count(), 1);

    say(&hub, &pane, json!({ "type": "host_dom_events", "events": [{ "type": 4, "data": {} }, { "type": 2, "data": {} }] }));
    assert_eq!(types(&phone.take()), ["dom_event", "dom_event"]);
    say(&hub, &phone, json!({ "type": "resize", "width": 390, "height": 700 }));
    say(&hub, &phone, json!({ "type": "input", "action": "click", "payload": { "x": 1, "y": 2 } }));
    let got = pane.take();
    assert_eq!(types(&got), ["host_input", "host_viewport"]);
    assert_eq!(got[1], json!({ "type": "host_viewport", "width": 390, "height": 700 }));
    assert_eq!(fake.count("input") + fake.count("resize"), 0);
    pass(1_100).await;
    let status = pane.take().into_iter().find(|f| f["type"] == "native_host_status").expect("status to the host");
    assert_eq!((status["sharing"].clone(), status["devices"].clone()), (json!(true), json!(1)));

    // A late viewer rebuilds from the buffer.
    let mut late = viewer(&hub, "tablet");
    pass(400).await;
    assert_eq!(late.take().iter().filter(|f| f["type"] == "dom_event").count(), 2);
    assert_eq!(hub.hosted_page("c").and_then(|p| p["url"].as_str().map(str::to_owned)).as_deref(), Some("https://example.com/"));

    // The host leaves: the viewers hear it, and the server takes over after the grace.
    phone.take();
    hub.close(&pane.socket, 1006);
    assert_eq!(types(&phone.take()), ["host_away"]);
    pass(7_900).await;
    assert_eq!(fake.count("navigate"), 0);
    pass(200).await;
    assert_eq!(fake.count("navigate https://example.com/"), 1);
    assert_eq!(fake.count("dom c"), 2, "{:?}", fake.calls());
}

#[tokio::test(start_paused = true)]
async fn a_file_asked_for_by_a_phone_is_opened_by_the_host_on_its_own_origin() {
    let (hub, fake) = setup();
    let mut pane = executor(&hub);
    say(&hub, &pane, json!({ "type": "native_dom_host" }));
    say(&hub, &pane, json!({ "type": "host_page", "url": "http://127.0.0.1:13333/api/media?path=%2Fmedia%2Fa.html" }));
    let mut phone = viewer(&hub, "phone");
    pass(400).await;
    pane.take();
    phone.take();
    // The file the Mac already shows: told where it is, never reloaded.
    say(&hub, &phone, json!({ "type": "nav", "phase": "request", "url": "/api/media?path=%2Fmedia%2Fa.html" }));
    assert!(pane.take().iter().all(|f| f["type"] != "host_nav"));
    assert_eq!(types(&phone.take()), ["nav"]);
    // Another file: the reference reaches the Mac without an origin.
    say(&hub, &phone, json!({ "type": "nav", "phase": "request", "url": "/api/media?path=%2Fmedia%2Fb.html" }));
    let sent = pane.take().into_iter().find(|f| f["type"] == "host_nav").expect("the host navigates");
    assert_eq!(sent["url"], "/api/media?path=%2Fmedia%2Fb.html");
    assert_eq!(fake.count("navigate"), 0);
}

#[tokio::test(start_paused = true)]
async fn a_large_event_travels_in_pieces_and_sharing_can_be_stopped() {
    let (hub, _) = setup();
    let pane = executor(&hub);
    say(&hub, &pane, json!({ "type": "native_dom_host" }));
    let mut phone = viewer(&hub, "phone");
    pass(400).await;
    phone.take();
    say(&hub, &pane, json!({ "type": "host_dom_events", "events": [{ "type": 2, "data": { "x": "a".repeat(400 * 1024) } }] }));
    let pieces = phone.take();
    assert!(pieces.len() > 1 && pieces.iter().all(|f| f["type"] == "dom_event_chunk"), "{:?}", types(&pieces));
    say(&hub, &pane, json!({ "type": "set_native_host_sharing", "active": false }));
    assert_eq!(phone.take(), [json!({ "type": "host_share_state", "sharing": false })]);
    say(&hub, &phone, json!({ "type": "input", "action": "click", "payload": {} }));
}

/// @covers NATIVE-HOST-06
#[tokio::test(start_paused = true)]
async fn a_viewer_that_remembers_a_host_waits_for_it_instead_of_starting_chromium() {
    let (hub, fake) = setup();
    let mut phone = open_with(&hub, Upgrade { context: "c".into(), expects_native_host: true, ..Default::default() });
    say(&hub, &phone, json!({ "type": "set_render", "mode": "dom" }));
    say(&hub, &phone, json!({ "type": "resize", "width": 390, "height": 700 }));
    pass(9_900).await;
    assert!(fake.calls().is_empty(), "{:?}", fake.calls());
    pass(200).await;
    pass(10).await;
    assert_eq!(fake.calls(), ["dom c", "resize 390x700"]);
    assert!(phone.take().iter().any(|f| f["type"] == "dom_event"));
}

#[tokio::test(start_paused = true)]
async fn only_the_driver_resizes_and_a_click_names_the_focused_field() {
    let (hub, fake) = setup();
    let mac = viewer(&hub, "mac");
    let mut phone = viewer(&hub, "phone");
    say(&hub, &mac, json!({ "type": "resize", "width": 1000, "height": 700 }));
    say(&hub, &phone, json!({ "type": "resize", "width": 390, "height": 700 }));
    say(&hub, &phone, json!({ "type": "input", "action": "click", "payload": { "x": 1, "y": 1 } }));
    say(&hub, &phone, json!({ "type": "resize", "width": 391, "height": 700 }));
    pass(10).await;
    let done = fake.calls();
    assert!(done.contains(&"resize 1000x700".to_owned()) && done.contains(&"resize 391x700".to_owned()));
    assert!(!done.contains(&"resize 390x700".to_owned()));
    assert!(phone.take().contains(&json!({ "type": "focus_field", "field": { "tag": "input" } })));
    // The driver leaving hands the page back, and the heir is asked for its size.
    let mut mac = mac;
    mac.take();
    hub.close(&phone.socket, 1000);
    assert!(mac.take().contains(&json!({ "type": "viewport_request" })));
}

#[tokio::test(start_paused = true)]
async fn frames_reach_a_viewer_and_are_dropped_on_a_slow_link() {
    let (hub, fake) = setup();
    let mut phone = viewer(&hub, "a");
    pass(400).await;
    phone.take();
    let cast = lock(&fake.cast)[0].clone();
    let frame = || Frame { data: "abc".into(), metadata: FrameMetadata { timestamp: 1.5, page_scale_factor: None, device_width: Some(10.0), device_height: None } };
    cast.send(frame()).await.expect("forwarded");
    pass(10).await;
    assert_eq!(phone.take(), [json!({ "type": "frame", "data": "abc", "metadata": { "timestamp": 1.5, "deviceWidth": 10.0 } })]);
    phone.socket.buffered.store(FRAME_BACKLOG_BYTES + 1, Ordering::SeqCst);
    cast.send(frame()).await.expect("forwarded");
    pass(10).await;
    assert!(phone.take().is_empty());
    say(&hub, &phone, json!({ "type": "set_stream", "active": false }));
    pass(10).await;
    assert_eq!(fake.count("stop"), 1);
}

#[tokio::test(start_paused = true)]
async fn the_heartbeat_reaps_a_silent_socket_and_keeps_a_live_one() {
    let (hub, _) = setup();
    hub.start_heartbeat();
    let mut silent = viewer(&hub, "a");
    let live = viewer(&hub, "b");
    for _ in 0..5 {
        pass(29_000).await;
        live.socket.touch();
    }
    assert!(silent.take().iter().any(|f| f["code"] == 1001));
    assert_eq!(hub.counts(), (1, 1));
    assert!(live.socket.is_open());
}

#[tokio::test(start_paused = true)]
async fn bad_frames_are_ignored() {
    let (hub, fake) = setup();
    let mut phone = viewer(&hub, "a");
    phone.take();
    for bytes in [&b"not json"[..], b"null", b"[1]", b"{\"type\":\"input\"}", b"{\"type\":7}", &[0xff, 0xfe]] {
        hub.message(&phone.socket, bytes);
    }
    assert!(phone.take().is_empty() && fake.count("input") == 0);
    say(&hub, &phone, json!({ "type": "set_engine", "engine": "chromium" }));
    pass(10).await;
    assert_eq!(phone.take(), [json!({ "type": "engine", "engine": "native" })]);
}

#[test]
fn the_login_the_shared_session_has_wins_over_the_native_one() {
    let base = json!({ "cookies": [{ "name": "s", "domain": "d", "path": "/", "value": "new" }], "origins": [{ "origin": "o", "localStorage": [{ "name": "t", "value": "1" }] }] });
    let extra = json!({ "cookies": [{ "name": "s", "domain": "d", "path": "/", "value": "old" }, { "name": "u", "domain": "d", "path": "/", "value": "2" }, { "bad": 1 }],
        "origins": [{ "origin": "o", "indexedDB": [1], "localStorage": [{ "name": "t", "value": "0" }, { "name": "k", "value": "3" }] }] });
    let merged = merge_storage_state(&base, &extra);
    assert_eq!(merged["cookies"].as_array().map(Vec::len), Some(2));
    assert_eq!(merged["cookies"][0]["value"], "new");
    assert_eq!(merged["origins"][0]["localStorage"], json!([{ "name": "t", "value": "1" }, { "name": "k", "value": "3" }]));
    assert_eq!(merged["origins"][0]["indexedDB"], json!([1]));
}

/// @covers AUTH-03
#[tokio::test(start_paused = true)]
async fn a_revoked_device_loses_its_socket_and_the_others_keep_theirs() {
    use topics_server_core::rusqlite::Connection;
    let path = std::env::temp_dir().join(format!("topics-standing-{}.db", uuid()));
    let writer = Connection::open(&path).expect("a database");
    writer
        .execute_batch(
            "CREATE TABLE devices (id TEXT, person_id TEXT, revoked_at INTEGER);
             CREATE TABLE people (id TEXT, revoked_at INTEGER);
             CREATE TABLE installation_owners (person_id TEXT);
             INSERT INTO installation_owners VALUES ('me');
             INSERT INTO devices VALUES ('phone', 'me', NULL), ('tablet', 'me', NULL);
             ALTER TABLE devices ADD COLUMN access TEXT NOT NULL DEFAULT 'full';",
        )
        .expect("the schema");
    let (hub, _) = setup();
    hub.watch_devices(topics_server_core::Db::new(Some(path.clone()), []));
    let mut phone = viewer(&hub, "phone");
    let mut tablet = viewer(&hub, "tablet");
    pass(5_000).await;
    assert!(phone.socket.is_open() && tablet.socket.is_open());
    writer.execute("UPDATE devices SET revoked_at = 1 WHERE id = 'phone'", []).expect("revoked");
    pass(2_100).await;
    assert!(phone.take().iter().any(|f| f["code"] == 4003));
    assert!(tablet.take().iter().all(|f| f["type"] != "closed") && tablet.socket.is_open());
    // Revoked between the gate and the hub: the revocation found no socket, and
    // this one is closed as it opens, before anything of the page is said to it.
    hub.close_device("phone", 4003, "device revoked");
    let mut late = viewer(&hub, "phone");
    assert!(!late.socket.is_open());
    let heard = late.take();
    assert!(heard.iter().all(|f| f["code"] == 4003), "{heard:?}");
    let _ = std::fs::remove_file(path);
}

/// #5902: the address a pane says it shows decides the engine before its context
/// exists, and a page rebuilt on the other engine gets its viewers back.
#[tokio::test(start_paused = true)]
async fn viewers_of_a_rebuilt_page_get_their_stream_or_their_mirror_again() {
    let (hub, fake) = setup();
    let mut pixels = open_with(&hub, Upgrade { context: "c".into(), url_hint: Some("http://127.0.0.1:9/p".into()), ..Default::default() });
    let mut mirror = viewer(&hub, "b");
    assert_eq!(fake.calls().first().map(String::as_str), Some("expect c http://127.0.0.1:9/p"), "before anything creates the context");
    pass(400).await;
    say(&hub, &mirror, json!({ "type": "set_render", "mode": "dom" }));
    pass(10).await;
    let (starts, mirrored) = (fake.count("start"), fake.count("dom"));
    pixels.take();
    mirror.take();

    hub.reattach_viewers("c");
    pass(10).await;
    assert_eq!(fake.count("start"), starts + 1, "only the pixel viewer: {:?}", fake.calls());
    assert_eq!(fake.count("dom"), mirrored + 1, "the mirror asks for a fresh snapshot");
    assert!(pixels.take().contains(&json!({ "type": "render_mode", "mode": "video", "restart": true })));
    assert!(mirror.take().iter().any(|f| f["type"] == "render_mode" && f["mode"] == "dom"));
}
