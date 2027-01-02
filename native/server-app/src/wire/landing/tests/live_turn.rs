//! A delivered card whose turn is still open: who waits for it and who lands it.

use super::passes::{dispatcher, green_card, status_of_card, swept_onto_main, turn, LANDS, STAYS};
use super::*;

/// A card delivered while its turn is still open: offering it to the lander is no
/// failure, and it lands once the turn is over.
///
/// @covers RUSTSRV-15
#[tokio::test(flavor = "multi_thread")]
async fn the_automatic_land_waits_for_the_open_turn() {
    let folder = Folder::new("live-turn");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';".into());
    turn(&app, "topic:abcdef12", true);
    let offered = blocking(&desk(&app), |desk| desk.try_auto_land("p", "t1")).await;
    assert_eq!(offered, Ok(()));
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    assert_eq!(status_of_card(&app), "review");
    // The turn over, the next round lands it.
    turn(&app, "topic:abcdef12", false);
    assert!(swept_onto_main(&app, &repo, LANDS).await);
}

/// A person's land does not wait: it merges, then cuts the turn and closes its attempt.
///
/// @covers RUSTSRV-15
#[tokio::test(flavor = "multi_thread")]
async fn a_persons_land_merges_a_card_whose_turn_is_open_and_cuts_it() {
    let folder = Folder::new("live-turn-person");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';
               INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1','t1',0,'running','x');".into());
    turn(&app, "topic:abcdef12", true);
    let project = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    blocking(&desk(&app), move |desk| desk.land_direct(&project, "t1", false, "me").map(drop)).await.unwrap();
    let until = std::time::Instant::now() + LANDS;
    let attempt = || value(&app, "SELECT state FROM task_attempts WHERE id = 'a1'").unwrap();
    while (status_of_card(&app) != "done" || attempt() == "running") && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!((status_of_card(&app).as_str(), attempt().as_str()), ("done", "failed"));
    assert!(repo.join("card.txt").exists());
}

/// An attempt left `running` by a turn that is over holds nothing: the delivery closes it. One
/// whose turn is open is left to its own end.
///
/// @covers LAND-16
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_closes_the_attempt_of_a_turn_that_is_over() {
    let folder = Folder::new("orphan-attempt");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';
               INSERT INTO task_attempts (id, task_id, idx, state, created_at) VALUES ('a1','t1',0,'running','x');".into());
    let attempt = || value(&app, "SELECT state FROM task_attempts WHERE id = 'a1'").unwrap();
    let busy = || {
        let desk = desk(&app);
        async move { blocking(&desk, |desk| desk.branch_busy("t1").is_some()).await }
    };

    turn(&app, "topic:abcdef12", true);
    assert!(busy().await);
    assert_eq!(blocking(&desk(&app), |desk| desk.close_orphan_attempts("t1")).await, 0);

    turn(&app, "topic:abcdef12", false);
    assert!(!busy().await, "a row alone is no live turn");
    // By the door a delivery takes.
    let env = crate::wire::tasks_api::Env { app: app.clone() };
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    crate::wire::tasks_api::host::call(&env, "after_delivery", &[serde_json::json!(project), serde_json::json!("t1")]).unwrap().unwrap();
    let until = std::time::Instant::now() + LANDS;
    while attempt() == "running" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(attempt(), "delivered");
}
