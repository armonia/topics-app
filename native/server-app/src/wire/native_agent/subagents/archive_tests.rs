use super::*;

/// The ceiling on the real host: no verdict before the first quota
/// reading, the verdict in quota points once it is there.
#[tokio::test(flavor = "multi_thread")]
async fn the_ceiling_waits_for_the_shared_quota_reading() {
    use topics_server_native_agent::subagent::{CapUnit, SpendCaps};
    let app = crate::wire::nodes::test_app("subagent-ceiling");
    let host = Host { app: Arc::downgrade(&app), handle: Handle::current() };
    let spend = Spend::new(app.ctx.db.clone(), Arc::new(host.clone()), Arc::new(|_| None), Arc::new(TokioClock::default()));
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','mother','a','/tmp','running','topics','s','x');",
            )
        })
        .await
        .expect("child");
    assert_eq!((host.quota_reading(), host.points_per_usd()), (None, None));
    crate::wire::metering::money::quota_fixture::priced_chats(&app).await;
    assert!(host.points_per_usd().is_some_and(|rate| rate > 0.0));
    let caps = SpendCaps { unit: Some(CapUnit::Pct), child: 0.001, chain: 0.0, parent: None };
    let verdict = tokio::task::spawn_blocking(move || spend.verdict("s", Some(caps))).await.expect("thread").expect("verdict");
    assert!(verdict.over && verdict.detail.contains("% of the week"), "{}", verdict.detail);
}

/// A child chat woken by its own command opens a turn nobody here sent: the
/// parent gets its result, once. One turn sent by the parent stays one result.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_wakes_a_child_is_reported_to_its_parent_once() {
    use topics_server_providers::registry::config::ProviderConfig;
    let app = crate::wire::nodes::test_app("subagent-woken");
    // An endpoint that refuses the connection: the turn opens, writes its row and fails on its own.
    let mut config = ProviderConfig::new("openai-compatible");
    config.0.insert("endpoint".into(), json!({ "id": "none", "label": "none", "baseUrl": "http://127.0.0.1:9/v1", "kind": "openai-compatible" }));
    let registry = app.services.get::<Registry>();
    let provider = registry.register(&config).expect("provider");
    registry.set_default(provider.name()).expect("default");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
                INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');",
            )
        })
        .await
        .expect("rows");
    start(&app);
    let reported = |turns: i64| {
        let app = app.clone();
        async move {
            let read = || {
                app.ctx.db.read_blocking(|c| {
                    let turns: i64 = c.query_row("SELECT turns_reported FROM subagents WHERE id = 'a'", [], |r| r.get(0))?;
                    let claimed: i64 = c.query_row("SELECT COUNT(*) FROM subagent_reported_turns WHERE subagent_id = 'a'", [], |r| r.get(0))?;
                    Ok((turns, claimed))
                })
            };
            for _ in 0..400 {
                if read().expect("read").0 >= turns {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            // Long enough for a second result of the same turn to land.
            tokio::time::sleep(Duration::from_millis(500)).await;
            read().expect("read")
        }
    };

    let wake = json!({ "sessionKey": "child", "messages": [{ "role": "user", "content": "[woken]" }],
        "processExit": { "processId": "p1", "exitCode": 0, "label": "build" } });
    let response = call(app.clone(), Method::POST, "/api/chat", wake.to_string()).await.expect("route");
    assert_eq!(response.status(), StatusCode::OK);
    drain(response.into_body()).await.expect("stream");
    assert_eq!(reported(1).await, (1, 1));

    let row = app.ctx.db.read_blocking(|c| Ok(get_subagent_by_session_key(c, "child"))).expect("read").map(topics_server_subagents::native_row).expect("row");
    let natives = app.services.get::<NativeSubagents>();
    natives.send_to_native_child(&row, "more", None).await.expect("sent");
    assert_eq!(reported(2).await, (2, 2));
}

async fn rows(app: &Arc<App>, rows: String) {
    app.ctx.db.write(move |db| db.execute_batch(&rows)).await.expect("rows");
}

fn one(app: &Arc<App>, query: &str) -> String {
    app.ctx.db.read_blocking(|c| c.query_row(query, [], |r| r.get(0))).expect("read")
}

/// A Stop on a child reaches the children it launched in a terminal, and nobody else's.
///
/// @covers SUBAGENT-19
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_child_stops_the_terminal_children_it_launched() {
    let app = crate::wire::nodes::test_app("subagent-terminal-child");
    let tree = "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
        INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES
          ('a','parent','a','/tmp','running','topics','child','x'), ('its','child','t','/tmp','running','claude-code',NULL,'x'), ('other','parent','o','/tmp','running','claude-code',NULL,'x');";
    rows(&app, tree.into()).await;
    start(&app);
    let row = app.ctx.db.read_blocking(|c| Ok(get_subagent_by_session_key(c, "child"))).expect("read").map(topics_server_subagents::native_row).expect("row");
    app.services.get::<NativeSubagents>().stop_native_child(&row, false).await.expect("stopped");
    let state = |id: &str| one(&app, &format!("SELECT state FROM subagents WHERE id = '{id}'"));
    for _ in 0..200 {
        if state("its") == "stopped" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!((state("a"), state("its"), state("other")), ("stopped".into(), "stopped".into(), "running".into()));
}

/// Two children whose turn a restart cut. The resume can still send the first, so its
/// parent hears nothing yet; the second has its answer written, and is given up.
///
/// @covers SUBAGENT-19
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_the_resume_can_still_send_is_not_reported_cut_short() {
    let app = crate::wire::nodes::test_app("subagent-cut-turn");
    let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 10 * 60_000);
    let cut = format!("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','cut','x','x'), ('d','d','d','over','x','x');
        INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','cut','x'), ('b','parent','b','/tmp','running','topics','over','x');
        INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order) VALUES ('u1','cut','user','go',NULL,0,'{at}',1), ('u2','over','user','go',NULL,0,'{at}',1),
          ('m2','over','assistant','half an answer','[{{\"type\":\"text\",\"text\":\"half an answer\"}}]',0,'{at}',2);
        INSERT INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES ('a','u1','{at}'), ('b','u2','{at}');");
    rows(&app, cut).await;
    app.services.put(Resume::new(app.clone(), Handle::current()));
    start(&app);
    app.services.get::<NativeSubagents>().adopt_native_children_at_boot(Some(0), Some(10)).await;
    let reported = |id: &str| one(&app, &format!("SELECT CAST(COUNT(*) AS TEXT) FROM subagent_reported_turns WHERE subagent_id = '{id}'"));
    assert_eq!((reported("a"), reported("b")), ("0".into(), "1".into()), "(the one sent again, the one given up)");
    assert_eq!(one(&app, "SELECT state FROM subagents WHERE id = 'a'"), "running");
}

/// A child's turn ends and its chat is archived; its goal opens the next turn there, and
/// the server restarts. The boot killed that turn as one of an archived chat, and the
/// parent heard «lost».
///
/// @covers SUBAGENT-19
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_its_goal_opened_in_an_archived_child_outlives_a_restart() {
    let app = crate::wire::nodes::test_app("subagent-goal-turn");
    let at = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 10 * 60_000);
    rows(&app, format!("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
        INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('c','parent','c','/tmp','running','topics','child','x');
        INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u1','child','user','go',0,'{at}',1);")).await;
    start(&app);
    let natives = app.services.get::<NativeSubagents>();
    natives.on_turn_start("child", "u1", false, None).expect("first turn");
    app.services.get::<TurnEnds>().record("child", json!({ "end": "end_turn", "turnId": "u1" }));
    app.services.get::<TurnEnded>().announce("child");
    let archived = || one(&app, "SELECT CAST(archived AS TEXT) FROM topics WHERE id = 'c'");
    for _ in 0..200 {
        if archived() == "1" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let closed = || app.ctx.db.read_blocking(|c| Ok(crate::wire::chat::closed_chat(c, "child"))).expect("read");
    assert_eq!((archived(), closed()), ("1".into(), Some("archived topic")), "over, and out of view");

    rows(&app, format!("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('u2','child','user','Objective still open',0,'{at}',2);")).await;
    natives.on_turn_start("child", "u2", false, None).expect("the goal's turn");
    assert_eq!(closed(), None, "the boot keeps the turn");
    // The ends live in memory: the server that starts has none.
    app.services.get::<TurnEnds>().take("child");
    let resume = Resume::new(app.clone(), Handle::current());
    let sent_again = tokio::task::spawn_blocking(move || resume.cut_turn_resumable("child")).await.expect("join");
    assert_eq!(sent_again, Ok(true), "a turn that did not survive is sent again, not reported lost");
}

/// A child that is over leaves through the archive of the system
/// (`routers-first.ts`), which does not write a person's `archive`.
#[tokio::test(flavor = "multi_thread")]
async fn an_ended_childs_chat_is_archived_as_a_subagents_end() {
    let app = crate::wire::nodes::test_app("subagent-end");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                r#"INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, archived) VALUES ('p','p','p','parent','x','x',1), ('c','c','c','child','x','x',0);
                INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at, ended_at) VALUES ('a','parent','a','/tmp','retired','topics','child','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');"#,
            )
        })
        .await
        .expect("rows");
    start(&app);
    adopt_children(&app);
    // No call of the sweep here: the start itself owes it.
    for _ in 0..200 {
        let done = app.ctx.db.read(|c| c.query_row("SELECT archived FROM topics WHERE id = 'c'", [], |r| r.get::<_, i64>(0))).await.expect("read");
        let written = app.ctx.db.read(|c| c.query_row("SELECT COUNT(*) FROM retirements WHERE ref_id = 'c'", [], |r| r.get::<_, i64>(0))).await.expect("read");
        if done == 1 && written == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let row: (i64, Option<String>) = app
        .ctx
        .db
        .read(|c| c.query_row("SELECT t.archived, r.reason FROM topics t LEFT JOIN retirements r ON r.ref_id = t.id WHERE t.id = 'c'", [], |r| Ok((r.get(0)?, r.get(1)?))))
        .await
        .expect("read");
    assert_eq!(row, (1, Some("subagent-end".into())));
}

/// The wake it asked for is a row of the server: with one still open the
/// turn is over, the child is not, and its chat stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_with_an_open_wait_is_still_at_work() {
    let app = crate::wire::nodes::test_app("subagent-open-wait");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('w','w','w','waits','x','x'), ('d','d','d','done','x','x');
                INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at)
                    VALUES ('a','parent','a','/tmp','running','topics','waits','2026-01-01T00:00:00.000Z'), ('b','parent','b','/tmp','running','topics','done','2026-01-01T00:00:00.000Z');
                INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('l', 'waits', 'pid', '42', '2999-01-01T00:00:00.000Z', 'x');",
            )
        })
        .await
        .expect("rows");
    start(&app);
    let natives = app.services.get::<NativeSubagents>();
    for child in ["waits", "done"] {
        natives.on_turn_start(child, child, false, None).expect("turn");
        app.services.get::<TurnEnds>().record(child, json!({ "end": "end_turn", "turnId": child }));
        app.services.get::<TurnEnded>().announce(child);
    }
    let read = || {
        let of = |c: &rusqlite::Connection, id: &str| {
            let sql = "SELECT s.state, t.archived, s.turns_reported FROM subagents s JOIN topics t ON t.session_key = s.session_key WHERE s.id = ?";
            c.query_row(sql, [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))
        };
        app.ctx.db.read_blocking(|c| Ok((of(c, "a")?, of(c, "b")?))).expect("read")
    };
    for _ in 0..200 {
        let (waits, done) = read();
        if waits.2 == 1 && done.1 == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(read(), (("running".into(), 0, 1), ("retired".into(), 1, 1)));
}

/// A wake writes its message and then opens its turn. A look at the child between the two
/// saw nothing owed and nothing at work: its chat was archived while it was coming back,
/// and the waits of that turn were cancelled without a word.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_whose_wake_is_opening_its_turn_is_still_at_work() {
    let app = crate::wire::nodes::test_app("subagent-wake-opening");
    let woken = "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
        INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');
        INSERT INTO subagent_reported_turns (subagent_id, turn_id, status, reported_at) VALUES ('a','t1','completed','2026-01-01T00:00:00.000Z');";
    rows(&app, woken.into()).await;
    start(&app);
    let natives = app.services.get::<NativeSubagents>();
    let child = || one(&app, "SELECT s.state || ' ' || t.archived FROM subagents s JOIN topics t ON t.session_key = s.session_key WHERE s.id = 'a'");
    let opening = crate::wire::chat_api::turn::hold_opening(&app, "child");
    natives.adopt_native_children_at_boot(Some(0), Some(10)).await;
    assert_eq!(child(), "running 0");
    // The turn never came, and nothing else is owed: now it is over.
    drop(opening);
    natives.adopt_native_children_at_boot(Some(0), Some(10)).await;
    assert_eq!(child(), "retired 1");
}

/// The end of a child's turn is recorded before the next one can open:
/// heard later it was taken for another turn's, and its result was lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_end_of_a_childs_turn_is_recorded_before_the_next_one_opens() {
    let app = crate::wire::nodes::test_app("subagent-turn-end");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','parent','x','x'), ('c','c','c','child','x','x');
                INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','parent','a','/tmp','running','topics','child','2026-01-01T00:00:00.000Z');",
            )
        })
        .await
        .expect("rows");
    start(&app);
    let natives = app.services.get::<NativeSubagents>();
    natives.on_turn_start("child", "u1", false, None).expect("first turn");
    app.services.get::<TurnEnds>().record("child", json!({ "end": "end_turn", "turnId": "u1" }));
    app.services.get::<TurnEnded>().announce("child");
    // Nothing awaited in between: whatever the announce only queued comes too late.
    natives.on_turn_start("child", "u2", false, None).expect("next turn");

    let claimed = || {
        app.ctx
            .db
            .read_blocking(|c| c.query_row("SELECT COUNT(*) FROM subagent_reported_turns WHERE subagent_id = 'a' AND turn_id = 'u1'", [], |r| r.get::<_, i64>(0)))
            .expect("read")
    };
    for _ in 0..200 {
        if claimed() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(claimed(), 1, "the result of the first turn reached the parent");
}

/// A listener of the end takes the engine's turn, and whoever drives a child
/// holds it while asking for the streams: an end announced with the streams
/// held stops both for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_end_of_a_stream_is_announced_with_the_streams_free() {
    let app = crate::wire::nodes::test_app("subagent-end-unlocked");
    let prompt = app.services.get::<PromptService>();
    let path = app.ctx.db.read_blocking(|c| Ok(c.path().map(str::to_string))).expect("read").expect("file");
    let db = rusqlite::Connection::open(path).expect("db");
    let thread = prompt.thread(&db);
    prompt.streams().start_stream(&thread, "child", "row", None, false, false);
    let heard = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (seen, asked) = (heard.clone(), prompt.clone());
    app.services.get::<TurnEnded>().on_turn_ended(move |_| {
        let (answer, answered) = std::sync::mpsc::channel();
        let asked = asked.clone();
        std::thread::spawn(move || answer.send(asked.streams().is_streaming("child").is_some()));
        seen.lock().expect("heard").push(answered.recv_timeout(Duration::from_secs(5)).is_ok());
    });
    prompt.end_stream(&thread, "child", &Default::default());
    assert_eq!(*heard.lock().expect("heard"), vec![true], "another thread reaches the streams while the end is heard");
}

/// The preview note lands after the child's last words, before the report is
/// read: the parent still gets the words, and the child opens no other turn.
/// @covers SUBAGENT-19
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_preview_note_is_not_the_report_of_a_childs_turn() {
    use topics_server_review::ports::preview::PreviewHost;
    let app = crate::wire::nodes::test_app("subagent-preview-note");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('p','p','p','topic:parent','x','x'), ('c','c','c','topic:child','x','x');
                INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES ('a','topic:parent','a','/tmp','running','topics','topic:child','2026-01-01T00:00:00.000Z');",
            )
        })
        .await
        .expect("rows");
    start(&app);
    let prompt = app.services.get::<PromptService>();
    let say = |role: &'static str, words: &'static str| {
        let prompt = prompt.clone();
        let db = app.ctx.db.clone();
        async move {
            db.write(move |c| Ok(prompt.thread(c).append_local_message("topic:child", role, words, &Default::default(), None, None)))
                .await
                .expect("write")
                .expect("row")
        }
    };
    let turn = say("user", "build the table").await["id"].as_str().expect("id").to_string();
    let natives = app.services.get::<NativeSubagents>();
    natives.on_turn_start("topic:child", &turn, false, None).expect("turn");
    // The session is still held, as while the route writes the last words.
    let ledger = app.services.get::<std::sync::Mutex<TurnLedger>>();
    ledger.lock().expect("ledger").set("topic:child", TurnSource::Route, true);
    say("assistant", "The table is built. Shall I go on?").await;
    app.services.get::<TurnEnds>().record("topic:child", json!({ "end": "end_turn", "turnId": turn }));
    app.services.get::<TurnEnded>().announce("topic:child");
    let host = crate::wire::review::ReviewHost::new(&app);
    PreviewHost::post_chat_message(&host, "c", "Anteprima: non avviata. Memoria quasi finita.", &[]).await.expect("note"); // allow-italian: the note as the server writes it
    ledger.lock().expect("ledger").set("topic:child", TurnSource::Route, false);

    // What the parent is told: the result still owed, or the row that woke it.
    let told = || {
        app.ctx
            .db
            .read_blocking(|c| {
                let mut statement = c.prepare(
                    "SELECT pending_results FROM subagents WHERE id = 'a' AND pending_results IS NOT NULL
                     UNION ALL SELECT content FROM messages WHERE session_key = 'topic:parent' AND role = 'user'",
                )?;
                let rows = statement.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows.join("\n"))
            })
            .expect("read")
    };
    for _ in 0..400 {
        if !told().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let told = told();
    assert!(told.contains("The table is built"), "{told}");
    assert!(!told.contains("Anteprima"), "{told}"); // allow-italian: the opening of the note
    // Long enough for a turn the note would start.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let child: Vec<(String, String)> = app
        .ctx
        .db
        .read(|c| {
            let mut statement = c.prepare("SELECT role, content FROM messages WHERE session_key = 'topic:child' ORDER BY sort_order")?;
            let rows = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .expect("read");
    let roles: Vec<&str> = child.iter().map(|(role, _)| role.as_str()).collect();
    assert_eq!(roles, ["user", "assistant", "assistant"], "{child:?}");
    assert!(child[2].1.starts_with("Anteprima:"), "the note stays in the child's chat: {child:?}"); // allow-italian: the opening of the note
}
