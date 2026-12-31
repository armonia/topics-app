//! LAND-23: a repository that integrates on a branch of its own gets its pull
//! request on that branch and lands there; `main` is not touched.

use super::passes::{delivering, review, status_of_card, LANDS};
use super::pulls::on_github;
use super::*;

/// @covers LAND-23
#[tokio::test(flavor = "multi_thread")]
async fn a_repository_that_works_on_trunk_is_delivered_to_trunk_and_lands_there() {
    use tower::ServiceExt;

    let folder = Folder::new("work-branch");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    // `trunk` is ahead of `main`, and the card starts from it.
    git(&repo, &["switch", "-qc", "trunk"]);
    commit(&repo, "trial.txt", "trial\n");
    git(&repo, &["switch", "-q", "topics/card"]);
    git(&repo, &["rebase", "-q", "trunk"]);
    git(&repo, &["switch", "-q", "trunk"]);
    git(&repo, &["config", "topics.mainBranch", "trunk"]);
    let origin = on_github(&folder, &repo);
    git(&repo, &["push", "-q", "origin", "trunk"]);
    let main = git(&origin, &["rev-parse", "main"]);

    // A `gh` whose repository defaults to `main`: the one pull request is on the base it was asked for.
    let (bin, log, opened, merged) = (folder.0.join("bin"), folder.0.join("gh.log"), folder.0.join("opened"), folder.0.join("merged"));
    let script = r#"echo "$@" >> '@LOG@'
tip() { git --git-dir='@REPO@/.git' rev-parse topics/card; }
base() { cat '@OPENED@'; }
word() { while [ $# -gt 1 ]; do if [ "$1" = --base ]; then echo "$2"; return; fi; shift; done; }
case "$1 $2" in
'api graphql')
  case "$*" in
    *'states:[MERGED]'*) echo '{"data":{"repository":{"defaultBranchRef":{"name":"main"},"pullRequests":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}' ;;
    *pullRequests*) if [ -f '@OPENED@' ] && [ ! -f '@MERGED@' ]; then nodes="{\"number\":7,\"state\":\"OPEN\",\"baseRefName\":\"$(base)\",\"headRefOid\":\"$(tip)\",\"mergeCommit\":null}"; else nodes=; fi
      echo "{\"data\":{\"repository\":{\"defaultBranchRef\":{\"name\":\"main\"},\"pullRequests\":{\"pageInfo\":{\"hasNextPage\":false},\"nodes\":[$nodes]}}}}" ;;
    *) echo '{"data":{"repository":{"mergeQueue":null}}}' ;;
  esac ;;
'pr list')
  case "$*" in
    *'--head topics/card --state open'*) if [ -f '@OPENED@' ]; then echo "[{\"number\":7,\"url\":\"https://github.com/o/r/pull/7\",\"headRefOid\":\"$(tip)\",\"baseRefOid\":\"$(git --git-dir='@ORIGIN@' rev-parse "$(base)")\"}]"; else echo '[]'; fi ;;
    *) echo '[]' ;;
  esac ;;
'pr create') word "$@" > '@OPENED@'; echo 'https://github.com/o/r/pull/7' ;;
'pr view')
  if [ -f '@MERGED@' ]; then echo "{\"isDraft\":false,\"state\":\"MERGED\",\"mergeCommit\":{\"oid\":\"$(cat '@MERGED@')\"},\"statusCheckRollup\":[]}"
  else echo '{"isDraft":false,"state":"OPEN","mergeCommit":null,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}'; fi ;;
'pr merge')
  git --git-dir='@ORIGIN@' fetch -q '@REPO@' topics/card
  merge=$(GIT_AUTHOR_NAME=gh GIT_AUTHOR_EMAIL=gh@example.invalid GIT_COMMITTER_NAME=gh GIT_COMMITTER_EMAIL=gh@example.invalid \
    git --git-dir='@ORIGIN@' commit-tree "$(tip)^{tree}" -p "$(git --git-dir='@ORIGIN@' rev-parse "$(base)")" -p "$(tip)" -m 'Merge pull request #7')
  git --git-dir='@ORIGIN@' update-ref "refs/heads/$(base)" "$merge"
  echo "$merge" > '@MERGED@' ;;
*) echo "no answer for $*" >&2; exit 1 ;;
esac"#;
    let at = |p: &Path| p.display().to_string();
    let script = [("@LOG@", &log), ("@REPO@", &repo), ("@OPENED@", &opened), ("@MERGED@", &merged), ("@ORIGIN@", &origin)]
        .iter()
        .fold(script.to_string(), |s, (mark, path)| s.replace(mark, &at(path)));
    program(&bin, "gh", &script);
    fake_path(&desk(&app), &bin);

    delivering(&app, &folder, &repo, "true");
    review(&app);
    sql(
        &app,
        "INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES ('abcdef12-topic','t','t','topic:abcdef12','w1','x','x');
         UPDATE tasks SET assigned_topic_id = 'abcdef12-topic', delivery_commit = NULL WHERE id = 't1';"
            .into(),
    );
    let mut request = axum::http::Request::builder()
        .method("PATCH")
        .uri("/api/sessions/topic%3Aabcdef12/tasks/t1")
        .header("content-type", "application/json")
        .body(axum::body::Body::from(r#"{"status":"review","summary":"card.txt aggiunto, si guarda nel ramo","legMs":60000}"#))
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
    assert_eq!(status, 200, "{}", String::from_utf8_lossy(&said));

    let calls = || std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(std::fs::read_to_string(&opened).unwrap_or_default().trim(), "trunk", "{}", calls());

    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    blocking(&desk(&app), move |desk| desk.land_direct(&project, "t1", false, "me").map(drop)).await.unwrap();
    let until = std::time::Instant::now() + LANDS;
    while status_of_card(&app) != "done" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let thread = value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'");
    assert_eq!(status_of_card(&app), "done", "{}\n{thread:?}", calls());
    assert!(calls().contains("mergeQueue(branch:\"trunk\")"), "{}", calls());
    assert_eq!(git(&origin, &["show", "trunk:card.txt"]), "card");
    assert_eq!(git(&repo, &["rev-parse", "trunk"]), git(&origin, &["rev-parse", "trunk"]));
    assert_eq!(git(&origin, &["rev-parse", "main"]), main, "main was touched");
    assert_eq!(git(&repo, &["rev-parse", "main"]), main);
}
