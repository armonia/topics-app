use std::sync::atomic::{AtomicU32, Ordering};

use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use topics_server_attention::api::ChatWakeTarget;
use topics_server_fleet::nodes::mem_signal::FileMemSampleStore;
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_review::ports::ci::Chats;
use topics_server_review::ports::evidence::{AdmissionReadings, ModelRunner, TaskCards};
use topics_server_review::ports::preview::{PreviewHost, ProjectTools};

use super::*;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!("wire-preview-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&path).unwrap();
        Self(topics_server_core::paths::real(&path).unwrap())
    }
    fn text(&self) -> String {
        self.0.to_string_lossy().into_owned()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn app(folder: &Folder) -> Arc<App> {
    let data = folder.0.join("data");
    let options = topics_server_db::OpenOptions {
        data_dir: data.clone(),
        migrations: topics_server_db::MigrationSource::Embedded,
        retired: false,
        fenced: false,
    };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let file = topics_server_db::database_file_path(&data, false);
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.0.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    App::build(ctx, folder.0.clone(), 1)
}

fn database(app: &Arc<App>) -> Connection {
    let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    db
}

const CHATS: &str = "PRAGMA foreign_keys = OFF;
    INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('c1','a','a','s1','x','x',0), ('c2','b','b','s2','x','x',1);";

#[tokio::test(flavor = "multi_thread")]
async fn a_package_json_script_becomes_the_command_of_the_preview() {
    let folder = Folder::new("command");
    let app = app(&folder);
    let host = app.services.get::<ReviewHost>();
    let worktree = folder.0.join("worktree");
    std::fs::create_dir_all(&worktree).unwrap();
    std::fs::write(worktree.join("package.json"), r#"{"scripts":{"dev":"serve"},"dependencies":{"left":"1"}}"#).unwrap();
    std::fs::write(worktree.join("bun.lock"), "").unwrap();
    let dir = worktree.to_string_lossy().into_owned();

    // On this machine, whatever tools it has.
    let local = |name: &str| (name == "TOPICS_PREVIEW_LOCAL").then(|| "1".to_string());
    let command = preview_api::resolve_preview_command(&dir, &local, &*host).unwrap();
    assert_eq!(command.cmd, ["bun", "run", "dev"]);
    let install = vec![["bun", "install", "--frozen-lockfile"].map(str::to_string).to_vec()];
    assert_eq!(command.prepare, if project_scripts::which("bun").is_some() { install } else { Vec::new() });

    let wt = preview_api::PreviewWorktree { id: "w".into(), abs_path: dir.clone(), branch_name: None, project_id: "p".into(), mode: "branch".into() };
    assert!(PreviewHost::resolve_command(&*host, "t", &wt).unwrap().is_some_and(|c| !c.cmd.is_empty()));
    std::fs::write(worktree.join("package.json"), r#"{"scripts":{"test":"x"}}"#).unwrap();
    if std::env::var_os("TOPICS_PREVIEW_CMD").is_none() {
        assert!(PreviewHost::resolve_command(&*host, "t", &wt).unwrap().is_none());
    }
    assert!(ProjectTools::which(&*host, "no-such-program-here").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_preview_is_a_row_of_the_processes_panel_and_never_a_claimed_server() {
    let folder = Folder::new("panel");
    let app = app(&folder);
    let host = app.services.get::<ReviewHost>();
    let pid = std::process::id();
    let entry = preview_api::RegisteredPreview { source_id: "card-1234567".into(), port: 3411, pid: Some(pid), command: "bun run dev".into(), cwd: folder.text() };
    let rows = || {
        let rows = app.services.get::<Commands>().scripts_snapshot();
        rows.iter().filter(|r| r["processId"] == "preview:card-123:3411").count()
    };
    PreviewHost::register_process(&*host, &entry).await;
    assert_eq!(rows(), 1);
    // Claimed, it would be an orphan that the sweep never closes.
    assert!(!PreviewHost::protected_pids(&*host).await.unwrap().contains(&pid));
    PreviewHost::unregister_process(&*host, "card-1234567").await;
    assert_eq!(rows(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_answer_of_a_chat_preview_is_written_in_its_chat() {
    let folder = Folder::new("message");
    let app = app(&folder);
    database(&app).execute_batch(CHATS).unwrap();
    let host = app.services.get::<ReviewHost>();
    PreviewHost::post_chat_message(&*host, "c1", "Preview: live", &["/somewhere/chat-1.png".into()]).await.unwrap();
    PreviewHost::post_chat_message(&*host, "gone", "Preview: live", &[]).await.unwrap();
    let rows: (i64, String, String) = database(&app).query_row("SELECT count(*), max(session_key), max(content) FROM messages", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    assert_eq!(rows, (1, "s1".into(), "Preview: live\n\n![Anteprima](/media/task-previews/chat-1.png)".into())); // allow-italian: the text Bun writes in the chat
}

/// Three minutes of readings, one every ten seconds.
fn floor(folder: &Folder, avail_gb: f64, level: f64) -> ChatFloor {
    let now = topics_server_core::js::now_ms();
    let samples: Vec<Value> = (0..18).rev().map(|i| json!({ "availGB": avail_gb, "pressureLevel": level, "at": now - i * 10_000 })).collect();
    let file = folder.0.join("samples.json");
    std::fs::write(&file, json!({ "v": 1, "samples": samples }).to_string()).unwrap();
    ChatFloor {
        // No such folder: the disk of the machine running the test is not read.
        worktrees: folder.0.join("nowhere").to_string_lossy().into_owned(),
        signal: Arc::new(MemSignal::new(true, Some(Arc::new(FileMemSampleStore(file))), None)),
        cli: false,
        disk_floor_gb: 12.0,
        thresholds: Default::default(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_preview_waits_for_the_memory_floor_of_the_cards() {
    let folder = Folder::new("floor");
    assert!(floor(&folder, 1.0, 1.0).refusal().is_some_and(|why| why.contains("1.0 GB")));
    assert_eq!(floor(&folder, 64.0, 1.0).refusal(), None);
    // The kernel's own word closes on macOS only.
    assert_eq!(floor(&folder, 64.0, 4.0).refusal().is_some(), cfg!(target_os = "macos"));
    assert_eq!((dial(None, 12.0, (1, 500)), dial(Some(900.0), 12.0, (1, 500)), dial(Some(2.5), 12.0, (1, 500))), (12.0, 500.0, 3.0));

    // A server just born has measured nothing yet, and says so.
    let app = app(&folder);
    let denied = PreviewHost::admit_chat_preview(&*app.services.get::<ReviewHost>()).await.unwrap();
    assert_eq!(denied.is_some_and(|why| !why.is_empty()), cfg!(any(target_os = "macos", target_os = "linux")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_white_page_is_blank_and_a_drawn_one_is_not() {
    use topics_server_system_around::product::png::{encode_png, Raster};
    let folder = Folder::new("blank");
    let app = app(&folder);
    let host = app.services.get::<ReviewHost>();
    let shot = |name: &str, bytes: Vec<u8>| {
        let path = folder.0.join(name);
        std::fs::write(&path, bytes).unwrap();
        PreviewHost::blank_shot(&*host, &path.to_string_lossy()).unwrap()
    };
    assert!(shot("white.png", encode_png(&Raster { width: 1440, height: 760, data: vec![255; 1440 * 760 * 4] }).unwrap()));
    let mut seed = 1u32;
    let noise = std::iter::repeat_with(|| {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 24) as u8
    });
    assert!(!shot("drawn.png", encode_png(&Raster { width: 200, height: 200, data: noise.take(200 * 200 * 4).collect() }).unwrap()));
    assert!(!shot("text.png", b"no image".to_vec()));
    assert!(!PreviewHost::blank_shot(&*host, "/no/such/file.png").unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn only_an_address_of_this_machine_is_asked() {
    let folder = Folder::new("local");
    let app = app(&folder);
    let host = app.services.get::<ReviewHost>();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            // Closing on an unread request resets the connection on Windows.
            let _ = socket.read(&mut [0u8; 1024]).await;
            let _ = socket.write_all(b"HTTP/1.0 200 OK\r\n\r\nhello").await;
        }
    });
    assert!(PreviewHost::probe(&*host, &format!("http://127.0.0.1:{port}/")).await.unwrap());
    // It reaches the same listener, under a name that is not one of the local ones.
    assert!(!PreviewHost::probe(&*host, &format!("http://[::ffff:127.0.0.1]:{port}/")).await.unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wait_wakes_its_chat_once_through_the_chat_route() {
    let folder = Folder::new("wake");
    let app = app(&folder);
    database(&app).execute_batch(CHATS).unwrap();
    let host = app.services.get::<ReviewHost>();
    let elsewhere = app.services.find::<PrimaryRole>().is_some_and(|role| !role.is_primary());
    let closed = if elsewhere { ci::Wake::Retry } else { ci::Wake::Gone };
    assert_eq!(Chats::wake(&*host, "w1", "s2", Some("merged")).await, Ok(closed));
    assert_eq!(Chats::wake(&*host, "w1", "gone", None).await, Ok(closed));

    let answered = |status: StatusCode, answer: &'static str| {
        let routes: Router<Ctx> = Router::new().route(
            "/api/chat",
            post(move |headers: HeaderMap, body: String| async move {
                assert_eq!(headers["x-idempotency-key"], "mail-wait:w1");
                let body: Value = serde_json::from_str(&body).unwrap();
                assert_eq!((&body["sessionKey"], &body["messages"][0]["content"], &body["cardOutcome"]), (&json!("s1"), &json!("merged"), &json!(true)));
                (status, answer)
            }),
        );
        let ctx = app.ctx.clone();
        async move {
            let target = ChatWakeTarget { id: "w1".into(), owner_id: "s1".into(), wake_text: Some("merged".into()) };
            super::super::chats::wake_through(routes, ctx, true, &target).await
        }
    };
    assert_eq!(answered(StatusCode::OK, "data").await, ci::Wake::Done);
    assert_eq!(answered(StatusCode::CONFLICT, r#"{"code":"duplicate_message"}"#).await, ci::Wake::Done);
    assert_eq!(answered(StatusCode::CONFLICT, r#"{"code":"stream_in_flight"}"#).await, ci::Wake::Retry);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_readings_that_have_an_owner_are_his_and_the_others_refuse() {
    let folder = Folder::new("readings");
    let app = app(&folder);
    let host = app.services.get::<ReviewHost>();
    let h = &*host;
    assert_eq!(ModelRunner::cheap_model(h, "claude-code").as_deref(), Some("claude-haiku-4-5"));
    assert_eq!(ModelRunner::cheap_model(h, "another"), None);
    assert_eq!(TaskCards::card_max_ratio(h), 0.7);

    let cap = AdmissionReadings::global_cap(h).unwrap();
    assert!(!AdmissionReadings::counts_resources(h, &cap));
    assert!(AdmissionReadings::counts_resources(h, &json!({ "mode": "resources" })));
    assert!(AdmissionReadings::frozen_count(h).is_ok());
    let verdict = ev::AdmissionVerdict {
        admit: false,
        blocked_by: Some("memory".into()),
        first_agent_exempt: false,
        used_core_units: 0.0,
        usable_core_units: 0.0,
        cost_core_units: 0.0,
        cost_mem_gb: 4.0,
        free_quota_mem_gb: Some(1.0),
        pending_admissions: 0.0,
    };
    let mem = ev::MemoryUse { our_mem_gb: 1.0, usable_mem_gb: 2.0 };
    assert_eq!(AdmissionReadings::memory_clause(h, &verdict, &mem).unwrap().as_deref(), Some("quota"));
    // Without a dispatcher nothing is said of the next admission.
    assert!(AdmissionReadings::drain_block(h).unwrap_err().starts_with("not wired: server-dispatcher::"));
    assert_eq!(evidence_api::build_dispatch_admission_preview(h), None);
}
