//! RESUME-02: what the resume sweep tells the open windows, on the real server.
//!
//! Two outcomes of a sweep start no turn, so nothing but the sweep's own frame
//! can reach a window that already holds the chat:
//!
//! - past the resend ceiling it writes "Ripresa automatica sospesa" and stops:
//!   without a frame, a window went on showing the chat without its last word
//!   until a reload (card 09d3b815);
//! - a resend the chat route refuses (a topic pinned to a provider that is not
//!   connected) leaves a trace on a row the windows already hold: they have to
//!   be told to read it again, past their history dedup (card edf3c4db).
//!
//! Two sockets stand for two windows, and the sweep is woken the way production
//! wakes it: a stale stream on another chat is closed by the stale tick, and the
//! close nudges the sweep. What a window does with the frames is tested on its
//! hooks: `useChat.sweepNotice.test.ts`, `usePanelLifecycle.threadChanged.test.ts`.
//!
//! @covers RESUME-02
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

mod support;
use support::Server;

const CAPPED: &str = "Ripresa automatica sospesa";
/// The boot's own restart notice, which the resume recognises.
const NOTICE: &str = "⚠️ Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo.";
const POLL: Duration = Duration::from_millis(100);

/// Every frame a window was sent, stamped on arrival.
type Frames = Arc<Mutex<Vec<(Instant, Value)>>>;

/// A window on the app socket.
fn window(port: u16) -> Frames {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(stream, "GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut status = String::new();
    reader.read_line(&mut status).unwrap();
    assert!(status.contains(" 101 "), "the socket did not open: {status}");
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).unwrap();
        if header.trim().is_empty() {
            break;
        }
    }
    let frames = Frames::default();
    let sink = frames.clone();
    std::thread::spawn(move || {
        let mut message = Vec::new();
        while let Some((first, payload)) = read_frame(&mut reader) {
            match first & 0x0f {
                // A ping is answered, or the server drops the window.
                0x9 => {
                    // A client frame is masked; a zero mask leaves the bytes as they are.
                    let mut pong = vec![0x8a, 0x80 | payload.len() as u8, 0, 0, 0, 0];
                    pong.extend_from_slice(&payload);
                    if stream.write_all(&pong).is_err() {
                        return;
                    }
                }
                0x8 => return,
                0xa => {}
                _ => {
                    message.extend_from_slice(&payload);
                    if first & 0x80 != 0 {
                        if let Ok(frame) = serde_json::from_slice(&message) {
                            sink.lock().unwrap().push((Instant::now(), frame));
                        }
                        message.clear();
                    }
                }
            }
        }
    });
    frames
}

/// One unmasked frame of the server: its first byte and its payload.
fn read_frame(reader: &mut impl Read) -> Option<(u8, Vec<u8>)> {
    let mut head = [0u8; 2];
    reader.read_exact(&mut head).ok()?;
    let length = match head[1] & 0x7f {
        126 => {
            let mut wide = [0u8; 2];
            reader.read_exact(&mut wide).ok()?;
            u64::from(u16::from_be_bytes(wide))
        }
        127 => {
            let mut wide = [0u8; 8];
            reader.read_exact(&mut wide).ok()?;
            u64::from_be_bytes(wide)
        }
        short => u64::from(short),
    };
    let mut payload = vec![0; usize::try_from(length).ok()?];
    reader.read_exact(&mut payload).ok()?;
    Some((head[0], payload))
}

/// Asks `read` until it answers; fails saying what never happened.
fn until<T>(server: &Server, what: &str, wait: Duration, mut read: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + wait;
    loop {
        if let Some(got) = read() {
            return got;
        }
        assert!(Instant::now() < deadline, "never happened: {what}\n{}", server.log());
        std::thread::sleep(POLL);
    }
}

/// A chat, its id and session.
fn chat(server: &Server, name: &str, provider: Option<&str>) -> (String, String) {
    let mut body = json!({ "name": name });
    if let Some(provider) = provider {
        body["provider"] = provider.into();
    }
    let topic = server.api("POST", "/api/topics", body);
    (topic["id"].as_str().unwrap().to_string(), topic["sessionKey"].as_str().unwrap().to_string())
}

fn write_row(server: &Server, topic: &str, role: &str, content: &str, blocks: Option<Value>) {
    let mut body = json!({ "role": role, "content": content });
    if let Some(blocks) = blocks {
        body["blocks"] = blocks;
    }
    server.api("POST", &format!("/api/test/topics/{topic}/session-row"), body);
}

fn rows(server: &Server, topic: &str) -> Vec<Value> {
    server.api("GET", &format!("/api/topics/{topic}/messages?limit=10"), Value::Null)["messages"].as_array().cloned().unwrap_or_default()
}

fn block_kinds(row: &Value) -> Vec<&str> {
    row["blocks"].as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(|b| b["kind"].as_str()).collect()
}

#[test]
fn every_open_window_gets_the_capped_notice_and_is_told_to_read_a_refused_resend_again() {
    let mut server = Server::new("sweepframes", false);
    server.start();
    // A spent usage window holds every sweep, in silence.
    server.api("POST", "/api/test/plan-usage", json!({ "clear": true }));
    let (capped, capped_session) = chat(&server, "Capped live", None);
    let (refused, refused_session) = chat(&server, "Refused resume", Some("absent-provider"));
    let (_, stale_session) = chat(&server, "Stale nudge", None);
    let windows = [("A", window(server.port())), ("B", window(server.port()))];

    // A turn the watchdog cut on its fourth resend: the chain is spent.
    write_row(&server, &capped, "user", "misura la catena", None);
    write_row(&server, &capped, "assistant", "", Some(json!([
        { "kind": "ripreso", "attempt": 4 },
        { "kind": "text", "text": "stavo misurando" },
        { "kind": "error", "text": "Turno interrotto: il processo dell'agente non dava più segni di vita e la risposta è stata chiusa.", "cause": "watchdog" },
    ])));
    // A restart notice already on screen, on a chat whose route will refuse the resend.
    write_row(&server, &refused, "user", "misura la ripresa", None);
    write_row(&server, &refused, "assistant", NOTICE, Some(json!([{ "kind": "error", "text": NOTICE }])));
    let notice_id = rows(&server, &refused).last().unwrap()["id"].clone();

    // The wake-up: a stream on another chat that the stale tick closes.
    server.api("POST", "/api/test/stale-stream-clock", json!({ "timeoutMs": 1000, "tickMs": 1000 }));
    server.api("POST", "/api/test/streams/partial", json!({ "sessionKey": stale_session }));

    let traced_at = until(&server, "the sweep traces the notice and its resend is refused", Duration::from_secs(60), || {
        let last = rows(&server, &refused).pop()?;
        (last["id"] == notice_id && block_kinds(&last).contains(&"ripreso")).then(Instant::now)
    });
    let cap = until(&server, "the sweep writes the capped notice", Duration::from_secs(20), || {
        rows(&server, &capped).into_iter().find(|r| r["content"].as_str().is_some_and(|c| c.contains(CAPPED)))
    });

    let told_of = |frames: &Frames| {
        frames.lock().unwrap().iter()
            .find(|(_, f)| f["type"] == "topic:updated" && f["threadChanged"] == true && f["topic"]["id"] == refused.as_str())
            .cloned()
    };
    let notices_of = |frames: &Frames| {
        frames.lock().unwrap().iter()
            .filter(|(_, f)| f["type"] == "message:new" && f["sessionKey"] == capped_session.as_str())
            .map(|(_, f)| f.clone())
            .collect::<Vec<_>>()
    };
    for (name, frames) in &windows {
        let (at, told) = until(&server, &format!("window {name} is told the refused chat changed"), Duration::from_secs(5), || told_of(frames));
        // With the session key: the open pane reconciles by it, and drops a frame without one.
        assert_eq!(told["topic"]["sessionKey"], refused_session.as_str(), "window {name}");
        // The window then waits 400 ms of debounce and reads: under 1 s from the write in all.
        assert!(at.saturating_duration_since(traced_at) <= Duration::from_millis(1500), "window {name} is not told at once");

        until(&server, &format!("window {name} gets the capped notice"), Duration::from_secs(5), || (!notices_of(frames).is_empty()).then_some(()));
        let notices = notices_of(frames);
        assert_eq!(notices.len(), 1, "window {name} gets it once");
        assert_eq!(notices[0]["messageId"], cap["id"], "window {name}");
        assert_eq!(notices[0]["content"], cap["content"], "window {name}");
        assert_eq!(notices[0]["blocks"], cap["blocks"], "window {name}");
    }

    // What that read, or a reload, gets back: the same notice, traced, still the chat's last word.
    let last = rows(&server, &refused).pop().unwrap();
    assert_eq!(last["id"], notice_id);
    assert_eq!(block_kinds(&last), ["error", "ripreso"]);
}
