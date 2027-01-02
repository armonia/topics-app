//! The waits of the relay client, on a fake transport and a paused clock: the
//! cases of `server/services/relay-client.test.ts`.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{sleep, Instant};
use topics_server_relay::client::*;
use topics_server_relay::identity::create_identity;
use topics_server_relay::proxy::{Local, LocalRequest, LocalSocket, LocalSocketRequest, LocalTask, TaskId};

struct NoStore(Arc<Mutex<Vec<String>>>);

impl ShareStore for NoStore {
    fn find_link(&self, _: &str) -> Option<ShareLink> {
        None
    }
    fn serve<'a>(&'a self, _: &'a ShareLink) -> ServeFuture<'a> {
        Box::pin(async { None })
    }
    fn mark_opened(&self, _: &str) {}
    fn active_share_refs(&self) -> Vec<String> {
        self.0.lock().map(|r| r.clone()).unwrap_or_default()
    }
}

struct NoLocal;
struct Nothing;

impl LocalTask for Nothing {
    fn cancel(&mut self) {}
}

impl Local for NoLocal {
    fn request(&mut self, _: TaskId, _: LocalRequest) -> Box<dyn LocalTask> {
        Box::new(Nothing)
    }
    fn socket(&mut self, _: TaskId, _: LocalSocketRequest) -> Option<Box<dyn LocalSocket>> {
        None
    }
}

/// How the far side answers the beat.
#[derive(Clone, Copy, PartialEq)]
enum Beat {
    Pong,
    /// Every relay deployed before the heartbeat.
    Denied,
    /// A thread left open towards nobody.
    Mute,
}

struct Far {
    incoming: mpsc::UnboundedSender<Incoming>,
    opened: Instant,
    state: Arc<Mutex<FarState>>,
}

struct FarState {
    beat: Beat,
    sent: Vec<String>,
    closed: Option<(Instant, Option<(u16, String)>)>,
}

impl Far {
    fn say(&self, text: &str) {
        let _ = self.incoming.send(Incoming::Text(text.into()));
    }
    fn ready(&self) {
        self.say(r#"{"t":"ready","v":1}"#);
    }
    fn sent(&self, t: &str) -> usize {
        let needle = format!(r#""t":"{t}""#);
        self.state.lock().map_or(0, |s| s.sent.iter().filter(|m| m.contains(&needle)).count())
    }
    fn closed(&self) -> Option<(Instant, Option<(u16, String)>)> {
        self.state.lock().ok().and_then(|s| s.closed.clone())
    }
    fn answer(&self, beat: Beat) {
        if let Ok(mut s) = self.state.lock() {
            s.beat = beat;
        }
    }
}

struct FakeDialer {
    threads: mpsc::UnboundedSender<Far>,
    beat: Box<dyn FnMut() -> Beat + Send>,
}

impl Dialer for FakeDialer {
    fn dial(&mut self, url: String, proof: String) -> Thread {
        assert!(url.starts_with("wss://relay.test/agent/"), "{url}");
        assert_eq!(proof.split('.').count(), 3);
        let (outgoing, mut commands) = mpsc::unbounded_channel();
        let (incoming_tx, incoming) = mpsc::unbounded_channel();
        let state = Arc::new(Mutex::new(FarState { beat: (self.beat)(), sent: Vec::new(), closed: None }));
        let (shared, reply) = (state.clone(), incoming_tx.clone());
        tokio::spawn(async move {
            while let Some(command) = commands.recv().await {
                let Ok(mut s) = shared.lock() else { return };
                match command {
                    Outgoing::Text(t) => {
                        if t == r#"{"t":"ping"}"# {
                            let answer = match s.beat {
                                Beat::Pong => Some(r#"{"t":"pong"}"#),
                                Beat::Denied => Some(r#"{"t":"denied","motivo":"bad-version"}"#),
                                Beat::Mute => None,
                            };
                            if let Some(a) = answer {
                                let _ = reply.send(Incoming::Text(a.into()));
                            }
                        }
                        s.sent.push(t);
                    }
                    Outgoing::Close(how) => {
                        s.closed.get_or_insert((Instant::now(), how));
                        let _ = reply.send(Incoming::Closed);
                    }
                }
            }
        });
        let _ = self.threads.send(Far { incoming: incoming_tx, opened: Instant::now(), state });
        Thread { outgoing, incoming }
    }
}

struct Rig {
    client: RelayClient,
    threads: mpsc::UnboundedReceiver<Far>,
    refs: Arc<Mutex<Vec<String>>>,
    lines: Arc<Mutex<Vec<String>>>,
}

fn rig(mut beat: impl FnMut(usize) -> Beat + Send + 'static) -> Rig {
    let identity = create_identity().expect("a fresh identity");
    let mut options = ClientOptions::new(Some("https://relay.test".into()), identity.relay_id, identity.secret);
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = lines.clone();
    options.log = Arc::new(move |m| {
        if let Ok(mut l) = sink.lock() {
            l.push(m.to_owned());
        }
    });
    let (dialled, threads) = mpsc::unbounded_channel();
    let mut n = 0;
    let dialer = FakeDialer {
        threads: dialled,
        beat: Box::new(move || {
            n += 1;
            beat(n - 1)
        }),
    };
    let refs = Arc::new(Mutex::new(vec!["a".to_owned()]));
    let (_events, local_events) = mpsc::unbounded_channel();
    let client = RelayClient::with_transport(options, Arc::new(NoStore(refs.clone())), dialer, NoLocal, local_events)
        .expect("a client");
    client.start().expect("running");
    Rig { client, threads, refs, lines }
}

async fn settle() {
    sleep(Duration::from_millis(1)).await;
}

async fn thread(rig: &mut Rig) -> Far {
    rig.threads.recv().await.expect("a thread")
}

/// Opens the thread and lets the meeting point take us in.
async fn attach(rig: &mut Rig) -> Far {
    let far = thread(rig).await;
    let _ = far.incoming.send(Incoming::Open);
    far.ready();
    settle().await;
    far
}

fn secs(s: u64) -> Duration {
    Duration::from_secs(s)
}

#[tokio::test(start_paused = true)]
async fn an_open_thread_is_not_connected_until_the_relay_says_so() {
    let mut r = rig(|_| Beat::Pong);
    let far = thread(&mut r).await;
    let _ = far.incoming.send(Incoming::Open);
    settle().await;
    assert!(!r.client.connected());
    assert_eq!(far.sent("hello"), 1);
    far.ready();
    settle().await;
    assert!(r.client.connected());
    assert_eq!(far.sent("share-refs"), 1);
    sleep(secs(15)).await;
    assert!(far.closed().is_none(), "a confirmed thread survives the confirmation wait");
}

#[tokio::test(start_paused = true)]
async fn without_confirmation_the_thread_is_closed_and_redone() {
    let mut r = rig(|_| Beat::Pong);
    let far = thread(&mut r).await;
    let _ = far.incoming.send(Incoming::Open);
    sleep(secs(9)).await;
    assert!(far.closed().is_none());
    sleep(secs(2)).await;
    assert!(far.closed().is_some());
    let next = thread(&mut r).await;
    assert_eq!(next.opened - far.closed().expect("closed").0, secs(1));
}

#[tokio::test(start_paused = true)]
async fn an_unknown_envelope_closes_with_4002() {
    let mut r = rig(|_| Beat::Pong);
    let far = attach(&mut r).await;
    far.say(r#"{"t":"future-message","v":99}"#);
    settle().await;
    assert_eq!(far.closed().and_then(|c| c.1), Some((4002, "invalid relay message".into())));
}

#[tokio::test(start_paused = true)]
async fn a_relay_that_answers_denied_to_the_beat_is_kept() {
    let mut r = rig(|_| Beat::Denied);
    let far = attach(&mut r).await;
    sleep(secs(300)).await;
    assert!(far.closed().is_none());
    assert!(r.client.connected());
    assert!((14..=15).contains(&far.sent("ping")), "{}", far.sent("ping"));
}

#[tokio::test(start_paused = true)]
async fn a_thread_that_goes_quiet_is_closed_within_the_deadline() {
    let mut r = rig(|_| Beat::Pong);
    let far = attach(&mut r).await;
    sleep(secs(60)).await;
    far.answer(Beat::Mute);
    let muted = Instant::now();
    sleep(secs(31)).await;
    let closed = far.closed().expect("closed").0;
    assert!(closed - muted <= secs(31));
    assert!(r.lines.lock().expect("lines").iter().any(|l| l.contains("heartbeat unanswered")));
    let next = thread(&mut r).await;
    assert_eq!(next.opened - closed, secs(1));
    assert!(!r.client.connected());
}

#[tokio::test(start_paused = true)]
async fn the_backoff_grows_and_only_an_answered_beat_resets_it() {
    let mut r = rig(|n| if n < 5 { Beat::Mute } else { Beat::Pong });
    let mut waits = Vec::new();
    let mut last_closed = None;
    for _ in 0..5 {
        let far = attach(&mut r).await;
        if let Some(at) = last_closed {
            waits.push(far.opened - at);
        }
        sleep(secs(31)).await;
        last_closed = far.closed().map(|c| c.0);
    }
    let healthy = attach(&mut r).await;
    waits.push(healthy.opened - last_closed.expect("closed"));
    assert_eq!(waits, [1, 2, 5, 15, 60].map(secs));
    sleep(secs(45)).await;
    assert_eq!(healthy.sent("ping"), 2);
    let dropped = Instant::now();
    let _ = healthy.incoming.send(Incoming::Closed);
    let next = thread(&mut r).await;
    assert_eq!(next.opened - dropped, secs(1), "the shortest wait again");
}

/// @covers RELAY-E2E-16
#[tokio::test(start_paused = true)]
async fn a_thread_that_worked_for_a_while_is_redialled_at_once() {
    let mut r = rig(|_| Beat::Pong);
    // Dropped by the far side before the first question, over and over.
    let mut waits = Vec::new();
    let mut dropped: Option<Instant> = None;
    for life in [8, 15, 9, 12, 8, 1, 1] {
        let far = attach(&mut r).await;
        if let Some(at) = dropped {
            waits.push(far.opened - at);
        }
        sleep(secs(life)).await;
        dropped = Some(Instant::now());
        let _ = far.incoming.send(Incoming::Closed);
    }
    let last = attach(&mut r).await;
    waits.push(last.opened - dropped.expect("dropped"));
    // Five useful threads, then two that died at once: only those back off.
    assert_eq!(waits, [1, 1, 1, 1, 1, 2, 5].map(secs));
}

#[tokio::test(start_paused = true)]
async fn the_late_close_of_a_replaced_thread_changes_nothing() {
    let mut r = rig(|_| Beat::Pong);
    let old = attach(&mut r).await;
    r.client.start().expect("running");
    let current = attach(&mut r).await;
    let _ = old.incoming.send(Incoming::Closed);
    settle().await;
    assert!(r.client.connected());
    assert!(current.closed().is_none());
}

#[tokio::test(start_paused = true)]
async fn stop_closes_the_thread_and_nothing_dials_again() {
    let mut r = rig(|_| Beat::Pong);
    let far = attach(&mut r).await;
    r.client.stop().await;
    settle().await;
    assert!(far.closed().is_some());
    assert!(!r.client.connected());
    sleep(secs(300)).await;
    assert!(r.threads.try_recv().is_err());
}

#[tokio::test(start_paused = true)]
async fn share_refs_travel_on_attach_and_then_only_when_they_change() {
    let mut r = rig(|_| Beat::Pong);
    let far = attach(&mut r).await;
    sleep(secs(45)).await;
    assert_eq!(far.sent("share-refs"), 1);
    r.refs.lock().expect("refs").push("b".to_owned());
    sleep(secs(20)).await;
    assert_eq!(far.sent("share-refs"), 2);
}

#[tokio::test(start_paused = true)]
async fn sessions_live_and_die_with_the_thread() {
    let mut r = rig(|_| Beat::Pong);
    let far = attach(&mut r).await;
    far.say(r#"{"t":"guest-joined","sessionId":"s1","ruolo":"device"}"#);
    settle().await;
    assert_eq!(r.client.snapshot(&["s1"]).await.sessions, 1);
    let _ = far.incoming.send(Incoming::Closed);
    settle().await;
    assert_eq!(r.client.snapshot(&["s1"]).await.sessions, 0);
}

#[tokio::test]
async fn a_key_that_cannot_sign_is_an_error() {
    let options = ClientOptions::new(Some("http://127.0.0.1:9".into()), "x".into(), "bm90IGEga2V5".into());
    let store = Arc::new(NoStore(Arc::default()));
    assert!(matches!(RelayClient::new(options, store), Err(ClientError::Key(_))));
}
