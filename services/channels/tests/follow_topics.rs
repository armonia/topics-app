//! 03-04/12: Topics saturated promises to resume the turn by itself ("Riprende da
//! solo"), and the bridge resent on top: the same message 4 (bridge) + ~16
//! (Topics) times, then "riprova". Now an owner turn that fails with the promise
//! is held and polls the Topics chat instead of resending: one line, no budget
//! spent, and a newer message in the chat supersedes it. Crons keep resending.
mod common;
use common::{device_in_rome, rome};
use jarvis_channels::channel::Inbound;
use jarvis_channels::cron::Deliver;
use jarvis_channels::engine::{self, Turn};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::{Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{FOLLOW_LINE, Meta, follow_give_up_line, Submit, TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
/// The 03/12 failure text: saturated, no hour, Topics resumes by itself.
const RATE_LIMIT_PROMISE: &str = "Topics: turno chiuso come error: Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera. ";
/// The 04/12 variant with an hour: also a quota error, so the quota path holds it.
const QUOTA_PROMISE: &str = "Topics: turno chiuso come error: Turno interrotto: il limite di richieste dell'API è esaurito fino alle 17:49 (finestra di utilizzo del piano). Riprende da solo dopo quell'ora. ";

fn engine(fail: Option<&str>) -> TurnConfig {
    let cmd = match fail {
        Some(w) => vec![BIN.into(), "fake-engine".into(), w.into(), "0".into(), "1".into()],
        None => vec![BIN.into(), "fake-engine".into(), "risposta: ".into()],
    };
    TurnConfig { cmd, max_seconds: 20 }
}

fn queue(db: &Db, fail: Option<&str>, now: i64) -> Arc<TurnQueue> {
    device_in_rome();
    let rules = Rules {
        owners: vec!["f:7".into()],
        dm: HashMap::from([("f".to_string(), vec!["7".to_string()])]),
        groups: vec![Group { channel: "f".into(), chat: "g".into(), active: true, ..Default::default() }],
        ..Default::default()
    };
    let q = TurnQueue::new(db.clone(), Arc::new(Outbox::new(db.clone(), HashMap::new(), None)), engine(fail), rules);
    q.set_clock(Some(now));
    q.set_main_chat(Some(Deliver { channel: "f".into(), chat: "owner".into(), thread: None }));
    q.set_pace_url("http://127.0.0.1:9/api/pace");
    q
}

fn dm(user: &str, text: &str) -> Inbound {
    Inbound { channel: "f".into(), account: "default".into(), chat: format!("dm{user}"), user: user.into(), chat_type: "dm", text: text.into(), msg_id: Some(format!("dm{user}-{text}")), ..Default::default() }
}

fn statuses(db: &Db) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT status FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

fn said(db: &Db, chat: &str) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT text FROM outbox WHERE chat = ?1 ORDER BY id").unwrap();
    q.query_map([chat], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

fn meta_of(db: &Db, id: i64) -> Meta {
    let m: String = db.lock().unwrap().query_row("SELECT meta FROM turns WHERE id = ?1", [id], |r| r.get(0)).unwrap();
    serde_json::from_str(&m).unwrap()
}

fn created_of(db: &Db, id: i64) -> i64 {
    db.lock().unwrap().query_row("SELECT created FROM turns WHERE id = ?1", [id], |r| r.get(0)).unwrap()
}

/// An owner turn that fails with the resume promise is held with one line, no
/// budget spent, and answered on release: nothing resent, no "riprova".
#[tokio::test]
async fn owner_rate_limit_promise_is_followed_with_one_line_then_answered() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "I sei?")));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, Some(created_of(&db, 1)), "following since the arrival");
    assert_eq!(m.held_since, Some(created_of(&db, 1)));
    assert_eq!(m.wake_at, Some(t + 120_000), "poll again in 2 minutes");
    assert_eq!((m.glitches, m.retry), (0, 0), "no budget spent");
    let first = said(&db, "dm7");
    assert_eq!(first, [FOLLOW_LINE]);
    assert!(first[0].contains("non serve riscrivere"));
    // before the wake nothing moves; after, Topics answered and the reply lands in the chat
    assert_eq!(queue(&db, None, t + 60_000).quota_tick(t + 60_000), 0);
    let back = queue(&db, None, t + 3 * 60_000);
    assert_eq!(back.quota_tick(t + 3 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    let lines = said(&db, "dm7");
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert_eq!(lines[1], "risposta: I sei?");
    assert!(!lines.iter().any(|s| s.starts_with('❌')), "{lines:?}");
}

/// While Topics stays silent the engine reports the pending marker and the turn
/// waits again: no new line, no budget spent, until the answer arrives.
#[tokio::test]
async fn follow_pending_reholds_silently_until_topics_answers() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    // the marker the engine returns; fake-engine echoes stdin, so the text itself is the marker
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "follow_pending")));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let since = created_of(&db, 1);
    let silent = queue(&db, Some(""), t + 3 * 60_000);
    assert_eq!(silent.quota_tick(t + 3 * 60_000), 1);
    silent.idle().await;
    assert_eq!(statuses(&db), ["held"], "still waiting, not failed");
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, Some(since), "same follow");
    assert_eq!(m.wake_at, Some(t + 3 * 60_000 + 120_000), "wake moved on");
    assert_eq!((m.glitches, m.retry), (0, 0));
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE], "no second line");
    let back = queue(&db, None, t + 6 * 60_000);
    assert_eq!(back.quota_tick(t + 6 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    assert_eq!(said(&db, "dm7").last().unwrap(), "risposta: follow_pending");
}

/// A newer owner message in the same chat supersedes the held follow: the old
/// turn closes silently and only the new run answers.
#[tokio::test]
async fn a_newer_owner_message_supersedes_the_held_follow() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "prima")));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let back = queue(&db, None, t + 10_000);
    assert!(back.receive(&dm("7", "seconda")));
    back.idle().await;
    assert_eq!(statuses(&db), ["held", "done"]);
    let keys: Vec<String> = {
        let c = db.lock().unwrap();
        let mut q = c.prepare("SELECT key FROM turns ORDER BY id").unwrap();
        q.query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    };
    assert_eq!(keys[0], keys[1], "same chat, same key");
    // before the old wake: the newer run carries the chat, the old one ends silently
    assert_eq!(back.quota_tick(t + 60_000), 0, "nothing to run");
    assert_eq!(statuses(&db), ["done", "done"]);
    let err: String = db.lock().unwrap().query_row("SELECT error FROM turns WHERE id = 1", [], |r| r.get(0)).unwrap();
    assert_eq!(err, "segue:superato");
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE, "risposta: seconda"], "one reply only");
}

/// The variant with an hour is also a quota error: the turn still follows (no
/// quota notice in the chat, the block line in the main chat stays) and polls
/// on its own cadence while the block stands for everyone else.
#[tokio::test]
async fn quota_path_promise_follows_and_polls_through_the_block() {
    let db = store::open(":memory:").unwrap();
    let t = rome(6, 17, 7);
    let q = queue(&db, Some(QUOTA_PROMISE), t);
    assert!(q.receive(&dm("7", "mandami il riepilogo")));
    q.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, Some(created_of(&db, 1)));
    assert_eq!((m.glitches, m.retry), (0, 0));
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE], "no quota notice in the chat");
    assert_eq!(said(&db, "owner").len(), 1, "the block line stays in the main chat");
    let blocks: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM quota", [], |r| r.get(0)).unwrap();
    assert_eq!(blocks, 1, "the block stands");
    // the block lasts until 17:49, but the follow polls after 2 minutes anyway
    let back = queue(&db, None, t + 3 * 60_000);
    assert_eq!(back.quota_tick(t + 3 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    assert_eq!(said(&db, "dm7").last().unwrap(), "risposta: mandami il riepilogo");
    let blocks: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM quota", [], |r| r.get(0)).unwrap();
    assert_eq!(blocks, 0, "the answer proved the quota back");
}

/// A cron turn with the same error keeps the old behaviour: resend with budget,
/// "Riparto da solo", no follow line, no follow marker.
#[tokio::test]
async fn a_cron_turn_with_the_same_error_keeps_the_old_behaviour() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let failing = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    failing.submit(Submit {
        key: "cron:job1".into(),
        channel: "f",
        chat: "owner",
        thread: None,
        chat_type: "cron",
        text: "giro",
        meta: Meta { agent: "main".into(), owner: true, once: true, ..Default::default() },
    });
    failing.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, None, "crons do not follow");
    assert_eq!(m.glitches, 1, "budget spent as before");
    let lines = said(&db, "owner");
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("Riparto da solo fra 5 minuti"), "{}", lines[0]);
    assert!(!lines[0].contains("non serve riscrivere"), "{}", lines[0]);
    let back = queue(&db, None, t + 6 * 60_000);
    assert_eq!(back.quota_tick(t + 6 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    assert_eq!(said(&db, "owner").last().unwrap(), "risposta: giro");
}

/// A cron turn with the quota variant is still skipped, not followed.
#[tokio::test]
async fn a_cron_quota_error_with_promise_is_still_skipped() {
    let db = store::open(":memory:").unwrap();
    let t = rome(6, 17, 7);
    let failing = queue(&db, Some(QUOTA_PROMISE), t);
    failing.submit(Submit {
        key: "cron:job1".into(),
        channel: "f",
        chat: "owner",
        thread: None,
        chat_type: "cron",
        text: "giro",
        meta: Meta { agent: "main".into(), owner: true, ..Default::default() },
    });
    failing.idle().await;
    assert_eq!(statuses(&db), ["quota"], "skipped as before");
    assert_eq!(meta_of(&db, 1).follow_topics, None);
    assert!(!said(&db, "owner").iter().any(|s| s.contains("non serve riscrivere")));
}

/// The poll window is one global knob: the tests that shorten it do not overlap.
static WINDOW: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const CAP_PREFIX: &str = "⚠️ Ripresa automatica sospesa: ";

fn set_meta(db: &Db, id: i64, m: &Meta) {
    db.lock().unwrap().execute("UPDATE turns SET meta = ?1 WHERE id = ?2", (serde_json::to_string(m).unwrap(), id)).unwrap();
}

fn assert_no_old_notices(lines: &[String]) {
    assert!(!lines.iter().any(|s| s.contains("riprova") || s.contains("Non riesco a rispondere") || s.contains("Mi sono fermato")), "{lines:?}");
}

/// Topics gave up (its cap) or went quiet: the bridge resends ONCE after 30 minutes, with no line
/// and no glitch budget; the run before the pause polls nothing and posts nothing. A resend that
/// fails with a promise again follows again, without a second "non serve riscrivere" line.
async fn ends_then_resends_once(text: &str, end_prefix: &str) {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", text)));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    // the follow run at +3 min finds Topics over (the fake engine echoes the text, with the prefix)
    let ended = queue(&db, Some(end_prefix), t + 3 * 60_000);
    assert_eq!(ended.quota_tick(t + 3 * 60_000), 1);
    ended.idle().await;
    assert_eq!(statuses(&db), ["held"], "held for the single resend, not failed");
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, None, "the follow is over");
    assert!(m.followed);
    assert_eq!(m.wake_at, Some(t + 3 * 60_000 + engine::FOLLOW_RESEND_MS), "resend after 30 minutes");
    assert_eq!((m.glitches, m.retry), (0, 0), "no glitch budget spent");
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE], "no line for the pause");
    // nothing moves during the pause
    assert_eq!(queue(&db, None, t + 20 * 60_000).quota_tick(t + 20 * 60_000), 0);
    // after the pause: ONE run that posts (not a follow); it fails with the promise again
    let again = queue(&db, Some(RATE_LIMIT_PROMISE), t + 34 * 60_000);
    assert_eq!(again.quota_tick(t + 34 * 60_000), 1);
    again.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let m = meta_of(&db, 1);
    assert_eq!(m.retry, 1, "one resend with a new key");
    assert_eq!(m.glitches, 0, "never the 5/15/45 path");
    assert_eq!(m.follow_topics, Some(t + 34 * 60_000), "following again, from the resend");
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE], "the line is said once per turn");
    // Topics answers this time: the reply lands, nothing else
    let back = queue(&db, None, t + 37 * 60_000);
    assert_eq!(back.quota_tick(t + 37 * 60_000), 1);
    back.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    let lines = said(&db, "dm7");
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert_eq!(lines[1], format!("risposta: {text}"));
    assert_no_old_notices(&lines);
}

#[tokio::test]
async fn topics_cap_makes_the_bridge_resend_once_after_a_pause() {
    ends_then_resends_once("follow_cap", CAP_PREFIX).await;
}

#[tokio::test]
async fn half_an_hour_of_topics_silence_makes_the_bridge_resend_once() {
    // the engine reports the marker itself: the text is the marker
    ends_then_resends_once(engine::FOLLOW_QUIET, "").await;
}

/// The resend waits too: a newer message in the chat closes it silently, nothing is resent.
#[tokio::test]
async fn a_newer_message_closes_the_turn_waiting_to_resend() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "follow_cap")));
    down.idle().await;
    let ended = queue(&db, Some(CAP_PREFIX), t + 3 * 60_000);
    assert_eq!(ended.quota_tick(t + 3 * 60_000), 1);
    ended.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let back = queue(&db, None, t + 10 * 60_000);
    assert!(back.receive(&dm("7", "seconda")));
    back.idle().await;
    assert_eq!(back.quota_tick(t + 40 * 60_000), 0, "the old one does not resend");
    assert_eq!(statuses(&db), ["done", "done"]);
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE, "risposta: seconda"]);
}

/// Twelve hours without an answer: one line that says so, never "riprova tra qualche minuto".
/// Here the follow run itself finds the twelve hours over.
#[tokio::test]
async fn twelve_hours_of_saturation_end_with_one_line() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "follow_pending")));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    // held 11 h ago at release time, but the clock of the run is 2 h later: 13 hours
    let mut m = meta_of(&db, 1);
    m.held_since = Some(t - 11 * 3_600_000);
    m.follow_topics = m.held_since;
    m.wake_at = Some(t + 60_000);
    set_meta(&db, 1, &m);
    let silent = queue(&db, Some(""), t + 2 * 3_600_000);
    assert_eq!(silent.quota_tick(t + 3 * 60_000), 1);
    silent.idle().await;
    assert_eq!(statuses(&db), ["failed"]);
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE.to_string(), follow_give_up_line(13)]);
    assert!(follow_give_up_line(13).contains("13 ore") && follow_give_up_line(13).ends_with("riscrivimelo."));
    // nothing left to move
    assert_eq!(queue(&db, None, t + 3_600_000 * 3).quota_tick(t + 3_600_000 * 3), 0);
    assert_eq!(said(&db, "dm7").len(), 2, "said once");
}

/// A turn that waits for its single resend and passes twelve hours since the first hold gives up the
/// same way, from the release, without running.
#[tokio::test]
async fn a_turn_waiting_to_resend_gives_up_after_twelve_hours() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "follow_cap")));
    down.idle().await;
    let ended = queue(&db, Some(CAP_PREFIX), t + 3 * 60_000);
    assert_eq!(ended.quota_tick(t + 3 * 60_000), 1);
    ended.idle().await;
    let mut m = meta_of(&db, 1);
    m.held_since = Some(t - 12 * 3_600_000);
    m.wake_at = Some(t + 60_000);
    set_meta(&db, 1, &m);
    let late = queue(&db, None, t + 3 * 60_000);
    assert_eq!(late.quota_tick(t + 3 * 60_000), 0, "it does not run");
    assert_eq!(statuses(&db), ["failed"]);
    let lines = said(&db, "dm7");
    assert_eq!(lines, [FOLLOW_LINE.to_string(), follow_give_up_line(12)], "{lines:?}");
    assert_no_old_notices(&lines[..1]);
}

/// A failure that is not a promise, nor the end of Topics resume, leaves the follow and goes through
/// the normal path unchanged.
#[tokio::test]
async fn an_unrelated_failure_while_following_takes_the_normal_path() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", "boom")));
    down.idle().await;
    let other = queue(&db, Some("Topics: HTTP 503 upstream: "), t + 3 * 60_000);
    assert_eq!(other.quota_tick(t + 3 * 60_000), 1);
    other.idle().await;
    let m = meta_of(&db, 1);
    assert_eq!(m.follow_topics, None, "the follow is left");
    assert_eq!(statuses(&db), ["held"]);
    assert_eq!(m.glitches, 1, "the old 5/15/45 path took it, as before");
    assert_eq!(said(&db, "dm7").len(), 2, "the old notice line");
}

// ---------- the engine side: a follow run polls, never posts ----------

/// A fake Topics server, only std: records (method, path) and answers the routes
/// a follow run needs. Anything else is a loud 500.
fn start_fake_topics(messages: serde_json::Value) -> (String, Arc<Mutex<Vec<(String, String)>>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let hits: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(vec![]));
    let h = Arc::clone(&hits);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let h = Arc::clone(&h);
            let messages = messages.clone();
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() {
                    return;
                }
                let mut parts = line.split_whitespace();
                let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or("").to_string());
                let mut len = 0usize;
                loop {
                    let mut hline = String::new();
                    if reader.read_line(&mut hline).is_err() {
                        return;
                    }
                    if hline.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = hline.strip_prefix("Content-Length:").or_else(|| hline.strip_prefix("content-length:")) {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; len];
                let _ = reader.read_exact(&mut body);
                h.lock().unwrap().push((method.to_string(), target.clone()));
                let path = target.split('?').next().unwrap_or("").to_string();
                let (code, out): (u16, serde_json::Value) = if method == "GET" && path.ends_with("/messages") {
                    (200, serde_json::json!({"messages": messages}))
                } else if method == "GET" && path.starts_with("/api/topics/") {
                    (200, serde_json::json!({"topic": {"model": "claude-opus-4-1", "effort": "high"}}))
                } else if method == "PATCH" {
                    (200, serde_json::json!({}))
                } else if method == "GET" && path.starts_with("/api/agent-config/") {
                    (404, serde_json::json!({}))
                } else {
                    (500, serde_json::json!({"unexpected": format!("{method} {target}")}))
                };
                let body = out.to_string();
                let _ = stream.write_all(
                    format!("HTTP/1.1 {code} x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes(),
                );
            });
        }
    });
    (url, hits)
}

fn engine_home(name: &str, topics_url: &str) -> std::path::PathBuf {
    let home = std::env::temp_dir().join(format!("follow-topics-{}-{name}", std::process::id()));
    std::fs::create_dir_all(home.join("ws")).unwrap();
    std::fs::write(
        home.join("engine.json"),
        serde_json::json!({"agenti": {"main": {"workspace": home.join("ws").display().to_string()}}, "topics": topics_url}).to_string(),
    )
    .unwrap();
    let mut chats = std::collections::HashMap::new();
    // a stale name on purpose: the engine renames the chat (PATCH, answered) before polling
    chats.insert(engine::OWNER_CONV, serde_json::json!({"id": "topic-1", "sessionKey": "sk-1", "name": "old name"}));
    std::fs::write(home.join("topics.json"), serde_json::to_string(&chats).unwrap()).unwrap();
    // the persona lookup reads this home: it hits the fake server, 404s, falls back to files
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &home) };
    home
}

fn follow_turn<'a>(meta: &'a Meta) -> Turn<'a> {
    Turn { id: 1, key: "discord:dm:dm7", channel: "discord", chat: "dm7", thread: None, chat_type: "dm", text: "I sei?", meta }
}

fn posted_chat(hits: &[(String, String)]) -> bool {
    hits.iter().any(|(m, p)| m == "POST" && p.starts_with("/api/chat"))
}

/// A follow run does not POST the message again: it reads the answer Topics
/// wrote by itself and delivers it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_run_delivers_topics_answer_without_posting() {
    let now = chrono::Utc::now();
    let ts = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let messages = serde_json::json!([
        {"id": "u1", "role": "user", "timestamp": ts, "clientMessageId": "channels-turn-1-abc", "content": "I sei?"},
        {"id": "a1", "role": "assistant", "timestamp": ts, "endReason": "done", "content": "Sì, ci sono."},
    ]);
    let (url, hits) = start_fake_topics(messages);
    let home = engine_home("deliver", &url);
    let meta = Meta {
        agent: "main".into(),
        owner: true,
        sender_id: "7".into(),
        sender_name: "Tizio".into(),
        follow_topics: Some(now.timestamp_millis() - 5000),
        ..Default::default()
    };
    let out = engine::run(&home, &follow_turn(&meta)).await;
    std::fs::remove_dir_all(&home).ok();
    assert_eq!(out.as_deref(), Ok("Sì, ci sono."), "{out:?}");
    let hits = hits.lock().unwrap();
    assert!(!posted_chat(&hits), "no POST /api/chat: {hits:?}");
    assert!(hits.iter().any(|(m, p)| m == "GET" && p.contains("/messages")), "it polls: {hits:?}");
}

/// Topics capped the resume: the follow run fails with the cap text (the normal
/// failure path takes over from there), still without posting.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_run_reports_topics_cap_as_failure() {
    let now = chrono::Utc::now();
    let ts = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let messages = serde_json::json!([
        {"id": "a1", "role": "assistant", "timestamp": ts, "endReason": "error",
         "content": "⚠️ Ripresa automatica sospesa: ho rimandato il tuo messaggio troppe volte."},
    ]);
    let (url, hits) = start_fake_topics(messages);
    let home = engine_home("cap", &url);
    let meta = Meta {
        agent: "main".into(),
        owner: true,
        sender_id: "7".into(),
        sender_name: "Tizio".into(),
        follow_topics: Some(now.timestamp_millis() - 5000),
        ..Default::default()
    };
    let out = engine::run(&home, &follow_turn(&meta)).await;
    std::fs::remove_dir_all(&home).ok();
    assert!(out.as_ref().is_err_and(|e| e.contains("Ripresa automatica sospesa")), "{out:?}");
    assert!(!posted_chat(&hits.lock().unwrap()), "no POST /api/chat: {hits:?}");
}

/// Nothing new from Topics inside the window: the run reports the pending
/// marker (the queue re-holds silently), polling more than once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_run_pends_when_topics_has_nothing_new() {
    let now = chrono::Utc::now();
    let ts = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let messages = serde_json::json!([
        {"id": "a1", "role": "assistant", "timestamp": ts, "endReason": "error",
         "content": "fermo", "blocks": [{"kind": "error", "text": "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."}]},
    ]);
    let (url, hits) = start_fake_topics(messages);
    let home = engine_home("pending", &url);
    let meta = Meta {
        agent: "main".into(),
        owner: true,
        sender_id: "7".into(),
        sender_name: "Tizio".into(),
        follow_topics: Some(now.timestamp_millis() - 5000),
        ..Default::default()
    };
    let _window = WINDOW.lock().await;
    engine::set_follow_window_secs(4);
    let out = engine::run(&home, &follow_turn(&meta)).await;
    engine::set_follow_window_secs(engine::FOLLOW_WINDOW_SECS);
    std::fs::remove_dir_all(&home).ok();
    assert_eq!(out, Err(engine::FOLLOW_PENDING.to_string()), "{out:?}");
    let hits = hits.lock().unwrap();
    assert!(!posted_chat(&hits), "no POST /api/chat: {hits:?}");
    assert!(hits.iter().filter(|(m, p)| m == "GET" && p.contains("/messages")).count() >= 2, "it polls: {hits:?}");
}

/// No message in the Topics chat for over half an hour (its resume is over, whatever it wrote last):
/// the follow run reports the quiet marker, still without posting.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_run_reports_quiet_after_half_an_hour_of_silence() {
    let now = chrono::Utc::now();
    let old = (now - chrono::Duration::minutes(40)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let messages = serde_json::json!([
        {"id": "a1", "role": "assistant", "timestamp": old, "endReason": "error",
         "content": "fermo", "blocks": [{"kind": "error", "text": "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."}]},
    ]);
    let (url, hits) = start_fake_topics(messages);
    let home = engine_home("quiet", &url);
    let meta = Meta {
        agent: "main".into(),
        owner: true,
        sender_id: "7".into(),
        sender_name: "Tizio".into(),
        follow_topics: Some(now.timestamp_millis() - 3_600_000),
        ..Default::default()
    };
    let _window = WINDOW.lock().await;
    engine::set_follow_window_secs(4);
    let out = engine::run(&home, &follow_turn(&meta)).await;
    engine::set_follow_window_secs(engine::FOLLOW_WINDOW_SECS);
    std::fs::remove_dir_all(&home).ok();
    assert_eq!(out, Err(engine::FOLLOW_QUIET.to_string()), "{out:?}");
    assert!(!posted_chat(&hits.lock().unwrap()), "no POST /api/chat");
}

/// The Topics chat is shared by several bridge keys: the answer Topics wrote for ANOTHER message of the
/// chat is not ours. The follow run reports it as superseded and delivers nothing, posting nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follow_run_does_not_deliver_a_reply_written_for_another_turn() {
    let now = chrono::Utc::now();
    let ts = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let messages = serde_json::json!([
        {"id": "u1", "role": "user", "timestamp": ts, "clientMessageId": "channels-turn-1-abc", "content": "I sei?"},
        {"id": "a1", "role": "assistant", "timestamp": ts, "endReason": "error", "content": "fermo",
         "blocks": [{"kind": "error", "text": "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."}]},
        {"id": "u2", "role": "user", "timestamp": ts, "clientMessageId": "channels-turn-2-def", "content": "un'altra cosa"},
        {"id": "a2", "role": "assistant", "timestamp": ts, "endReason": "done", "content": "Risposta all'altra cosa."},
    ]);
    let (url, hits) = start_fake_topics(messages);
    let home = engine_home("other", &url);
    let meta = Meta {
        agent: "main".into(),
        owner: true,
        sender_id: "7".into(),
        sender_name: "Tizio".into(),
        follow_topics: Some(now.timestamp_millis() - 5000),
        ..Default::default()
    };
    let out = engine::run(&home, &follow_turn(&meta)).await;
    std::fs::remove_dir_all(&home).ok();
    assert_eq!(out, Err(engine::FOLLOW_SUPERSEDED.to_string()), "{out:?}");
    assert!(!posted_chat(&hits.lock().unwrap()), "no POST /api/chat");
}

/// The queue closes the turn silently on that marker: nothing said, nothing resent.
#[tokio::test]
async fn a_follow_turn_the_chat_moved_past_closes_silently() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    assert!(down.receive(&dm("7", engine::FOLLOW_SUPERSEDED)));
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let moved = queue(&db, Some(""), t + 3 * 60_000);
    assert_eq!(moved.quota_tick(t + 3 * 60_000), 1);
    moved.idle().await;
    assert_eq!(statuses(&db), ["done"]);
    let err: String = db.lock().unwrap().query_row("SELECT error FROM turns WHERE id = 1", [], |r| r.get(0)).unwrap();
    assert_eq!(err, "segue:superato");
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE], "only the first line, no reply, no notice");
    assert_eq!(queue(&db, None, t + 3_600_000).quota_tick(t + 3_600_000), 0, "nothing to resend");
}

/// A newer owner message on ANOTHER channel is the same conversation (one Topics chat): it supersedes
/// the held follow, which a check on the bridge key alone would miss.
#[tokio::test]
async fn a_newer_owner_message_on_another_channel_supersedes_the_follow() {
    let db = store::open(":memory:").unwrap();
    let t = rome(4, 10, 5);
    let submit = |q: &Arc<TurnQueue>, key: &str, chat: &'static str, text: &'static str| {
        q.submit(Submit {
            key: key.into(),
            channel: "f",
            chat,
            thread: None,
            chat_type: "dm",
            text,
            meta: Meta { agent: "main".into(), owner: true, sender_id: "7".into(), ..Default::default() },
        });
    };
    let down = queue(&db, Some(RATE_LIMIT_PROMISE), t);
    submit(&down, "telegram:dm7", "dm7", "prima");
    down.idle().await;
    assert_eq!(statuses(&db), ["held"]);
    let back = queue(&db, None, t + 10_000);
    submit(&back, "whatsapp:dm7", "dm7", "seconda");
    back.idle().await;
    assert_eq!(statuses(&db), ["held", "done"]);
    assert_eq!(back.quota_tick(t + 3 * 60_000), 0, "the old turn does not run");
    assert_eq!(statuses(&db), ["done", "done"]);
    assert_eq!(said(&db, "dm7"), [FOLLOW_LINE, "risposta: seconda"]);
}

/// A fake Topics that accepts a turn: records the body of `POST /api/chat` and streams one short answer.
fn start_fake_chat() -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let posts: Arc<Mutex<Vec<serde_json::Value>>> = Arc::default();
    let seen = Arc::clone(&posts);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = Arc::clone(&seen);
            std::thread::spawn(move || {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let (mut first, mut len) = (String::new(), 0usize);
                if reader.read_line(&mut first).is_err() {
                    return;
                }
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() {
                        return;
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; len];
                let _ = reader.read_exact(&mut body);
                if first.starts_with("POST /api/chat ") {
                    seen.lock().unwrap().push(serde_json::from_slice(&body).unwrap_or_default());
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
                    let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", serde_json::json!({"choices": [{"delta": {"content": "fatto"}}]}));
                    return;
                }
                let out = serde_json::json!({"messages": []}).to_string();
                let _ = write!(stream, "HTTP/1.1 200 x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len());
            });
        }
    });
    (url, posts)
}

/// An extra round on a person's turn is the system speaking: Topics must not get `kind: "person"` for it
/// (end-of-turn push, open questions closed, goals unblocked). The turn itself keeps the kind.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_extra_round_on_a_persons_turn_is_not_posted_as_a_person() {
    let (url, posts) = start_fake_chat();
    let home = engine_home("extra-round", &url);
    let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), sender_name: "Tizio".into(), person: true, ..Default::default() };
    let turn = engine::run(&home, &follow_turn(&meta)).await;
    let extra = engine::follow_up(&home, &follow_turn(&meta), "send it with jc s").await;
    std::fs::remove_dir_all(&home).ok();
    assert!(turn.is_ok() && extra.is_ok(), "{turn:?} {extra:?}");
    let posts = posts.lock().unwrap();
    assert_eq!(posts.len(), 2, "{posts:?}");
    assert_eq!(posts[0]["sender"]["kind"], "person", "{}", posts[0]);
    assert_eq!(posts[1]["sender"]["id"], "7", "{}", posts[1]);
    assert!(posts[1]["sender"]["kind"].is_null(), "{}", posts[1]);
}
