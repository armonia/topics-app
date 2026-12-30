//! Failures at the doors that have no Bun counterpart, and the behaviour of the
//! library on its own: the parity test compares, this one only needs cargo.

use serde_json::Value;
use std::io::{Seek, SeekFrom, Write};
use topics_server_voice_call as vc;
use vc::gemini::{Cmd, GeminiEvent};
use vc::record::Recorder;
use vc::session::{Connector, LiveSession, LiveSocket, SessionOptions};
use vc::whisper::WhisperResult;

#[derive(Default)]
struct Port {
    now: f64,
    log: Vec<String>,
    sent: Vec<Cmd>,
    frames: usize,
}

impl vc::CallPort for Port {
    fn now(&self) -> f64 {
        self.now
    }
    fn open(&mut self, _: vc::Line, _: SessionOptions) {}
    fn send(&mut self, _: vc::Line, cmd: Cmd) {
        self.sent.push(cmd);
    }
    fn close(&mut self, _: vc::Line) {}
    fn whisper(&mut self, _: u64, _: Vec<i16>) {}
    fn quick(&mut self, _: u64, _: String, _: String) {}
    fn think(&mut self, _: u64, _: String, _: String) {}
    fn handoff(&mut self, _: u64, _: String) {}
    fn to_peer(&mut self, chunk: &[i16]) -> bool {
        assert_eq!(chunk.len(), vc::pcm::FRAME);
        self.frames += 1;
        true
    }
    fn log(&mut self, event: &str, _: Value) {
        self.log.push(event.into());
    }
}

fn call() -> vc::Call<Port> {
    let spec = vc::CallSpec {
        id: "t".into(),
        persona: vc::prompts::VoicePersona { name: "Ada".into(), assistant: "Jarvis".into(), ..Default::default() },
        direction: vc::prompts::Direction::Incoming,
        record: None,
        group: false,
        speed: f64::NAN,
        fillers: Vec::new(),
        previous: None,
    };
    let cfg = vc::CallConfig { whisper: true, quick: true, think: true, ..Default::default() };
    vc::Call::new(spec, cfg, Port::default())
}

#[test]
fn results_nobody_asked_for_are_ignored() {
    let mut c = call();
    let before = c.port().log.len();
    c.whisper_done(99, WhisperResult::Failed);
    c.quick_done(99, Some("Mh.".into()));
    c.think_done(u64::MAX, Err("x".into()));
    c.handoff_done(0, Ok(()));
    c.epilogue_timeout();
    assert!(!c.run_reinjected());
    assert_eq!(c.port().log.len(), before);
    assert!(c.outcome().is_none() && !c.is_ended());
}

#[test]
fn a_call_ends_once_and_stays_ended() {
    let mut c = call();
    c.shutdown();
    c.port_mut().now = 1e9;
    c.ended_by_peer("again");
    c.tick();
    c.on_gemini(GeminiEvent::Audio(vec![1; 10_000]));
    assert!(c.is_ended());
    assert_eq!(c.outcome().map(|o| o.reason.as_str()), Some("servizio fermo"));
    assert_eq!(c.port().frames, 0);
}

#[test]
fn a_speed_that_is_not_a_number_neither_hangs_nor_panics() {
    let mut c = call();
    c.on_gemini(GeminiEvent::Ready { resumed: false });
    c.on_gemini(GeminiEvent::Audio(vec![1000; 48_000]));
    c.on_gemini(GeminiEvent::GenerationDone);
    for _ in 0..50 {
        c.port_mut().now += vc::rules::CLOCK_MS;
        c.tick();
    }
    assert_eq!(c.port().frames, 50);
    for rate in [0.0, -1.0, f64::INFINITY] {
        let mut stretch = vc::natural::Stretch::new(rate);
        stretch.push(&[1000; 4000]);
        stretch.flush();
    }
}

struct FullDisk(u32);
impl Write for FullDisk {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0 += 1;
        if self.0 > 1 { Err(std::io::ErrorKind::StorageFull.into()) } else { Ok(b.len()) }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
impl Seek for FullDisk {
    fn seek(&mut self, _: SeekFrom) -> std::io::Result<u64> {
        Ok(0)
    }
}

#[test]
fn a_write_that_fails_stops_the_recording_not_the_call() {
    let mut r = Recorder::with_file("x.wav", Box::new(FullDisk(0))).expect("the header goes in");
    r.said(&[500; 960]);
    assert!(r.failed.is_some());
    r.heard(&[500; 100_000]);
    r.said(&[500; 960]);
    assert!(r.finish().is_err());
    assert!(Recorder::with_file("x.wav", Box::new(FullDisk(1))).is_err());
}

struct Dead;
impl LiveSocket for Dead {
    fn send(&mut self, _: &str) -> Result<(), ()> {
        Err(())
    }
    fn close(&mut self) {}
    fn is_open(&self) -> bool {
        false
    }
}
struct Refuses;
impl Connector for Refuses {
    type Socket = Dead;
    fn connect(&mut self, _: &str, _: u64) -> Result<Dead, ()> {
        Err(())
    }
}

#[test]
fn a_new_session_that_never_connects_gives_up_without_telling_the_key() {
    let (mut s, mut effects) = LiveSession::new(SessionOptions { key: "SECRET".into(), ..Default::default() }, Refuses);
    for _ in 0..3 {
        assert!(!format!("{effects:?}").contains("SECRET"));
        effects = s.reconnect();
    }
    assert!(format!("{effects:?}").contains("Gone"));
    assert!(s.reconnect().is_empty());
}

#[test]
fn one_filler_maker_at_a_time() {
    let guard = vc::fillers::FillerGuard::default();
    assert!(guard.begin());
    assert!(!guard.begin());
    guard.done();
    assert!(guard.begin());
}

struct Host(Vec<String>);
impl vc::bridge::BridgeHost for Host {
    fn now(&self) -> f64 {
        0.0
    }
    fn wall_ms(&self) -> f64 {
        0.0
    }
    fn new_id(&mut self) -> String {
        "id".into()
    }
    fn send_text(&mut self, t: String) {
        self.0.push(t);
    }
    fn send_binary(&mut self, _: Vec<u8>) -> bool {
        false
    }
    fn close_socket(&mut self, _: u16, _: &str) {}
    fn open_line(&mut self, _: vc::Line, _: SessionOptions) {}
    fn line_send(&mut self, _: vc::Line, _: Cmd) {}
    fn line_close(&mut self, _: vc::Line) {}
    fn whisper(&mut self, _: u64, _: Vec<i16>) {}
    fn quick(&mut self, _: u64, _: String, _: String) {}
    fn think(&mut self, _: u64, _: String, _: String) {}
    fn arm_handoff_timer(&mut self, _: &str, _: u64) {}
    fn compress(&mut self, _: String) {}
    fn note(&mut self, _: &str) {}
    fn fillers(&mut self, _: &vc::config::VoiceSettings, _: &[String]) -> Vec<Vec<i16>> {
        Vec::new()
    }
    fn previous_call(&mut self, _: &str, _: f64) -> Option<vc::memory::PreviousCall> {
        None
    }
    fn remember_call(&mut self, _: &str, _: Vec<String>, _: bool) {}
}

#[test]
fn a_bridge_before_start_has_no_call() {
    let mut s = vc::bridge::VoiceBridgeSession::new(Host(Vec::new()));
    assert!(s.call_mut().is_none());
    s.after_call();
    s.compressed("x".into());
    s.handoff_timeout("nobody");
    s.on_binary(&[1, 2, 3]);
    s.on_close();
    assert!(s.host_mut().is_some_and(|h| h.0.is_empty()));
}

#[tokio::test]
async fn a_frame_over_the_limit_never_reaches_the_call() {
    use axum::routing::get;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use vc::socket::{upgrade, WebSocketUpgrade};

    let (told, mut heard) = tokio::sync::mpsc::unbounded_channel();
    let app = axum::Router::new().route(
        "/",
        get(move |ws: WebSocketUpgrade| async move {
            upgrade(ws, move |mut frames, _socket| async move {
                while let Some(frame) = frames.recv().await {
                    let _ = told.send(Some(matches!(frame, vc::socket::Frame::Binary(_))));
                }
                let _ = told.send(None);
                drop(_socket);
            })
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });

    let mut peer = tokio::net::TcpStream::connect(address).await.unwrap();
    peer.write_all(b"GET / HTTP/1.1\r\nHost: x\r\nConnection: upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").await.unwrap();
    let mut head = [0u8; 12];
    peer.read_exact(&mut head).await.unwrap();
    assert_eq!(&head, b"HTTP/1.1 101");
    // a binary frame that announces one byte more than 1 MiB, masked
    let mut frame = vec![0x82, 0xff];
    frame.extend_from_slice(&(1024 * 1024 + 1u64).to_be_bytes());
    frame.extend_from_slice(&[0; 4]);
    peer.write_all(&frame).await.unwrap();
    let first = tokio::time::timeout(std::time::Duration::from_secs(5), heard.recv()).await.unwrap();
    assert_eq!(first, Some(None));
}
