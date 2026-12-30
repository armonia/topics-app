//! A delivery on main whose branch has more: the card waits for the rest.

use topics_server_landing::api::LandOutcome;

use super::*;

async fn land(app: &Arc<App>) -> (Option<LandOutcome>, Option<String>) {
    let project = value(app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let settled = blocking(&desk(app), move |desk| {
        desk.enqueue_land(&project, "t1", false, "me").unwrap();
        desk.queue.when_settled("t1").unwrap()
    })
    .await;
    assert_eq!(settled.error, None);
    (settled.outcome, settled.reason)
}

/// @covers LAND-05
#[tokio::test(flavor = "multi_thread")]
async fn a_card_with_a_commit_left_on_its_branch_stays_open_until_all_of_it_is_on_main() {
    let folder = Folder::new("partial");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    git(&repo, &["merge", "--no-ff", "-qm", "the delivery", "topics/card"]);
    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "later.txt", "left behind\n");
    git(&repo, &["switch", "-q", "main"]);
    let (main, left) = (git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card"]));
    let why = format!("sul ramo c'è anche il commit {}, che non è su main", &left[..10]); // allow-italian: note on the card

    // Asked twice, said once.
    for _ in 0..2 {
        assert_eq!(land(&app).await, (Some(LandOutcome::Skipped), Some(why.clone())));
    }
    assert_eq!(card(&app), ("review".into(), Some("unlanded".into())));
    assert_eq!(value(&app, "SELECT land_intent FROM tasks WHERE id = 't1'"), None);
    assert_eq!(git(&repo, &["rev-parse", "main"]), main);
    let notes = value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1' AND content LIKE 'La card non si chiude%'"); // allow-italian: note on the card
    assert_eq!(notes, Some(format!("La card non si chiude: {why}. Consegnala di nuovo, oppure approvala come superata."))); // allow-italian: note on the card

    git(&repo, &["merge", "--no-ff", "-qm", "the rest", "topics/card"]);
    assert_eq!(land(&app).await.0, Some(LandOutcome::Landed));
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
}
