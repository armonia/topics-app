//! A delivery planted by a node, from the row of its card to review and the land.
//! The real dispatcher with its remote lane, real repositories and checkouts; the
//! node and `gh` are fakes.

use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_dispatcher::ports_remote::Bridge;
use topics_server_review::api::checks::Brakes;

use super::passes::{dispatcher, status_of_card, LANDS, STAYS};
use super::pulls::on_github;
use super::*;
use crate::wire::dispatcher::FakeNode;

const POLL: Duration = Duration::from_millis(50);

/// One node delivery and the server that got it.
struct Delivery {
    app: Arc<App>,
    repo: PathBuf,
    commit: String,
    /// What the fake `gh` answers, one file per question.
    hub: PathBuf,
}

/// The server, with a node client that knows of no run.
fn boot(folder: &Folder) -> Arc<App> {
    let app = app(folder);
    let words = |name: &str, args: Vec<serde_json::Value>| match name {
        "node_pre_review_red_message" => {
            let round = args[0].as_u64().unwrap_or(0) as usize;
            serde_json::json!({ "ok": topics_server_shared::services::red_bounce::node_pre_review_red_message(round, args[1].as_str().unwrap_or("")) })
        }
        _ => serde_json::json!({ "absent": true }),
    };
    app.services.put(Arc::new(FakeNode(Bridge::new(words))));
    dispatcher(&app);
    let desk = desk(&app);
    desk.nodes.hurry(POLL);
    fake_path(&desk, &folder.0.join("bin"));
    app
}

/// The card `t1`, still with its agent: a node ran it and its branch was planted here. The
/// bar of its board is `bar`, none when empty.
fn planted(folder: &Folder, bar: &str) -> Delivery {
    let hub = folder.0.join("hub");
    std::fs::create_dir_all(&hub).unwrap();
    let at = hub.display();
    program(
        &folder.0.join("bin"),
        "gh",
        &format!(
            r#"echo "$@" >> '{at}/calls'
answer() {{ if [ -f "{at}/$1" ]; then cat "{at}/$1"; else echo '[]'; fi; }}
case "$*" in
'run list '*) answer list ;;
'run view '*) answer view ;;
'pr view '*) [ -f '{at}/pr' ] || exit 1; cat '{at}/pr' ;;
'pr list '*) echo '[]' ;;
'pr create '*) echo 'https://github.com/o/r/pull/7' ;;
'api -i '*'/jobs?'*) printf 'HTTP/2.0 200 OK\n\n'; cat '{at}/main-jobs' ;;
'api -i '*) printf 'HTTP/2.0 200 OK\n\n'; cat '{at}/main' ;;
'api graphql'*) echo '{{"data":{{"repository":{{"mergeQueue":null}}}}}}' ;;
*) exit 1 ;;
esac"#
        ),
    );
    let repo = folder.0.join("repo");
    repository(&repo);
    let app = boot(folder);
    delivered_card(&app, &repo);
    let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    let checks = if bar.is_empty() { "[]".to_string() } else { serde_json::json!([{ "name": "bar", "cmd": bar }]).to_string() };
    sql(
        &app,
        format!(
            "UPDATE projects SET publish_mode = 'none';
             INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks) VALUES ('{board}', 2, 1, '{checks}');
             INSERT INTO task_labels (task_id, label, source, created_at) VALUES ('t1', 'invisibile', 'agent', 'x');
             INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at)
               VALUES ('far', 'far', 'far.invalid', 'arm64', 'darwin', '1', 'x', 'x', 'http://far.invalid', 'x', 'x');
             UPDATE tasks SET status = 'in_progress', dispatch_state = 'working', machine_id = 'far', node_run_id = 'run-1', node_run_open = 0 WHERE id = 't1';"
        ),
    );
    let commit = git(&repo, &["rev-parse", "topics/card"]);
    Delivery { app, repo, commit, hub }
}

impl Delivery {
    /// What GitHub says of the CI of the delivered commit.
    fn github(&self, status: &str, conclusion: &str, failed: &[&str]) {
        let jobs: Vec<_> = failed
            .iter()
            .map(|name| serde_json::json!({ "databaseId": 1, "name": name, "status": "completed", "conclusion": "failure", "steps": [{ "name": "Run the tests", "status": "completed", "conclusion": "failure" }] }))
            .collect();
        self.says("view", serde_json::json!({ "jobs": jobs }));
        self.says("list", serde_json::json!([{ "databaseId": 7, "attempt": 1, "headSha": self.commit, "status": status, "conclusion": conclusion, "url": "https://github.test/run" }]));
    }
    fn says(&self, question: &str, answer: serde_json::Value) {
        // Renamed into place: a reader never sees half an answer.
        let half = self.hub.join("half");
        std::fs::write(&half, answer.to_string()).unwrap();
        std::fs::rename(half, self.hub.join(question)).unwrap();
    }
    fn said(&self) -> String {
        value(&self.app, "SELECT group_concat(content, char(10)) FROM task_comments WHERE task_id = 't1'").unwrap_or_default()
    }
    fn wait(&self) -> Option<String> {
        value(&self.app, "SELECT review_wait_until FROM tasks WHERE id = 't1'")
    }
    fn checkouts(&self) -> usize {
        std::fs::read_dir(self.checks_root()).map_or(0, |entries| entries.count())
    }
    fn checks_root(&self) -> PathBuf {
        self.repo.with_file_name("trees").join("_scratch/node-checks")
    }
    async fn until(&self, what: &str, holds: impl Fn(&Self) -> bool) {
        let end = std::time::Instant::now() + LANDS;
        while !holds(self) {
            assert!(std::time::Instant::now() < end, "never {what}: {}\n{}", status_of_card(&self.app), self.said());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// The pass the server makes at boot over the cards somebody was working on.
async fn reconcile(app: &Arc<App>) {
    Dispatch::reconcile(&*app.services.get::<Handle>(), true).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_planted_delivery_green_on_github_is_measured_on_its_commit_and_lands() {
    let folder = Folder::new("node-green");
    let seen = folder.0.join("seen");
    let card = planted(&folder, &format!("test -f card.txt && git rev-parse HEAD > {0} && pwd >> {0}", seen.display()));
    card.github("completed", "success", &[]);

    reconcile(&card.app).await;
    card.until("measured", |c| value(&c.app, "SELECT checks_state FROM tasks WHERE id = 't1'").as_deref() == Some("pass")).await;
    assert_eq!(status_of_card(&card.app), "review", "nobody has cleared it yet");
    // What the reviewer writes when it clears the commit.
    sql(
        &card.app,
        format!(
            "UPDATE tasks SET checks_json = json_insert(checks_json, '$[#]', json('{{\"name\":\"Review\",\"cmd\":\"scheduled-review:{}\",\"ok\":true}}')) WHERE id = 't1';",
            &card.commit[..8]
        ),
    );
    blocking(&desk(&card.app), |desk| desk.sweep_auto_land()).await.unwrap();
    card.until("landed", |c| status_of_card(&c.app) == "done").await;

    // The CI let it in review with no measure here; the bar then ran on the delivered commit.
    let said = card.said();
    assert!(said.contains(&format!("CI di GitHub verde su `{}`", &card.commit[..8])), "{said}"); // allow-italian: the note under test
    let seen = std::fs::read_to_string(seen).unwrap();
    let (at, cwd) = seen.trim().split_once('\n').unwrap();
    assert_eq!(at, card.commit);
    assert!(Path::new(cwd).starts_with(card.checks_root()), "{cwd}");
    assert_eq!(value(&card.app, "SELECT checks_state || ' ' || checks_commit FROM tasks WHERE id = 't1'"), Some(format!("pass {}", card.commit)));
    assert_eq!(std::fs::read_to_string(card.repo.join("card.txt")).unwrap(), "card\n");
    // Nothing of the checkout is left, on the disk or in the repository.
    card.until("cleaned", |c| c.checkouts() == 0 && git(&c.repo, &["worktree", "list"]).lines().count() == 1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_red_of_the_card_goes_back_to_its_agent_and_never_enters_review() {
    let folder = Folder::new("node-red");
    let card = planted(&folder, "true");
    card.github("completed", "failure", &["unit"]);

    reconcile(&card.app).await;
    card.until("sent back", |c| status_of_card(&c.app) == "todo" && c.said().contains("**unit**")).await;

    let said = card.said();
    assert!(said.contains("CI di GitHub rossa") && said.contains("**unit**"), "{said}"); // allow-italian: the comment under test
    assert_eq!(value(&card.app, "SELECT review_at FROM tasks WHERE id = 't1'"), None);
    assert_eq!((card.checkouts(), card.wait()), (0, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_red_main_shows_too_does_not_hold_the_card() {
    let folder = Folder::new("node-inherited");
    let card = planted(&folder, "true");
    on_github(&folder, &card.repo);
    card.says("main", serde_json::json!({ "workflow_runs": [{ "id": 5, "path": ".github/workflows/ci.yml", "status": "completed", "conclusion": "failure", "html_url": "u" }] }));
    card.says("main-jobs", serde_json::json!({ "jobs": [{ "id": 1, "name": "unit", "status": "completed", "conclusion": "failure" }] }));
    // The shard of the pull request is main's `unit`.
    card.github("completed", "failure", &["unit (2)"]);

    reconcile(&card.app).await;
    card.until("in review", |c| status_of_card(&c.app) != "in_progress").await;

    let said = card.said();
    assert!(said.contains("ereditato da main"), "{said}"); // allow-italian: the note under test
    assert_ne!(status_of_card(&card.app), "todo", "{said}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_ci_is_waited_for_and_a_restart_does_not_start_the_wait_over() {
    let folder = Folder::new("node-restart");
    let mut card = planted(&folder, "true");
    card.github("in_progress", "", &[]);
    reconcile(&card.app).await;
    card.until("waiting", |c| c.said().contains("CI di GitHub in corso")).await; // allow-italian: the note under test
    let ends = card.wait();
    assert!(ends.is_some());

    // The server goes down in the middle of the wait: no verdict, no move.
    card.app.services.get::<Brakes>().stop_review_checks().await;
    tokio::time::sleep(STAYS / 2).await;
    assert_eq!((status_of_card(&card.app), card.wait()), ("in_progress".into(), ends.clone()));

    card.app = boot(&folder);
    reconcile(&card.app).await;
    tokio::time::sleep(POLL * 6).await;
    assert_eq!((status_of_card(&card.app), card.wait()), ("in_progress".into(), ends));
    card.github("completed", "success", &[]);
    card.until("in review", |c| status_of_card(&c.app) != "in_progress").await;
    assert!(card.said().contains("CI di GitHub verde"), "{}", card.said()); // allow-italian: the note under test
    assert_eq!(card.wait(), None);
}

/// A delivery the board already marked `delivered`, quiet for hours: the restart finds it past the
/// grace of a stranded one, and it still waits for its CI because its node run is on the row.
#[tokio::test(flavor = "multi_thread")]
async fn an_old_delivery_still_waiting_on_its_ci_is_not_concluded_at_boot() {
    let folder = Folder::new("node-old-wait");
    let card = planted(&folder, "true");
    card.github("in_progress", "", &[]);
    sql(&card.app, "UPDATE tasks SET dispatch_state = 'delivered', updated_at = '2020-01-01T00:00:00.000Z' WHERE id = 't1';".into());

    reconcile(&card.app).await;
    card.until("waiting", |c| c.said().contains("CI di GitHub in corso")).await; // allow-italian: the note under test
    assert_eq!(status_of_card(&card.app), "in_progress");
    assert!(card.wait().is_some());
}

/// With no commands there is nothing to measure: the pull request CI holds the door, on the
/// branch the board published.
#[tokio::test(flavor = "multi_thread")]
async fn on_a_board_with_no_commands_the_pull_request_ci_holds_the_door() {
    let folder = Folder::new("node-entry");
    let card = planted(&folder, "");
    let origin = on_github(&folder, &card.repo);
    sql(&card.app, "UPDATE projects SET publish_mode = 'github';".into());
    let pr = |status: &str, conclusion: &str| {
        serde_json::json!({ "state": "OPEN", "mergeable": "MERGEABLE", "headRefOid": card.commit, "statusCheckRollup": [{ "name": "unit", "status": status, "conclusion": conclusion }] })
    };
    card.says("pr", pr("IN_PROGRESS", ""));

    reconcile(&card.app).await;
    card.until("waiting", |c| c.said().contains("CI della PR: non conclusa")).await; // allow-italian: the note under test
    assert_eq!(git(&origin, &["rev-parse", "topics/card"]), card.commit);
    assert_eq!(status_of_card(&card.app), "in_progress");
    assert_eq!(value(&card.app, "SELECT review_wait_key FROM tasks WHERE id = 't1'"), Some(format!("pr:{}", card.commit)));

    card.says("pr", pr("COMPLETED", "FAILURE"));
    card.until("sent back", |c| status_of_card(&c.app) == "todo" && c.said().contains("check `unit`")).await;
    assert_eq!(card.checkouts(), 0);
}

/// A commit GitHub has no run for is measured here, before review.
#[tokio::test(flavor = "multi_thread")]
async fn with_no_ci_the_bar_runs_here_and_its_red_goes_back() {
    let folder = Folder::new("node-bar");
    let card = planted(&folder, "test -f absent.txt");

    reconcile(&card.app).await;
    card.until("sent back", |c| status_of_card(&c.app) == "todo" && c.said().contains("i check sono rossi")).await; // allow-italian: the comment under test

    assert_eq!(value(&card.app, "SELECT checks_state || ' ' || checks_commit FROM tasks WHERE id = 't1'"), Some(format!("fail {}", card.commit)));
    card.until("cleaned", |c| c.checkouts() == 0).await;
}

/// A card already in review with no verdict and no worktree here: the sweep hands it to the meter.
#[tokio::test(flavor = "multi_thread")]
async fn the_review_sweep_measures_a_delivery_that_has_no_worktree_here() {
    let folder = Folder::new("node-sweep");
    let card = planted(&folder, "test -f card.txt");
    sql(&card.app, "UPDATE tasks SET status = 'review', dispatch_state = 'delivered' WHERE id = 't1'; UPDATE board_settings SET dispatch_auto_merge = 0;".into());

    blocking(&desk(&card.app), |desk| desk.sweep_auto_land()).await.unwrap();
    let measured = "SELECT checks_state || ' ' || checks_commit FROM tasks WHERE id = 't1' AND checks_state <> 'running'";
    let pass = format!("pass {}", card.commit);
    card.until("measured", |c| c.app.ctx.db.read_blocking(|db| db.query_row(measured, [], |r| r.get::<_, String>(0)).optional()).unwrap().as_ref() == Some(&pass)).await;
    assert_eq!(status_of_card(&card.app), "review");
}

/// @covers LAND-20+WORKTREE-STD-02
#[tokio::test(flavor = "multi_thread")]
async fn the_boot_removes_the_checkouts_a_dead_process_left_and_a_quiet_copy_none() {
    let folder = Folder::new("node-leftover");
    let card = planted(&folder, "true");
    let left = card.checks_root().join("t1-dead");
    std::fs::create_dir_all(card.checks_root()).unwrap();
    git(&card.repo, &["worktree", "add", "-q", "--detach", left.to_str().unwrap(), "topics/card"]);
    let env = |quiet: &str| topics_server_shared::api::Env::from([("TOPICS_QUIET".to_string(), quiet.to_string()), ("TOPICS_TEST_BOOT_TIMER_MS".to_string(), "10".to_string())]);

    assert!(super::super::node_delivery::arm_checkout_sweep(&card.app, &env("1")).is_none());
    assert!(left.exists());
    super::super::node_delivery::arm_checkout_sweep(&card.app, &env("")).unwrap().await.unwrap();
    assert_eq!((card.checkouts(), git(&card.repo, &["worktree", "list"]).lines().count()), (0, 1));
}

/// A planted branch that does not merge never enters review: its run gets the files.
#[tokio::test(flavor = "multi_thread")]
async fn a_planted_delivery_in_conflict_goes_back_before_review() {
    let folder = Folder::new("node-conflict");
    let card = planted(&folder, "true");
    commit(&card.repo, "card.txt", "somebody else\n");
    on_github(&folder, &card.repo);
    card.github("completed", "success", &[]);

    reconcile(&card.app).await;
    // The reason is written after the status.
    card.until("sent back", |c| status_of_card(&c.app) == "todo" && c.said().contains("in conflitto con main")).await; // allow-italian: the comment under test

    let said = card.said();
    assert!(said.contains("in conflitto con main") && said.contains("card.txt"), "{said}"); // allow-italian: the comment under test
    assert_eq!(value(&card.app, "SELECT review_at FROM tasks WHERE id = 't1'"), None);
    assert_eq!(value(&card.app, "SELECT COUNT(*) || '' FROM card_step_log WHERE card_id = 't1' AND step = 'conflict_round'").as_deref(), Some("1"));
}
