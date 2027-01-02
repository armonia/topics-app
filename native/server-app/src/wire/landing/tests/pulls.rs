//! A repository whose `origin` is on GitHub, the publication of a delivery
//! branch, the land through its pull request and the CI phase. `gh` and `ssh` are
//! scripts: `origin` is a bare repository on disk.

use super::*;
use super::passes::{cleared_row, dispatcher, green_card, review, delivering, status_of_card, swept_onto_main, LANDS, STAYS};

/// `repo` published: its `origin` reads as `ssh://git@github.com/o/r.git` and is the
/// bare repository returned.
pub(super) fn on_github(folder: &Folder, repo: &Path) -> PathBuf {
    let origin = folder.0.join("origin.git");
    let at = origin.to_str().unwrap();
    git(&folder.0, &["init", "-q", "--bare", "-b", "main", at]);
    git(repo, &["push", "-q", at, "main"]);
    // What ssh would run on the far end, run here on the bare repository.
    program(&folder.0.join("ssh"), "ssh", &format!("for last; do :; done\nexec ${{last%% *}} '{at}'"));
    git(repo, &["config", "core.sshCommand", folder.0.join("ssh/ssh").to_str().unwrap()]);
    let url = "ssh://git@github.com/o/r.git";
    git(repo, &["remote", "add", "origin", url]);
    // A machine may rewrite GitHub's ssh addresses to https: the longest rule wins.
    git(repo, &["config", &format!("url.{url}.insteadOf"), url]);
    git(repo, &["fetch", "-q", "origin"]);
    origin
}

/// A `gh` with one pull request, number 7, on the card's branch: green, and
/// merged on `origin` when auto-merge is asked. Every call is written in `gh.log`.
pub(super) fn fake_gh(folder: &Folder, app: &Arc<App>, repo: &Path, origin: &Path) -> PathBuf {
    let (bin, log, merged) = (folder.0.join("bin"), folder.0.join("gh.log"), folder.0.join("merged"));
    let (log_at, merged_at, origin, repo) = (log.display(), merged.display(), origin.display(), repo.display());
    program(
        &bin,
        "gh",
        &format!(
            r#"echo "$@" >> '{log_at}'
tip() {{ git --git-dir='{repo}/.git' rev-parse topics/card; }}
base() {{ git --git-dir='{origin}' rev-parse main; }}
case "$1 $2" in
'api graphql')
  case "$*" in
    *pullRequests*) echo '{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[]}}}}}}}}' ;;
    *) echo '{{"data":{{"repository":{{"mergeQueue":null}}}}}}' ;;
  esac ;;
'pr list')
  case "$*" in
    *'--head topics/card --state open'*) if [ -f '{merged_at}.open' ]; then echo "[{{\"number\":7,\"url\":\"https://github.com/o/r/pull/7\",\"headRefOid\":\"$(tip)\",\"baseRefOid\":\"$(base)\"}}]"; else echo '[]'; fi ;;
    *) echo '[]' ;;
  esac ;;
'pr create') touch '{merged_at}.open'; echo 'https://github.com/o/r/pull/7' ;;
'pr view')
  if [ -f '{merged_at}' ]; then echo "{{\"isDraft\":false,\"state\":\"MERGED\",\"mergeCommit\":{{\"oid\":\"$(cat '{merged_at}')\"}},\"statusCheckRollup\":[]}}"
  else echo '{{"isDraft":false,"state":"OPEN","mergeCommit":null,"statusCheckRollup":[{{"status":"COMPLETED","conclusion":"SUCCESS"}}]}}'; fi ;;
'pr merge')
  git --git-dir='{origin}' fetch -q '{repo}' topics/card
  merge=$(GIT_AUTHOR_NAME=gh GIT_AUTHOR_EMAIL=gh@example.invalid GIT_COMMITTER_NAME=gh GIT_COMMITTER_EMAIL=gh@example.invalid \
    git --git-dir='{origin}' commit-tree "$(tip)^{{tree}}" -p "$(base)" -p "$(tip)" -m 'Merge pull request #7')
  git --git-dir='{origin}' update-ref refs/heads/main "$merge"
  echo "$merge" > '{merged_at}' ;;
*) echo "no answer for $*" >&2; exit 1 ;;
esac"#
        ),
    );
    fake_path(&desk(app), &bin);
    log
}

/// `update_task(status="review")` of the agent that holds the card: the branch
/// goes to origin, its draft pull request is opened and linked on the card.
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_on_a_github_repository_publishes_the_branch_and_reaches_review() {
    use tower::ServiceExt;

    let folder = Folder::new("publish");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let origin = on_github(&folder, &repo);
    fake_gh(&folder, &app, &repo, &origin);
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
    assert_eq!(status_of_card(&app), "review");
    assert_eq!(git(&origin, &["rev-parse", "topics/card"]), git(&repo, &["rev-parse", "topics/card"]));
    assert_eq!(
        value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE 'Pull request:%'").as_deref(),
        Some("Pull request: https://github.com/o/r/pull/7")
    );
}

/// A land on GitHub goes through the pull request: GitHub merges, the local
/// `main` follows.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_on_a_github_repository_lands_through_its_pull_request() {
    let folder = Folder::new("pr-land");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let origin = on_github(&folder, &repo);
    let log = fake_gh(&folder, &app, &repo, &origin);
    git(&repo, &["push", "-q", "origin", "topics/card"]);
    std::fs::write(folder.0.join("merged.open"), "").unwrap();
    delivered_card(&app, &repo);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

    blocking(&desk(&app), move |desk| desk.land_direct(&project, "t1", false, "me").map(drop)).await.unwrap();

    let until = std::time::Instant::now() + LANDS;
    while status_of_card(&app) != "done" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let calls = std::fs::read_to_string(log).unwrap_or_default();
    let thread = value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'");
    assert_eq!(status_of_card(&app), "done", "{calls}\n{thread:?}");
    assert!(calls.contains("pr merge 7 --repo o/r --merge --auto"), "{calls}");
    assert_eq!(git(&repo, &["rev-parse", "main"]), git(&origin, &["rev-parse", "main"]));
    assert_eq!(git(&repo, &["log", "-1", "--format=%s", "main"]), "Merge pull request #7");
}

/// The green card of a board with a CI check, on the phase `mode` names.
fn ci_board(app: &Arc<App>, repo: &Path, mode: &str) {
    let mode = if mode == "after" { 2 } else { 1 };
    green_card(app, repo);
    let cleared = cleared_row(&git(repo, &["rev-parse", "topics/card"]));
    sql(
        app,
        format!(
            r#"UPDATE board_settings SET review_checks = '[{{"name":"t","cmd":"github-ci: unit"}}]';
               UPDATE tasks SET checks_json = '[{{"name":"t","cmd":"github-ci: unit","ok":true}},{cleared}]' WHERE id = 't1';
               INSERT INTO board_workflow_rules (scope, ci_phase, updated_at) VALUES ('*', {mode}, 'x');"#
        ),
    );
}

/// `after`: the card lands at once, asked by a person or by the automatic land,
/// and the mark for the CI to read `main` is left on it.
#[tokio::test(flavor = "multi_thread")]
async fn a_board_that_measures_after_the_land_merges() {
    for by_person in [true, false] {
        let folder = Folder::new("after");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        ci_board(&app, &repo, "after");
        dispatcher(&app);

        if by_person {
            let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
            blocking(&desk(&app), move |desk| desk.enqueue_land(&project, "t1", false, "me").map(drop)).await.unwrap();
        } else {
            blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
        }

        let marked = || value(&app, "SELECT ci_after FROM tasks WHERE id = 't1'");
        let until = std::time::Instant::now() + LANDS;
        while marked().is_none() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(repo.join("card.txt").exists(), "by_person={by_person}");
        assert_eq!(status_of_card(&app), "done");
        assert!(marked().is_some_and(|mark| mark.contains(if by_person { "human" } else { "auto" })), "{:?}", marked());
    }
}

/// `before`: the land asked for, by a person or by the automatic one, enters the
/// phase; what the phase clears lands.
#[tokio::test(flavor = "multi_thread")]
async fn a_board_that_measures_before_the_land_takes_the_card_into_its_phase() {
    for (by_person, who) in [(true, "human"), (false, "auto")] {
        let folder = Folder::new("before");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        ci_board(&app, &repo, "before");
        dispatcher(&app);
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();

        if by_person {
            let asked = project.clone();
            let ticket = blocking(&desk(&app), move |desk| desk.enqueue_land(&asked, "t1", false, "me")).await.unwrap();
            assert_eq!(ticket.phase, topics_server_landing::api::LandingPhase::Queued);
        } else {
            blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
        }
        let intent = || value(&app, "SELECT land_intent || ' ' || stage FROM tasks WHERE id = 't1'");
        let until = std::time::Instant::now() + STAYS;
        while intent().is_none() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(intent(), Some(format!("{who} ci")));
        assert!(!repo.join("card.txt").exists(), "nothing lands before the measure");

        // The land the phase asks once its CI is green.
        let host = app.services.get::<ReviewHost>();
        let answer = Lands::land_direct(&*host, &project, "t1", &Default::default()).await;
        assert!(answer["error"].is_null(), "{answer}");
        let until = std::time::Instant::now() + LANDS;
        while status_of_card(&app) != "done" && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(status_of_card(&app), "done");
        assert!(repo.join("card.txt").exists());
    }
}

/// Two halves green on their own, which touch one file: git merges them, and the second lands only
/// once the checks ran on the two together.
///
/// @covers LAND-37
#[tokio::test(flavor = "multi_thread")]
async fn a_card_whose_file_changed_on_main_lands_only_on_checks_of_the_two_together() {
    let folder = Folder::new("two-halves");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    let words = |first: &str, last: &str| format!("{first}{}{last}", "a line of the dictionary\n".repeat(20));
    commit(&repo, "words.txt", &words("", ""));
    git(&repo, &["switch", "-q", "topics/card"]);
    git(&repo, &["merge", "-q", "--no-edit", "main"]);
    commit(&repo, "words.txt", &words("", "the key of the card\n"));
    git(&repo, &["switch", "-q", "main"]);
    let origin = on_github(&folder, &repo);
    fake_gh(&folder, &app, &repo, &origin);
    git(&repo, &["push", "-q", "origin", "topics/card"]);
    // The pull request is what GitHub has, and its checks are green only on a head listed here.
    let (gh, green) = (folder.0.join("bin/gh"), folder.0.join("green"));
    let script = std::fs::read_to_string(&gh).unwrap();
    let local = format!("git --git-dir='{}/.git' rev-parse topics/card", repo.display());
    let remote = format!("git --git-dir='{}' rev-parse topics/card", origin.display());
    let rollup = "[{\"status\":\"COMPLETED\",\"conclusion\":\"SUCCESS\"}]";
    assert!(script.contains(&local) && script.contains(rollup));
    let state = format!("'\"$(if grep -q \"$(tip)\" '{}'; then echo COMPLETED; else echo IN_PROGRESS; fi)\"'", green.display());
    std::fs::write(&gh, script.replace(&local, &remote).replace(rollup, &rollup.replace("COMPLETED", &state))).unwrap();
    let passed = |head: String| std::fs::write(&green, head).unwrap();
    passed(git(&origin, &["rev-parse", "topics/card"]));
    std::fs::write(folder.0.join("merged.open"), "").unwrap();
    green_card(&app, &repo);
    review(&app);

    // The other half reaches main first: another end of the same file.
    let other = folder.0.join("other");
    git(&folder.0, &["clone", "-q", origin.to_str().unwrap(), "other"]);
    commit(&other, "words.txt", &words("the same key\n", ""));
    git(&other, &["push", "-q", "origin", "main"]);
    let main = git(&origin, &["rev-parse", "main"]);

    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    blocking(&desk(&app), move |desk| desk.land_direct(&project, "t1", false, "me").map(drop)).await.unwrap();
    let waits = || value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1' AND content LIKE 'Land in attesa: main%'");
    let until = std::time::Instant::now() + LANDS;
    while waits().is_none() && status_of_card(&app) != "done" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(waits().is_some_and(|w| w.contains("words.txt")), "{:?}", value(&app, "SELECT group_concat(content, ' | ') FROM task_comments"));
    assert_eq!((status_of_card(&app).as_str(), git(&origin, &["rev-parse", "main"])), ("review", main));
    let together = git(&origin, &["show", "topics/card:words.txt"]);
    assert!(together.contains("the same key") && together.contains("the key of the card"));

    // Still running: nothing lands. Green on the two together: it lands with no other gesture.
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    passed(git(&origin, &["rev-parse", "topics/card"]));
    assert!(swept_onto_main(&app, &repo, LANDS).await, "{:?}", value(&app, "SELECT group_concat(content, ' | ') FROM task_comments"));
}
