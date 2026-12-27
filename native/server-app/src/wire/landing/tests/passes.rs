//! The passes over cards and repositories, the sweep and the delivery checks.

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
    git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
    delivered_card(&app, &repo);
    let (desk, bin) = (desk(&app), folder.0.join("bin"));
    program(&bin, "gh", "exit 1");
    fake_path(&desk, &bin);
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));

    let head = git(&repo, &["rev-parse", "topics/card"]);
    let answer = format!(
        r#"{{"data":{{"repository":{{"defaultBranchRef":{{"name":"main"}},"pullRequests":{{"nodes":[{{"number":7,"state":"MERGED","mergedAt":"2026-01-02T00:00:00Z","baseRefName":"main","headRefOid":"{head}","mergeCommit":{{"oid":"abc1234"}}}}]}}}}}}}}"#
    );
    program(&bin, "gh", &format!("echo '{answer}'"));
    // A step still open keeps the card open, with no mark and no news.
    sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, parent_task_id, status) VALUES ('s1','p','step','x','x','t1','todo');".into());
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("review".into(), None));

    sql(&app, "UPDATE tasks SET status = 'done' WHERE id = 's1';".into());
    pass(&app, Pass::MergedPullRequests).await;
    assert_eq!(card(&app), ("done".into(), Some("landed".into())));
    let said = value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND kind = 'service'").unwrap();
    assert!(said.contains("#7") && said.contains("abc1234"), "{said}");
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

fn turn(app: &Arc<App>, session_key: &str, on: bool) {
    let ledger = app.services.get::<Mutex<topics_server_chat::api::TurnLedger>>();
    ledger.lock().unwrap().set(session_key, topics_server_chat::api::TurnSource::Route, on);
}

/// The card of `delivered_card`, green on its commit, invisible, on a board that lands alone.
pub(super) fn green_card(app: &Arc<App>, repo: &Path) {
    delivered_card(app, repo);
    let board = topics_server_usage::projects::project_id_for_path(&repo.to_string_lossy());
    let head = git(repo, &["rev-parse", "topics/card"]);
    sql(
        app,
        format!(
            r#"INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge, review_checks) VALUES ('{board}', 2, 1, '[{{"name":"t","cmd":"true"}}]');
               INSERT INTO task_labels (task_id, label, source, created_at) VALUES ('t1', 'invisibile', 'agent', 'x');
               UPDATE tasks SET checks_state = 'pass', checks_commit = '{head}', checks_json = '[{{"name":"t","cmd":"true","ok":true}}]' WHERE id = 't1';"#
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

// A wait, not a measure: a land is many child processes, and under the whole
// suite on four cores it takes over 30 s. The GitHub calls of every test of the process also
// share one gate, one call a second: 14 s alone, over 30 beside the others.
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
async fn a_card_whose_chat_has_a_turn_open_is_not_merged() {
    let folder = Folder::new("live-turn");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    sql(&app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';".into());
    turn(&app, "topic:abcdef12", true);
    let said = blocking(&desk(&app), |desk| desk.land_direct("p", "t1", false, "me").map(|_| ()).unwrap_err()).await;
    assert!(said.starts_with("not wired: server-dispatcher::TaskDispatcher (a turn"), "{said}");
    assert!(!swept_onto_main(&app, &repo, STAYS).await);
    assert_eq!(status_of_card(&app), "review");
    // The turn over, the next round lands it.
    turn(&app, "topic:abcdef12", false);
    assert!(swept_onto_main(&app, &repo, LANDS).await);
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

/// A card whose branch and main changed the same file, landed by hand.
async fn conflicting_land(name: &str, extra: &str) -> (Folder, Arc<App>, PathBuf) {
    let folder = Folder::new(name);
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    commit(&repo, "card.txt", "theirs\n");
    delivered_card(&app, &repo);
    dispatcher(&app);
    sql(&app, format!("UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1'; {extra}"));
    let desk = desk(&app);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    blocking(&desk, move |desk| desk.land_direct(&project, "t1", false, "me").map(|_| ())).await.unwrap();
    (folder, app, repo)
}

async fn wait_until(done: impl Fn() -> bool) {
    let until = std::time::Instant::now() + LANDS;
    while !done() && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_conflicting_land_sends_the_card_back_when_an_agent_can_be_resumed() {
    let (_folder, app, repo) = conflicting_land("conflict-resume", "").await;
    wait_until(|| status_of_card(&app) == "in_progress").await;
    assert_eq!(status_of_card(&app), "in_progress");
    assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "theirs\n");
}

/// @covers KANBAN-RECON-07
#[tokio::test(flavor = "multi_thread")]
async fn a_conflict_on_a_card_a_person_took_is_left_to_that_person() {
    let held = "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');";
    let (_folder, app, repo) = conflicting_land("conflict-held", held).await;
    let said = || value(&app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE '%tocca a una persona%'"); // allow-italian: the card's note
    // Counted, since `value` needs a row and the land has not written one yet.
    let written = "SELECT CAST(COUNT(*) AS TEXT) FROM card_step_log WHERE card_id = 't1' AND step = 'conflict_waiting'";
    wait_until(|| value(&app, written).as_deref() != Some("0")).await;
    // The note follows the mark in the same land.
    tokio::time::sleep(STAYS).await;
    assert!(said().is_some());
    assert_eq!(status_of_card(&app), "review");
    assert_eq!(value(&app, "SELECT owner FROM card_step_log WHERE card_id = 't1' AND step = 'conflict_waiting'"), Some("person".into()));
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

async fn until(holds: impl Fn() -> bool) {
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
    stage_sustained_swap(&folder.0);
    let app = app(&folder);
    // As on a Mac: free memory is measured, and there is plenty.
    app.services.put(Arc::new(HeldReading(Arc::new(|| {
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
