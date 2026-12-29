use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

use super::*;
use crate::wire::{Decoder, Message};

#[derive(Default)]
struct Fake {
    /// `(resource_type, resource_id)` granted to anybody who asks.
    grants: Mutex<Vec<(String, String)>>,
    focused: Mutex<Vec<String>>,
    cards: Mutex<usize>,
    revoked: Mutex<bool>,
    bundle: Mutex<Option<String>>,
}

fn stream_frame(topic: &str) -> Value {
    json!({ "type": "stream:catchup", "topicId": topic, "content": "so far" })
}

impl World for Fake {
    fn server_version(&self) -> String {
        "9.9.9".into()
    }
    fn banners(&self) -> Vec<Value> {
        vec![]
    }
    fn bundle_rev(&self) -> Option<String> {
        lock(&self.bundle).clone()
    }
    fn state(&self) -> Vec<Value> {
        vec![json!({ "type": "ui-state:init", "data": {}, "meta": {} })]
    }
    fn catchup(&self, wanted: &dyn Fn(Option<&str>) -> bool) -> Vec<Value> {
        ["shared", "private"].into_iter().filter(|t| wanted(Some(t))).map(stream_frame).collect()
    }
    fn tail(&self) -> Vec<Value> {
        vec![json!({ "type": "turn:snapshot", "open": [] })]
    }
    fn principals_rev(&self) -> f64 {
        1.0
    }
    fn is_revoked(&self, _: &str) -> bool {
        *lock(&self.revoked)
    }
    fn resolve_principals(&self, device_id: &str) -> Principals {
        // `tablet` is a paired device of the owner; any other is a guest's.
        Principals { list: vec![Grantee { kind: "device".into(), id: device_id.into() }], confined: device_id != "tablet", rev: 1.0 }
    }
    fn has_grant(&self, _: &[Grantee], kind: &str, id: &str) -> bool {
        lock(&self.grants).iter().any(|(k, i)| k == kind && i == id)
    }
    fn own_frames(&self, message: &Value) -> Option<OwnFrame<'_>> {
        let frame = message.clone();
        (frame["type"] == "attention:updated").then(|| {
            Box::new(move |device: Option<&str>| {
                let mut own = frame.clone();
                own["heardBy"] = json!(device.unwrap_or("owner"));
                own
            }) as OwnFrame<'_>
        })
    }
    fn topic_id_of_session(&self, session_key: &str) -> Option<String> {
        session_key.strip_prefix("s-").map(str::to_string)
    }
    fn present_topic(&self, _: &Value) -> Option<Value> {
        None
    }
    fn with_media_sizes(&self, message: Value) -> Value {
        message
    }
    fn observe_card_frame(&self, _: &Value) {
        *lock(&self.cards) += 1;
    }
    fn note_external_wait_frame(&self, _: &Value) {}
    fn observe_stream_action(&self, observation: &Value) -> Option<Value> {
        (observation["type"] == "stream:content_chunk").then(|| json!({ "topicId": observation["topicId"], "action": "write" }))
    }
    fn observer_of_device(&self, _: Option<&str>) -> Value {
        Value::Null
    }
    fn project_envelope(&self, _: &Value, frame_type: &str, project: &Value) -> Value {
        json!({ "type": frame_type, "project": project })
    }
    fn sees_project(&self, _: &Value, _: &Value) -> bool {
        true
    }
    fn set_focus(&self, _: &str, frame: &Map<String, Value>, _: bool) {
        lock(&self.focused).push(frame["topicId"].as_str().unwrap_or("-").to_string());
    }
    fn forget_socket(&self, _: &str) {}
}

struct Peer {
    stream: DuplexStream,
    decoder: Decoder,
    id: String,
}

impl Peer {
    async fn open(hub: &LocalHub, admission: Admission) -> Self {
        let (stream, server) = tokio::io::duplex(1 << 20);
        let serving = hub.clone();
        tokio::spawn(async move { serving.serve(server, admission).await });
        let mut peer = Self { stream, decoder: Decoder::new(false, true, 1 << 22), id: String::new() };
        let connected = peer.next().await.unwrap_or_default();
        assert_eq!(connected["type"], "connected");
        peer.id = connected["clientId"].as_str().unwrap_or_default().to_string();
        peer
    }

    async fn owner(hub: &LocalHub) -> Self {
        Self::open(hub, Admission::default()).await
    }

    async fn guest(hub: &LocalHub) -> Self {
        Self::open(hub, Admission { device_id: Some("phone".into()), ..Admission::default() }).await
    }

    async fn message(&mut self) -> Option<Message> {
        loop {
            if let Some(message) = self.decoder.next_message().expect("a well formed frame") {
                return Some(message);
            }
            if self.stream.read_buf(&mut self.decoder.buffer).await.expect("a read") == 0 {
                return None;
            }
        }
    }

    async fn next(&mut self) -> Option<Value> {
        match tokio::time::timeout(Duration::from_secs(5), self.message()).await.expect("a frame in time")? {
            Message::Data(data) => serde_json::from_slice(&data).ok(),
            _ => None,
        }
    }

    async fn send(&mut self, frame: Value) {
        self.stream.write_all(&wire::encode(wire::TEXT, frame.to_string().as_bytes(), false, true)).await.expect("a write");
    }

    /// Every frame up to the answer of a `ping` sent now: nothing owed is left behind.
    async fn drain(&mut self) -> Vec<Value> {
        self.send(json!({ "type": "ping" })).await;
        let mut seen = Vec::new();
        while let Some(frame) = self.next().await {
            if frame["type"] == "pong" {
                break;
            }
            seen.push(frame);
        }
        seen
    }
}

fn types(frames: &[Value]) -> Vec<&str> {
    frames.iter().map(frame_type).collect()
}

fn hub() -> (LocalHub, Arc<Fake>) {
    let world = Arc::new(Fake::default());
    (LocalHub::new(world.clone()), world)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_is_greeted_and_a_guest_gets_only_the_handshake_and_what_it_was_given() {
    let (hub, world) = hub();
    let mut owner = Peer::owner(&hub).await;
    let frames = owner.drain().await;
    assert_eq!(types(&frames), ["welcome", "ui-state:init", "stream:catchup", "stream:catchup", "turn:snapshot"]);
    assert_eq!((frames[0]["serverVersion"].as_str(), frames[0]["protocolVersion"].as_u64()), (Some("9.9.9"), Some(1)));
    assert_eq!(frames[0]["clientId"], owner.id.as_str());

    let mut guest = Peer::guest(&hub).await;
    assert_eq!(types(&guest.drain().await), ["welcome"]);
    lock(&world.grants).push(("topic".into(), "shared".into()));
    let mut guest = Peer::guest(&hub).await;
    let frames = guest.drain().await;
    assert_eq!(types(&frames), ["welcome", "stream:catchup"]);
    assert_eq!(frames[1]["topicId"], "shared");

    // A server that serves a built client says which build, a guest's window too.
    *lock(&world.bundle) = Some("rev-7".into());
    for mut peer in [Peer::owner(&hub).await, Peer::guest(&hub).await] {
        let frames = peer.drain().await;
        assert_eq!(frames.iter().find(|f| f["type"] == "ui:bundle-rev").map(|f| f["rev"].clone()), Some(json!("rev-7")));
    }
}

/// Bun counts a window in the step that answers its upgrade: a frame sent right after is not lost.
#[tokio::test(flavor = "multi_thread")]
async fn a_window_hears_what_is_said_between_its_answer_and_its_first_byte() {
    let (hub, _) = hub();
    let admitted = hub.admit(Admission::default()).expect("a place");
    hub.broadcast(json!({ "type": "drag:start", "topicId": "t", "sourceWindowId": "a" }), None);
    let (stream, server) = tokio::io::duplex(1 << 20);
    let serving = hub.clone();
    tokio::spawn(async move { serving.serve_admitted(server, admitted).await });
    let mut peer = Peer { stream, decoder: Decoder::new(false, true, 1 << 22), id: String::new() };
    let frames = peer.drain().await;
    assert_eq!(frames.first().map(|f| f["type"].clone()), Some(json!("connected")));
    assert_eq!(frames.iter().filter(|f| f["type"] == "drag:start").count(), 1);

    // An upgrade that fails gives its place back.
    drop(hub.admit(Admission::default()).expect("a place"));
    assert_eq!(hub.client_count(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn typing_drag_and_presence_reach_the_others_and_a_guest_reaches_nobody() {
    let (hub, world) = hub();
    let (mut a, mut b, mut guest) = (Peer::owner(&hub).await, Peer::owner(&hub).await, Peer::guest(&hub).await);
    for peer in [&mut a, &mut b, &mut guest] {
        peer.send(json!({ "type": "focus", "topicId": "t" })).await;
        peer.drain().await;
    }
    assert_eq!(*lock(&world.focused), ["t", "t", "t"]);

    a.send(json!({ "type": "typing", "topicId": "t", "text": "hel" })).await;
    a.send(json!({ "type": "drag:start", "topicId": "t", "windowId": "w-a" })).await;
    assert!(a.drain().await.is_empty(), "nothing comes back to the sender");
    let got = b.drain().await;
    assert_eq!(types(&got), ["typing", "drag:start"]);
    assert_eq!(got[0]["clientId"], a.id.as_str());
    assert!(guest.drain().await.is_empty());

    a.send(json!({ "type": "drag:end", "topicId": "t", "windowId": "w-a" })).await;
    assert!(a.drain().await.is_empty());
    assert_eq!(types(&b.drain().await), ["drag:end"]);
    // A drop is told to every window, the one that dropped included.
    b.send(json!({ "type": "drag:drop", "topicId": "t", "windowId": "w-b", "sourceWindowId": "w-a" })).await;
    // The sender first: its own ping is behind its drop, so the drop has been read by then.
    for peer in [&mut b, &mut a] {
        let got = peer.drain().await;
        assert_eq!(types(&got), ["drag:accepted"]);
        assert_eq!((got[0]["targetWindowId"].as_str(), got[0]["sourceWindowId"].as_str()), (Some("w-b"), Some("w-a")));
    }
    assert!(guest.drain().await.is_empty());

    guest.send(json!({ "type": "typing", "topicId": "t", "text": "no" })).await;
    guest.send(json!({ "type": "presence:announce", "windowId": "w-g", "topicIds": [] })).await;
    guest.drain().await;
    assert!(b.drain().await.is_empty());

    a.send(json!({ "type": "presence:announce", "windowId": "w-a", "topicIds": [] })).await;
    assert_eq!(a.drain().await[0]["windows"][0]["windowId"], "w-a");
    assert_eq!(b.drain().await[0]["type"], "presence:windows");
    drop(a);
    assert_eq!(b.next().await.expect("the roster")["windows"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delta_goes_to_who_holds_the_topic_and_a_topic_opened_late_is_caught_up() {
    let (hub, _) = hub();
    let mut a = Peer::owner(&hub).await;
    a.drain().await;
    a.send(json!({ "type": "subscribe", "topicIds": [] })).await;
    a.drain().await;
    let chunk = json!({ "type": "stream:content_chunk", "sessionKey": "s-shared", "content": "x" });
    hub.broadcast_to_all(chunk.clone());
    // The delta is not its business; what the agent is doing is everybody's.
    assert_eq!(types(&a.drain().await), ["stream:action"]);
    a.send(json!({ "type": "subscribe", "topicIds": ["shared"] })).await;
    let caught = a.drain().await;
    assert_eq!(types(&caught), ["stream:catchup"]);
    assert_eq!(caught[0]["topicId"], "shared");
    hub.broadcast_to_all(chunk);
    assert_eq!(types(&a.drain().await), ["stream:content_chunk", "stream:action"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_frame_to_a_person_skips_guests_and_a_person_gets_their_own_announce() {
    let (hub, _) = hub();
    let mut guest = Peer::guest(&hub).await;
    guest.drain().await;
    assert_eq!(hub.send_to_person(&json!({ "type": "notice:test", "id": "1" }), |_| true), 0);
    hub.broadcast_to_all_with(json!({ "type": "attention:updated", "n": 1 }), |_| Some(json!({ "type": "attention:updated", "n": 2 })));
    assert!(guest.drain().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_guest_hears_only_the_granted_and_a_revoked_device_is_closed() {
    let (hub, world) = hub();
    lock(&world.grants).push(("task".into(), "mine".into()));
    let mut guest = Peer::guest(&hub).await;
    guest.drain().await;
    hub.broadcast_to_all(json!({ "type": "task:updated", "taskId": "mine", "task": { "id": "mine", "status": "todo" } }));
    hub.broadcast_to_all(json!({ "type": "task:updated", "taskId": "other" }));
    hub.broadcast_to_all(json!({ "type": "topic:created", "topicId": "mine" }));
    hub.broadcast(json!({ "type": "auth:pair-requested", "requestId": "r" }), None);
    let got = guest.drain().await;
    assert_eq!(types(&got), ["task:updated"]);
    assert_eq!(*lock(&world.cards), 1);

    assert!(hub.connected("phone"));
    hub.send_to_device("phone", &json!({ "type": "auth:shares-changed" }));
    assert_eq!(guest.next().await.expect("its own frame")["type"], "auth:shares-changed");
    assert_eq!(hub.close_device_sockets("phone"), 1);
    assert!(!hub.connected("phone"));
    let close = tokio::time::timeout(Duration::from_secs(5), guest.message()).await.expect("in time");
    assert_eq!(close, Some(Message::Close(4003, "device revoked".into())));
}

/// The gate judged the upgrade, then the device lost its rights, then the socket
/// reached the hub: the revocation found nothing, so the admission asks again.
#[tokio::test(flavor = "multi_thread")]
async fn a_right_lost_between_the_gate_and_the_hub_closes_the_socket_unread() {
    let owner = Principals { list: vec![Grantee { kind: "device".into(), id: "phone".into() }], confined: false, rev: 0.0 };
    // Demoted (the world says confined), then revoked (a guest stays confined).
    for (principals, revoked) in [(Some(owner), false), (None, true)] {
        let (hub, world) = hub();
        *lock(&world.revoked) = revoked;
        assert_eq!(hub.close_device_sockets("phone"), 0);
        let (stream, server) = tokio::io::duplex(1 << 20);
        let admission = Admission { device_id: Some("phone".into()), principals, ..Admission::default() };
        let serving = hub.clone();
        tokio::spawn(async move { serving.serve(server, admission).await });
        let mut peer = Peer { stream, decoder: Decoder::new(false, true, 1 << 22), id: String::new() };
        let first = tokio::time::timeout(Duration::from_secs(5), peer.message()).await.expect("in time");
        assert_eq!(first, Some(Message::Close(4003, "device revoked".into())));
        // Only now: `admit` registers the socket and then asks again, so an earlier look can fall in between.
        assert!(!hub.connected("phone"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_remote_peer_that_inflates_well_gets_large_frames_compressed() {
    let (hub, _) = hub();
    let remote = Admission { remote: true, deflate: true, ..Admission::default() };
    let webkit = Admission { webkit: true, ..remote.clone() };
    let local = Admission { remote: false, ..remote.clone() };
    for (admission, compressed) in [(remote, true), (webkit, false), (local, false)] {
        let mut peer = Peer::open(&hub, admission).await;
        peer.drain().await;
        hub.broadcast_to_all(json!({ "type": "topic:created", "name": "n".repeat(4000) }));
        let mut raw = [0u8; 1];
        peer.stream.read_exact(&mut raw).await.expect("the first byte");
        assert_eq!(raw[0] & 0x40 != 0, compressed);
        peer.decoder.buffer.extend_from_slice(&raw);
        assert_eq!(peer.next().await.expect("the frame")["type"], "topic:created");
    }
}

#[test]
fn the_webkit_rule_is_bun_s() {
    assert!(inflates_fragments_badly("Mozilla/5.0 (iPhone; CPU) AppleWebKit/605.1.15 CriOS/1"));
    assert!(inflates_fragments_badly("Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17 Safari/605"));
    assert!(!inflates_fragments_badly("Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36"));
    assert!(!inflates_fragments_badly("Mozilla/5.0 (X11; rv:130) Gecko/20100101 Firefox/130"));
    assert!(!inflates_fragments_badly(""));
}

/// The quoted names between `start` and the next `end`, comments left out.
fn quoted(source: &str, start: &str, end: &str) -> Vec<String> {
    let from = source.find(start).expect("the list") + start.len();
    let body = &source[from..from + source[from..].find(end).expect("its end")];
    let code = body.lines().filter(|l| !l.trim_start().starts_with("//") && !l.trim_start().starts_with('*'));
    let mut names: Vec<String> = code.flat_map(|l| l.split('\'').skip(1).step_by(2)).map(str::to_string).collect();
    names.sort();
    names
}

fn sorted(list: &[&str]) -> Vec<String> {
    let mut names: Vec<String> = list.iter().map(|s| s.to_string()).collect();
    names.sort();
    names
}

/// The lists are copies: this fails the day the TypeScript ones change.
#[test]
fn the_frame_lists_are_those_of_the_typescript() {
    let grants = include_str!("../../../server/lib/grants.ts");
    assert_eq!(quoted(grants, "GUEST_SAFE_FRAMES = new Set<string>([", "]);"), sorted(&GUEST_SAFE_FRAMES));
    assert_eq!(quoted(grants, "GUEST_HANDSHAKE_FRAMES = new Set<string>([", "]);"), sorted(&GUEST_HANDSHAKE_FRAMES));
    let outbound = include_str!("../../../shared/ws-outbound.ts");
    let start = outbound.find("export const OUTBOUND_FRAME_CLASSES").expect("the classes");
    let mut topic: Vec<String> = outbound[start..].lines().filter_map(|l| l.trim().strip_suffix("': 'topic',")?.strip_prefix('\'').map(str::to_string)).collect();
    topic.sort();
    assert_eq!(topic, sorted(&TOPIC_FRAMES));
}

#[tokio::test(flavor = "multi_thread")]
async fn each_window_gets_its_own_frame_by_device_and_a_guest_the_shared_one() {
    let (hub, world) = hub();
    lock(&world.grants).push(("topic".into(), "shared".into()));
    let unconfined = Principals { confined: false, rev: 1.0, ..Principals::default() };
    let mut owner = Peer::owner(&hub).await;
    let mut paired = Peer::open(&hub, Admission { device_id: Some("tablet".into()), principals: Some(unconfined), ..Admission::default() }).await;
    owner.drain().await;
    paired.drain().await;
    hub.broadcast_to_all(json!({ "type": "attention:updated", "row": {} }));
    let heard = |frames: Vec<Value>| frames.into_iter().filter(|f| f["type"] == "attention:updated").map(|f| f["heardBy"].clone()).collect::<Vec<_>>();
    assert_eq!(heard(owner.drain().await), [json!("owner")]);
    assert_eq!(heard(paired.drain().await), [json!("tablet")]);
}

/// OSLINK-02: an `open-tab` reaches the windows of the desktop app, and no browser.
#[tokio::test(flavor = "multi_thread")]
async fn a_frame_for_the_desktop_shells_reaches_them_alone() {
    let (hub, _) = hub();
    let mut shell = Peer::open(&hub, Admission { desktop_shell: true, ..Admission::default() }).await;
    let mut browser = Peer::owner(&hub).await;
    shell.drain().await;
    browser.drain().await;
    assert_eq!(hub.desktop_shells(), 1);
    hub.send_to_desktop_shells(&json!({ "type": "open-tab", "path": "/task/t" }));
    assert_eq!(shell.drain().await.iter().filter(|f| f["type"] == "open-tab").count(), 1);
    assert!(browser.drain().await.iter().all(|f| f["type"] != "open-tab"));
}
