use chrono::{SecondsFormat, Utc};
use jarvis_channels::card::Topics;
use jarvis_channels::card_reply::flush_with;
use jarvis_channels::channel::Inbound;
use jarvis_channels::outbox::Outbox;
use jarvis_channels::rules::Rules;
use jarvis_channels::store;
use jarvis_channels::threads::{self, Opened};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const GUILD: &str = "100000000000000001";
const CHANNEL: &str = "100000000000000002";
const THREAD: &str = "100000000000000003";
const OTHER_THREAD: &str = "100000000000000004";
const OWNER: &str = "100000000000000005";
const GUEST: &str = "100000000000000006";
const PROJECT: &str = "example-project";
const TASK: &str = "42811a7f-d5a3-4eea-8616-f68077635e2d";
const ASSIGNED_TOPIC: &str = "ae84d567-b746-4426-8c76-b39a58e81617";
const DISCORD_EPOCH: i64 = 1_420_070_400_000;

fn message(at: i64, user: &str, thread: &str, text: &str) -> Inbound {
    let id = (at - DISCORD_EPOCH) << 22;
    Inbound {
        channel: "discord".into(),
        account: "default".into(),
        space: Some(GUILD.into()),
        chat: CHANNEL.into(),
        thread: Some(thread.into()),
        user: user.into(),
        chat_type: "group",
        text: text.into(),
        msg_id: Some(id.to_string()),
        ..Default::default()
    }
}

fn read_request(stream: &mut TcpStream) -> (String, String, Vec<u8>) {
    let mut reader = BufReader::new(stream);
    let mut first = String::new();
    reader.read_line(&mut first).unwrap();
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap().to_string();
    let path = parts.next().unwrap().to_string();
    let mut size = 0;
    loop {
        let mut line = String::new();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                size = value.trim().parse().unwrap();
            }
        }
    }
    let mut body = vec![0; size];
    reader.read_exact(&mut body).unwrap();
    (method, path, body)
}

fn fake_topics(task: Value) -> (Topics, Arc<Mutex<Vec<Value>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let posts: Arc<Mutex<Vec<Value>>> = Arc::default();
    let recorded = posts.clone();
    std::thread::spawn(move || {
        let mut task = task;
        let detail = format!("/api/boards/{PROJECT}/tasks/{TASK}");
        let comments = format!("{detail}/comments");
        for mut stream in listener.incoming().flatten() {
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let (method, path, body) = read_request(&mut stream);
            let (status, reply) = match method.as_str() {
                "GET" if path.split('?').next() == Some("/api/all-boards/tasks") => {
                    ("200 OK", json!({"tasks": [task]}))
                }
                "GET" if path == detail => {
                    let comments = recorded.lock().unwrap();
                    let comments: Vec<_> = comments.iter().map(|post| json!({
                        "content": post["content"], "origin": "api", "createdAt": Utc::now().to_rfc3339(),
                    })).collect();
                    ("200 OK", json!({"task": task, "comments": comments}))
                }
                "GET" if path == format!("/api/all-boards/tasks/{TASK}") => ("200 OK", json!({"task": task})),
                "POST" if path == comments => {
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    if body["quiet"] == false {
                        task["status"] = json!("todo");
                    }
                    recorded.lock().unwrap().push(body);
                    ("201 Created", json!({"id": "comment-1", "delivery": "queued"}))
                }
                _ => ("404 Not Found", json!({"error": "unexpected request"})),
            };
            let reply = reply.to_string();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len(),
            ).unwrap();
        }
    });
    (Topics::new(base, "test-token".into(), PROJECT), posts)
}

#[test]
fn linked_thread_and_punto_share_one_reply_per_question() {
    let home = std::env::temp_dir().join(format!("card-reply-test-{}", jarvis_channels::compat::uuid()));
    std::fs::create_dir(&home).unwrap();
    struct Scratch<'a>(&'a Path);
    impl Drop for Scratch<'_> {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0);
        }
    }
    let _scratch = Scratch(&home);
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap();
    let thread_link = format!("https://discord.com/channels/{GUILD}/{THREAD}");
    for channel in ["discord", "discord:secondary"] {
        threads::record(
            &db,
            channel,
            CHANNEL,
            &threads::marker("Review question", Some(TASK)),
            "test",
            &Opened { thread: THREAD.into(), link: thread_link.clone() },
        );
    }
    let rooms = Arc::new(Outbox::writer(db.clone()));
    let rules = Rules { owners: vec![format!("discord:{OWNER}")], ..Default::default() };
    let queue = TurnQueue::new(db.clone(), rooms, TurnConfig { cmd: vec![], max_seconds: 30 }, rules);
    let now = Utc::now();
    let asked = now - chrono::Duration::seconds(1);
    let reviewed = asked.to_rfc3339_opts(SecondsFormat::Millis, true);
    let task = json!({
        "id": TASK, "projectId": PROJECT, "status": "review", "humanAsk": "Which option should we use?",
        "reviewAt": reviewed, "updatedAt": reviewed, "assignedTopicId": ASSIGNED_TOPIC,
    });
    let (topics, posts) = fake_topics(task.clone());

    queue.receive(&message(now.timestamp_millis() - 2, GUEST, THREAD, "Guest message"));
    queue.receive(&message(asked.timestamp_millis() - 1, OWNER, THREAD, "Older message"));
    queue.receive(&message(now.timestamp_millis() - 1, OWNER, OTHER_THREAD, "Other thread"));
    flush_with(&db, &home, &topics).unwrap();
    assert!(posts.lock().unwrap().is_empty(), "wrong author, time or thread");

    let answer = message(now.timestamp_millis(), OWNER, THREAD, "Use the second option.");
    queue.receive(&answer);
    flush_with(&db, &home, &topics).unwrap();
    flush_with(&db, &home, &topics).unwrap();
    let copy = Inbound { account: "secondary".into(), ..answer.clone() };
    queue.receive(&copy);
    flush_with(&db, &home, &topics).unwrap();

    {
        let comments = posts.lock().unwrap();
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0]["quiet"], false);
        let content = comments[0]["content"].as_str().unwrap();
        assert!(content.contains(&answer.text), "{content}");
        let link = format!("{thread_link}/{}", answer.msg_id.unwrap());
        assert!(content.contains(&link), "{content}");
    }

    let send_punto = |receipt: &str| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_jarvis-channels"))
            .env("JARVIS_CHANNELS_HOME", &home)
            .args(["card-reply", TASK, receipt, &now.timestamp_millis().to_string()])
            .stdin(Stdio::piped())
            .spawn().unwrap();
        command.stdin.take().unwrap().write_all(answer.text.as_bytes()).unwrap();
        assert!(command.wait().unwrap().success());
    };
    send_punto("later-receipt");
    flush_with(&db, &home, &topics).unwrap();
    assert_eq!(posts.lock().unwrap().len(), 1, "Punto repeats the Discord reply");

    let (topics, posts) = fake_topics(task);
    send_punto("first-receipt");
    flush_with(&db, &home, &topics).unwrap();
    send_punto("first-receipt");
    queue.receive(&message(now.timestamp_millis() + 1, OWNER, THREAD, &answer.text));
    flush_with(&db, &home, &topics).unwrap();
    let comments = posts.lock().unwrap();
    assert_eq!(comments.len(), 1, "Discord or the same receipt repeats the Punto reply");
    assert_eq!(comments[0]["content"], "Risposta dal Punto:\nUse the second option.\n\nRiferimento Punto: first-receipt");
}
