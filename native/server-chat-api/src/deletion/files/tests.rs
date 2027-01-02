//! What the scheduled jobs of the channel engine keep. Fake data only; the other
//! cases go through the routes (`server-app`, `wire/chat_api/deletion/tests.rs`).
//!
//! @covers CHAT-DELETE-01

use serde_json::json;

use super::*;

const USED: &str = "send-the-daily-report.sh";
const LOOSE: &str = "try-the-report-once.sh";

fn plain(value: ValueRef<'_>) -> Result<Option<String>, String> {
    value.as_str_or_null().map(|s| s.map(String::from)).map_err(|e| e.to_string())
}

/// The scan of a chat with two scripts of its own, with these files in the engine's home.
fn scan(name: &str, engine: &[(&str, &str)]) -> Result<ChatFiles, String> {
    scan_of(name, engine, |_| {})
}

/// The same, after `more` has put its files in the root.
fn scan_of(name: &str, engine: &[(&str, &str)], more: fn(&Path)) -> Result<ChatFiles, String> {
    let root = std::env::temp_dir().join(format!("deletion-files-{name}-{}", std::process::id()));
    let (context, channels) = (root.join("context-files"), root.join("engine"));
    for dir in [&context.join("gone"), &channels] {
        std::fs::create_dir_all(dir).expect("folder");
    }
    for script in [USED, LOOSE] {
        std::fs::write(context.join("gone").join(script), "x").expect("script");
    }
    for (file, content) in engine {
        std::fs::write(channels.join(file), content).expect("jobs");
    }
    more(&root);
    let db = Connection::open_in_memory().expect("db");
    db.execute_batch(
        "CREATE TABLE messages (session_key TEXT, role TEXT, content, media, blocks, tool_calls);
         CREATE TABLE chat_deletion_watch (id INTEGER PRIMARY KEY, started_at TEXT);
         CREATE TABLE topics (id TEXT PRIMARY KEY);",
    )
    .expect("schema");
    let roots = FileRoots { uploads: root.join("uploads"), context, media: vec![root.join("media")], home: root.clone(), startup: root.join("launch-agents"), channels };
    let found = collect(&db, plain, &roots, &ChatRef { topic_id: "gone", session_key: "topic:gone", browser_context: None });
    std::fs::remove_dir_all(&root).expect("cleanup");
    found.map(|scan| scan.files)
}

fn job(script: &str) -> String {
    json!([{ "id": "j1", "name": "report", "paused": false, "schedule": { "kind": "cron", "expr": "0 9 * * *" },
             "run": { "kind": "command", "argv": ["/bin/sh", format!("${{HOME}}/context-files/gone/{script}")] }, "deliver": null }])
    .to_string()
}

fn names(paths: &[PathBuf]) -> Vec<String> {
    paths.iter().map(|p| name_of(p)).collect()
}

#[test]
fn a_script_a_scheduled_job_runs_stays_and_one_it_does_not_name_goes() {
    for file in ["jobs.json", "jobs.last-good.json"] {
        let files = scan(file, &[(file, &job(USED))]).expect("scan");
        assert_eq!((names(&files.own), names(&files.startup)), (vec![LOOSE.to_string()], vec![USED.to_string()]), "{file}");
    }
}

#[test]
fn with_no_scheduled_jobs_both_go() {
    assert_eq!(scan("none", &[]).expect("scan").own.len(), 2);
}

#[test]
fn with_scheduled_jobs_that_cannot_be_read_nothing_goes() {
    for (name, broken) in [("cut", r#"[{"id":"j1","run":{"kind":"comm"#), ("object", "{}"), ("empty", "")] {
        let told = scan(name, &[("jobs.json", broken)]).expect_err(name);
        assert!(told.contains("jobs.json"), "{told}");
    }
}

#[test]
fn a_job_that_runs_through_every_evidence_folder_keeps_the_script() {
    let jobs = json!([{ "id": "j1", "run": { "kind": "command", "argv": ["/bin/sh", "-c", "for s in ~/media/chat-evidence/*/run.sh; do sh $s; done"] } }]);
    let files = scan_of("spanning", &[("jobs.json", &jobs.to_string())], |root| {
        let evidence = root.join("media/chat-evidence/gone");
        std::fs::create_dir_all(&evidence).expect("folder");
        std::fs::write(evidence.join("run.sh"), "x").expect("script");
    })
    .expect("scan");
    assert_eq!(names(&files.startup), ["run.sh"]);
    assert_eq!(files.own.len(), 2);
}

#[cfg(unix)]
#[test]
fn an_evidence_folder_that_is_a_link_is_left_alone() {
    let files = scan_of("linked", &[], |root| {
        let evidence = root.join("media/chat-evidence");
        std::fs::create_dir_all(evidence.join("other")).expect("folder");
        std::fs::write(evidence.join("other/photo-of-another-chat.png"), "x").expect("photo");
        std::os::unix::fs::symlink(evidence.join("other"), evidence.join("gone")).expect("link");
    })
    .expect("scan");
    assert_eq!(files.own.len(), 2);
}

/// "Delete forever" takes what the chat wrote in a loose folder it alone owns.
#[test]
fn a_loose_folder_of_the_chat_alone_is_among_its_files_and_a_shared_one_is_not() {
    let files = scan_of("loose", &[], |root| {
        for (folder, owners) in [("takes", &["gone"][..]), ("shared", &["gone", "other"][..])] {
            let dir = root.join("media").join(folder);
            std::fs::create_dir_all(&dir).expect("folder");
            let name = format!("{folder}-render.mov");
            std::fs::write(dir.join(&name), "x").expect("file");
            std::fs::write(dir.join("added-by-hand.txt"), "x").expect("file");
            let ms = topics_server_core::media_owner::written_ms(&dir.join(&name));
            for owner in owners {
                topics_server_core::media_owner::register(&dir, &format!("chat-evidence/{owner}"), &[(name.clone(), ms)]).expect("owners");
            }
        }
    })
    .expect("scan");
    let own = names(&files.own);
    assert!(own.contains(&"takes-render.mov".to_string()) && own.len() == 3, "{own:?}");
}
