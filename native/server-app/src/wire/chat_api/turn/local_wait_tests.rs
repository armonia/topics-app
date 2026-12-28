//! LOCALWAIT-01 from the route to the row in the chat, on the server as it is built.

use super::*;

fn scratch(name: &str) -> String {
    let path = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path.to_string_lossy().into_owned()
}

/// `wake_state` of a wait, once it is `wanted` or after 15 seconds.
async fn settled(app: &App, id: &str, wanted: &str) -> (String, String) {
    let mut last = Default::default();
    for _ in 0..150 {
        let id = id.to_string();
        let sql = "SELECT wake_state, COALESCE(wake_text, '') FROM local_waits WHERE id = ?";
        last = app.ctx.db.read(move |db| db.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?)))).await.expect("the wait");
        if last.0 == wanted {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    last
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_made_by_the_route_wakes_its_chat_with_the_servers_words() {
    let app = server("local-wait-route").await;
    let path = scratch("local-wait-route-file");
    let (status, made) = ask(&app, "POST", "/api/sessions/topic:b/local-waits", &[], json!({ "path": path, "expires_in_minutes": 5 })).await;
    assert_eq!((status, &made["status"]), (200, &json!("open")), "{made}");
    let (_, listed) = ask(&app, "GET", "/api/local-waits", &[], Value::Null).await;
    assert_eq!((listed["waits"][0]["id"] == made["waitId"], &listed["waits"][0]["target"]), (true, &json!(path)));

    crate::wire::tasks_api::start(&app);
    std::fs::write(&path, "x").expect("file");
    let (state, text) = settled(&app, made["waitId"].as_str().expect("id"), "delivered").await;
    assert_eq!(state, "delivered", "{text}");
    let kinds: Vec<_> = row(&app, "topic:b", &text).1.iter().map(|b| b["kind"].clone()).collect();
    assert!(kinds.contains(&json!("dispatched-envelope")), "the person signed it: {kinds:?}");
    let _ = std::fs::remove_file(path);
}

/// A row Bun wrote before the change of server, with the signature it takes of a file.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_bun_left_in_the_database_is_looked_at_from_boot() {
    use std::os::unix::fs::MetadataExt;
    let app = server("local-wait-boot").await;
    let path = scratch("local-wait-boot-file");
    std::fs::write(&path, "a").expect("file");
    let at = std::fs::metadata(&path).expect("stat");
    let baseline = format!("{}{:09}:{}:{}", at.mtime(), at.mtime_nsec(), at.size(), at.ino());
    sql(&app, format!(
        "INSERT INTO local_waits (id, session_key, kind, target, on_change, baseline, expires_at, last_seen, created_at)
         VALUES ('w-bun', 'topic:b', 'file', '{path}', 1, '{baseline}', '2999-01-01T00:00:00.000Z', 'unchanged', '2026-12-27T17:00:00.000Z')"
    )).await;
    crate::wire::tasks_api::start(&app);
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(settled(&app, "w-bun", "none").await.0, "none", "an untouched file is no change");
    std::fs::write(&path, "ab").expect("file");
    let (state, text) = settled(&app, "w-bun", "delivered").await;
    assert_eq!((state.as_str(), text.contains("the file was changed")), ("delivered", true), "{text}");
    assert!(!row(&app, "topic:b", &text).1.is_empty(), "the person signed it");
    let _ = std::fs::remove_file(path);
}
