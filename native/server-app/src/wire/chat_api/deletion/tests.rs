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
use topics_server_worktrees::api::{CardCloser, CloseWaits};
use topics_server_worktrees::cleanup::stand_in::{ScriptedHost, StandIn};

use super::*;

mod watched_counts;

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
    fixture_with(name, None).await
}

async fn fixture_with(name: &str, trash: Option<TrashDoor>) -> Fixture {
    let app = crate::wire::nodes::test_app(&format!("deletion-{name}"));
    let root = app.ctx.home.clone();
    app.services.put(Arc::new(PersonKeys::new(root.clone(), None, None)));
    // Nothing of the machine that runs the test: every folder is inside `root`.
    let folders = Folders {
        files: FileRoots { uploads: root.join("uploads"), context: root.join("context-files"), media: vec![root.join("media")], home: root.clone(), startup: root.join("launch-agents"), channels: root.join("engine") },
        topic_memory: root.join("memory"),
        legacy_sessions: root.join("sessions"),
        legacy_messages: root.join("messages"),
        topics_home: root.clone(),
        transcripts: TranscriptHomes { claude: vec![root.join("claude")], codex: root.join("codex"), jcode: root.join("jcode"), keeper: None },
    };
    let places = Places { folders, engine_home: root.join("engine"), claude_projects: root.join("claude/projects"), trash };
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
            let mut names: Vec<String> =
                files[list].as_array().expect("files").iter().map(|f| f["name"].as_str().expect("name").to_string()).collect();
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
        { "id": "2", "name": "Write", "args": { "file_path": text(&written), "content": "x" }, "status": "success", "result": format!("File created successfully at: {}", text(&written)) },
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

/// Files the chat provably created.
async fn made(f: &Fixture, paths: &[PathBuf]) {
    let calls: Vec<Value> = paths
        .iter()
        .map(|path| {
            file(path.clone(), "x");
            json!({ "id": text(path), "name": "Write", "args": { "file_path": text(path) }, "status": "success", "result": format!("File created successfully at: {}", text(path)) })
        })
        .collect();
    f.says("gone", "assistant", "written", &json!(calls)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_the_chat_only_rewrote_stays() {
    let f = fixture("rewrote").await;
    let media = f.app.ctx.home.join("media/w");
    let [rewritten, native, codex, created, native_new] =
        ["rewritten.md", "native-rewrite.md", "codex-added.md", "created-here.md", "native-new.md"].map(|n| file(media.join(n), "x"));
    let call = |id: &str, name: &str, path: &Path, said: String| json!({ "id": id, "name": name, "args": { "file_path": text(path) }, "status": "success", "result": said });
    let calls = json!([
        call("1", "Write", &rewritten, format!("The file {} has been updated successfully.", text(&rewritten))),
        call("2", "write_file", &native, format!("scritto {} (1 byte)", text(&native))),
        call("3", "write", &codex, String::new()),
        call("4", "Write", &created, format!("File created successfully at: {}", text(&created))),
        call("5", "write_file", &native_new, format!("creato {} (1 byte)", text(&native_new))),
    ]);
    f.says("gone", "assistant", "done", &calls).await;
    f.delete().await;
    assert_eq!([&rewritten, &native, &codex, &created, &native_new].map(|p| p.exists()), [true, true, true, false, false]);
}

#[tokio::test(flavor = "multi_thread")]
async fn named_any_other_way_or_through_its_folder_a_file_stays() {
    let f = fixture("doubt").await;
    let media = f.app.ctx.home.join("media");
    let at = |path: &str| media.join(path);
    let dir = |path: &str| text(&media.join(path));
    let cases: [(&str, String); 10] = [
        ("by-folder/quarterly-figures.txt", format!("everything is in {}", dir("by-folder"))),
        ("by-star/monthly-figures.txt", format!("cp {}/*.txt /backup", dir("by-star"))),
        ("by-parent/deep/nested-figures.txt", format!("tar cf x.tar {}/", dir("by-parent"))),
        ("by-escape/nota spese.txt", "cat nota\\ spese.txt".into()),
        ("by-url/nota di credito.txt", "/open?f=nota%20di%20credito.txt".into()),
        ("by-accent/perche\u{301}-no.txt", "leggi perch\u{e9}-no.txt".into()),
        ("by-case/Offerta-Finale.TXT", "open offerta-finale.txt".into()),
        ("by-cd/a.txt", format!("cd {} && cat a.txt", dir("by-cd"))),
        ("by-relative/b.txt", "cat media/by-relative/b.txt".into()),
        ("c.txt", format!("cd {} && cat c.txt", text(&media))),
    ];
    let paths: Vec<PathBuf> = cases.iter().map(|(name, _)| at(name)).collect();
    let alone = at("nobody/never-named-elsewhere.txt");
    made(&f, &[paths.clone(), vec![alone.clone()]].concat()).await;
    let calls: Vec<Value> = cases.iter().enumerate().map(|(i, (_, said))| json!({ "id": i.to_string(), "name": "Bash", "args": { "command": said }, "status": "success" })).collect();
    f.says("kept", "assistant", "done", &json!(calls)).await;
    f.delete().await;
    assert_eq!(paths.iter().filter(|p| !p.exists()).collect::<Vec<_>>(), Vec::<&PathBuf>::new());
    assert!(!alone.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_goal_the_interface_state_a_memory_and_a_system_prompt_name_files_too() {
    let f = fixture("tables").await;
    let media = f.app.ctx.home.join("media/p");
    let paths = ["in-a-goal.txt", "in-ui-state.txt", "in-a-memory.txt", "in-a-prompt.txt"].map(|n| media.join(n));
    made(&f, &paths).await;
    f.write(|db| {
        db.execute("INSERT INTO topic_goals (id, topic_id, content, created_at) VALUES ('g', 'kept', 'ship in-a-goal.txt', 'x')", [])?;
        db.execute("INSERT INTO ui_state (key, value) VALUES ('tabs', '[\"in-ui-state.txt\"]')", [])?;
        db.execute("INSERT INTO memory (scope, topic_id, content, updated_at) VALUES ('global', '__global__', 'see in-a-memory.txt', 'x')", [])?;
        db.execute("UPDATE topics SET system_prompt = 'read in-a-prompt.txt first' WHERE id = 'kept'", [])
    })
    .await;
    f.delete().await;
    assert_eq!(paths.map(|p| p.exists()), [true; 4]);
}

/// A Trash of the test's own, which refuses `refused` and runs `meanwhile` as each file goes.
fn bin(home: PathBuf, meanwhile: impl Fn(&Path) -> Result<(), String> + Send + Sync + 'static) -> TrashDoor {
    let count = std::sync::atomic::AtomicUsize::new(0);
    Arc::new(move |path: &Path| {
        meanwhile(path)?;
        let n = count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        std::fs::create_dir_all(&home).and_then(|()| std::fs::rename(path, home.join(n.to_string()))).map_err(|e| e.to_string())
    })
}

/// Another chat names one of the pair while the other one is going: on a
/// connection of its own, as any other process would.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_named_while_the_deletion_runs_stays() {
    for (how, change) in [
        ("new-row", "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('late', 'topic:kept', 'user', ?, 'x', 999)"),
        ("changed-row", "UPDATE messages SET content = ? WHERE session_key = 'topic:kept'"),
    ] {
        let target: Arc<Mutex<Option<(String, [PathBuf; 2], Option<PathBuf>)>>> = Arc::default();
        let seen = target.clone();
        let trashed = std::env::temp_dir().join(format!("deletion-bin-{how}-{}", std::process::id()));
        let door = bin(trashed.clone(), move |path| {
            let mut state = lock(&seen);
            let Some((database, pair, spared)) = state.as_mut() else { return Ok(()) };
            if spared.is_none() && pair.iter().any(|p| p == path) {
                let other = pair.iter().find(|p| *p != path).expect("the other").clone();
                let name = other.file_name().expect("name").to_string_lossy().into_owned();
                let db = Connection::open(database).map_err(|e| e.to_string())?;
                db.execute(change, [format!("use {name}")]).map_err(|e| e.to_string())?;
                *spared = Some(other);
            }
            Ok(())
        });
        let f = fixture_with(&format!("race-{how}"), Some(door)).await;
        let pair = [format!("first-of-{how}.txt"), format!("second-of-{how}.txt")].map(|n| f.app.ctx.home.join("media/r").join(n));
        made(&f, &pair).await;
        let database = f.app.ctx.db.read(|db| Ok(db.path().map(str::to_string))).await.expect("path").expect("on disk");
        *lock(&target) = Some((database, pair.clone(), None));
        f.delete().await;
        let spared = lock(&target).as_ref().and_then(|t| t.2.clone()).expect("named meanwhile");
        assert_eq!(pair.iter().filter(|p| p.exists()).collect::<Vec<_>>(), [&spared], "{how}");
        assert_eq!(f.count("SELECT COUNT(*) FROM chat_deletion_touched").await, 0);
        let _ = std::fs::remove_dir_all(trashed);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_goes_is_moved_to_the_trash_and_a_file_it_refuses_stays() {
    let refuse = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let refusing = refuse.clone();
    let trashed = std::env::temp_dir().join(format!("deletion-bin-refused-{}", std::process::id()));
    let door = bin(trashed.clone(), move |path| {
        let mine = path.to_string_lossy().ends_with("-mine-file.txt");
        if mine && refusing.load(std::sync::atomic::Ordering::SeqCst) { Err("the Trash is on another disk".into()) } else { Ok(()) }
    });
    let f = fixture_with("trash", Some(door)).await;
    assert_eq!(f.survey().await["trash"], json!(true));
    let token = f.preview().await["token"].clone();
    let (status, said) = f.remove(json!({ "token": token })).await;
    assert_eq!((status, &said["failures"][0]["part"]), (500, &json!("files")), "{said}");
    assert!(f.mine.exists() && f.chats().await == 1);
    refuse.store(false, std::sync::atomic::Ordering::SeqCst);
    f.delete().await;
    // Attachment, screenshot, three transcript paths and the chat's memory at least.
    assert!(std::fs::read_dir(&trashed).expect("trash").count() >= 5);
    let _ = std::fs::remove_dir_all(trashed);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sub_agent_with_no_chat_stops_the_deletion_while_it_works() {
    let f = fixture("subagent").await;
    let session = "33333333-3333-3333-3333-333333333333";
    let transcript = file(f.app.ctx.home.join(format!("claude/projects/-p/{session}.jsonl")), "agent");
    f.write(move |db| {
        db.execute(
            "INSERT INTO subagents (id, parent_session_key, name, cwd, claude_session_id, state, created_at) VALUES ('a', 'topic:gone', 'helper', '/tmp', ?, 'running', 'x')",
            [session],
        )
    })
    .await;
    let shown = f.preview().await;
    assert_eq!((&shown["subagents"], &shown["runningSubagents"]), (&json!(1), &json!(1)));
    let (status, said) = f.remove(json!({ "token": shown["token"] })).await;
    assert_eq!((status, &said["code"]), (409, &json!("subagents_running")));
    assert!(transcript.exists() && f.mine.exists() && f.chats().await == 1);
    f.write(|db| db.execute("UPDATE subagents SET state = 'retired' WHERE id = 'a'", [])).await;
    f.delete().await;
    assert!(!transcript.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_keeps_naming_the_deleted_chat() {
    let f = fixture("residues").await;
    f.write(|db| {
        db.execute("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('m', 'chat', 'topic:gone', 'b', 'a', 'x', 'x', 'x')", [])?;
        db.execute("INSERT INTO usage_records (id, timestamp, session_key, model) VALUES ('u', 1, 'topic:gone', 'm')", [])?;
        db.execute("INSERT INTO terminal_sessions (id, name, cwd, created_at, parent_session_key) VALUES ('t', 'n', '/tmp', 'x', 'topic:gone')", [])?;
        db.execute("INSERT INTO tool_grants (pattern, created_at, created_by_session) VALUES ('Bash(ls)', 'x', 'topic:gone')", [])
    })
    .await;
    f.delete().await;
    assert_eq!(f.count("SELECT COUNT(*) FROM mail_waits WHERE owner_id = 'topic:gone'").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM usage_records WHERE session_key = 'topic:gone'").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM terminal_sessions WHERE parent_session_key = 'topic:gone'").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM tool_grants WHERE created_by_session = 'topic:gone'").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM usage_records WHERE id = 'u'").await, 1);
}

/// The paths of `made` that are still there after the chat is deleted.
async fn survivors(f: &Fixture, paths: &[PathBuf]) -> Vec<PathBuf> {
    f.delete().await;
    paths.iter().filter(|p| p.exists()).cloned().collect()
}

/// The files answer as it arrives, with the reason of each file that stays.
async fn answered(f: &Fixture) -> (Value, Value) {
    let token = f.survey().await["token"].clone();
    let path = format!("/api/topics/gone/deletion/files?token={}", token.as_str().expect("token"));
    let (status, files) = f.call("GET", &path, &PERSON, None).await;
    assert_eq!(status, 200, "{files}");
    (token, files)
}

fn listed<'a>(files: &'a Value, list: &str, name: &str) -> Option<&'a Value> {
    files[list].as_array().expect("files").iter().find(|f| f["name"] == name)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_another_chat_is_waiting_for_stays() {
    let f = fixture("awaited").await;
    let awaited = f.app.ctx.home.join("media/s/awaited-export.csv");
    made(&f, std::slice::from_ref(&awaited)).await;
    let target = text(&awaited);
    f.write(move |db| {
        db.execute(
            "INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('w', 'topic:kept', 'file', ?, '2099-01-01', 'x')",
            [target],
        )
    })
    .await;
    assert_eq!(survivors(&f, std::slice::from_ref(&awaited)).await, [awaited]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_in_the_working_folder_of_another_chat_stays() {
    let f = fixture("working").await;
    let folder = f.app.ctx.home.join("media/s/their-project");
    let script = folder.join("run-the-checks.sh");
    made(&f, std::slice::from_ref(&script)).await;
    let folder = text(&folder);
    f.write(move |db| db.execute("UPDATE topics SET project_path = ? WHERE id = 'kept'", [folder])).await;
    assert_eq!(survivors(&f, std::slice::from_ref(&script)).await, [script]);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_context_folder_of_another_chat_and_a_project_that_is_a_whole_owned_folder_keep_what_is_in_them() {
    let f = fixture("folders").await;
    let media = f.app.ctx.home.join("media");
    let paths = [f.app.ctx.home.join("context-files/kept/their-own-notes.txt"), media.join("loose-report.txt")];
    made(&f, &paths).await;
    let project = text(&media);
    f.write(move |db| db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'n', 'p', ?, 'x', 'x')", [project])).await;
    assert_eq!(survivors(&f, &paths).await, paths);
    // The folder that holds every owned one says nothing about them.
    let g = fixture("above").await;
    let other = g.app.ctx.home.join("media/loose-report-above.txt");
    made(&g, std::slice::from_ref(&other)).await;
    let home = text(&g.app.ctx.home);
    g.write(move |db| db.execute("UPDATE topics SET project_path = ? WHERE id = 'kept'", [home])).await;
    assert!(survivors(&g, &[other]).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_in_the_folder_of_a_chat_born_as_a_sub_agent_of_this_one_stays() {
    let f = fixture("childfolder").await;
    let folder = f.app.ctx.home.join("media/s/child-project");
    let script = folder.join("run-the-child-report.sh");
    made(&f, std::slice::from_ref(&script)).await;
    // The only place this child's working folder is written.
    let cwd = text(&folder);
    f.write(move |db| {
        db.execute(
            "INSERT INTO subagents (id, parent_session_key, session_key, name, cwd, state, created_at, runtime) VALUES ('s', 'topic:gone', 'topic:child', 'n', ?, 'retired', 'x', 'claude-code')",
            [cwd],
        )
    })
    .await;
    assert_eq!(survivors(&f, std::slice::from_ref(&script)).await, [script]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_the_machine_starts_on_its_own_stays_and_is_listed_with_the_reason() {
    let f = fixture("startup").await;
    let started = f.app.ctx.home.join("media/s/keep-the-mirror-running.sh");
    made(&f, std::slice::from_ref(&started)).await;
    let plist = format!("<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>{}</string></array></dict></plist>", text(&started));
    file(f.app.ctx.home.join("launch-agents/test.mirror.plist"), &plist);
    let (token, files) = answered(&f).await;
    assert_eq!(listed(&files, "sharedFiles", "keep-the-mirror-running.sh").map(|x| &x["reason"]), Some(&json!("startup")), "{files}");
    assert!(listed(&files, "files", "keep-the-mirror-running.sh").is_none());
    assert_eq!(f.remove(json!({ "token": token })).await.0, 200);
    assert!(started.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_a_scheduled_job_of_the_channel_engine_runs_stays_and_one_it_does_not_name_goes() {
    let f = fixture("channel-jobs").await;
    let [used, loose] = ["send-the-daily-report.sh", "try-the-report-once.sh"].map(|name| f.app.ctx.home.join("media/s").join(name));
    made(&f, &[used.clone(), loose.clone()]).await;
    let jobs = json!([{ "id": "j1", "name": "report", "paused": false, "schedule": { "kind": "cron", "expr": "0 9 * * *" }, "run": { "kind": "command", "argv": ["/bin/sh", text(&used)] }, "deliver": null }]);
    file(f.app.ctx.home.join("engine/jobs.json"), &jobs.to_string());
    let (token, files) = answered(&f).await;
    assert_eq!(listed(&files, "sharedFiles", "send-the-daily-report.sh").map(|x| &x["reason"]), Some(&json!("startup")), "{files}");
    assert!(listed(&files, "files", "try-the-report-once.sh").is_some(), "{files}");
    assert_eq!(f.remove(json!({ "token": token })).await.0, 200);
    assert!(used.exists() && !loose.exists());
}

/// The cleanup of an archived chat's evidence, armed, with a folder for the Trash.
fn arm_evidence_cleanup(app: &Arc<App>) {
    let root = app.ctx.home.clone();
    let host: ScriptedHost = serde_json::from_value(json!({
        "settings": { "abandonDays": 7, "gcForeign": "off", "maxPerProject": 20, "quarantineDays": 7, "savedOnly": true },
        "trash": root.join("bin"),
        "reportDir": root.join("reports"),
    }))
    .expect("host");
    let ports: StandIn = serde_json::from_value(json!({})).expect("ports");
    let waits = CloseWaits { attempts: vec![Duration::from_millis(20); 3], ..CloseWaits::default() };
    crate::wire::worktrees::arm_closer_for_test(app, CardCloser::new(Arc::new(host), Arc::new(ports), app.ctx.db.clone(), root, waits));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_evidence_of_the_chat_goes_and_the_script_of_a_job_in_it_outlives_the_cleanup_of_archived_chats() {
    let f = fixture("evidence").await;
    let media = f.app.ctx.home.join("media");
    let evidence = media.join("chat-evidence/gone");
    // No message says who made them: a command did.
    let photo = file(evidence.join("frames/photo-from-a-command.png"), "x");
    let moved = file(media.join("chat-attachments/gone/photo-of-an-archived-chat.png"), "x");
    let script = file(evidence.join("send-the-evidence-report.sh"), "x");
    f.says("kept", "user", &format!("the evidence is in {0}/chat-evidence/<chat id>, ls {0}/*.webm {0}/chat-evidence/*/*.png", text(&media)), &json!([])).await;
    let jobs = json!([{ "id": "j1", "run": { "kind": "command", "argv": ["/bin/sh", text(&script)] } }]);
    file(f.app.ctx.home.join("engine/jobs.json"), &jobs.to_string());
    arm_evidence_cleanup(&f.app);

    // The rows do not go the first time: the chat stays archived, which is when that cleanup would act.
    f.write(|db| db.execute_batch("CREATE TRIGGER hold BEFORE DELETE ON topics BEGIN SELECT RAISE(ABORT, 'held'); END")).await;
    let (token, files) = answered(&f).await;
    assert!(listed(&files, "files", "photo-from-a-command.png").is_some(), "{files}");
    assert!(listed(&files, "files", "photo-of-an-archived-chat.png").is_some(), "{files}");
    assert_eq!(listed(&files, "sharedFiles", "send-the-evidence-report.sh").map(|x| &x["reason"]), Some(&json!("startup")), "{files}");
    let (status, said) = f.remove(json!({ "token": token })).await;
    assert_eq!((status, &said["archived"]), (500, &json!(true)), "{said}");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(script.exists(), "the cleanup of archived chats took it");
    assert!(!photo.exists() && !evidence.join("frames").exists() && !media.join("chat-attachments/gone").exists());

    f.write(|db| db.execute_batch("DROP TRIGGER hold")).await;
    f.delete().await;
    assert!(script.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn with_scheduled_jobs_that_cannot_be_read_the_whole_chat_stays() {
    let f = fixture("jobs-broken").await;
    let shown = f.preview().await;
    file(f.app.ctx.home.join("engine/jobs.json"), "[{");
    let card = json!({ "storeId": shown["memoryCards"][0]["storeId"], "file": shown["memoryCards"][0]["file"] });
    let (status, said) = f.remove(json!({ "token": shown["token"], "cards": [card] })).await;
    assert_eq!((status, &said["failures"][0]["part"]), (500, &json!("files")), "{said}");
    assert_eq!(said["remaining"], json!(["memoryCards", "transcript", "memory", "search", "database"]));
    let mut all = vec![f.mine.clone(), f.topic_memory.clone(), f.cards.join("born.md"), f.cards.join("born2.md")];
    all.extend(f.transcripts.iter().cloned());
    all.retain(|p| !p.exists());
    assert!(all.is_empty(), "{all:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_attachment_cited_by_the_name_the_person_sees_stays() {
    let f = fixture("visible").await;
    let attached = file(f.app.ctx.home.join(format!("uploads/{STAMP}-quarterly-budget.xlsx")), "x");
    f.says("gone", "user", &format!("[Attached file: {}]", text(&attached)), &json!([])).await;
    f.says("kept", "user", "the numbers are in quarterly-budget.xlsx", &json!([])).await;
    assert_eq!(survivors(&f, std::slice::from_ref(&attached)).await, [attached]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_table_born_tomorrow_is_read_and_watched_while_a_deletion_runs() {
    let target: Arc<Mutex<Option<(String, [PathBuf; 2], Option<PathBuf>)>>> = Arc::default();
    let seen = target.clone();
    let trashed = std::env::temp_dir().join(format!("deletion-bin-born-{}", std::process::id()));
    let door = bin(trashed.clone(), move |path| {
        let mut state = lock(&seen);
        let Some((database, pair, spared)) = state.as_mut() else { return Ok(()) };
        if spared.is_none() && pair.iter().any(|p| p == path) {
            let other = pair.iter().find(|p| *p != path).expect("the other").clone();
            let db = Connection::open(database).map_err(|e| e.to_string())?;
            db.execute("INSERT INTO born_tomorrow VALUES ('b', ?)", [text(&other)]).map_err(|e| e.to_string())?;
            *spared = Some(other);
        }
        Ok(())
    });
    let f = fixture_with("born", Some(door)).await;
    let media = f.app.ctx.home.join("media/n");
    let [named, first, second] = ["named-in-a-new-table.txt", "first-of-new-pair.txt", "second-of-new-pair.txt"].map(|n| media.join(n));
    made(&f, &[named.clone(), first.clone(), second.clone()]).await;
    let database = f.app.ctx.db.read(|db| Ok(db.path().map(str::to_string))).await.expect("path").expect("on disk");
    // The server's writer refuses schema changes: a connection of its own, as a migration would.
    Connection::open(&database)
        .expect("database")
        .execute_batch("CREATE TABLE born_tomorrow (id TEXT PRIMARY KEY, said TEXT); INSERT INTO born_tomorrow VALUES ('a', 'see named-in-a-new-table.txt')")
        .expect("table");
    *lock(&target) = Some((database, [first.clone(), second.clone()], None));
    let left = survivors(&f, &[named.clone(), first, second]).await;
    let spared = lock(&target).as_ref().and_then(|t| t.2.clone()).expect("named meanwhile");
    assert_eq!(left, [named, spared]);
    assert_eq!(f.count("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_cdw_%'").await, 0);
    let _ = std::fs::remove_dir_all(trashed);
}

/// A link to nowhere, or false where this machine does not allow making one.
fn dangling(target: &Path, link: &Path) -> bool {
    std::fs::create_dir_all(link.parent().expect("parent")).expect("folder");
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    let made = std::os::windows::fs::symlink_file(target, link);
    made.is_ok()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_to_nowhere_is_left_and_said_and_does_not_stop_the_deletion() {
    let trashed = std::env::temp_dir().join(format!("deletion-bin-link-{}", std::process::id()));
    let bin = bin(trashed.clone(), |path| if path.exists() { Ok(()) } else { Err("no such file".into()) });
    let f = fixture_with("link", Some(bin)).await;
    let link = f.app.ctx.home.join("context-files/gone/gone-target.txt");
    if !dangling(&f.app.ctx.home.join("nowhere"), &link) {
        return;
    }
    let (token, files) = answered(&f).await;
    assert_eq!(listed(&files, "sharedFiles", "gone-target.txt").map(|x| &x["reason"]), Some(&json!("brokenLink")), "{files}");
    assert_eq!(f.remove(json!({ "token": token })).await.0, 200);
    let _ = std::fs::remove_dir_all(trashed);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watch_left_on_by_a_server_that_died_is_cleared_at_boot() {
    let f = fixture("boot").await;
    on_own_connection(&f.app.ctx, |db| deletion::begin_watch(db, "2099-01-01", "1970-01-01")).expect("watch");
    f.says("kept", "user", "written after the crash", &json!([])).await;
    assert!(f.count("SELECT COUNT(*) FROM chat_deletion_touched").await > 0);
    clear_stale_watches(&f.app.ctx);
    assert_eq!(f.count("SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_cdw_%'").await, 0);
    assert_eq!(f.count("SELECT COUNT(*) FROM chat_deletion_watch").await + f.count("SELECT COUNT(*) FROM chat_deletion_touched").await, 0);
}
