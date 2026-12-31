//! A delivered card whose turn is still open: who waits for it and who lands it.

use super::passes::{dispatcher, green_card, status_of_card, swept_onto_main, turn, LANDS, STAYS};
use super::*;

/// A card delivered while its turn is still open: offering it to the lander is no
/// failure, and it lands once the turn is over.
///
/// @covers RUSTSRV-17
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
/// @covers RUSTSRV-17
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
