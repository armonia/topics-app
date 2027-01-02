// A confirmation shown in the thread a turn opened (22/12, turn 1002481). Its key is the main channel, so the owner's
// «sì» written in the thread found nothing and became a turn of its own. An hour later Topics restarted with the turn
// alive: for a few seconds the call read as running, the question was forgotten and then sent to the chat again.
mod steer_fake;

use jarvis_channels::channel::Inbound;
use serde_json::{Value, json};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use steer_fake::{env_at, read_request, texts, wait_for};

/// What the fake Topics shows for the first turn, and what the service sent back to it.
#[derive(Default)]
struct Topics {
    // (tool call id, status, question) of the one call of the first turn
    call: Mutex<(String, String, String)>,
    answers: Mutex<Vec<(String, String)>>,
    aborts: Mutex<usize>,
    release: AtomicBool,
}

fn fake(t: Arc<Topics>) -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (chats, turns) = (Arc::new(Mutex::new(0)), Arc::new(Mutex::new(0)));
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let (t, chats, turns) = (Arc::clone(&t), Arc::clone(&chats), Arc::clone(&turns));
            std::thread::spawn(move || {
                let (first, _, body) = read_request(&mut stream);
                let body: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let reply = |stream: &mut std::net::TcpStream, out: Value| {
                    let out = out.to_string();
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}", out.len());
                };
                if first.starts_with("POST /api/topics") {
                    let mut n = chats.lock().unwrap();
                    *n += 1;
                    return reply(&mut stream, json!({"id": format!("c{n}"), "sessionKey": format!("sk{n}")}));
                }
                if first.starts_with("POST /api/chat/tool-response") {
                    let id = body["toolCallId"].as_str().unwrap_or("").to_string();
                    let label = body["response"]["answers"].as_object().and_then(|a| a.values().next()).and_then(Value::as_str).unwrap_or("").to_string();
                    t.answers.lock().unwrap().push((id, label));
                    return reply(&mut stream, json!({}));
                }
                if first.starts_with("POST /api/chat/abort") {
                    *t.aborts.lock().unwrap() += 1;
                    return reply(&mut stream, json!({}));
                }
                if first.starts_with("POST /api/chat ") {
                    let n = {
                        let mut n = turns.lock().unwrap();
                        *n += 1;
                        *n
                    };
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"turn\":{{\"messageId\":\"a{n}\"}}}}\n\n");
                    let _ = stream.flush();
                    while n == 1 && !t.release.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    let _ = write!(stream, "data: {}\n\ndata: [DONE]\n\n", json!({"choices": [{"delta": {"content": "fatto"}}]}));
                    return;
                }
                if let Some(rest) = first.split("/messages/a").nth(1) {
                    let n: usize = rest.split(' ').next().and_then(|s| s.parse().ok()).unwrap_or(0);
                    if n != 1 || t.release.load(Ordering::SeqCst) {
                        return reply(&mut stream, json!({"message": {"id": format!("a{n}"), "role": "assistant", "partial": false, "endReason": "done", "content": "fatto"}}));
                    }
                    let (id, status, question) = t.call.lock().unwrap().clone();
                    let call = json!({"id": id, "name": "google_call", "args": {}, "status": status,
                        "userInputSchema": {"questions": [{"question": question, "options": [{"label": "Conferma"}, {"label": "Annulla"}]}]}});
                    return reply(&mut stream, json!({"message": {"id": "a1", "role": "assistant", "partial": true, "blocks": [{"kind": "tool", "toolCall": call}]}}));
                }
                reply(&mut stream, json!({"messages": []}));
            });
        }
    });
    url
}

fn message(thread: Option<&str>, text: &str, id: &str) -> Inbound {
    Inbound {
        channel: "discord".into(),
        account: "default".into(),
        space: Some("1".into()),
        chat: "100".into(),
        category: None,
        thread: thread.map(Into::into),
        user: "7".into(),
        user_name: None,
        chat_title: None,
        chat_type: "group",
        text: text.into(),
        mentioned: true,
        mentions_others: false,
        from_bot: false,
        mention_ids: vec![],
        reply_to: None,
        quoted_text: None,
        cited_text: None,
        own: false,
        media: vec![],
        msg_id: Some(id.into()),
        reaction: None,
        seq: 0,
    }
}

/// Longer than one look of the turn at its answer in a channel that opens threads (8 s).
async fn one_look() {
    tokio::time::sleep(Duration::from_secs(9)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirmation_answers_from_its_thread_and_is_shown_once() {
    let topics = Arc::new(Topics::default());
    let url = fake(Arc::clone(&topics));
    let e = env_at("confirm-thread", &url, Arc::default());
    let show = |id: &str, status: &str, question: &str| *topics.call.lock().unwrap() = (id.into(), status.into(), question.into());
    let asked = || texts(&e.db, "SELECT text FROM outbox WHERE origin = 'conferma:1' ORDER BY id");
    let turns = || texts(&e.db, "SELECT text FROM turns ORDER BY id").len();
    let answers = || topics.answers.lock().unwrap().clone();
    let mut wrong: Vec<String> = Vec::new();

    show("t1", "waiting_for_input", "Condivido il foglio?");
    assert!(e.queue.receive(&message(None, "dai l'accesso a Simone", "m1")));
    wait_for("the question in the chat", || asked().len() == 1).await;
    // the outbox opens the thread and rewrites the rows with its id, as `threads::resolve` does
    for table in ["outbox", "turns"] {
        e.db.lock().unwrap().execute(&format!("UPDATE {table} SET thread = '555'"), []).unwrap();
    }

    // Topics restarts: the call reads as running until its next leg paints the question again
    show("t1", "running", "Condivido il foglio?");
    one_look().await;
    show("t1", "waiting_for_input", "Condivido il foglio?");
    one_look().await;
    if asked().len() != 1 {
        wrong.push(format!("after a restart the question was sent again: {}", asked().len()));
    }

    // the call ends with nobody answering, and the same question is asked by a new call
    show("t1", "error", "Condivido il foglio?");
    one_look().await;
    show("t2", "waiting_for_input", "Condivido il foglio?");
    one_look().await;
    if asked().len() != 1 {
        wrong.push(format!("an identical question was sent again: {}", asked().len()));
    }

    let before = turns();
    e.queue.receive(&message(Some("999"), "sì", "m2"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    if !answers().is_empty() || turns() != before + 1 {
        wrong.push(format!("a message of another thread answered the question: {:?}", answers()));
    }

    let before = turns();
    e.queue.receive(&message(Some("555"), "sì", "m3"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    if answers() != [("t2".to_string(), "Conferma".to_string())] || turns() != before {
        wrong.push(format!("«sì» in the thread did not reach the waiting call: {:?}, new turns {}", answers(), turns() - before));
    }
    show("t2", "success", "Condivido il foglio?");
    one_look().await;

    // a different question is always shown; any other text in the thread cancels it and is a turn of its own
    let sent = asked().len();
    show("t3", "waiting_for_input", "Cancello il thread?");
    one_look().await;
    if asked().len() != sent + 1 {
        wrong.push(format!("a different question was not shown: {:?}", asked()));
    }
    e.db.lock().unwrap().execute("UPDATE outbox SET thread = '555'", []).unwrap();
    topics.answers.lock().unwrap().clear();
    let before = turns();
    e.queue.receive(&message(Some("555"), "quale thread?", "m4"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    if answers() != [("t3".to_string(), "Annulla".to_string())] || turns() != before + 1 {
        wrong.push(format!("other text in the thread did not cancel the question: {:?}", answers()));
    }
    show("t3", "error", "Cancello il thread?");

    e.queue.receive(&message(Some("555"), "stop", "m5"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    if *topics.aborts.lock().unwrap() != 1 {
        wrong.push("«stop» in the thread did not stop the turn".into());
    }

    topics.release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    assert!(wrong.is_empty(), "{wrong:#?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
