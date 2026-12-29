// Every question sent on a channel gets one answer, and only one. Four defects found reading card fa50f873, one test
// each. Real queue, real engine and real outbox against a fake Topics; nothing leaves the process.
use jarvis_channels::channel::{Capabilities, Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{Meta, Submit, TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What Topics does with a message sent to the turn in flight.
#[derive(Clone, Copy, PartialEq)]
enum Steer {
    /// Taken into the turn, which reads it.
    Taken,
    /// Taken, then Topics forgets it (restart): the message goes back to the queue.
    Lost,
    /// Not taken: the message waits in the queue.
    Refused,
    /// Run by Topics as a turn of its own, beside the turn in flight: its own answer, not joined to any.
    Alone,
    /// The first message is `Lost`, the ones after it are `Taken`.
    LostThenTaken,
}

/// What the test opens and closes while the turns run.
#[derive(Default)]
struct Gates {
    /// The first turn ends.
    release: AtomicBool,
    /// The first turn shows a draft of its answer.
    draft: AtomicBool,
    /// A turn of its own stays open, and so does a message read back by its key.
    hold: AtomicBool,
}

#[derive(Default)]
struct Took {
    keys: Vec<String>,
    // the text of each new message that opened a turn or a round, the first turn included
    opened: Vec<String>,
    steered: usize,
}

/// The answers: the first is the turn in flight, the others one per new message after it (the last repeats).
fn fake_topics(steer: Steer, answers: &[&str], gates: Arc<Gates>) -> (String, Arc<Mutex<Took>>) {
    let answers: Vec<String> = answers.iter().map(|a| a.to_string()).collect();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let took = Arc::new(Mutex::new(Took::default()));
    let shared = Arc::clone(&took);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (took, gates, answers) = (Arc::clone(&shared), Arc::clone(&gates), answers.clone());
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else {
                        if n == 0 { break } else { continue }
                    };
                    let len = head.to_lowercase().split("content-length:").nth(1).and_then(|s| s.lines().next()).and_then(|s| s.trim().parse::<usize>().ok()).unwrap_or(0);
                    if body.len() >= len || n == 0 {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&buf).to_string();
                let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
                let first = head.lines().next().unwrap_or("");
                let reply = |stream: &mut std::net::TcpStream, status: &str, body: String| {
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                };
                if first.starts_with("POST /api/topics") {
                    return reply(&mut stream, "200 OK", r#"{"id":"c1","sessionKey":"sk1"}"#.into());
                }
                if first.starts_with("POST /api/chat ") {
                    let key = head.lines().find_map(|l| l.to_lowercase().strip_prefix("x-idempotency-key: ").map(str::to_string)).unwrap_or_default();
                    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                    let mut t = took.lock().unwrap();
                    if v["steer"] == true {
                        t.steered += 1;
                        if steer == Steer::Refused {
                            drop(t);
                            return reply(&mut stream, "409 Conflict", r#"{"code":"stream_in_flight"}"#.into());
                        }
                        t.keys.push(key);
                        if steer == Steer::Alone {
                            t.opened.push(v["messages"][0]["content"].as_str().unwrap_or("").to_string());
                            let n = t.opened.len();
                            drop(t);
                            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                            return;
                        }
                        let id = format!("s{}", t.steered);
                        drop(t);
                        return reply(&mut stream, "202 Accepted", json!({"steerId": id}).to_string());
                    }
                    if t.keys.contains(&key) {
                        drop(t);
                        wait_open(&gates.hold);
                        return reply(&mut stream, "409 Conflict", json!({"code": "duplicate_message", "messageId": "u2"}).to_string());
                    }
                    t.keys.push(key);
                    t.opened.push(v["messages"][0]["content"].as_str().unwrap_or("").to_string());
                    let n = t.opened.len();
                    drop(t);
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    let t0 = Instant::now();
                    while n == 1 && !gates.release.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(30) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let _ = write!(stream, "data: [DONE]\n\n");
                    return;
                }
                if first.starts_with("GET /api/chat/steer") {
                    let state = match steer {
                        Steer::LostThenTaken if !first.contains("id=s1 ") => Steer::Taken,
                        other => other,
                    };
                    return match state {
                        Steer::Taken => reply(&mut stream, "200 OK", json!({"state": "taken"}).to_string()),
                        _ => reply(&mut stream, "404 Not Found", "{}".into()),
                    };
                }
                if first.starts_with("GET /api/topics/c1/messages?") {
                    let rows = if steer == Steer::Alone {
                        json!([{"id": "u2", "role": "user"}, {"id": "a2", "role": "assistant"}])
                    } else {
                        json!([{"id": "u1", "role": "user"}, {"id": "a1", "role": "assistant"}, {"id": "u2", "role": "user", "blocks": [{"kind": "steered", "into": "a1"}]}])
                    };
                    return reply(&mut stream, "200 OK", json!({"messages": rows}).to_string());
                }
                if let Some(rest) = first.strip_prefix("GET /api/topics/c1/messages/a") {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(1);
                    if n > 1 && steer == Steer::Alone {
                        wait_open(&gates.hold);
                    }
                    let m = if n == 1 && !gates.release.load(Ordering::SeqCst) {
                        let draft = if gates.draft.load(Ordering::SeqCst) { "Controllo il sito" } else { "" };
                        json!({"id": "a1", "role": "assistant", "partial": true, "blocks": [{"kind": "text", "text": draft}]})
                    } else {
                        let content = &answers[(n - 1).min(answers.len() - 1)];
                        json!({"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": content})
                    };
                    return reply(&mut stream, "200 OK", json!({"message": m}).to_string());
                }
                reply(&mut stream, "200 OK", "{}".into());
            });
        }
    });
    (url, took)
}

/// The gate is closed while it is true.
fn wait_open(gate: &AtomicBool) {
    let t0 = Instant::now();
    while gate.load(Ordering::SeqCst) && t0.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A WhatsApp that delivers everything to nowhere, edits its messages, and can refuse the first answer.
#[derive(Default)]
struct Delivers {
    /// `Some(permanent)`: the first send that is not a «taken» note fails.
    refuses: Option<bool>,
    refused: AtomicUsize,
    edited: AtomicUsize,
}

#[async_trait::async_trait]
impl Channel for Delivers {
    fn name(&self) -> &str {
        "whatsapp"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities { edits: true, ..Default::default() }
    }
    async fn start(&self, _: tokio::sync::mpsc::UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, text: &str, _: Option<&str>) -> SendResult {
        match self.refuses {
            Some(permanent) if text != jarvis_channels::turn::JOINED_NOTE && self.refused.fetch_add(1, Ordering::SeqCst) == 0 => {
                if permanent { SendResult::permanent("refused") } else { SendResult::err("offline".to_string()) }
            }
            _ => SendResult::ok_id("w1".to_string()),
        }
    }
    async fn progress(&self, _: &str, _: Option<&str>, handle: Option<&str>, _: &str) -> Option<String> {
        if handle.is_some() {
            self.edited.fetch_add(1, Ordering::SeqCst);
        }
        Some("p1".into())
    }
    async fn stop(&self) {}
}

async fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !cond() {
        assert!(t0.elapsed() < Duration::from_secs(20), "waiting for: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

struct Harness {
    db: Db,
    queue: Arc<TurnQueue>,
    took: Arc<Mutex<Took>>,
    gates: Arc<Gates>,
    channel: Arc<Delivers>,
    dir: std::path::PathBuf,
}

// the service folder is an environment variable: one scenario at a time
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn harness(name: &str, steer: Steer, answers: &[&str], max_seconds: u64) -> Harness {
    harness_on(name, steer, answers, max_seconds, Delivers::default())
}

fn harness_on(name: &str, steer: Steer, answers: &[&str], max_seconds: u64, channel: Delivers) -> Harness {
    let gates = Arc::new(Gates { release: AtomicBool::new(false), draft: AtomicBool::new(false), hold: AtomicBool::new(false) });
    let (url, took) = fake_topics(steer, answers, Arc::clone(&gates));
    let channel = Arc::new(channel);
    let dir = std::env::temp_dir().join(format!("jc-one-answer-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("engine.json"), json!({"agents": {"main": {"workspace": dir.display().to_string()}}, "topics": url}).to_string()).unwrap();
    unsafe { std::env::set_var("JARVIS_CHANNELS_HOME", &dir) };
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("whatsapp".to_string(), Arc::clone(&channel) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), TurnConfig { cmd: vec![], max_seconds }, Rules::default());
    // the delivery loop of the service: an answer is out only once the channel has taken it
    tokio::spawn(async move {
        loop {
            let _ = tokio::time::timeout(Duration::from_millis(200), outbox.wake.notified()).await;
            outbox.tick().await;
        }
    });
    Harness { db, queue, took, gates, channel, dir }
}

impl Harness {
    fn owner(&self, text: &str) -> i64 {
        self.owner_with(text, vec![])
    }

    fn owner_with(&self, text: &str, media: Vec<String>) -> i64 {
        let meta = Meta { agent: "main".into(), owner: true, sender_id: "7".into(), media, ..Default::default() };
        self.queue.submit(Submit { key: "whatsapp:100@lid:".into(), channel: "whatsapp", chat: "100@lid", thread: None, chat_type: "dm", text, meta })
    }

    async fn first_turn_starts(&self) -> i64 {
        let id = self.owner("sistema il sito");
        wait_for("the first turn on Topics", || self.took.lock().unwrap().opened.len() == 1).await;
        id
    }

    async fn joins(&self, text: &str) {
        let before = self.texts("SELECT what FROM log WHERE what = 'messaggio_nel_turno'").len();
        self.owner(text);
        wait_for("the message joins the turn", || self.texts("SELECT what FROM log WHERE what = 'messaggio_nel_turno'").len() > before).await;
    }

    async fn says(&self, turn: i64, text: &str) {
        jarvis_channels::turn::send_explicit(&self.dir, &self.db, "whatsapp", "100@lid", None, &turn.to_string(), text, None).await;
    }

    async fn finish(&self) {
        self.gates.release.store(true, Ordering::SeqCst);
        self.gates.hold.store(false, Ordering::SeqCst);
        self.queue.idle().await;
    }

    fn texts(&self, sql: &str) -> Vec<String> {
        let c = self.db.lock().unwrap();
        let mut q = c.prepare(sql).unwrap();
        q.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    /// What was queued for the chat, without the «taken» notes.
    fn out(&self) -> Vec<String> {
        self.texts("SELECT origin FROM outbox WHERE chat = '100@lid' AND origin != 'attesa' ORDER BY id")
    }

    fn opened(&self) -> Vec<String> {
        self.took.lock().unwrap().opened.clone()
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.gates.release.store(true, Ordering::SeqCst);
        self.gates.hold.store(false, Ordering::SeqCst);
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

/// 1. The turn answers with its final text, Topics loses the state, the question goes back to the queue and reads that
/// same final text: it must not leave a second time.
#[tokio::test(flavor = "multi_thread")]
async fn a_final_text_is_not_sent_again_for_a_question_that_went_back_to_the_queue() {
    let _one = ONE_AT_A_TIME.lock().await;
    let h = harness("twice", Steer::Lost, &["Sì, è online."], 60);
    h.first_turn_starts().await;
    h.joins("è già online?").await;
    h.finish().await;
    assert_eq!(h.out().len(), 1, "one answer: {:?}", h.out());
    assert_eq!(h.opened().len(), 1, "no extra round: {:?}", h.opened());
}

/// 2. The turn already sent something, reads the second question and closes with NO_REPLY, or runs out of time: the
/// question it had taken is checked at the end of the turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_question_read_by_the_turn_and_ignored_is_asked_again() {
    let _one = ONE_AT_A_TIME.lock().await;
    // sent before the question arrived: nothing answers it, silence is not allowed
    {
        let h = harness("before", Steer::Taken, &["NO_REPLY", "Sì, è online."], 60);
        let first = h.first_turn_starts().await;
        h.says(first, "Ci lavoro.").await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        h.joins("è già online?").await;
        h.finish().await;
        assert_eq!(h.opened().len(), 2, "one extra round: {:?}", h.opened());
        assert!(h.opened()[1].contains("è già online?"), "about that question: {}", h.opened()[1]);
        assert_eq!(h.out().len(), 2, "the heads-up and the answer: {:?}", h.out());
    }
    // sent after it without quoting it: the round shows what left and may stay silent
    {
        let h = harness("after", Steer::Taken, &["NO_REPLY", "NO_REPLY"], 60);
        let first = h.first_turn_starts().await;
        h.joins("è già online?").await;
        h.says(first, "Sì, è online.").await;
        h.finish().await;
        assert_eq!(h.opened().len(), 2, "{:?}", h.opened());
        assert!(h.opened()[1].contains("Sì, è online."), "it shows what left: {}", h.opened()[1]);
        assert_eq!(h.out().len(), 1, "no second answer: {:?}", h.out());
    }
    // quoted: answered, no round
    {
        let h = harness("quoted", Steer::Taken, &["NO_REPLY", "doppione"], 60);
        let first = h.first_turn_starts().await;
        h.joins("è già online?").await;
        h.says(first, "> è già online?\nSì.").await;
        h.finish().await;
        assert_eq!((h.opened().len(), h.out().len()), (1, 1), "{:?} {:?}", h.opened(), h.out());
    }
    // the turn runs out of time after its heads-up
    {
        let h = harness("late", Steer::Taken, &["NO_REPLY", "Sì, è online."], 3);
        let first = h.first_turn_starts().await;
        h.says(first, "Ci lavoro.").await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        h.joins("è già online?").await;
        wait_for("the extra round", || h.opened().len() == 2).await;
        h.finish().await;
        assert_eq!(h.out().len(), 2, "the heads-up and the answer: {:?}", h.out());
    }
}

/// 3. Two questions that had entered the turn go back to the queue: merged, their key would change and Topics would take
/// them for a new message.
#[tokio::test(flavor = "multi_thread")]
async fn questions_that_entered_a_turn_are_not_merged_and_asked_from_scratch() {
    let _one = ONE_AT_A_TIME.lock().await;
    let h = harness("merged", Steer::Lost, &["Sì, è online e la mail è partita.", "risposta doppia"], 60);
    h.first_turn_starts().await;
    h.joins("è già online?").await;
    h.joins("la mail è partita?").await;
    h.finish().await;
    assert_eq!(h.opened().len(), 1, "nothing new for Topics: {:?}", h.opened());
    assert_eq!(h.out().len(), 1, "one answer: {:?}", h.out());
}

/// 4. A request or a voice note without «?» in a merged turn gets the extra round; a bare confirmation does not.
#[tokio::test(flavor = "multi_thread")]
async fn a_merged_request_without_a_question_mark_is_not_left_in_silence() {
    let _one = ONE_AT_A_TIME.lock().await;
    for (name, texts, media, rounds) in [
        ("request", ["cambia anche il titolo", "e togli il banner"], vec![], 1),
        ("voice", ["ok", "perfetto"], vec!["/tmp/nota.ogg".to_string()], 1),
        ("confirm", ["ok perfetto", "grazie, a domani 👍"], vec![], 0),
    ] {
        let h = harness(name, Steer::Refused, &["fatto", "NO_REPLY", "Cambio il titolo adesso."], 60);
        h.first_turn_starts().await;
        h.owner(texts[0]);
        h.owner_with(texts[1], media);
        wait_for("both wait behind the turn", || h.took.lock().unwrap().steered >= 1).await;
        h.finish().await;
        assert_eq!(h.opened().len(), 2 + rounds, "{name}: {:?}", h.opened());
        assert_eq!(h.out().len(), 1 + rounds, "{name}: {:?}", h.out());
    }
}

/// 1, the loss: two messages, two real turns, both close with «Fatto.». The second ran on its own: it did not join the
/// first, so the same words are its own answer.
#[tokio::test(flavor = "multi_thread")]
async fn the_same_words_from_two_turns_are_two_answers() {
    let _one = ONE_AT_A_TIME.lock().await;
    let h = harness("alone", Steer::Alone, &["Fatto."], 60);
    h.first_turn_starts().await;
    h.gates.hold.store(true, Ordering::SeqCst);
    h.owner("togli il banner");
    wait_for("the second message runs on its own", || h.opened().len() == 2).await;
    h.gates.release.store(true, Ordering::SeqCst);
    wait_for("the first answer", || h.out().len() == 1).await;
    h.gates.hold.store(false, Ordering::SeqCst);
    h.queue.idle().await;
    assert_eq!(h.out().len(), 2, "two answers: {:?}", h.out());
}

/// 2, the loss: the answer left as an edit of the draft, which rings for nobody. The copy that rings is not a repeat.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_written_as_an_edit_does_not_stop_the_message_that_rings() {
    let _one = ONE_AT_A_TIME.lock().await;
    let h = harness("edit", Steer::Lost, &["Sì, è online."], 60);
    h.first_turn_starts().await;
    h.joins("è già online?").await;
    h.gates.draft.store(true, Ordering::SeqCst);
    wait_for("the draft in the chat", || !h.texts("SELECT what FROM log WHERE what = 'avanzamento'").is_empty()).await;
    h.finish().await;
    assert!(h.channel.edited.load(Ordering::SeqCst) > 0, "the final text went into the draft");
    assert_eq!(h.out().len(), 2, "the edit and a new message: {:?}", h.out());
}

/// 3, the loss: the first copy never reached the chat, so the second one has to be sent.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_whose_delivery_failed_is_sent_again() {
    let _one = ONE_AT_A_TIME.lock().await;
    for (name, permanent) in [("refused", true), ("offline", false)] {
        let h = harness_on(name, Steer::Lost, &["Sì, è online."], 60, Delivers { refuses: Some(permanent), ..Default::default() });
        h.first_turn_starts().await;
        h.joins("è già online?").await;
        h.finish().await;
        assert_eq!(h.out().len(), 2, "{name}: the failed copy and a new one: {:?}", h.out());
    }
}

/// 4. A final text thrown away as a repeat answers nothing: a question that reached that run is still waiting.
#[tokio::test(flavor = "multi_thread")]
async fn a_repeated_final_text_does_not_close_a_question_that_came_after_it() {
    let _one = ONE_AT_A_TIME.lock().await;
    let h = harness("later", Steer::LostThenTaken, &["Sì, è online.", "La mail è partita."], 60);
    h.first_turn_starts().await;
    h.joins("è già online?").await;
    h.gates.hold.store(true, Ordering::SeqCst);
    h.gates.release.store(true, Ordering::SeqCst);
    wait_for("the question is read back by its key", || !h.texts("SELECT what FROM log WHERE what = 'messaggio_nel_turno_esito'").is_empty()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    h.joins("la mail è partita?").await;
    h.finish().await;
    assert_eq!(h.opened().len(), 2, "one extra round: {:?}", h.opened());
    assert!(h.opened()[1].contains("la mail è partita?"), "about the later question: {}", h.opened()[1]);
    assert_eq!(h.out().len(), 2, "both questions answered: {:?}", h.out());
}

/// 5. A long question reaches the extra round whole, whether something left after it or not.
#[tokio::test(flavor = "multi_thread")]
async fn a_long_question_reaches_the_extra_round_whole() {
    let _one = ONE_AT_A_TIME.lock().await;
    let long = format!("{}e la mail è partita?", "controlla il sito e il titolo ".repeat(40));
    for (name, sent_before) in [("long-before", true), ("long-after", false)] {
        let h = harness(name, Steer::Taken, &["NO_REPLY", "Sì."], 60);
        let first = h.first_turn_starts().await;
        if sent_before {
            h.says(first, "Ci lavoro.").await;
            tokio::time::sleep(Duration::from_millis(20)).await;
            h.joins(&long).await;
        } else {
            h.joins(&long).await;
            h.says(first, "Il sito è a posto.").await;
        }
        h.finish().await;
        assert!(h.opened()[1].contains(&long), "{name}: {}", h.opened()[1]);
    }
}
