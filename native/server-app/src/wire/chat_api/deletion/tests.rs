//! The cases of `server/routes/delete-chat.test.ts`, through the routes. Fake data only.
//!
//! @covers CHAT-DELETE-01

use std::path::Path;

use axum::body::Body;
use axum::handler::Handler;
use axum::http::Request;
use axum::routing::any_service;
use topics_server_chat::turn::shared_message_blob::encode_col;
use topics_server_core::rusqlite::params;
use topics_server_core::Caller;
use topics_server_system_around::security::person_key::PersonKeys;

use super::*;

const PERSON: [(&str, &str); 2] = [("origin", "http://t.test"), ("x-topics-action-origin", "interface")];
const STAMP: &str = "1700000000000";

fn file(path: PathBuf, content: &str) -> PathBuf {
    std::fs::create_dir_all(path.parent().expect("parent")).expect("folder");
    std::fs::write(&path, content).expect("file");
    path
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

struct Fixture {
    app: Arc<App>,
    secret: String,
    mine: PathBuf,
    shared: PathBuf,
    shot: PathBuf,
    transcripts: [PathBuf; 3],
    cards: PathBuf,
    topic_memory: PathBuf,
}

/// `gone` is deleted, `kept` shares a file with it, `child` was born from it.
async fn fixture(name: &str) -> Fixture {
    let app = crate::wire::nodes::test_app(&format!("deletion-{name}"));
    let root = app.ctx.home.clone();
    app.services.put(Arc::new(PersonKeys::new(root.clone(), None, None)));
    // Nothing of the machine that runs the test: every folder is inside `root`.
    let folders = Folders {
        files: FileRoots { uploads: root.join("uploads"), context: root.join("context-files"), media: vec![root.join("media")], home: root.clone() },
        topic_memory: root.join("memory"),
        legacy_sessions: root.join("sessions"),
        legacy_messages: root.join("messages"),
        topics_home: root.clone(),
        transcripts: TranscriptHomes { claude: vec![root.join("claude")], codex: root.join("codex"), jcode: root.join("jcode"), keeper: None },
    };
    let places = Places { folders, engine_home: root.join("engine"), claude_projects: root.join("claude/projects") };
    app.services.swap(Arc::new(Deletions { tokens: Mutex::default(), running: Mutex::default(), places }));

    let secret = format!("SECRET-{name}-needle");
    let (old, session) = ("22222222-2222-2222-2222-222222222222", "11111111-1111-1111-1111-111111111111");
    let mine = file(root.join(format!("uploads/{STAMP}-mine-file.txt")), &secret);
    let shared = file(root.join(format!("uploads/{STAMP}-shared-file.txt")), "shared");
    let shot = file(root.join(format!("media/agent-screenshots/{STAMP}-gone-abc123.jpg")), "x");
    let projects = root.join("claude/projects/-p");
    let transcripts = [
        file(projects.join(format!("{old}.jsonl")), &secret),
        file(projects.join(format!("{session}.jsonl")), &secret),
        file(projects.join(format!("{session}/tool-results/a.txt")), &secret),
    ];
    let cards = root.join("claude/projects/-cards/memory");
    file(cards.join("born.md"), &format!("---\nname: born\nmetadata:\n  originSessionId: {old}\n---\n{secret}\n"));
    file(cards.join("born2.md"), &format!("---\nname: born2\noriginSessionId: {session}\n---\nbody\n"));
    file(cards.join("unknown.md"), "---\nname: unknown\n---\nbody\n");
    file(cards.join("MEMORY.md"), "- [born](born.md) secret\n- [born2](born2.md)\n- [unknown](unknown.md)\n");
    let topic_memory = file(root.join("memory/gone.md"), &secret);

    let f = Fixture { app, secret, mine, shared, shot, transcripts, cards, topic_memory };
    f.write(move |db| {
        for (id, parent) in [("gone", None), ("kept", None), ("child", Some("gone"))] {
            db.execute(
                "INSERT INTO topics (id, name, slug, session_key, parent_id, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, ?2, 'x', 'x')",
                params![id, parent],
            )?;
        }
        for claude in [old, session] {
            db.execute(
                "INSERT OR REPLACE INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES ('topic:gone', ?, 'x', 'x')",
                [claude],
            )?;
        }
        Ok(())
    })
    .await;
    f.says("gone", "user", &format!("[Attached file: {}]\n[Attached file: {}]\n{}", text(&f.mine), text(&f.shared), f.secret), &json!([])).await;
    f.says("gone", "assistant", &format!("done {}", f.secret), &json!([])).await;
    f.says("kept", "user", &format!("also {}", text(&f.shared)), &json!([])).await;
    f
}

impl Fixture {
    async fn write<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> T {
        self.app.ctx.db.write(change).await.expect("write")
    }

    async fn says(&self, chat: &str, role: &'static str, content: &str, calls: &Value) {
        let (key, content, calls) = (format!("topic:{chat}"), content.to_string(), calls.to_string());
        self.write(move |db| {
            db.execute(
                "INSERT INTO messages (id, session_key, role, content, tool_calls, timestamp, sort_order)
                 SELECT 'm' || (COALESCE(MAX(rowid), 0) + 1), ?1, ?2, ?3, ?4, 'x', COUNT(*) FROM messages",
                params![key, role, content, calls],
            )
        })
        .await;
    }

    async fn count(&self, sql: &'static str) -> i64 {
        self.app.ctx.db.read(move |db| db.query_row(sql, [], |r| r.get(0))).await.expect("count")
    }

    async fn call(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<Value>) -> (u16, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut request = request.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).expect("request");
        request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
        let router = self.app.router().with_state(self.app.ctx.clone());
        let response = Handler::call(any_service(router), request, ()).await;
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 24).await.expect("body");
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn survey(&self) -> Value {
        let (status, said) = self.call("GET", "/api/topics/gone/deletion", &PERSON, None).await;
        assert_eq!(status, 200, "{said}");
        said
    }

    /// The confirmation as the dialog builds it: the survey, then the files.
    async fn preview(&self) -> Value {
        let mut shown = self.survey().await;
        let path = format!("/api/topics/gone/deletion/files?token={}", shown["token"].as_str().expect("token"));
        let (status, files) = self.call("GET", &path, &PERSON, None).await;
        assert_eq!(status, 200, "{files}");
        for list in ["files", "sharedFiles"] {
            let mut names: Vec<String> = serde_json::from_value(files[list].clone()).expect("names");
            names.sort();
            shown[list] = json!(names);
        }
        shown
    }

    async fn remove(&self, body: Value) -> (u16, Value) {
        self.call("POST", "/api/topics/gone/deletion", &PERSON, Some(body)).await
    }

    /// Asks, confirms and expects it done.
    async fn delete(&self) {
        let token = self.preview().await["token"].clone();
        assert_eq!(self.remove(json!({ "token": token })).await, (200, json!({ "ok": true })));
        assert_eq!(self.chats().await, 0);
    }

    async fn chats(&self) -> i64 {
        self.count("SELECT COUNT(*) FROM topics WHERE id = 'gone'").await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_person_can_ask_and_only_with_the_token_of_a_fresh_confirmation() {
    let f = fixture("person").await;
    let token = f.preview().await["token"].clone();
    let refused: [&[(&str, &str)]; 4] = [
        &[],
        &[PERSON[0], PERSON[1], ("x-topics-agent", "nightly")],
        &[PERSON[0], PERSON[1], ("x-topics-session-token", "aaaa")],
        &[PERSON[0], PERSON[1], ("x-topics-session-key", "topic%3Ax")],
    ];
    for headers in refused {
        let (status, said) = f.call("POST", "/api/topics/gone/deletion", headers, Some(json!({ "token": token }))).await;
        assert_eq!((status, &said["code"]), (403, &json!("person_only")), "{headers:?}");
    }
    let (status, said) = f.remove(json!({ "token": "nope" })).await;
    assert_eq!((status, &said["code"]), (409, &json!("confirmation_required")));
    assert_eq!(f.call("GET", "/api/topics/nobody/deletion", &PERSON, None).await.0, 404);
    assert!(f.chats().await == 1 && f.mine.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn everything_of_the_chat_goes_what_others_use_stays_only_the_ticked_card_leaves() {
    let f = fixture("everything").await;
    f.write(|db| {
        db.execute("INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('w', 'topic:gone', 'file', '/tmp/x', '2099-01-01', 'x')", [])
    })
    .await;
    let shown = f.preview().await;
    assert_eq!((&shown["messages"], &shown["childChats"], &shown["openCards"]), (&json!(2), &json!(1), &json!([])));
    assert_eq!(shown["files"], json!([format!("{STAMP}-gone-abc123.jpg"), "mine-file.txt"]));
    assert_eq!(shown["sharedFiles"], json!(["shared-file.txt"]));
    let mut born: Vec<&str> = shown["memoryCards"].as_array().expect("cards").iter().filter_map(|c| c["file"].as_str()).collect();
    born.sort_unstable();
    assert_eq!(born, ["born.md", "born2.md"]);

    let card = |file: &str| json!({ "storeId": "project:-cards", "file": file });
    let body = json!({ "token": shown["token"], "cards": [card("born.md"), card("unknown.md")] });
    assert_eq!(f.remove(body.clone()).await, (200, json!({ "ok": true })));

    assert_eq!(f.chats().await, 0);
    let found = f.call("POST", "/api/search", &[], Some(json!({ "query": f.secret }))).await;
    assert_eq!(found.1["results"], json!([]));
    for path in f.transcripts.iter().chain([&f.mine, &f.shot, &f.topic_memory, &f.cards.join("born.md")]) {
        assert!(!path.exists(), "{path:?} is still there");
    }
    // Not ticked, and a card with no recorded origin even when named.
    for path in [&f.shared, &f.cards.join("born2.md"), &f.cards.join("unknown.md")] {
        assert!(path.exists(), "{path:?} is gone");
    }
    assert_eq!(std::fs::read_to_string(f.cards.join("MEMORY.md")).expect("index"), "- [born2](born2.md)\n- [unknown](unknown.md)\n");
    // Not even in the freed pages of the database file.
    let database = f.app.ctx.db.read(|db| Ok(db.path().map(str::to_string))).await.expect("path").expect("on disk");
    let bytes = std::fs::read(database).expect("database");
    assert!(!bytes.windows(f.secret.len()).any(|w| w == f.secret.as_bytes()));

    // A wait left behind would wake a chat that is gone.
    assert_eq!(f.count("SELECT COUNT(*) FROM local_waits").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM topics WHERE id = 'child' AND parent_id IS NULL").await, 1);
    assert_eq!(f.count("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:kept'").await, 1);
    // A late write does not bring it back.
    f.says("gone", "assistant", "late", &json!([])).await;
    assert_eq!(f.count("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:gone'").await, 0);
    let late = json!({ "sessionKey": "topic:gone", "messages": [{ "role": "user", "content": "late" }] });
    let (status, said) = f.call("POST", "/api/chat", &PERSON, Some(late)).await;
    assert_eq!((status, &said["code"]), (410, &json!("chat_deleted")));
    assert_eq!(f.remove(body).await.0, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_the_chat_only_names_stays() {
    let f = fixture("names").await;
    let media = f.app.ctx.home.join("media");
    let [downloaded, logo, photo, written] =
        ["price-list-downloaded.pdf", "company-logo.png", "photo-of-another-chat.jpg", "report-written-here.md"].map(|name| file(media.join(name), "x"));
    f.says("gone", "user", &format!("use the logo {} and the photo {}", text(&logo), text(&photo)), &json!([])).await;
    let calls = json!([
        { "id": "1", "name": "Bash", "args": { "command": format!("curl -o {}", text(&downloaded)) }, "status": "success", "result": text(&downloaded) },
        { "id": "2", "name": "Write", "args": { "file_path": text(&written), "content": "x" }, "status": "success", "result": "ok" },
        { "id": "3", "name": "Write", "args": { "file_path": text(&logo), "content": "x" }, "status": "error" },
    ]);
    f.says("gone", "assistant", "done", &calls).await;
    f.delete().await;
    assert!([&downloaded, &logo, &photo].iter().all(|p| p.exists()));
    assert!(!written.exists() && !f.mine.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_another_chat_names_only_in_a_tool_result_stays() {
    let f = fixture("results").await;
    let uploads = f.app.ctx.home.join("uploads");
    let [short, long] = ["in-a-result.txt", "in-a-long-output.txt"].map(|name| file(uploads.join(format!("{STAMP}-{name}")), "x"));
    f.says("gone", "user", &format!("[Attached file: {}]\n[Voice message: /uploads/{STAMP}-in-a-long-output.txt]", text(&short)), &json!([])).await;
    f.says("kept", "assistant", "done", &json!([{ "id": "1", "name": "Bash", "status": "success", "result": format!("saved {}", text(&short)) }])).await;
    // The long output of a tool is moved out of its message, compressed.
    let output = json!({ "t": { "result": format!("{}{}", "a line of output\n".repeat(2000), text(&long)) } }).to_string();
    f.write(move |db| {
        db.execute("INSERT INTO message_tool_outputs (message_id, body) SELECT id, ? FROM messages WHERE session_key = 'topic:kept' LIMIT 1", params![encode_col(Some(&output))])
    })
    .await;
    assert_eq!(f.preview().await["sharedFiles"], json!(["in-a-long-output.txt", "in-a-result.txt", "shared-file.txt"]));
    f.delete().await;
    assert!(short.exists() && long.exists() && !f.mine.exists());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_linked_folder_does_not_lead_out_of_the_owned_ones() {
    let f = fixture("links").await;
    let root = f.app.ctx.home.clone();
    let outside = file(root.join("elsewhere/precious-document.txt"), "x");
    std::os::unix::fs::symlink(root.join("elsewhere"), root.join("uploads/linked")).expect("link");
    let climbing = root.join("uploads/../elsewhere/precious-document.txt");
    let attached = format!("[Attached file: {}]\n[Attached file: {}]", text(&root.join("uploads/linked/precious-document.txt")), text(&climbing));
    f.says("gone", "user", &attached, &json!([])).await;
    f.delete().await;
    assert!(outside.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_files_are_listed_before_anything_can_be_confirmed_and_no_other_file_goes() {
    let f = fixture("listed").await;
    let token = f.survey().await["token"].clone();
    let (status, said) = f.remove(json!({ "token": token })).await;
    assert_eq!((status, &said["code"]), (409, &json!("confirmation_required")));

    let listed = f.preview().await;
    // Attached after the list was shown: nobody confirmed it.
    let late = file(f.app.ctx.home.join(format!("uploads/{STAMP}-late-file.txt")), "x");
    f.says("gone", "user", &format!("[Attached file: {}]", text(&late)), &json!([])).await;
    assert_eq!(f.remove(json!({ "token": listed["token"] })).await.0, 200);
    assert!(!f.mine.exists() && late.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_open_card_of_the_chat_is_named_by_the_confirmation() {
    let f = fixture("card").await;
    f.write(|db| {
        db.execute(
            "INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c', 'p', 'Fix the quote', 'in_progress', 'gone', 'x', 'x')",
            [],
        )
    })
    .await;
    assert_eq!(f.survey().await["openCards"], json!(["Fix the quote"]));
    f.write(|db| db.execute("UPDATE tasks SET status = 'done' WHERE id = 'c'", [])).await;
    assert_eq!(f.survey().await["openCards"], json!([]));
    f.delete().await;
    assert_eq!(f.count("SELECT COUNT(*) FROM tasks WHERE id = 'c' AND assigned_topic_id IS NULL").await, 1);
}

/// One worker: a scan on it would let nothing else through.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn the_scan_of_the_files_lets_the_server_answer_meanwhile() {
    let f = Arc::new(fixture("scan").await);
    f.write(|db| {
        db.execute(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
             INSERT INTO messages (id, session_key, role, content, timestamp, sort_order)
             SELECT 'filler-' || i, 'topic:kept', 'assistant', printf('%.*c', 140000, 'x'), 'x', 100 + i FROM n",
            [],
        )
    })
    .await;
    // Unnamed elsewhere, so the scan reads to the end.
    let scan = tokio::spawn({
        let f = f.clone();
        async move { f.preview().await }
    });
    let mut answered = 0;
    while !scan.is_finished() {
        assert_eq!(f.call("GET", "/api/topics/kept", &[], None).await.0, 200);
        answered += 1;
    }
    assert_eq!(scan.await.expect("scan")["sharedFiles"], json!(["shared-file.txt"]));
    assert!(answered > 2, "{answered} answers during the scan");
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_person_key_registered_deleting_needs_the_signature() {
    use base64::Engine;
    let f = fixture("signature").await;
    let token = f.preview().await["token"].clone();
    let key = ed25519_dalek::SigningKey::from_bytes(&[7; 32]).verifying_key().to_bytes();
    std::fs::write(f.app.ctx.home.join("person-key.pub"), base64::engine::general_purpose::STANDARD.encode(key)).expect("key");
    let (status, said) = f.remove(json!({ "token": token })).await;
    assert_eq!((status, &said["code"]), (403, &json!("person_only")));
    assert!(f.chats().await == 1 && f.mine.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_piece_that_will_not_go_is_named_and_the_chat_is_not_reported_deleted() {
    let f = fixture("stuck").await;
    let index = file(f.app.ctx.home.join("sessions/sessions.json"), "{ not json");
    let token = f.preview().await["token"].clone();
    let (status, said) = f.remove(json!({ "token": token })).await;
    std::fs::write(index, "{}").expect("index");
    assert_eq!((status, &said["code"]), (500, &json!("delete_incomplete")));
    let parts: Vec<&Value> = said["failures"].as_array().expect("failures").iter().map(|x| &x["part"]).collect();
    assert_eq!(parts, ["search"]);
    // What already went is said, and so is what is still there.
    assert_eq!((&said["removed"], &said["remaining"], &said["archived"]), (&json!(["files", "transcript", "memory"]), &json!(["database"]), &json!(false)));
    assert_eq!(f.count("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:gone'").await, 2);
    // Asked again once the cause is gone, it goes through.
    f.delete().await;
}
