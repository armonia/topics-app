use std::sync::Arc;

use serde_json::json;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Bun, Caller, Ctx, Db, Events, SOLE_WRITER};
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_tasks::ports::{CardPorts, Clock, CommentPorts, ReviewedCard, WritePorts};
use topics_server_tasks::side::cards::step_owners::{take_card, Signature};
use topics_server_tasks::{CreateTaskInput, TaskService, UpdateArgs};

use super::{thread, Board};
#[cfg(unix)]
use crate::wire::slow_git::{git, SlowGit};
use crate::App;

/// A board on a freshly migrated database in a folder of its own.
fn board(name: &str) -> Arc<Board> {
    let dir = std::env::temp_dir().join(format!("wire-tasks-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).unwrap();
    let path = database.opened().path.clone();
    database.close(&SystemEnv).unwrap();
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: Caller::unknown(),
        bun: bun.clone(),
        events: Events::new(bun),
    };
    let app = App::build(ctx, dir, 0);
    app.services.get::<Board>()
}

fn new_card() -> CreateTaskInput {
    serde_json::from_value(json!({
        "projectId": "p", "text": "A card", "status": "backlog", "priority": 1,
        "description": "```question\nShall we?\n- yes\n- no\n```",
    }))
    .unwrap()
}

fn to_todo(id: &str) -> UpdateArgs {
    serde_json::from_value(json!({ "taskId": id, "actor": "human", "by": "user", "projectId": "p", "patch": { "status": "todo" } })).unwrap()
}

/// The service with the board's ports, on a plain connection: create, move,
/// read. The reads inside reach the ports that get no connection.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_created_and_moved_with_the_boards_ports() {
    let board = board("ports");
    tokio::task::spawn_blocking(move || {
        let db = Connection::open(board.app.ctx.data_dir.join("topics.db")).unwrap();
        let service = TaskService::new(&db, &*board);
        let task = service.create(&new_card()).unwrap();
        assert_eq!((task.status.as_str(), task.id.len()), ("backlog", 36));
        assert_eq!(service.update(&to_todo(&task.id)).unwrap().status, "todo");
        let detail = board.read(|svc| svc.get(&task.id, Some("p"))).unwrap().expect("the card");
        assert_eq!(detail.task.status, "todo");
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_created_and_moved_through_the_one_writer() {
    let board = board("writer");
    tokio::task::spawn_blocking(move || {
        let task = board.write(|svc| svc.create(&new_card())).unwrap();
        let id = task.id.clone();
        assert_eq!(board.write(move |svc| svc.update(&to_todo(&id))).unwrap().status, "todo");
    })
    .await
    .unwrap();
}

#[test]
fn a_waits_line_counts_only_for_a_named_owner() {
    let owners = vec!["Sam".to_string()];
    assert_eq!(thread::waits_line(Some("Note: «Aspetta: sam — which one?»."), &owners).as_deref(), Some("which one?"));
    assert_eq!(thread::waits_line(Some("aspetta: Samuel, hm"), &owners), None);
    assert_eq!(thread::waits_line(Some("o la riga `aspetta: sam`: a posto."), &owners), None);
    assert_eq!(thread::waits_line(Some("o la riga `aspetta: sam`: a posto.\naspetta: sam — quale?"), &owners).as_deref(), Some("quale?"));
    let thread = json!([{ "author": "agent:x", "kind": "comment", "content": "```question\nMerge or rewrite?\n- merge\n- rewrite\n```" }]);
    assert_eq!(thread::agent_ask_in_thread(&thread).as_deref(), Some("Merge or rewrite?"));
}

fn connection(board: &Board) -> Connection {
    Connection::open(board.app.ctx.data_dir.join("topics.db")).unwrap()
}

/// A card in review with a picture in its thread gets it as preview, on the
/// connection that asked.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_in_review_gets_the_attached_picture() {
    let board = board("preview");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let service = TaskService::new(&db, &*board);
        let id = service.create(&new_card()).unwrap().id;
        let shot = board.app.ctx.data_dir.join("shot.png");
        // Eight bytes of signature and an IHDR of 100×50: a shape the card accepts.
        std::fs::write(&shot, b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x64\0\0\0\x32\x08\x06\0\0\0\0\0\0\0").unwrap();
        let shot = shot.to_string_lossy().into_owned();
        db.execute("UPDATE tasks SET status = 'review' WHERE id = ?", [&id]).unwrap();
        db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, media, kind, created_at) VALUES ('c1', ?, 'agent', 'done', ?, 'comment', ?)",
            [&id, &json!([shot]).to_string(), &board.now()],
        )
        .unwrap();
        board.promote_review_preview(&db, &id);
        let preview: Option<String> = db.query_row("SELECT preview_image FROM tasks WHERE id = ?", [&id], |r| r.get(0)).unwrap();
        assert_eq!(preview, Some(shot));
    })
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_row_is_written_and_a_land_goes_to_the_landing_desk() {
    let board = board("rows");
    tokio::task::spawn_blocking(move || {
        let row = json!({
            "id": "m1", "session_key": "topic:abc", "role": "assistant", "content": "hello", "blocks": null,
            "partial": 0, "timestamp": board.now(), "sort_order": 0, "parent_id": null, "branch_index": 0,
        });
        board.insert_chat_message(row).unwrap();
        let db = connection(&board);
        let said: String = db.query_row("SELECT content FROM messages WHERE id = 'm1'", [], |r| r.get(0)).unwrap();
        assert_eq!(said, "hello");

        let gate = board.gate_land_action(&db, "p", "t", &json!(false));
        assert_eq!(gate["response"]["status"], 501);
        // The desk takes the ticket; the queue then says the card is not there.
        assert!(board.enqueue_land("p", "t", false, "me")["error"].is_null());

        let node = json!({ "id": "n", "name": "n", "kind": "node", "online": true, "slots": 3 });
        assert_eq!(board.machine_seats(&node, 0), 3);
        assert_eq!(board.machine_seats(&json!("unreadable"), 0), 0);
        assert!(!board.is_chat_busy("topic:abc"));
        assert_eq!(board.paused_project("topic:none"), None);
        let local = board.local_machine_id().unwrap().expect("this machine");
        assert!(!local.is_empty());
    })
    .await
    .unwrap();
}

/// The claim note's reading of the thread, and its slot emptied at each delivery.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_delivery_drops_the_old_claim_note() {
    let board = board("claims");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
        db.execute(
            "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('old', ?, 'verifier', '[consegna] 1', 'review-note', ?)",
            [&id, &board.now()],
        )
        .unwrap();
        assert!(board.delivery_claim_notes(&db, &id, Some("p")).is_empty());
        let left: i64 = db.query_row("SELECT COUNT(*) FROM task_comments WHERE id = 'old'", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
    })
    .await
    .unwrap();
}

/// `tests/unit/reconciler-shadow.test.ts`: on the real schema and the real task
/// service: what it reads, what it records, and that it writes on no card.
#[tokio::test(flavor = "multi_thread")]
async fn the_reconciler_reads_the_board_records_its_reason_and_writes_on_no_card() {
    use std::sync::{Arc as Shared, Mutex};
    use topics_server_tasks::reconciler::{Decision, Ledger, ReconcilerMode, ReconcilerPass, READ_TIMEOUT_MS};

    use super::reconciler::{Deps, MachineRed, TopicsFacts};
    use topics_server_landing::history::carried::OutsideMain;

    let board = board("reconciler");
    let app = board.app.clone();
    let commit = "c".repeat(40);
    let at = commit.clone();
    app.ctx
        .db
        .write(move |db| {
            db.execute_batch(&format!(
                "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, delivery_commit, delivery_branch)
                 VALUES ('r', 'p', 'a card', 'review', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{at}', 'topics/x');"
            ))?;
            Ledger(db).set_mode("p", ReconcilerMode::Shadow, 0)
        })
        .await
        .unwrap();
    let asked: Shared<Mutex<Vec<String>>> = Shared::default();
    let commands = asked.clone();
    let facts = TopicsFacts::new(Shared::new(Deps {
        board,
        review_required: Box::new(|_| Ok(false)),
        turn_alive: Box::new(|_| Some(false)),
        machine_block: Box::new(|| Some(None)),
        quota_spent_until: Box::new(|| None),
        land_pending: Box::new(|_| false),
        repo_of: Box::new(|_, _| Some("/repo".into())),
        branch_exists: Box::new(|_, _| Some(true)),
        on_main: Box::new(|_, _| Some(false)),
        carried: Box::new(|_, _, _| false),
        outside_main: Box::new(|_, _, _| OutsideMain::Nothing),
        work_on_main: Box::new(|_, _| topics_server_worktrees::api::WorkOnMain::There),
        machine_red: Box::new(|_, _| Ok(MachineRed::None)),
        board_repo: Box::new(|_| Some("/repo".into())),
        land_failure: Box::new(|_| None),
        review_fact: Box::new(|_, _| None),
        review_hold: Box::new(|_, _| None),
        run: Box::new(move |argv, _| {
            commands.lock().unwrap().push(argv.join(" "));
            match argv[0] {
                "gh" => (1, String::new(), "timeout".into()),
                _ => (0, "git@github.com:o/r.git\n".into(), String::new()),
            }
        }),
    }));
    let pass = ReconcilerPass {
        db: app.ctx.db.clone(),
        facts: Shared::new(facts),
        effects: None,
        is_active: Box::new(|| true),
        now: Box::new(|| 1_000_000),
        log: Box::new(|line| panic!("{line}")),
        read_timeout_ms: READ_TIMEOUT_MS,
        running: Mutex::default(),
    };
    let rows = "SELECT group_concat(quote(status) || quote(updated_at) || quote(dispatch_state) || quote(stage)) FROM tasks";
    let cards = || app.ctx.db.read_blocking(|db| db.query_row(rows, [], |r| r.get::<_, String>(0))).unwrap();
    let before = cards();
    tokio::task::spawn_blocking(move || pass.run()).await.unwrap();
    assert_eq!(cards(), before);
    let decision = app.ctx.db.read_blocking(|db| Ledger(db).card("r")).unwrap().unwrap().decision;
    assert!(matches!(&decision, Decision::Wait { reason, .. } if reason == "cannot read GitHub: GitHub did not answer"), "{decision:?}");
    assert_eq!(
        *asked.lock().unwrap(),
        [
            "git remote get-url origin",
            "gh pr list --head topics/x --state all --json state,mergeable,mergeStateStatus,headRefOid --limit 10",
            // The requests no card carries, once per board.
            "git remote get-url origin",
            "gh pr list --state open --limit 100 --json number,title,url,headRefName,isDraft,mergeable,reviewDecision,autoMergeRequest,author,statusCheckRollup",
        ]
    );
}

/// `ownerNames` is a column of `app_settings`: a card that waits for one of those
/// people says so (`/api/needs-you` lists the cards that do).
#[tokio::test(flavor = "multi_thread")]
async fn a_card_waiting_for_an_owner_of_the_app_settings_says_so() {
    let board = board("owners");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        db.execute_batch(r#"INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET owner_names_json = '["Sam"]';"#).unwrap();
        let service = TaskService::new(&db, &*board);
        let mut input = new_card();
        input.description = Some("aspetta: Sam — which one?".into());
        let id = service.create(&input).unwrap().id;
        let card = service.get(&id, Some("p")).unwrap().expect("the card");
        assert_eq!(card.task.wait_on_person.expect("it waits"), json!({ "reason": "waits", "detail": "which one?" }));
    })
    .await
    .unwrap();
}

/// The Plan, its forecast and the machines panel read raw rows: for a card in
/// review they get the answer the card carries. A technical question is nobody's.
#[tokio::test(flavor = "multi_thread")]
async fn a_technical_question_waits_for_nobody_and_the_raw_readers_hear_the_cards_answer() {
    let board = board("review-waits");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let service = TaskService::new(&db, &*board);
        let mut input = new_card();
        input.description = Some("A brief".into());
        let id = service.create(&input).unwrap().id;
        let ask = |status: &str, class: &str| {
            db.execute("UPDATE tasks SET status = ?1, human_ask = 'Which one?', human_ask_class = ?2 WHERE id = ?3", (status, class, &id)).unwrap();
            let card = service.get(&id, Some("p")).unwrap().expect("the card").task;
            card.wait_on_person.map(|w| w["reason"].as_str().unwrap_or("").to_string())
        };
        assert_eq!(ask("in_progress", "technical"), None);
        assert_eq!(ask("in_progress", "money").as_deref(), Some("human_ask"));
        for (class, code, reason) in [("money", "board.review.ask.question", "human_ask"), ("technical", "board.review.ask.approve", "review")] {
            let carried = ask("review", class);
            let place = service.get(&id, Some("p")).unwrap().expect("the card").task.review_place.expect("a place");
            assert_eq!((&place["section"], &place["reason"]["key"]), (&json!("you"), &json!(code)));
            assert_eq!(carried.as_deref(), Some(reason));
            assert_eq!(board.review_waits(&db).get(&id), Some(&carried));
        }
        ask("todo", "money");
        assert!(board.review_waits(&db).is_empty());
    })
    .await
    .unwrap();
}

/// Who does each step travels with an open card somebody chose something about,
/// and with no other.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_carries_who_does_each_step_only_when_somebody_chose() {
    let board = board("ownership");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let service = TaskService::new(&db, &*board);
        let id = service.create(&new_card()).unwrap().id;
        let read = || service.get(&id, Some("p")).unwrap().expect("the card").task;
        assert_eq!(read().ownership, None);
        db.execute_batch(&format!(
            "INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES ('p', 'review', 'person', 'x');
             INSERT INTO card_step_owners (card_id, step, owner) VALUES ('{id}', 'work', 'ai_ask');
             INSERT INTO card_holds (card_id, held_by, quote, held_at) VALUES ('{id}', 'user', 'mine', 't1');
             INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES ('{id}', 'work', 'ai_ask', 'user', 'ask me', 't2');"
        ))
        .unwrap();
        let expected = json!({
            "board": { "review": "person" }, "card": { "work": "ai_ask" }, "boardAutoMerge": false,
            "hold": { "by": "user", "quote": "mine", "at": "t1" }, "changed": { "work": { "at": "t2", "quote": "ask me" } },
            "reviewOkCommit": null, "conflictCommit": null, "conflictByAi": false, "personLookCommit": null,
        });
        assert_eq!(read().ownership, Some(expected.clone()));
        let listed = board.read(|svc| svc.get(&id, Some("p"))).unwrap().expect("the card").task;
        assert_eq!(serde_json::to_value(&listed).unwrap()["ownership"], expected);
        db.execute("UPDATE tasks SET status = 'done' WHERE id = ?", [&id]).unwrap();
        assert_eq!(read().ownership, None);
    })
    .await
    .unwrap();
}

/// A note that asks git takes no reader: it is written while others hold them all.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_late_claim_note_is_written_without_a_reader() {
    let board = board("late-claims");
    let db = connection(&board);
    let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
    db.execute(
        "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('said', ?, 'agent:x', 'Fixed in commit 1a2b3c4d5e.', 'comment', ?)",
        [&id, &board.now()],
    )
    .unwrap();
    let held = Arc::new(std::sync::Barrier::new(5));
    let (release, _) = tokio::sync::broadcast::channel::<()>(1);
    for _ in 0..4 {
        let (side, held, mut over) = (board.side.clone(), held.clone(), release.subscribe());
        std::thread::spawn(move || {
            side.read_blocking(|_| {
                held.wait();
                let _ = over.blocking_recv();
                Ok(())
            })
        });
    }
    held.wait();
    let (writer, task) = (board.clone(), id.clone());
    let now = board.app.ctx.db.write(move |c| Ok(writer.delivery_claim_notes(c, &task, Some("p")))).await.unwrap();
    assert!(now.is_empty(), "git was not asked: {now:?}");
    let noted = || db.query_row("SELECT COUNT(*) FROM task_comments WHERE task_id = ? AND content LIKE '[consegna]%'", [&id], |r| r.get::<_, i64>(0)).unwrap();
    // A minute at most: the old wait fails here instead of hanging.
    for _ in 0..1200 {
        if noted() > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let found = noted();
    drop(release);
    assert_eq!(found, 1, "the note waited for a reader");
}

/// A repository on `branch`, one commit past `main`, and the chat that works in it.
#[cfg(unix)]
fn working_chat(board: &Board, chat: &str, branch: &str) -> std::path::PathBuf {
    let repo = board.app.ctx.data_dir.join(chat);
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-qb", "main"]);
    git(&repo, &["commit", "-qm", "first", "--allow-empty"]);
    git(&repo, &["checkout", "-qb", branch]);
    git(&repo, &["commit", "-qm", "second", "--allow-empty"]);
    connection(board)
        .execute(
            "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, ?2, 'x', 'x')",
            [chat, &repo.to_string_lossy()],
        )
        .unwrap();
    repo
}

/// The status, the chip, the chat and the branch of a card.
#[cfg(unix)]
type Left = (String, Option<String>, Option<String>, Option<String>);

#[cfg(unix)]
type Change = fn(&Connection, &str) -> topics_server_core::rusqlite::Result<()>;

/// The write of the "I'll do this one" button.
#[cfg(unix)]
fn take(db: &Connection, id: &str) -> topics_server_core::rusqlite::Result<()> {
    assert!(take_card(db, id, Signature { actor: "user", quote: None })?, "somebody held the card already");
    Ok(())
}

/// Puts a card of the chat `one` to wait. While its git is stopped another write, `change`
/// on the card, must go through. The status, the chip, the chat and the branch the card is
/// left with, and whether the wait was refused.
#[cfg(unix)]
async fn wait_while_git_is_slow(name: &str, change: Change) -> (Left, bool) {
    let board = board(name);
    let repo = working_chat(&board, "one", "card/one");
    working_chat(&board, "two", "card/two");
    let db = connection(&board);
    let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
    db.execute("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working', assigned_topic_id = 'one' WHERE id = ?", [&id]).unwrap();

    let slow = SlowGit::on(&repo);
    let (waiter, args) = (board.clone(), json!({ "taskId": id, "reason": "CI", "minutes": 15 }));
    let waiting = tokio::task::spawn_blocking(move || waiter.defer_for_wait(&args));
    let stopped = tokio::task::spawn_blocking(move || slow.stopped()).await.unwrap();
    let (asked, card) = (std::time::Instant::now(), id.clone());
    let other = board.app.ctx.db.write(move |c| change(c, &card));
    let other = tokio::time::timeout(std::time::Duration::from_secs(3), other).await;
    let took = asked.elapsed();
    drop(stopped);
    let answered = waiting.await.unwrap();
    assert!(other.is_ok(), "another write waited for git: {took:?}");
    println!("the other write took {took:?}");
    let sql = "SELECT status, dispatch_state, assigned_topic_id, prior_branch FROM tasks WHERE id = ?";
    let left: Left = db.query_row(sql, [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
    let refused = match answered {
        Ok(card) => {
            assert_eq!((&card.status, &card.dispatch_state), (&left.0, &left.1), "the agent is told the card as it is");
            false
        }
        Err(refusal) => {
            assert_eq!(refusal.code, "card_changed", "a card that changed under the wait");
            true
        }
    };
    (left, refused)
}

#[cfg(unix)]
fn waiting_on(branch: &str) -> Left {
    ("todo".into(), Some("waiting".into()), None, Some(branch.into()))
}

/// @covers WORKTREE-18
/// @covers RUSTSRV-10
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_card_put_to_wait_asks_git_before_it_takes_the_writer() {
    let kept = wait_while_git_is_slow("wait-git", |c, id| c.execute("UPDATE tasks SET priority = 2 WHERE id = ?", [id]).map(drop)).await;
    assert_eq!(kept, (waiting_on("card/one"), false));
}

/// The branch git named belongs to a chat the card has left: git is asked again.
///
/// @covers RUSTSRV-10
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_changes_chat_while_git_answers_keeps_the_branch_of_the_new_one() {
    let kept = wait_while_git_is_slow("wait-moved", |c, id| c.execute("UPDATE tasks SET assigned_topic_id = 'two' WHERE id = ?", [id]).map(drop)).await;
    assert_eq!(kept, (waiting_on("card/two"), false));
}

/// Who moves the card, or takes it from its agent, while git answers comes last and wins,
/// and the agent is refused.
///
/// @covers RUSTSRV-10
/// @covers RUSTSRV-16
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_card_a_person_moves_while_git_answers_stays_where_it_was_put() {
    let moves: [(&str, Change, Left); 4] = [
        (
            "wait-review",
            |c, id| c.execute("UPDATE tasks SET status = 'review', dispatch_state = NULL WHERE id = ?", [id]).map(drop),
            ("review".into(), None, Some("one".into()), None),
        ),
        (
            "wait-backlog",
            |c, id| c.execute("UPDATE tasks SET status = 'backlog', dispatch_state = NULL, assigned_topic_id = NULL WHERE id = ?", [id]).map(drop),
            ("backlog".into(), None, None, None),
        ),
        ("wait-taken", take, ("in_progress".into(), Some("working".into()), Some("one".into()), None)),
        (
            "wait-archived",
            |c, id| c.execute("UPDATE tasks SET archived = 1 WHERE id = ?", [id]).map(drop),
            ("in_progress".into(), Some("working".into()), Some("one".into()), None),
        ),
    ];
    let mut undone = Vec::new();
    for (name, change, put) in moves {
        let (kept, refused) = wait_while_git_is_slow(name, change).await;
        if kept != put || !refused {
            undone.push((name, kept, refused));
        }
    }
    assert!(undone.is_empty(), "the wait undid the move, or did not say it was refused: {undone:?}");
}

/// A card in a person's hands is not parked under them, as the Bun routes answer.
///
/// @covers RUSTSRV-16
#[tokio::test(flavor = "multi_thread")]
async fn a_card_a_person_holds_is_not_put_to_wait() {
    let board = board("wait-held");
    let db = connection(&board);
    let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
    db.execute("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?", [&id]).unwrap();
    assert!(take_card(&db, &id, Signature { actor: "user", quote: None }).unwrap());
    let ask = || board.defer_for_wait(&json!({ "taskId": id, "reason": "CI", "minutes": 15 }));
    assert_eq!(tokio::task::block_in_place(ask).unwrap_err().code, "card_changed");
    let status: String = db.query_row("SELECT status FROM tasks", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "in_progress");
}

/// The door the routes use without a dispatcher: nothing is written of a wait that is over.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_not_parked_on_a_mail_wait_that_is_over() {
    let board = board("wait-over");
    let db = connection(&board);
    let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
    db.execute(
        "INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w', 'card', ?, 'work', 'them@example.org', 'x', '2999-01-01T00:00:00.000Z', 'x')",
        [&id],
    )
    .unwrap();
    let ask = || board.defer_for_wait(&json!({ "taskId": id, "reason": "mail", "until": "2999-01-01T00:00:00.000Z", "mailWaitId": "w" }));
    db.execute("UPDATE mail_waits SET status = 'matched', wake_state = 'delivered'", []).unwrap();
    assert_eq!(tokio::task::block_in_place(ask).unwrap_err().code, "wait_over");
    let left = |sql: &str| db.query_row(sql, [], |r| r.get::<_, String>(0)).unwrap();
    assert_eq!((left("SELECT status FROM tasks"), left("SELECT COUNT(*) || '' FROM task_comments")), ("backlog".into(), "0".into()));
    db.execute("UPDATE mail_waits SET status = 'open', wake_state = 'none'", []).unwrap();
    assert_eq!(tokio::task::block_in_place(ask).unwrap().wait_reason.as_deref(), Some("mail-wait:w"));
    // Parked on a live wait: another one does not take the card over.
    db.execute(
        "INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w2', 'card', ?, 'work', 'other@example.org', 'x', '2999-01-01T00:00:00.000Z', 'x')",
        [&id],
    )
    .unwrap();
    let second = || board.defer_for_wait(&json!({ "taskId": id, "reason": "mail", "until": "2999-01-01T00:00:00.000Z", "mailWaitId": "w2" }));
    assert_eq!(tokio::task::block_in_place(second).unwrap_err().code, "already_waiting");
    assert_eq!(left("SELECT wait_reason FROM tasks"), "mail-wait:w");
}

/// The copy of another machine's card is measured where it was born: here it
/// would say «checks queued» for ever. The same card of this board does wait.
/// @covers KANBAN-REVIEW-PLACE-01
#[tokio::test(flavor = "multi_thread")]
async fn a_nodes_mirror_never_waits_for_checks_here() {
    let board = board("mirror");
    tokio::task::spawn_blocking(move || {
        let db = connection(&board);
        let id = TaskService::new(&db, &*board).create(&new_card()).unwrap().id;
        db.execute("INSERT INTO board_settings (project_id, review_checks) VALUES ('p', ?)", [r#"[{"name":"t","cmd":"true"}]"#]).unwrap();
        let queued = |project: &str, mirror_of: Option<&str>| {
            board.measure_is_queued(&ReviewedCard {
                id: id.clone(),
                project_id: project.into(),
                delivery_branch: Some("topics/one".into()),
                delivery_commit: Some("0123456789abcdef".into()),
                checks_state: None,
                checks_commit: None,
                human_ask: None,
                claude_task_id: mirror_of.map(Into::into),
            })
        };
        assert!(queued("p", None), "a card of this board waits for its bar");
        assert!(!queued("p", Some("node-run:abc")), "a mirror waits for nothing here");
        assert!(!queued("no-bar", None), "a board with no declared check has nothing to run");
    })
    .await
    .unwrap();
}

/// Two reads of a queued card 30 s apart, the machine busy and its figures moving:
/// the same bytes, so the board page answers "not modified".
// @covers KANBAN-64
#[tokio::test(flavor = "multi_thread")]
async fn a_card_waiting_for_resources_reads_the_same_while_the_load_moves() {
    use topics_server_capacity::api::BlockSignal;
    let board = board("steady-wait");
    let signal = match board.app.services.find::<BlockSignal>() {
        Some(signal) => signal,
        None => {
            board.app.services.put(Arc::new(BlockSignal::default()));
            board.app.services.get::<BlockSignal>()
        }
    };
    tokio::task::spawn_blocking(move || {
        let db = Connection::open(board.app.ctx.data_dir.join("topics.db")).unwrap();
        let on = "INSERT OR IGNORE INTO app_settings (id, auto_dispatch) VALUES (1, 1); UPDATE app_settings SET auto_dispatch = 1;";
        db.execute_batch(on).unwrap();
        let service = TaskService::new(&db, &*board);
        // No question on it: a card that asks the person says nothing about the machine.
        let plain = serde_json::from_value(json!({ "projectId": "p", "text": "A card", "status": "backlog", "priority": 1 })).unwrap();
        let task = service.create(&plain).unwrap();
        service.update(&to_todo(&task.id)).unwrap();
        service.set_dispatch_state(&task.id, Some("queued"), None).unwrap();
        let read = || serde_json::to_string(&board.read(|svc| svc.get(&task.id, Some("p"))).unwrap().expect("the card").task).unwrap();
        signal.publish(None, None, Some("Topics usa 5,0 dei 4,0 core"), None);
        let first = read();
        assert!(first.contains("resourcePressure") && first.contains("5,0"), "the card says why it waits: {first}");
        signal.publish(None, None, Some("Topics usa 5,4 dei 4,0 core"), None);
        assert_eq!(read(), first);
        signal.publish(None, None, None, None);
        assert_eq!(read(), first);
    })
    .await
    .unwrap();
}

