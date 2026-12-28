//! A person's ok on a card that has a branch to land, given in a chat or on the
//! board: both take the road of the land, through the merge queue's gate.

use tower::ServiceExt;

use super::passes::{status_of_card, LANDS};
use super::pulls::{fake_gh, on_github};
use super::*;

/// A card in review on a GitHub repository, its branch on `origin`, and a chat of
/// the same project whose question names the card.
fn asked_in_a_chat(folder: &Folder) -> (Arc<App>, PathBuf, PathBuf) {
    let app = app(folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let origin = on_github(folder, &repo);
    let log = fake_gh(folder, &app, &repo, &origin);
    git(&repo, &["push", "-q", "origin", "topics/card"]);
    std::fs::write(folder.0.join("merged.open"), "").unwrap();
    delivered_card(&app, &repo);
    let call = serde_json::json!([{ "id": "ask1", "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [{ "question": "Unisco?", "options": [{ "label": "Unisci", "approve_task_ids": ["t1"] }, { "label": "Aspetta" }] }] } }]);
    sql(
        &app,
        format!(
            "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('chat','chat','chat','topic:chat','{}','x','x');
             INSERT INTO messages (id, session_key, role, content, tool_calls, partial, timestamp, sort_order) VALUES ('m1','topic:chat','assistant','','{call}',0,'x',0);",
            repo.to_string_lossy()
        ),
    );
    (app, repo, log)
}

/// What the Topics app sends: the person, from this machine.
pub(super) async fn said_by_the_person(app: &Arc<App>, uri: &str, body: serde_json::Value) -> (u16, serde_json::Value) {
    let mut request = axum::http::Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .header("x-topics-action-origin", "interface")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap();
    request.extensions_mut().insert(topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    });
    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = answer.status().as_u16();
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&said).unwrap_or_default())
}

fn chose(label: &str) -> serde_json::Value {
    serde_json::json!({ "sessionKey": "topic:chat", "toolCallId": "ask1", "response": { "kind": "questions", "answers": { "Unisco?": label } } })
}

fn thread(app: &Arc<App>) -> String {
    value(app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'").unwrap_or_default()
}

async fn lands(app: &Arc<App>, repo: &Path, log: &Path) {
    let until = std::time::Instant::now() + LANDS;
    while status_of_card(app) != "done" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let calls = std::fs::read_to_string(log).unwrap_or_default();
    assert_eq!(status_of_card(app), "done", "{calls}\n{}", thread(app));
    assert_eq!(git(repo, &["log", "-1", "--format=%s", "main"]), "Merge pull request #7");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_ok_chosen_in_a_chat_lands_the_card() {
    let folder = Folder::new("chat-ok");
    let (app, repo, log) = asked_in_a_chat(&folder);

    let (status, said) = said_by_the_person(&app, "/api/chat/tool-response", chose("Unisci")).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(said["cardApprovals"], serde_json::json!([{ "taskId": "t1", "outcome": "landing" }]), "{said}");
    lands(&app, &repo, &log).await;
}

/// The same gates as the button: a red card stays in review and says why.
#[tokio::test(flavor = "multi_thread")]
async fn the_ok_chosen_in_a_chat_leaves_a_red_card_in_review() {
    let folder = Folder::new("chat-red");
    let (app, repo, _log) = asked_in_a_chat(&folder);
    sql(&app, r#"UPDATE tasks SET checks_state = 'fail', checks_json = '[{"name":"unit","cmd":"t","ok":false}]' WHERE id = 't1';"#.into());
    let before = git(&repo, &["rev-parse", "main"]);

    let (status, said) = said_by_the_person(&app, "/api/chat/tool-response", chose("Unisci")).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(said["cardApprovals"][0]["outcome"], "held", "{said}");
    assert_eq!(status_of_card(&app), "review");
    assert!(thread(&app).contains("il land è fermo"), "{}", thread(&app)); // allow-italian: line shown on the board
    assert_eq!(git(&repo, &["rev-parse", "main"]), before);
}

/// `POST .../land` is the button; the merge queue's gate answers it too.
#[tokio::test(flavor = "multi_thread")]
async fn the_land_button_lands_a_card_with_a_branch() {
    let folder = Folder::new("board-land");
    let (app, repo, log) = asked_in_a_chat(&folder);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

    let (status, said) = said_by_the_person(&app, &format!("/api/boards/{project}/tasks/t1/land"), serde_json::json!({})).await;

    assert_eq!(status, 202, "{said}");
    lands(&app, &repo, &log).await;
}

/// An approval accepts the card and lands nothing, as in Bun.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_with_a_branch_can_be_approved_on_the_board() {
    let folder = Folder::new("board-ok");
    let (app, _repo, _log) = asked_in_a_chat(&folder);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

    let (status, said) = said_by_the_person(&app, &format!("/api/boards/{project}/tasks/t1/review"), serde_json::json!({ "decision": "approve" })).await;

    assert_eq!(status, 200, "{said}");
    assert_eq!(status_of_card(&app), "done");
}
