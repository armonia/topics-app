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

/// Twenty waits of one busy chat posted to it on every round, each one a 409 that
/// cost the route its whole intake: 400 a minute, 70% of a core.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn twenty_waits_leave_a_busy_chat_alone_and_then_wake_it_once() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use topics_server_attention::api::LocalWaits;
    const WAITS: usize = 20;
    let (app, _provider) = super::live::with_fake("local-wait-busy").await;
    let posts = Arc::new(AtomicUsize::new(0));
    crate::wire::chat_wakes::count_posts(&app, posts.clone());
    let prompt = app.services.get::<topics_server_prompt::service::PromptService>();
    turn_in_flight(&app, true).await;
    for n in 0..WAITS {
        sql(&app, format!(
            "INSERT INTO local_waits (id, session_key, kind, target, on_change, expires_at, state, wake_text, wake_state, created_at)
             VALUES ('w-{n}', 'topic:b', 'file', '/x', 0, '2999-01-01T00:00:00.000Z', 'matched', 'wake number {n}.', 'pending', '2026-12-28T00:00:00.000Z')"
        )).await;
    }
    let waits = app.services.get::<LocalWaits>();
    let round = || async {
        waits.sweep().await.expect("round");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    // Ten seconds, twenty times as many rounds as the server makes in them.
    for _ in 0..100 {
        round().await;
    }
    assert_eq!(posts.load(Ordering::SeqCst), 0, "a busy chat was posted to");

    turn_in_flight(&app, false).await;
    let owed = || app.ctx.db.read_blocking(|db| db.query_row("SELECT COUNT(*) FROM local_waits WHERE wake_state = 'pending'", [], |r| r.get::<_, i64>(0))).expect("count");
    for _ in 0..600 {
        if owed() == 0 {
            break;
        }
        round().await;
        // The provider never says a word: the turn of each wake is ended here.
        if prompt.streams().is_streaming("topic:b").is_some() {
            ask(&app, "POST", "/api/chat/abort", &[], json!({ "sessionKey": "topic:b" })).await;
        }
    }
    assert_eq!(owed(), 0, "wakes never delivered");
    assert_eq!(posts.load(Ordering::SeqCst), 1, "the wakes went out one by one");
    let said = "SELECT content FROM messages WHERE session_key = 'topic:b' AND role = 'user' AND content LIKE '%wake number %'";
    let said = app.ctx.db.read_blocking(|db| db.query_row(said, [], |r| r.get::<_, String>(0))).expect("one row");
    assert!((0..WAITS).all(|n| said.contains(&format!("wake number {n}."))), "{said}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_waits_fired_while_the_chat_was_busy_arrive_as_one_message() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use topics_server_attention::api::LocalWaits;
    let (app, _provider) = super::live::with_fake("local-wait-batch").await;
    let posts = Arc::new(AtomicUsize::new(0));
    crate::wire::chat_wakes::count_posts(&app, posts.clone());
    turn_in_flight(&app, true).await;
    for n in 0..3 {
        sql(&app, format!(
            "INSERT INTO local_waits (id, session_key, kind, target, on_change, expires_at, state, wake_text, wake_state, created_at)
             VALUES ('w-{n}', 'topic:b', 'file', '/x', 0, '2999-01-01T00:00:00.000Z', 'matched', 'wake number {n} (wait w-{n}).', 'pending', '2026-12-28T00:00:0{n}.000Z')"
        )).await;
    }
    let waits = app.services.get::<LocalWaits>();
    waits.sweep().await.expect("round");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(posts.load(Ordering::SeqCst), 0, "a busy chat was posted to");

    turn_in_flight(&app, false).await;
    let prompt = app.services.get::<topics_server_prompt::service::PromptService>();
    let owed = || app.ctx.db.read_blocking(|db| db.query_row("SELECT COUNT(*) FROM local_waits WHERE wake_state = 'pending'", [], |r| r.get::<_, i64>(0))).expect("count");
    for _ in 0..100 {
        waits.sweep().await.expect("round");
        tokio::time::sleep(Duration::from_millis(100)).await;
        if prompt.streams().is_streaming("topic:b").is_some() {
            ask(&app, "POST", "/api/chat/abort", &[], json!({ "sessionKey": "topic:b" })).await;
        }
        if owed() == 0 {
            break;
        }
    }
    assert_eq!((owed(), posts.load(Ordering::SeqCst)), (0, 1), "one turn for the three");
    let said = "SELECT content FROM messages WHERE session_key = 'topic:b' AND role = 'user' AND content LIKE '%wake number%'";
    let said = app.ctx.db.read_blocking(|db| {
        let mut said = db.prepare(said)?;
        let said = said.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>();
        said
    });
    let said = said.expect("rows");
    assert!(said.len() == 1 && (0..3).all(|n| said[0].contains(&format!("(wait w-{n})"))), "{said:?}");
}

/// A turn of `topic:b` begins or ends, as the ledger of the streams sees it.
async fn turn_in_flight(app: &App, on: bool) {
    let prompt = app.services.get::<topics_server_prompt::service::PromptService>();
    let write = app.ctx.db.write(move |db| {
        let thread = prompt.thread(db);
        match on {
            true => prompt.streams().start_stream(&thread, "topic:b", "row-in-flight", None, false, false),
            false => drop(prompt.end_stream(&thread, "topic:b", &Default::default())),
        }
        Ok(())
    });
    write.await.expect("the turn");
}

/// Whoever sends a message again races this against its timer: resolved with no
/// turn in sight, every pause between two tries was skipped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_with_no_stream_announces_no_end_of_turn() {
    use topics_server_chat_api::ports::IntakePort;
    let app = server("no-stream-no-end").await;
    let ports = Ports::new(app.clone(), HeaderMap::new(), None, false, false).expect("ports");
    let end = |ms| tokio::time::timeout(Duration::from_millis(ms), IntakePort::turn_ended(&ports, "topic:b"));
    assert!(end(600).await.is_err(), "an end with no turn: the pause between two tries is skipped");

    turn_in_flight(&app, true).await;
    assert!(end(600).await.is_err(), "the turn still runs");
    let (heard, ()) = tokio::join!(end(5_000), turn_in_flight(&app, false));
    assert!(heard.is_ok(), "the end of the turn was not heard");
}

/// One wake owed to `topic:b` by each kind of wait.
const ONE_OF_EACH: &str = "
    INSERT INTO local_waits (id, session_key, kind, target, on_change, expires_at, state, wake_text, wake_state, created_at)
     VALUES ('w-local', 'topic:b', 'file', '/x', 0, '2999-01-01T00:00:00.000Z', 'matched', 'wake of a file.', 'pending', '2026-12-28T00:00:00.000Z');
    INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, state, wake_text, wake_state, created_at)
     VALUES ('w-pull', 'topic:b', 'o/r', 1, 'merged', '2999-01-01T00:00:00.000Z', 'matched', 'wake of a pull request.', 'pending', '2026-12-28T00:00:00.000Z');
    INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, status, wake_text, wake_state, created_at)
     VALUES ('w-mail', 'chat', 'topic:b', 'work', 'x@example.com', '2026-12-28T00:00:00.000Z', '2999-01-01T00:00:00.000Z', 'matched', 'wake of a mail.', 'pending', '2026-12-28T00:00:00.000Z');";

/// `rounds` rounds of the three services. `ending` ends each turn a wake opens: the provider never says a word.
async fn rounds(app: &Arc<App>, rounds: usize, ending: bool) {
    use topics_server_attention::api::{LocalWaits, MailWaits};
    use topics_server_review::api::ci::PrWaits;
    let (local, pull, mail) = (app.services.get::<LocalWaits>(), app.services.get::<PrWaits>(), app.services.get::<MailWaits>());
    let prompt = app.services.get::<topics_server_prompt::service::PromptService>();
    for _ in 0..rounds {
        let all = async {
            local.sweep().await.expect("local");
            pull.sweep().await.expect("pull requests");
            mail.sweep().await.expect("mail");
        };
        let end_turn = || async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if ending && prompt.streams().is_streaming("topic:b").is_some() {
                ask(app, "POST", "/api/chat/abort", &[], json!({ "sessionKey": "topic:b" })).await;
            }
        };
        // Mail and pull requests hold their round until the turn ends, a local wait does not.
        tokio::select! {
            () = all => {}
            () = async { loop { end_turn().await } } => {}
        }
        end_turn().await;
    }
}

fn owed_and_said(app: &App) -> (i64, Vec<String>) {
    let read = app.ctx.db.read_blocking(|db| {
        let owed = "SELECT (SELECT COUNT(*) FROM local_waits WHERE wake_state = 'pending') + (SELECT COUNT(*) FROM pr_waits WHERE wake_state = 'pending')
                         + (SELECT COUNT(*) FROM mail_waits WHERE wake_state = 'pending')";
        let mut said = db.prepare("SELECT content FROM messages WHERE session_key = 'topic:b' AND role = 'user' AND content LIKE '%wake of %' ORDER BY content")?;
        let said = said.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
        Ok((db.query_row(owed, [], |r| r.get(0))?, said))
    });
    read.expect("rows")
}

/// The three services share one door: a file, a pull request and a mail, first on a
/// busy chat, then through a restart of the server while the wakes are still owed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_of_any_kind_leaves_a_busy_chat_alone_and_outlives_a_restart() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (app, _provider) = super::live::with_fake("wait-kinds").await;
    let posts = Arc::new(AtomicUsize::new(0));
    crate::wire::chat_wakes::count_posts(&app, posts.clone());
    turn_in_flight(&app, true).await;
    sql(&app, ONE_OF_EACH.into()).await;
    rounds(&app, 30, false).await;
    assert_eq!((posts.load(Ordering::SeqCst), owed_and_said(&app)), (0, (3, vec![])), "a busy chat was posted to");

    // The server goes away with the turn and comes back over the same database.
    let dir = app.ctx.data_dir.clone();
    drop(app);
    let app = crate::wire::nodes::test_app_in(dir);
    let _provider = super::live::fake_on(&app);
    let posts = Arc::new(AtomicUsize::new(0));
    crate::wire::chat_wakes::count_posts(&app, posts.clone());
    for _ in 0..60 {
        rounds(&app, 1, true).await;
        if owed_and_said(&app).0 == 0 {
            break;
        }
    }
    // Rounds with nothing owed say nothing twice.
    rounds(&app, 5, true).await;
    let (owed, said) = owed_and_said(&app);
    assert_eq!((posts.load(Ordering::SeqCst), owed, said.len()), (1, 0, 1), "one message for the three kinds: {said:?}");
    assert!(["wake of a file.", "wake of a mail.", "wake of a pull request."].iter().all(|w| said[0].contains(w)), "{said:?}");
}

/// A provider that is not connected answers 503: every round posted every wake of
/// its chats again, a whole intake each time.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_whose_provider_is_not_connected_is_left_alone_for_a_while() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use topics_server_attention::api::LocalWaits;
    let (app, _provider) = super::live::with_fake("local-wait-unavailable").await;
    let posts = Arc::new(AtomicUsize::new(0));
    crate::wire::chat_wakes::count_posts(&app, posts.clone());
    sql(&app, "UPDATE topics SET provider = 'codex' WHERE session_key = 'topic:b';
        INSERT INTO local_waits (id, session_key, kind, target, on_change, expires_at, state, wake_text, wake_state, created_at)
         VALUES ('w-down', 'topic:b', 'file', '/x', 0, '2999-01-01T00:00:00.000Z', 'matched', 'wake of a file.', 'pending', '2026-12-28T00:00:00.000Z')".into()).await;
    let waits = app.services.get::<LocalWaits>();
    for _ in 0..30 {
        waits.sweep().await.expect("round");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(posts.load(Ordering::SeqCst), 1, "one refusal, then the pause");
    let state = "SELECT wake_state FROM local_waits WHERE id = 'w-down'";
    let state = app.ctx.db.read_blocking(|db| db.query_row(state, [], |r| r.get::<_, String>(0))).expect("the wait");
    assert_eq!(state, "pending", "still owed");
}

/// PRWAIT-01: a chat withdraws its wait for a pull request, open or fired and not delivered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_withdrawn_pull_request_wait_wakes_nobody_and_holds_nothing() {
    let app = server("pr-wait-cancel").await;
    let declare = json!({ "repo": "o/r", "number": 7, "until": "merged", "expires_in_minutes": 60 });
    let close = json!({ "state": "closable", "reason": "done" });
    // A chat with no message has no close verdict at all.
    sql(&app, "INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, end_reason)
        VALUES ('m-pr', 'topic:b', 'assistant', 'Working on it.', '2026-12-27T17:00:00.000Z', 0, 'done')".into()).await;
    let (status, open) = ask(&app, "POST", "/api/sessions/topic:b/pr-waits", &[], declare).await;
    assert_eq!(status, 200, "{open}");
    sql(&app, "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, state, wake_text, wake_state, created_at)
        VALUES ('w-fired', 'topic:b', 'o/r', 8, 'merged', '2999-01-01T00:00:00.000Z', 'matched', 'merged', 'pending', '2026-12-27T17:00:00.000Z')".into()).await;
    let (_, before) = ask(&app, "PUT", "/api/sessions/topic:b/close-state", &[], close.clone()).await;
    assert_eq!(before["state"]["waits"].as_array().map(|w| w.len()), Some(2), "{before}");

    let open_id = open["waitId"].as_str().expect("id").to_string();
    for id in [open_id.as_str(), "w-fired"] {
        let (status, other) = ask(&app, "DELETE", &format!("/api/sessions/topic:a/pr-waits/{id}"), &[], Value::Null).await;
        assert_eq!(status, 404, "another chat: {other}");
        let (status, gone) = ask(&app, "DELETE", &format!("/api/sessions/topic:b/pr-waits/{id}"), &[], Value::Null).await;
        assert_eq!((status, &gone["cancelled"]), (200, &json!(true)), "{gone}");
    }
    let rows: Vec<(String, String)> = app.ctx.db.read(|db| {
        let mut query = db.prepare("SELECT state, wake_state FROM pr_waits ORDER BY pr_number")?;
        let rows = query.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect();
        rows
    }).await.expect("the waits");
    assert_eq!(rows, [("cancelled".into(), "none".into()), ("matched".into(), "dropped".into())]);
    let (_, after) = ask(&app, "PUT", "/api/sessions/topic:b/close-state", &[], close).await;
    assert_eq!(after["state"]["waits"].as_array().map(|w| w.len()), Some(0), "{after}");
}
