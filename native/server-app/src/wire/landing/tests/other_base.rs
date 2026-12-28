//! LAND-23: a card whose pull request is based on another branch is not the board's to land.

use super::passes::{dispatcher, green_card, status_of_card, LANDS};
use super::pulls::on_github;
use super::*;

#[tokio::test(flavor = "multi_thread")]
async fn a_card_whose_pull_request_is_on_another_base_stays_out_with_the_reason() {
    for (state, merge_commit, said) in [("OPEN", "null", "ha come base 'topics/rust-port'"), ("MERGED", r#"{"oid":"abc1234"}"#, "è stata unita in 'topics/rust-port'")] {
        let folder = Folder::new("other-base");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let origin = on_github(&folder, &repo);
        git(&repo, &["push", "-q", "origin", "topics/card"]);
        // Main moves on: a land would first merge it into the branch.
        commit(&repo, "other.txt", "other\n");
        git(&repo, &["push", "-q", "origin", "main"]);
        green_card(&app, &repo);
        dispatcher(&app);
        let (head, main) = (git(&repo, &["rev-parse", "topics/card"]), git(&origin, &["rev-parse", "main"]));
        let (bin, log) = (folder.0.join("bin"), folder.0.join("gh.log"));
        let node = format!(
            r#"{{"number":5735,"state":"{state}","baseRefName":"topics/rust-port","headRefOid":"{head}","mergeCommit":{merge_commit},"mergeQueueEntry":null,"timelineItems":{{"nodes":[]}}}}"#
        );
        program(
            &bin,
            "gh",
            &format!(
                r#"echo "$@" >> '{}'
case "$*" in
  *pullRequests*) echo '{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{node}]}}}}}}}}' ;;
  *mergeQueue*) echo '{{"data":{{"repository":{{"mergeQueue":null}}}}}}' ;;
  'pr list'*) echo '[]' ;;
  *) echo "no answer for $*" >&2; exit 1 ;;
esac"#,
                log.display()
            ),
        );
        fake_path(&desk(&app), &bin);
        let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        blocking(&desk(&app), move |desk| desk.land_direct(&project, "t1", false, "me").map(drop)).await.unwrap();

        let told = || value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1' AND content LIKE '%Land NON riuscito%'");
        let until = std::time::Instant::now() + LANDS;
        while told().is_none() && std::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        assert!(told().is_some_and(|t| t.contains(said)), "{state}: {:?}\n{calls}", value(&app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'"));
        assert_eq!(status_of_card(&app), "review", "{state}");
        assert_eq!(git(&repo, &["rev-parse", "topics/card"]), head, "{state}: main was merged into the branch");
        assert_eq!(git(&origin, &["rev-parse", "main"]), main, "{state}");
        assert!(!calls.contains("pr merge") && !calls.contains("pr create"), "{calls}");
    }
}
