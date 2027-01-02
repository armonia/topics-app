//! Cards nobody would look at again: an outcome not seen, work already on main, a phase that stands still.

use super::passes::{status_of_card, LANDS};
use super::*;

/// A land that did not see its outcome has the card judged at once, not at the next audit.
///
/// @covers LAND-05
#[tokio::test(flavor = "multi_thread")]
async fn an_outcome_the_land_did_not_see_is_read_on_main_at_once() {
    use topics_server_landing::ports::flow::FlowHost;

    let folder = Folder::new("ask");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    // Enough lines of its own to be told apart on main.
    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "work.ts", &(0..5).map(|i| format!("export const work{i} = \"a long line that only this delivery writes, {i}\";\n")).collect::<String>());
    git(&repo, &["switch", "-q", "main"]);
    delivered_card(&app, &repo);
    let judged = || async {
        blocking(&desk(&app), |desk| desk.flow_host().stamp_landing("t1", "ask")).await.unwrap();
        value(&app, "SELECT landing_state FROM tasks WHERE id = 't1'")
    };
    assert_eq!(judged().await.as_deref(), Some("unlanded"));
    git(&repo, &["merge", "-q", "--no-edit", "topics/card"]);
    assert_eq!(judged().await.as_deref(), Some("landed"));
}

/// A card in the queue whose delivery is already on main closes: no agent does the work again.
/// One with a commit still outside main starts.
///
/// @covers KANBAN-ON-MAIN-01
#[tokio::test(flavor = "multi_thread")]
async fn a_queued_card_whose_work_is_on_main_closes_and_starts_no_agent() {
    use topics_server_dispatcher::api::Dispatch;

    for whole in [true, false] {
        let folder = Folder::new("queued-on-main");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        sql(&app, "UPDATE tasks SET status = 'todo' WHERE id = 't1';
                   INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET auto_dispatch = 1, worktree_disk_floor_gb = 1;".into());
        git(&repo, &["merge", "-q", "--no-edit", "topics/card"]);
        if !whole {
            git(&repo, &["switch", "-q", "topics/card"]);
            commit(&repo, "late.txt", "after the delivery\n");
            git(&repo, &["switch", "-q", "main"]);
        }
        let engine = crate::wire::dispatcher::boot_without_beat(&app);
        let thread = || value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'").unwrap_or_default();
        let until = std::time::Instant::now() + LANDS;
        while status_of_card(&app) == "todo" && !thread().contains("todo→in_progress") && std::time::Instant::now() < until {
            engine.reconcile(false).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!((status_of_card(&app) == "done", thread().contains("todo→in_progress")), (whole, !whole), "{}", thread());
    }
}

/// A card silent in the CI phase for more than an hour asks a person, once, and says why.
///
/// @covers LAND-16
#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_stands_still_in_the_ci_phase_is_raised_to_a_person() {
    use topics_server_landing::ports::flow::FlowCiPhase;

    let folder = Folder::new("ci-stall");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let ask = |since: &str| {
        sql(&app, format!("UPDATE tasks SET stage = 'ci', land_intent = 'human', land_intent_at = '{since}', delivery_branch = NULL WHERE id = 't1';"));
        let desk = desk(&app);
        async move { blocking(&desk, |desk| desk.flow_host().sweep_after_land()).await }
    };
    let asked = || value(&app, "SELECT human_ask FROM tasks WHERE id = 't1'");
    ask(&topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 30 * 60_000)).await;
    assert_eq!(asked(), None, "half an hour is no fault");
    ask(&topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 90 * 60_000)).await;
    assert!(asked().is_some_and(|a| a.starts_with("Fase CI ferma da 90 min")), "{:?}", asked()); // allow-italian: question on the card
}

/// A card that lost its preview while it stood in review: no column change gives it back, the boot does.
///
/// @covers KANBAN-REVIEW-PREVIEW-BOOT-01
#[tokio::test(flavor = "multi_thread")]
async fn a_card_left_in_review_with_no_preview_has_one_after_a_boot() {
    let folder = Folder::new("blind-card");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let preview = || value(&app, "SELECT NULLIF(preview_image, '') FROM tasks WHERE id = 't1'");
    assert_eq!(preview(), None);

    let env = topics_server_shared::api::Env::from([("TOPICS_TEST_BOOT_TIMER_MS".to_string(), "1".to_string())]);
    let armed = arm_passes(&app, &env);
    for _ in 0..200 {
        if preview().is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    armed.into_iter().for_each(|task| task.abort());
    assert!(preview().is_some_and(|path| path.contains("task-sheets/")), "the card is still blind");
}
