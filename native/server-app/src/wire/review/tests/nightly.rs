//! The one card of the red e2e nightly, on the real board and a real `ci-state` branch.

use super::*;

/// Main read from the test's own checkout, without registering a project.
struct MainAt(String, ReviewHost);

impl ci_api::MainCi for MainAt {
    asynk!(fn port<'a>(&'z self, _project_id: &'a str) -> Option<Arc<dyn ci_api::MainCiPort>> {
        let port = ci_api::RealMainCi::new(&self.0, Arc::new(self.1.clone()), self.1.github(), self.1.capped());
        Some(Arc::new(port) as Arc<dyn ci_api::MainCiPort>)
    });
}

/// @covers GATE-48
/// The e2e nightly has ONE card: opened by the first red night, told the red
/// files of the next ones, closed by the first green one.
#[tokio::test(flavor = "multi_thread")]
async fn the_red_nightly_keeps_one_card_until_a_green_night() {
    let folder = Folder::new("nightly");
    let app = app(&folder);
    let host = host(&app);
    let origin = folder.0.join("origin.git");
    std::fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "-q", "--bare", "-b", "main"]);
    let repo = folder.0.join("repo");
    repository(&repo);
    git(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
    git(&repo, &["push", "-q", "origin", "main"]);
    // The `ci-state` branch, written from a checkout of its own.
    let state = folder.0.join("state");
    repository(&state);
    git(&state, &["remote", "add", "origin", &origin.to_string_lossy()]);
    let publish = |run: &str, at_ms: i64, result: &str, reds: &[(&str, i64)]| {
        let reds: Vec<Value> = reds.iter().map(|(file, line)| json!({ "file": file, "line": line, "title": "t" })).collect();
        let night = json!({ "runId": run, "at": topics_server_core::js::iso_time(at_ms), "result": result, "reds": reds, "url": format!("https://runs/{run}"), "sha": "abc123456789" });
        std::fs::write(state.join("nightly-red.json"), night.to_string()).unwrap();
        git(&state, &["add", "nightly-red.json"]);
        git(&state, &["commit", "-qm", run]);
        git(&state, &["push", "-qf", "origin", "HEAD:ci-state"]);
    };

    sql(&app, CARDS.into()).await;
    host.write_card(|svc| svc.update_board_settings("p", &json!({ "reviewChecks": [{ "name": "unit-ci", "cmd": "github-ci:unit" }] })).map(drop)).await.unwrap();
    let phase = ci_run::ci_phase_on(&host, Arc::new(MainAt(repo.to_string_lossy().into_owned(), (*host).clone())));
    let sweep = || async { phase.watch_main("p").await.unwrap().expect("this board watches main") };
    const OF: &str = "FROM tasks WHERE created_by = 'cron:e2e-nightly'";
    let cards = || column(&app, &format!("SELECT group_concat(status) {OF}"));
    let said = || column(&app, &format!("SELECT group_concat(content, char(10)) FROM task_comments WHERE task_id IN (SELECT id {OF}) AND kind = 'service'")).unwrap_or_default();
    let now = || topics_server_core::js::now_ms();

    sweep().await;
    assert_eq!(cards(), None, "no nightly, no card");

    publish("1", now(), "failure", &[("a.spec.ts", 20), ("a.spec.ts", 10), ("b.spec.ts", 5)]);
    sweep().await;
    sweep().await;
    assert_eq!(cards().as_deref(), Some("todo"), "two red files, one card");
    let description = column(&app, &format!("SELECT description {OF}")).unwrap();
    assert!(description.contains("- `a.spec.ts`: righe 10, 20") && description.contains("- `b.spec.ts`: righe 5"), "{description}");

    for run in ["2", "3"] {
        publish(run, now(), "failure", &[("c.spec.ts", 7)]);
        sweep().await;
        sweep().await;
    }
    assert_eq!(cards().as_deref(), Some("todo"));
    let words = said();
    assert!(words.contains("(run 3)") && words.contains("`c.spec.ts`") && !words.contains("(run 2)"), "the last night alone: {words}");

    publish("4", now(), "success", &[]);
    sweep().await;
    sweep().await;
    assert_eq!(cards().as_deref(), Some("done"));
    assert_eq!(column(&app, &format!("SELECT done_actor {OF}")).as_deref(), Some("system"));
    assert_eq!(said().matches("Notte verde (run 4)").count(), 1, "{}", said());

    // A red night that started before the card closed did not measure the repair.
    publish("5", now() - 3_600_000, "failure", &[("a.spec.ts", 10)]);
    sweep().await;
    assert_eq!(cards().as_deref(), Some("done"));

    // A later one takes the same card up again.
    publish("6", now() + 60_000, "failure", &[("d.spec.ts", 1)]);
    sweep().await;
    assert_eq!(cards().as_deref(), Some("todo"));
    assert!(said().contains("`d.spec.ts`"), "{}", said());

    // A delivery waiting in review is not closed away by a green night.
    sql(&app, format!("UPDATE tasks SET status = 'review' WHERE id IN (SELECT id {OF});")).await;
    publish("7", now(), "success", &[]);
    sweep().await;
    sweep().await;
    assert_eq!(cards().as_deref(), Some("review"));
    assert_eq!(said().matches("(run 7)").count(), 1, "{}", said());
}
