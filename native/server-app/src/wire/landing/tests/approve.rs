//! "Approve" on a card that names a delivery branch: the commit is captured when
//! the row has none, and the card closes only over a delivery that exists.

use super::passes::status_of_card;
use super::person_ok::said_by_the_person;
use super::*;

/// A card in review on `topics/card`, with no commit recorded, in a repository
/// whose `origin` holds `main` and whatever `push` names.
fn unrecorded_card(folder: &Folder, push: &[&str]) -> (Arc<App>, PathBuf) {
    let app = app(folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let origin = folder.0.join("origin.git");
    git(&folder.0, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
    git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&repo, &["push", "-q", "origin", "main"]);
    for branch in push {
        git(&repo, &["push", "-q", "origin", branch]);
    }
    delivered_card(&app, &repo);
    sql(&app, "UPDATE tasks SET delivery_commit = NULL WHERE id = 't1';".into());
    (app, repo)
}

async fn approve(app: &Arc<App>, extra: serde_json::Value) -> (u16, serde_json::Value) {
    let project = value(app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let mut body = serde_json::json!({ "decision": "approve" });
    body.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    said_by_the_person(app, &format!("/api/boards/{project}/tasks/t1/review"), body).await
}

fn recorded_commit(app: &Arc<App>) -> Option<String> {
    value(app, "SELECT delivery_commit FROM tasks WHERE id = 't1'")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_with_no_recorded_commit_is_captured_and_approved() {
    let folder = Folder::new("approve-capture");
    let (app, repo) = unrecorded_card(&folder, &["topics/card"]);

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(recorded_commit(&app), Some(git(&repo, &["rev-parse", "topics/card"])));
    assert_eq!(status_of_card(&app), "done");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_origin_does_not_have_is_refused() {
    let folder = Folder::new("approve-not-pushed");
    let (app, _repo) = unrecorded_card(&folder, &[]);

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!((status, said["code"].as_str()), (409, Some("delivery_missing")), "{said}");
    assert!(said["error"].as_str().unwrap().contains("non esiste su origin"), "{said}"); // allow-italian: refusal shown on the board
    assert_eq!(status_of_card(&app), "review");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_branch_nobody_can_read_is_refused_and_superseded_closes_it() {
    let folder = Folder::new("approve-unreadable");
    let (app, _repo) = unrecorded_card(&folder, &[]);
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/gone' WHERE id = 't1';".into());

    let (status, said) = approve(&app, serde_json::json!({})).await;
    assert_eq!((status, said["code"].as_str()), (409, Some("delivery_commit_missing")), "{said}");
    assert_eq!(status_of_card(&app), "review");

    let (status, said) = approve(&app, serde_json::json!({ "superseded": true })).await;
    assert_eq!(status, 200, "{said}");
    assert_eq!(status_of_card(&app), "done");
}

/// A reply-only card runs on a branch with no commit of its own.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_with_no_code_closes_as_before() {
    let folder = Folder::new("approve-reply-only");
    let (app, repo) = unrecorded_card(&folder, &[]);
    git(&repo, &["branch", "topics/reply", "main"]);
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/reply' WHERE id = 't1';".into());

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(recorded_commit(&app), None);
    assert_eq!(status_of_card(&app), "done");
}

#[tokio::test(flavor = "multi_thread")]
async fn earlier_work_outside_main_is_refused() {
    let folder = Folder::new("approve-prior-work");
    let (app, repo) = unrecorded_card(&folder, &["topics/card"]);
    git(&repo, &["branch", "topics/reply", "main"]);
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/reply', past_delivery_branches = 'topics/card' WHERE id = 't1';".into());

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!((status, said["code"].as_str()), (409, Some("delivery_missing")), "{said}");
    assert!(said["error"].as_str().unwrap().contains("il ramo precedente `topics/card` (1 commit sopra main)"), "{said}"); // allow-italian: refusal shown on the board
    assert_eq!(status_of_card(&app), "review");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_later_commit_of_a_merged_delivery_is_refused() {
    let folder = Folder::new("approve-second-piece");
    let (app, repo) = unrecorded_card(&folder, &["topics/card"]);
    let delivered = git(&repo, &["rev-parse", "topics/card"]);
    git(&repo, &["merge", "-q", "--no-ff", "-m", "first piece", "topics/card"]);
    git(&repo, &["push", "-q", "origin", "main"]);
    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "second.txt", "second\n");
    git(&repo, &["switch", "-q", "main"]);
    let second = git(&repo, &["rev-parse", "topics/card"]);
    sql(&app, format!("UPDATE tasks SET delivery_commit = '{delivered}' WHERE id = 't1';"));

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!((status, said["code"].as_str()), (409, Some("delivery_missing")), "{said}");
    assert!(said["error"].as_str().unwrap().contains(&second[..12]), "{said}");
    assert_eq!(status_of_card(&app), "review");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_land_already_seen_on_main_is_not_asked_about() {
    let folder = Folder::new("approve-landed");
    let (app, _repo) = unrecorded_card(&folder, &[]);
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/gone', landing_state = 'landed', landing_witnessed = 1 WHERE id = 't1';".into());

    let (status, said) = approve(&app, serde_json::json!({})).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(status_of_card(&app), "done");
}

/// The count of the board's settings: it answered 404 here.
#[tokio::test(flavor = "multi_thread")]
async fn the_board_says_how_many_cards_reached_done_on_their_own() {
    use tower::ServiceExt;

    let folder = Folder::new("autonomy");
    let app = app(&folder);
    let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 60_000);
    sql(
        &app,
        format!(
            "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, completed_at, dispatch_attempts) VALUES ('a','b','x','done','{now}','{now}','{now}',1);
             INSERT INTO task_comments (id, task_id, author, kind, content, created_at) VALUES ('c','a','system','status','review→done','{now}');"
        ),
    );
    let mut request = axum::http::Request::builder().uri("/api/boards/b/autonomy").body(axum::body::Body::empty()).unwrap();
    request.extensions_mut().insert(topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    });

    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();

    assert_eq!(answer.status().as_u16(), 200);
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    let totals: serde_json::Value = serde_json::from_slice(&said).unwrap();
    assert_eq!((totals["total"].as_u64(), totals["aloneNoReview"].as_u64()), (Some(1), Some(1)), "{totals}");
}

/// Green CI evidence at delivery brings the pictures of the run onto the card.
#[tokio::test(flavor = "multi_thread")]
async fn the_pictures_of_the_ci_run_land_on_the_card() {
    use topics_server_landing::ports::flow::FlowChecks;

    let folder = Folder::new("pictures");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    let bin = folder.0.join("bin");
    program(&bin, "gh", "case \"$2\" in\nlist) echo 55 ;;\ndownload) [ \"$5\" = 'card-evidence-*' ] && [ ! -e \"$0.empty\" ] || exit 1; mkdir -p \"$7/card-evidence-1\" && printf png > \"$7/card-evidence-1/shot.png\" ;;\nesac");
    fake_path(&desk(&app), &bin);
    let sha = git(&repo, &["rev-parse", "topics/card"]);

    desk(&app).flow_host().attach_card_evidence("t1", &sha, &repo.to_string_lossy());

    // Under `~/.topics`, or the `TOPICS_HOME` another test of this process set.
    let tail = format!("media/ci-evidence/t1/{}/shot.png", &sha[..12]);
    let media = || value(&app, "SELECT group_concat(media) FROM task_comments WHERE task_id = 't1'");
    let until = std::time::Instant::now() + Duration::from_secs(20);
    while media().is_none() && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let listed: Vec<String> = serde_json::from_str(&media().expect("a comment with the pictures")).unwrap();
    let kept = PathBuf::from(&listed[0]);
    assert!(kept.to_string_lossy().ends_with(&tail), "{listed:?}");
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "png");

    // A later commit with no shot: the card says the preview it shows is of an earlier one.
    sql(&app, format!("UPDATE tasks SET preview_image = '{}' WHERE id = 't1';", kept.display()));
    std::fs::write(bin.join("gh.empty"), "").unwrap();
    let later = git(&repo, &["rev-parse", "main"]);
    desk(&app).flow_host().attach_card_evidence("t1", &later, &repo.to_string_lossy());
    let said = || value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'").unwrap_or_default();
    let until = std::time::Instant::now() + Duration::from_secs(20);
    while !said().contains("commit precedente") && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(said().contains("è di un commit precedente"), "{}", said()); // allow-italian: note the board writes
}
