//! The passes over cards and repositories, the sweep and the delivery checks.

use super::pulls::on_github;
use super::*;

// ---- the passes over cards and repositories ----

/// A repository with a bare origin that has `main`, and the card `t1` delivered
/// on `topics/card`.
fn published(folder: &Folder, app: &Arc<App>) -> (PathBuf, PathBuf) {
    let (repo, origin) = (folder.0.join("repo"), folder.0.join("origin.git"));
    repository(&repo);
    git(&folder.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
    git(&repo, &["push", "-q", "origin", "main"]);
    delivered_card(app, &repo);
    (repo, origin)
}

async fn pass(app: &Arc<App>, pass: Pass) {
    let sweeps = Sweeps::of(app).unwrap();
    tokio::task::spawn_blocking(move || sweeps.run(pass, &Default::default(), &Default::default())).await.unwrap();
}

fn land_by_hand(repo: &Path) {
    git(repo, &["merge", "--no-ff", "-qm", "merge task t1: A card", "topics/card"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unpushed_land_goes_to_origin_and_closes_its_card() {
    let folder = Folder::new("unpushed");
    let app = app(&folder);
    let (repo, origin) = published(&folder, &app);
    land_by_hand(&repo);
    sql(&app, "UPDATE tasks SET landing_state = 'unpushed' WHERE id = 't1';".into());

    pass(&app, Pass::UnpushedLands).await;

    assert_eq!(git(&origin, &["rev-parse", "main"]), git(&repo, &["rev-parse", "main"]));
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
    assert_eq!(value(&app, "SELECT done_actor FROM tasks WHERE id = 't1'").as_deref(), Some("system"));
    let history = value(&app, "SELECT group_concat(kind, ',') FROM (SELECT kind FROM task_comments WHERE task_id = 't1' ORDER BY kind)");
    assert_eq!(history.as_deref(), Some("service,status"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_push_that_is_refused_leaves_the_card_unpushed() {
    let folder = Folder::new("refused-push");
    let app = app(&folder);
    let (repo, origin) = published(&folder, &app);
    land_by_hand(&repo);
    program(&origin.join("hooks"), "pre-receive", "exit 1");
    sql(&app, "UPDATE tasks SET landing_state = 'unpushed' WHERE id = 't1';".into());
    let before = git(&origin, &["rev-parse", "main"]);

    pass(&app, Pass::UnpushedLands).await;

    assert_eq!(git(&origin, &["rev-parse", "main"]), before);
    assert_eq!(card(&app), ("review".into(), Some("unpushed".into())));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_merged_pull_request_closes_its_card_and_a_silent_github_changes_nothing() {
    let folder = Folder::new("merged");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    on_github(&folder, &repo);
    delivered_card(&app, &repo);
    let (desk, bin) = (desk(&app), folder.0.join("bin"));
    program(&bin, "gh", "exit 1");
    fake_path(&desk, &bin);
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));

    // What GitHub's merge leaves on main: a card whose work is not there is not closed.
    let head = merged_on_github(&repo, &bin);
    // A step still open keeps the card open, with no mark and no news.
    sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, parent_task_id, status) VALUES ('s1','p','step','x','x','t1','todo');".into());
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));
    sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 's1';".into());

    // A commit made after the merge is nowhere but on the branch: the card waits for it.
    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "later.txt", "left behind\n");
    git(&repo, &["switch", "-q", "main"]);
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));
    git(&repo, &["branch", "-qf", "topics/card", &head]);

    // Origin that does not answer says nothing about the branch.
    let ssh = git(&repo, &["config", "core.sshCommand"]);
    git(&repo, &["config", "core.sshCommand", "false"]);
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));
    git(&repo, &["config", "core.sshCommand", &ssh]);

    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
    let said = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND kind = 'service'").unwrap();
    assert!(said.contains("#7") && said.contains("abc1234"), "{said}");
}

/// Pull request 7 of `topics/card` squashed into the published main, and a `gh`
/// that says so. The head it had.
fn merged_on_github(repo: &Path, bin: &Path) -> String {
    git(repo, &["merge", "-q", "--squash", "topics/card"]);
    git(repo, &["commit", "-qm", "A card (#7)"]);
    git(repo, &["push", "-q", "origin", "main"]);
    let head = git(repo, &["rev-parse", "topics/card"]);
    let answer = format!(
        r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{{"number":7,"state":"MERGED","mergedAt":"2026-01-02T00:00:00Z","baseRefName":"main","headRefOid":"{head}","mergeCommit":{{"oid":"abc1234"}}}}]}}}}}}}}"#
    );
    program(bin, "gh", &format!("case \"$1 $2\" in\n'api graphql') echo '{answer}' ;;\n'pr list') echo '[{{\"headRefOid\":\"{head}\"}}]' ;;\n*) exit 1 ;;\nesac"));
    head
}

/// The rule itself is held to Bun in `server-worktrees`: here, that GitHub is asked.
#[tokio::test(flavor = "multi_thread")]
async fn a_squashed_branch_is_on_main_by_the_word_of_its_pull_request() {
    let folder = Folder::new("squashed");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
    git(&repo, &["merge", "-q", "--squash", "topics/card"]);
    git(&repo, &["commit", "-qm", "A card (#7)"]);
    let (merge, head) = (git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card"]));
    commit(&repo, "card.txt", "main moved on\n");
    let (desk, bin) = (desk(&app), folder.0.join("bin"));
    fake_path(&desk, &bin);
    let asked = |script: String| {
        program(&bin, "gh", &script);
        let (desk, repo) = (desk.clone(), repo.clone());
        async move {
            tokio::task::spawn_blocking(move || {
                let status = desk.merged_branches.status(&desk.host, &repo, Some("topics/card"));
                (status, desk.merged_branches.note(&repo, Some("topics/card")), desk.host.merged_pulls(&repo))
            })
            .await
            .unwrap()
        }
    };
    let (status, note, all) = asked("exit 1".into()).await;
    assert_eq!((status, note), (trees::BranchStatus::Unmerged, None), "a silent GitHub proves nothing");
    assert!(all.is_err());

    let node = format!(r#"{{"number":7,"baseRefName":"main","headRefOid":"{head}","mergeCommit":{{"oid":"{merge}"}}}}"#);
    let answers = format!(
        r#"case "$2" in
  graphql) echo '{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{node}]}}}}}}}}' ;;
  repos/owner/name/pulls*) printf '7\t2026-01-02T00:00:00Z\t2026-01-02T00:00:00Z\t{merge}\ttopics/card\t{head}\towner/name\tmain\tmain\n' ;;
  *) exit 1 ;;
esac"#
    );
    let (status, note, all) = asked(answers.clone()).await;
    assert_eq!((status, note), (trees::BranchStatus::Merged, None));
    let pull = trees::MergedPull { number: 7, merge_commit: Some(merge), head_ref_oid: Some(head), into_default: true };
    assert_eq!(all.unwrap().get("topics/card"), Some(&vec![pull]));

    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "late.txt", "after the merge\n");
    git(&repo, &["switch", "-q", "main"]);
    let (status, note, _) = asked(answers).await;
    assert_eq!(status, trees::BranchStatus::Unmerged);
    assert!(note.is_some_and(|note| note.contains("#7") && note.contains("`late.txt`")));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_audit_says_what_is_on_main_and_what_is_not() {
    let folder = Folder::new("audit");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    // The verdict by content needs lines that say something.
    git(&repo, &["switch", "-q", "topics/card"]);
    let lines: String = (0..8).map(|n| format!("export const delivered{n} = \"a line long enough to be recognised as this card's own work\";\n")).collect();
    commit(&repo, "card.txt", &lines);
    git(&repo, &["switch", "-q", "main"]);
    delivered_card(&app, &repo);
    sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 't1';".into());

    pass(&app, Pass::LandingAudit).await;
    assert_eq!(card(&app), ("done".into(), Some("unlanded".into())));
    let notes = "SELECT COUNT(*) || '' FROM task_comments WHERE task_id = 't1' AND content LIKE 'Non è su main%'";
    assert_eq!(value(&app, notes).as_deref(), Some("1"));
    // The backfill measured the delivery on its way.
    assert_eq!(value(&app, "SELECT delivery_files_changed || '' FROM tasks WHERE id = 't1'").as_deref(), Some("1"));

    land_by_hand(&repo);
    pass(&app, Pass::LandingAudit).await;
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
    assert_eq!(value(&app, notes).as_deref(), Some("1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_board_writes_and_answers_what_the_records_ask() {
    let folder = Folder::new("board");
    let app = app(&folder);
    sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, status, description) VALUES ('t1','p','x','x','x','review','d');".into());
    let board = app.services.get::<Board>();
    let asked = tokio::task::spawn_blocking(move || {
        records::run_on(&board, &records::own_readers(&board), |r| {
            r.board.add_comment(&NewComment { task_id: "t1", author: "system", content: "said".into(), ..Default::default() }).map_err(topics_server_landing::records::RecordError::Failed)?;
            let note = r.board.write(&[BoardWrite::Note { task_id: "t1", author: "system", content: "Claim: one", at: "x" }, BoardWrite::DropNotes { task_id: "t1", prefix: "Claim:" }]);
            let held = r.board.cap_review_bounce("t1", "in_progress", "system").map_err(topics_server_landing::records::RecordError::Failed)?;
            Ok((note, held.held))
        })
    });
    let (note, held) = asked.await.unwrap().unwrap();
    assert_eq!((note.unwrap(), held), (vec![1, 1], false));
}

/// What `dispatcher::start` puts in the registry, with no beat.
pub(super) fn dispatcher(app: &Arc<App>) {
    let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
    app.services.put(Arc::new(topics_server_dispatcher::engine::Handle::spawn(Arc::new(host)).unwrap()));
}

pub(super) fn turn(app: &Arc<App>, session_key: &str, on: bool) {
    let ledger = app.services.get::<Mutex<topics_server_chat::api::TurnLedger>>();
    ledger.lock().unwrap().set(session_key, topics_server_chat::api::TurnSource::Route, on);
}

/// The row a reviewer other than the author leaves on the commit it cleared.
pub(super) fn cleared_row(commit: &str) -> String {
    format!(r#"{{"name":"review","cmd":"{}","ok":true}}"#, topics_server_landing::auto_merge::scheduled_review_cmd(commit))
}

/// The card of `delivered_card`, green on its commit, reviewed, invisible, on a board that lands alone.
pub(super) fn green_card(app: &Arc<App>, repo: &Path) {
    delivered_card(app, repo);
    let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    let head = git(repo, &["rev-parse", "topics/card"]);
    let cleared = cleared_row(&head);
    sql(
        app,
        format!(
            r#"INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks) VALUES ('{board}', 2, 1, '[{{"name":"t","cmd":"true"}}]');
               INSERT INTO task_labels (task_id, label, source, created_at) VALUES ('t1', 'invisibile', 'agent', 'x');
               UPDATE tasks SET checks_state = 'pass', checks_commit = '{head}', checks_json = '[{{"name":"t","cmd":"true","ok":true}},{cleared}]' WHERE id = 't1';"#
        ),
    );
}

pub(super) fn status_of_card(app: &Arc<App>) -> String {
    app.ctx.db.read_blocking(|db| db.query_row("SELECT status FROM tasks WHERE id = 't1'", [], |r| r.get(0))).unwrap()
}

/// The sweep, then the lanes: true when `main` got the card's commit.
pub(super) async fn swept_onto_main(app: &Arc<App>, repo: &Path, wait: Duration) -> bool {
    let desk = desk(app);
    blocking(&desk, |desk| desk.sweep_auto_land()).await.unwrap();
    let until = std::time::Instant::now() + wait;
    loop {
        if repo.join("card.txt").exists() && status_of_card(app) == "done" {
            return true;
        }
        if std::time::Instant::now() > until {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// A wait, not a measure: a land is many child processes, and the GitHub calls of every test
// of the process share one gate, one call a second: 14 s alone, over 30 beside the others.
pub(super) const LANDS: Duration = Duration::from_secs(150);
pub(super) const STAYS: Duration = Duration::from_secs(3);

#[tokio::test(flavor = "multi_thread")]
async fn the_sweep_lands_a_green_card_nobody_has_to_look_at() {
    let folder = Folder::new("auto-land");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    assert!(swept_onto_main(&app, &repo, LANDS).await, "{}", status_of_card(&app));
}

/// A green card nobody but its author saw stays in review; so does one whose
/// branch moved past the delivery, which is captured again.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_no_reviewer_cleared_on_its_head_does_not_land_alone() {
    let folder = Folder::new("unreviewed");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, r#"UPDATE tasks SET checks_json = '[{"name":"t","cmd":"true","ok":true}]' WHERE id = 't1';"#.into());
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    assert!(desk(&app).status("t1").is_none(), "a land was queued with nobody's verdict");

    let head = git(&repo, &["rev-parse", "topics/card"]);
    sql(&app, format!(r#"UPDATE tasks SET checks_json = '[{{"name":"t","cmd":"true","ok":true}},{}]' WHERE id = 't1';"#, cleared_row(&head)));
    git(&repo, &["switch", "-q", "topics/card"]);
    commit(&repo, "late.txt", "late\n");
    git(&repo, &["switch", "-q", "main"]);
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    let moved = git(&repo, &["rev-parse", "topics/card"]);
    assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(moved));
}

/// A card that touches the interface, green and reviewed by another agent, on a
/// board that delegates the sight ok: it lands alone, as in Bun. With the switch
/// off the same card waits for a person.
#[tokio::test(flavor = "multi_thread")]
async fn a_delegated_sight_ok_lands_a_visible_card() {
    for (delegates, lands) in [(0, false), (1, true)] {
        let folder = Folder::new("delegated");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        git(&repo, &["switch", "-q", "topics/card"]);
        std::fs::create_dir_all(repo.join("client/src")).unwrap();
        commit(&repo, "client/src/view.ts", "export {};\n");
        git(&repo, &["switch", "-q", "main"]);
        green_card(&app, &repo);
        dispatcher(&app);
        sql(
            &app,
            format!(
                "DELETE FROM task_labels;
                 UPDATE board_settings SET delegate_sight_ok = {delegates};
                 INSERT INTO task_comments (id, task_id, author, content, kind, created_at)
                   VALUES ('c1', 't1', 'agent:revisore1', 'Verdetto: unire. Provato con bun test view.test.ts', 'comment', 'y');"
            ),
        );
        let wait = if lands { LANDS } else { STAYS };
        assert_eq!(swept_onto_main(&app, &repo, wait).await, lands, "delegates={delegates}: {}", status_of_card(&app));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn open_turns_are_counted_and_unknown_without_a_dispatcher() {
    let folder = Folder::new("open-turns");
    let app = app(&folder);
    assert!(super::live::open_turns(&app, false).is_err(), "nobody can say");
    assert!(super::live::session_is_live(&app, "topic:a"));
    dispatcher(&app);
    let counted = || {
        let app = app.clone();
        tokio::task::spawn_blocking(move || (super::live::open_turns(&app, false), super::live::session_is_live(&app, "topic:a")))
    };
    assert_eq!(counted().await.unwrap(), (Ok(0), false));
    turn(&app, "topic:a", true);
    assert_eq!(counted().await.unwrap(), (Ok(1), true));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_somebody_took_does_not_land_alone() {
    let folder = Folder::new("left-alone");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');".into());
    let said = blocking(&desk(&app), |desk| desk.try_auto_land("p", "t1").unwrap_err()).await;
    assert_eq!(said, "a person has taken this card");
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    assert_eq!(status_of_card(&app), "review");
}

#[test]
fn a_quiet_copy_arms_no_auto_land_sweep() {
    let env = |quiet: &str| topics_server_shared::api::Env::from([("TOPICS_QUIET".to_string(), quiet.to_string())]);
    assert!(super::sweeps::auto_land_timer(&env("1")).is_none());
    let (first, every) = super::sweeps::auto_land_timer(&env("")).unwrap();
    assert_eq!((first, every), (Duration::from_secs(90), Duration::from_secs(600)));
}

/// A card somebody took is theirs on a conflict too: it says so and stays where
/// it is (`conflicts.rs` has the ones that go back to their agent).
#[tokio::test(flavor = "multi_thread")]
async fn a_conflicting_land_leaves_a_taken_card_to_its_person() {
    let folder = Folder::new("conflict-taken");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    commit(&repo, "card.txt", "theirs\n");
    delivered_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');".into());
    let desk = desk(&app);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    blocking(&desk, move |desk| {
        desk.land_direct(&project, "t1", false, "me").unwrap();
        desk.queue.when_settled("t1")
    })
    .await
    .unwrap();
    assert_eq!(status_of_card(&app), "review");
    let said = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE '%tocca a una persona%'").unwrap(); // allow-italian: the note on the card
    assert!(said.contains("Non ho portato niente su main"), "{said}"); // allow-italian: the note on the card
    assert_eq!(value(&app, "SELECT COUNT(*) || '' FROM card_step_log WHERE step = 'conflict_waiting'").as_deref(), Some("1"));
    assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "theirs\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_is_photographed_from_the_cards_own_commit() {
    let folder = Folder::new("capture");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    sql(&app, "UPDATE tasks SET delivery_commit = NULL WHERE id = 't1';".into());
    assert_eq!(blocking(&desk(&app), |desk| desk.capture_delivery("t1")).await, Ok(()));
    let head = git(&repo, &["rev-parse", "topics/card"]);
    assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(head.clone()));
    assert_eq!(value(&app, "SELECT CAST(delivery_files_changed AS TEXT) || ' ' || delivery_insertions FROM tasks WHERE id = 't1'"), Some("1 1".into()));
    // `card.txt` is a technical file: the labels say nobody has to look at it.
    assert_eq!(value(&app, "SELECT group_concat(label) FROM task_labels WHERE task_id = 't1' AND source = 'derived' AND label = 'invisibile'"), Some("invisibile".into()));
    assert_eq!(git(&repo, &["for-each-ref", "--format=%(objectname)", "refs/consegne/"]), head); // allow-italian: the ref name
    // A card git cannot answer for keeps its columns.
    sql(&app, "UPDATE tasks SET delivery_branch = 'topics/gone' WHERE id = 't1';".into());
    assert_eq!(blocking(&desk(&app), |desk| desk.capture_delivery("t1")).await, Ok(()));
    assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(head));
}

/// What the two review wirings register, with no timer.
pub(super) fn review(app: &Arc<App>) {
    dispatcher(app);
}

/// The card of `delivered_card`, in progress in a branch worktree of `repo`, on
/// a board whose bar is one command.
pub(super) fn delivering(app: &Arc<App>, folder: &Folder, repo: &Path, cmd: &str) -> PathBuf {
    delivered_card(app, repo);
    let tree = folder.0.join("tree");
    git(repo, &["worktree", "add", "-q", tree.to_str().unwrap(), "topics/card"]);
    let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    sql(
        app,
        format!(
            r#"INSERT INTO board_settings (project_id, max_agents, review_checks) VALUES ('{board}', 0, '[{{"name":"bar","cmd":"{cmd}"}}]');
               INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
                 VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
               INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');
               UPDATE tasks SET status = 'in_progress' WHERE id = 't1';"#,
            tree.display()
        ),
    );
    tree
}

async fn legs(app: &Arc<App>) -> ChecksLeg {
    let project = value(app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    for _ in 0..600 {
        let project = project.clone();
        let leg = blocking(&desk(app), move |desk| desk.run_checks_gate("t1", &project, 500, false)).await.unwrap().expect("a gate applies");
        if leg != ChecksLeg::Pending {
            return leg;
        }
    }
    panic!("the round never ended");
}

fn checks_of_card(app: &Arc<App>) -> (Option<String>, Option<String>) {
    (value(app, "SELECT checks_state FROM tasks WHERE id = 't1'"), value(app, "SELECT checks_commit FROM tasks WHERE id = 't1'"))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_is_measured_by_its_commands_and_a_red_one_is_refused() {
    for (cmd, ok, state) in [("test -f card.txt", true, "pass"), ("test -f absent.txt", false, "fail")] {
        let folder = Folder::new("gate");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let tree = delivering(&app, &folder, &repo, cmd);
        review(&app);

        let ChecksLeg::Verdict(verdict) = legs(&app).await else { panic!("no verdict for {cmd}") };
        assert_eq!(verdict.ok, ok, "{}", verdict.comment);
        assert_eq!(checks_of_card(&app), (Some(state.into()), Some(git(&tree, &["rev-parse", "HEAD"]))));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_in_review_with_no_verdict_is_measured_by_the_sweep() {
    let folder = Folder::new("sweep-measure");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivering(&app, &folder, &repo, "test -f card.txt");
    review(&app);
    sql(&app, "UPDATE tasks SET status = 'review' WHERE id = 't1';".into());

    blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
    until(|| checks_of_card(&app).0.as_deref() == Some("pass")).await;
    assert_eq!(status_of_card(&app), "review");
}

/// @covers LAND-15
#[tokio::test(flavor = "multi_thread")]
async fn a_red_card_in_review_goes_back_to_its_agent() {
    let folder = Folder::new("sweep-red");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivering(&app, &folder, &repo, "test -f card.txt");
    review(&app);
    let head = git(&repo, &["rev-parse", "topics/card"]);
    sql(
        &app,
        format!(r#"UPDATE tasks SET status = 'review', delivery_commit = '{head}', checks_state = 'fail', checks_commit = '{head}', checks_json = '[{{"name":"bar","cmd":"c","ok":false,"code":1}}]' WHERE id = 't1';"#),
    );

    blocking(&desk(&app), |desk| desk.sweep_auto_land()).await.unwrap();
    until(|| status_of_card(&app) != "review").await;
    assert!(["in_progress", "todo"].contains(&status_of_card(&app).as_str()), "{}", status_of_card(&app));
    assert_eq!(git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card~1"]), "nothing was merged");
}

pub(super) async fn until(holds: impl Fn() -> bool) {
    let end = std::time::Instant::now() + LANDS;
    while !holds() {
        assert!(std::time::Instant::now() < end, "it never held");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_quiet_copy_restarts_no_delivery() {
    let folder = Folder::new("quiet-delivery");
    let app = app(&folder);
    let env = |quiet: &str| topics_server_shared::api::Env::from([("TOPICS_QUIET".to_string(), quiet.to_string())]);
    assert!(super::sweeps::arm_pending_deliveries(&app, &env("1")).is_none());
    assert!(super::sweeps::arm_pending_deliveries(&app, &env("")).is_some());
}

/// A guest's word on the delivery holds the land as a person's does.
#[tokio::test(flavor = "multi_thread")]
async fn a_word_of_a_guest_after_the_delivery_holds_the_land() {
    let folder = Folder::new("guest");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "UPDATE tasks SET review_at = '2026-01-01T00:00:00.000Z' WHERE id = 't1'; INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('g1', 't1', 'guest:Ada', 'wait, not like this', 'comment', '2026-01-02T00:00:00.000Z');".into());
    assert!(!swept_onto_main(&app, &repo, STAYS).await, "{}", status_of_card(&app));
}

/// The agent's own `update_task(status="review")`: a 202 while the bar runs,
/// and the server sends the same PATCH again when nobody else does.
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_whose_client_stopped_asking_reaches_review_when_the_bar_ends() {
    use tower::ServiceExt;

    let folder = Folder::new("reissue");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivering(&app, &folder, &repo, "sleep 1");
    review(&app);
    sql(
        &app,
        "INSERT INTO topics (id, name, slug, session_key, worktree_id, created_at, updated_at) VALUES ('abcdef12-topic','t','t','topic:abcdef12','w1','x','x');
         UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';"
            .into(),
    );

    let mut request = axum::http::Request::builder()
        .method("PATCH")
        .uri("/api/sessions/topic%3Aabcdef12/tasks/t1")
        .header("content-type", "application/json")
        .body(axum::body::Body::from(r#"{"status":"review","summary":"card.txt aggiunto, si guarda nel ramo","legMs":100}"#))
        .unwrap();
    let owner = topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    };
    request.extensions_mut().insert(owner);
    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = answer.status().as_u16();
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    assert_eq!(status, 202, "{}", String::from_utf8_lossy(&said));
    assert_eq!(status_of_card(&app), "in_progress");
    // Written, so that a restart in the middle of the bar finds it.
    assert_eq!(value(&app, "SELECT group_concat(task_id) FROM pending_deliveries").as_deref(), Some("t1"));

    until(|| status_of_card(&app) == "review").await;
    assert_eq!(checks_of_card(&app).0.as_deref(), Some("pass"));
    until(|| value(&app, "SELECT CAST(COUNT(*) AS TEXT) FROM pending_deliveries").as_deref() == Some("0")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_green_bar_of_a_free_model_is_not_a_pass() {
    let folder = Folder::new("free");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivering(&app, &folder, &repo, "test -f card.txt");
    review(&app);
    sql(&app, "UPDATE tasks SET model = 'free-auto:x' WHERE id = 't1';".into());

    let ChecksLeg::Verdict(verdict) = legs(&app).await else { panic!("no verdict") };
    assert!(!verdict.ok, "{}", verdict.comment);
    assert_ne!(checks_of_card(&app).0.as_deref(), Some("pass"));
}

/// The CI phase's automatic land carries no look of its own: it merges nothing.
#[tokio::test(flavor = "multi_thread")]
async fn the_phase_merges_nothing_on_the_automatic_path() {
    let folder = Folder::new("phase-auto");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    delivered_card(&app, &repo);
    dispatcher(&app);
    let head = git(&repo, &["rev-parse", "main"]);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let host = app.services.get::<ReviewHost>();
    let automatic = topics_server_review::ports::ci::LandOptions { recheck: true, force: false };

    let answer = Lands::land_direct(&*host, &project, "t1", &automatic).await;

    assert!(answer["error"].is_string(), "{answer}");
    assert!(desk(&app).status("t1").is_none(), "nothing was queued");
    assert_eq!(git(&repo, &["rev-parse", "main"]), head);
}

/// Under sustained swap a command of the bar does not start: the round waits, and
/// is not a verdict.
#[tokio::test(flavor = "multi_thread")]
async fn a_command_of_the_bar_waits_while_the_machine_is_in_swap() {
    use super::super::super::review::{stage_sustained_swap, HeldReading};

    let folder = Folder::new("floor");
    let app = app(&folder);
    stage_sustained_swap(&app);
    // As on a Mac: free memory is measured, and there is plenty.
    app.services.swap(Arc::new(HeldReading(Arc::new(|| {
        Some(topics_server_review::ports::checks::HeldMemory { measurable: true, latest_gb: Some(64.0), held_gb: Some(64.0), covered_ms: 120_000.0 })
    }))));
    let repo = folder.0.join("repo");
    repository(&repo);
    let ran = folder.0.join("ran");
    delivering(&app, &folder, &repo, &format!("touch {}", ran.display()));
    review(&app);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let desk = desk(&app);

    for _ in 0..4 {
        let project = project.clone();
        let leg = blocking(&desk, move |desk| desk.run_checks_gate("t1", &project, 500, false)).await.unwrap();
        assert_eq!(leg, Some(ChecksLeg::Pending));
    }
    assert!(!ran.exists(), "the command started");
    assert_eq!(app.services.get::<topics_server_review::api::checks::Brakes>().memory_waiting(), [Some("t1".to_string())]);
    // The round is let go, so that nothing waits after the test.
    app.services.get::<super::super::super::review::ChecksGate>().cancel("t1").await;
}

/// Cards for the dependency tests, all on one board; `extra` are the blockers
/// beyond the one on the row.
fn cards_waiting(app: &Arc<App>, rows: &str, extra: &str) {
    sql(app, format!("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, blocked_by_task_id) VALUES {rows}; INSERT INTO task_blockers (task_id, blocker_id) VALUES {extra};"));
}

async fn on_records<T: Send + 'static>(app: &Arc<App>, ask: impl FnOnce(&topics_server_landing::records::Records) -> T + Send + 'static) -> T {
    let board = app.services.get::<Board>();
    tokio::task::spawn_blocking(move || records::run_on(&board, &records::own_readers(&board), |r| Ok(ask(r)))).await.unwrap().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_releases_a_wait_only_when_the_last_blocker_closed() {
    let folder = Folder::new("release");
    let app = app(&folder);
    cards_waiting(&app, "('a','p','a','done','x','x',NULL), ('b','p','b','review','x','x',NULL), ('w','p','w','todo','x','x','a')", "('w','b')");
    sql(&app, "UPDATE tasks SET wait_source = 'card', wait_reason = 'held' WHERE id = 'w';".into());
    let reason = "SELECT wait_reason FROM tasks WHERE id = 'w'";

    on_records(&app, |r| r.board.release_waits_on("a", "x")).await;
    assert_eq!(value(&app, reason).as_deref(), Some("held"), "b is still open");

    sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 'b';".into());
    on_records(&app, |r| r.board.release_waits_on("b", "x")).await;
    assert_eq!(value(&app, reason), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_merge_moves_every_wait_to_the_survivor_without_closing_a_ring() {
    let folder = Folder::new("merge");
    let app = app(&folder);
    // `w` waits for the absorbed card as its second blocker; the survivor
    // already waits for `up`, which also waits for the absorbed one.
    cards_waiting(
        &app,
        "('k','p','k','todo','x','x',NULL), ('old','p','old','todo','x','x',NULL), ('new','p','new','todo','x','x','k'), \
         ('up','p','up','todo','x','x',NULL), ('w','p','w','todo','x','x','k')",
        "('w','old'), ('new','up'), ('up','old')",
    );

    let merged = on_records(&app, |r| r.merge_cards("old", "new", "attilio", None).map(|_| ()).map_err(|e| e.to_string())).await;
    merged.unwrap();

    let blockers = |id: &str| value(&app, &format!("SELECT group_concat(blocker_id, ',') FROM (SELECT blocker_id FROM task_dependencies WHERE task_id = '{id}' ORDER BY blocker_id)"));
    assert_eq!(blockers("w").as_deref(), Some("k,new"), "the wait follows the survivor");
    assert_eq!(blockers("up").as_deref(), Some("old"), "repointed it would ring with the survivor");
}

/// `t1` merged into `main` for real and pushed, green on its commit and due for the hourly pass.
fn merged_and_due(folder: &Folder, app: &Arc<App>, reverted: bool) {
    let (repo, _) = published(folder, app);
    land_by_hand(&repo);
    if reverted {
        git(&repo, &["revert", "--no-edit", "-m", "1", "HEAD"]);
    }
    git(&repo, &["push", "-q", "origin", "main"]);
    let head = git(&repo, &["rev-parse", "topics/card"]);
    let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    sql(
        app,
        format!(
            r#"INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks) VALUES ('{board}', 2, 1, '[{{"name":"t","cmd":"true"}}]');
               INSERT INTO board_workflow_rules (scope, scheduled_review_minutes, updated_at) VALUES ('*', 10, 'x');
               UPDATE tasks SET checks_state = 'pass', checks_commit = '{head}', checks_json = '[{{"name":"t","cmd":"true","ok":true}}]', review_at = '2026-01-01T00:00:00.000Z' WHERE id = 't1';"#
        ),
    );
    dispatcher(app);
}

async fn hourly_pass(app: &Arc<App>) -> String {
    blocking(&desk(app), |desk| desk.sweep_auto_land()).await.unwrap();
    let until = std::time::Instant::now() + LANDS;
    loop {
        if let Some(outcome) = value(app, "SELECT (SELECT outcome FROM scheduled_review_outcomes WHERE task_id = 't1' LIMIT 1)") {
            return outcome;
        }
        assert!(std::time::Instant::now() < until, "the pass never ended");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// LAND-35: the hourly pass asks the real question of main, not ancestry alone.
#[tokio::test(flavor = "multi_thread")]
async fn the_hourly_pass_does_not_close_a_merge_that_was_reverted() {
    let folder = Folder::new("pass-reverted");
    let app = app(&folder);
    merged_and_due(&folder, &app, true);
    assert_eq!(hourly_pass(&app).await, "person");
    assert_eq!(status_of_card(&app), "review");
    let rows = value(&app, "SELECT checks_json FROM tasks WHERE id = 't1'").unwrap();
    assert!(!rows.contains(topics_server_landing::auto_merge::SCHEDULED_REVIEW_PREFIX), "{rows}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_hourly_pass_closes_work_that_is_still_on_main() {
    let folder = Folder::new("pass-there");
    let app = app(&folder);
    merged_and_due(&folder, &app, false);
    assert_eq!(hourly_pass(&app).await, "landed");
    assert_eq!(status_of_card(&app), "done");
}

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
        let app = super::app(&folder);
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
