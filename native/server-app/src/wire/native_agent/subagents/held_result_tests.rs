//! A child that closes its turn waiting for something of its own, down to the chat of its parent.

use super::*;

/// Half of the wakes of a mother chat were children saying «I wait for the CI, I go on by myself»: each one made her
/// read her whole conversation again. What they say stays owed, and goes with her next turn.
/// @covers SUBAGENT-45
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_that_waits_for_its_own_event_does_not_wake_its_parent() {
    let app = crate::wire::nodes::test_app("subagent-held-result");
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES
                   ('p','p','p','topic:mother','x','x'), ('q','q','q','topic:other','x','x'), ('w','w','w','topic:waits','x','x'), ('d','d','d','topic:done','x','x');
                 INSERT INTO subagents (id, parent_session_key, name, cwd, state, runtime, session_key, created_at) VALUES
                   ('a','topic:mother','a','/tmp','running','topics','topic:waits','2026-01-01T00:00:00.000Z'),
                   ('b','topic:other','b','/tmp','running','topics','topic:done','2026-01-01T00:00:00.000Z');
                 INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('l', 'topic:waits', 'pid', '42', '2999-01-01T00:00:00.000Z', 'x');",
            )
        })
        .await
        .expect("rows");
    start(&app);
    crate::wire::chat_around::start_wakes(&app);
    let (prompt, natives) = (app.services.get::<PromptService>(), app.services.get::<NativeSubagents>());
    // A question is told within seconds: an answer that asks nothing has minutes of quiet before it.
    for (child, words) in [("topic:waits", "The build is still running."), ("topic:done", "The build is over. Shall I deploy it?")] {
        let writer = prompt.clone();
        let turn = app
            .ctx
            .db
            .write(move |c| {
                let thread = writer.thread(c);
                let asked = thread.append_local_message(child, "user", "follow the build", &Default::default(), None, None).expect("row");
                Ok(asked["id"].as_str().expect("id").to_string())
            })
            .await
            .expect("turn");
        natives.on_turn_start(child, &turn, false, None).expect("start");
        let writer = prompt.clone();
        app.ctx
            .db
            .write(move |c| Ok(writer.thread(c).append_local_message(child, "assistant", words, &Default::default(), None, None).map(drop).expect("row")))
            .await
            .expect("answer");
        app.services.get::<TurnEnds>().record(child, json!({ "end": "end_turn", "turnId": turn }));
        app.services.get::<TurnEnded>().announce(child);
    }
    let count = |sql: &'static str| app.ctx.db.read_blocking(move |c| c.query_row(sql, [], |r| r.get::<_, i64>(0))).expect("count");
    let told_other = || count("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:other'");
    for _ in 0..1200 {
        if told_other() > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(told_other() > 0, "a child that waits for nothing wakes its parent as before");
    assert_eq!(count("SELECT COUNT(*) FROM messages WHERE session_key = 'topic:mother'"), 0, "the one that waits wakes nobody");
    assert_eq!(count("SELECT COUNT(*) FROM subagents WHERE id = 'a' AND pending_results IS NOT NULL"), 1, "and its result is still owed");

    // Her next turn, whatever opens it, takes the result along.
    let taken = crate::wire::chat_around::wakes::take_held_results(&app, "topic:mother").expect("the result kept back");
    assert!(taken["text"].as_str().is_some_and(|t| t.contains("The build is still running.")), "{taken}");
    crate::wire::chat_around::wakes::held_results_heard(&app, &taken);
    for _ in 0..200 {
        if count("SELECT COUNT(*) FROM subagents WHERE id = 'a' AND pending_results IS NOT NULL") == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(count("SELECT COUNT(*) FROM subagents WHERE id = 'a' AND pending_results IS NOT NULL"), 0, "told once");
}
