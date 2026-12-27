//! The conflict step at its doors: real repositories with a bare origin, a fake
//! `gh`, and the real dispatcher of the registry.

use super::passes::{dispatcher, green_card, status_of_card, LANDS, STAYS};
use super::*;

/// The card `t1` in review on `topics/card`, published, in a branch worktree,
/// on a main where the card `12345678-other` changed the same file.
struct Bench {
    folder: Folder,
    app: Arc<App>,
    repo: PathBuf,
    tree: PathBuf,
    /// The delivered commit.
    sha: String,
}

fn publish(folder: &Folder, repo: &Path) {
    git(&folder.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git(repo, &["remote", "add", "origin", folder.0.join("origin.git").to_str().unwrap()]);
    git(repo, &["push", "-q", "origin", "main", "topics/card"]);
}

/// A worktree of the card on its branch, as an attempt registers it.
fn worktree(app: &Arc<App>, folder: &Folder, repo: &Path) -> PathBuf {
    let tree = folder.0.join("tree");
    git(repo, &["worktree", "add", "-q", tree.to_str().unwrap(), "topics/card"]);
    sql(
        app,
        format!(
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
               VALUES ('w1','p1','one','topics/card','branch','{}','ready','x','x');
             INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');",
            tree.display()
        ),
    );
    tree
}

impl Bench {
    fn new(name: &str) -> Self {
        let folder = Folder::new(name);
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        publish(&folder, &repo);
        commit(&repo, "card.txt", "theirs\n");
        git(&repo, &["push", "-q", "origin", "main"]);
        green_card(&app, &repo);
        let theirs = git(&repo, &["rev-parse", "main"]);
        sql(&app, format!("INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_commit, status) VALUES ('12345678-other','p','The other card','x','x','{theirs}','done');"));
        let tree = worktree(&app, &folder, &repo);
        dispatcher(&app);
        let sha = git(&repo, &["rev-parse", "topics/card"]);
        Self { folder, app, repo, tree, sha }
    }
    fn project(&self) -> String {
        value(&self.app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap()
    }
    async fn knock(&self) -> Result<bool, String> {
        let project = self.project();
        blocking(&desk(&self.app), move |desk| desk.return_conflict(&project, "t1")).await
    }
    async fn sweep(&self) {
        blocking(&desk(&self.app), |desk| desk.sweep_auto_land()).await.unwrap();
    }
    async fn settle(&self) {
        // The merge switch off: the sweep settles the redelivery and lands nothing.
        sql(&self.app, "UPDATE tasks SET auto_merge_intent = 'no' WHERE id = 't1';".into());
        self.sweep().await;
    }
    /// The author hands `commit` in again: a send-back cleared the delivery.
    fn redeliver(&self, branch: &str, commit: &str) {
        sql(
            &self.app,
            format!("UPDATE tasks SET status = 'review', stage = NULL, assigned_topic_id = NULL, dispatch_state = NULL, delivery_branch = '{branch}', delivery_commit = '{commit}', checks_state = 'pass', checks_commit = '{commit}' WHERE id = 't1';"),
        );
    }
    /// GitHub says the pull request conflicts.
    fn conflicting_on_github(&self) {
        let bin = self.folder.0.join("bin");
        program(&bin, "gh", r#"case "$*" in *mergeable*) echo '[{"mergeable":"CONFLICTING"}]' ;; *) exit 1 ;; esac"#);
        fake_path(&desk(&self.app), &bin);
    }
    fn count(&self, table: &str, filter: &str) -> String {
        value(&self.app, &format!("SELECT COUNT(*) || '' FROM {table} WHERE {filter}")).unwrap()
    }
    fn marks(&self, step: &str) -> String {
        self.count("card_step_log", &format!("card_id = 't1' AND step = '{step}'"))
    }
    fn said(&self, start: &str) -> String {
        self.count("task_comments", &format!("task_id = 't1' AND content LIKE '{start}%'"))
    }
    fn intent(&self) -> Option<String> {
        value(&self.app, "SELECT land_intent FROM tasks WHERE id = 't1'")
    }
    fn wants(&self, who: &str) {
        sql(&self.app, format!("UPDATE tasks SET land_intent = '{who}', land_intent_at = '2026-01-01T00:00:00.000Z', land_intent_commit = '{}' WHERE id = 't1';", self.sha));
    }
}

const STOPPED: &str = "Card ferma: il conflitto con main"; // allow-italian: the note on the card

#[tokio::test(flavor = "multi_thread")]
async fn a_conflicting_card_goes_back_to_its_author_with_the_files_the_card_and_the_rebase() {
    let b = Bench::new("sent-back");
    // Bound to a chat: it goes back in progress there, not in the queue.
    sql(&b.app, "UPDATE tasks SET assigned_topic_id = 'abcdef12-topic' WHERE id = 't1';".into());
    assert_eq!(b.knock().await, Ok(true));

    assert_eq!(status_of_card(&b.app), "in_progress");
    let said = value(&b.app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE '%in conflitto con main%'").unwrap(); // allow-italian: the note on the card
    for part in ["- card.txt", "card 12345678: The other card", "git switch -c topics/card-r2", "git fetch origin main && git rebase origin/main", "git push -u origin HEAD"] {
        assert!(said.contains(part), "{part} is not in: {said}");
    }
    assert!(!said.contains("--force"), "{said}");
    assert_eq!(value(&b.app, "SELECT quote FROM card_step_log WHERE step = 'conflict_round'"), Some(b.sha.clone()));
    // The worktree is on the ordered branch, and so is every reader of the delivery.
    assert_eq!(git(&b.tree, &["branch", "--show-current"]), "topics/card-r2");
    assert_eq!(value(&b.app, "SELECT branch_name FROM worktrees").as_deref(), Some("topics/card-r2"));
    assert_eq!(blocking(&desk(&b.app), |desk| desk.delivery_ref("t1").map(|r| r.branch)).await.as_deref(), Some("topics/card-r2"));
    // Nothing was merged or published by the server.
    assert_eq!(git(&b.folder.0.join("origin.git"), &["for-each-ref", "--format=%(refname:short)", "refs/heads"]), "main\ntopics/card");
}

#[tokio::test(flavor = "multi_thread")]
async fn after_three_rounds_the_card_stops_and_is_a_persons() {
    let b = Bench::new("exhausted");
    // Red rounds and send-backs of the system have a cap of their own: a person let them all through.
    for round in 1..=3 {
        sql(&b.app, "DELETE FROM task_comments;".into());
        assert_eq!(b.knock().await, Ok(true), "round {round}");
        assert_eq!(b.marks("conflict_round"), round.to_string());
        b.redeliver("topics/card", &b.sha);
    }
    sql(&b.app, "DELETE FROM task_comments;".into());
    b.wants("human");
    assert_eq!((b.knock().await, b.knock().await), (Ok(false), Ok(false)));

    assert_eq!((status_of_card(&b.app).as_str(), b.intent()), ("review", None));
    let said = value(&b.app, &format!("SELECT group_concat(content, '|') FROM task_comments WHERE content LIKE '{STOPPED}%'")).unwrap();
    assert_eq!(said, format!("{STOPPED} c'è ancora dopo 3 giri. File: card.txt. Tocca a: una persona."));
    assert_eq!((b.marks("conflict_exhausted"), b.marks("conflict_waiting")), ("1".into(), "1".into()));
}

/// The generator of the list, run with a fake `bun`, one line per migration.
#[tokio::test(flavor = "multi_thread")]
async fn a_conflict_on_the_migrations_list_alone_is_cured_with_no_agent() {
    let folder = Folder::new("list");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    std::fs::create_dir_all(repo.join("server/db/migrations")).unwrap();
    std::fs::create_dir_all(repo.join("scripts")).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.name", "t"]);
    git(&repo, &["config", "user.email", "t@example.invalid"]);
    let list = "server/db/migrations-embedded.ts";
    for (file, text) in [("bun.lock", ""), ("scripts/gen-migrations-manifest.ts", "// generator\n"), ("server/db/migrations/1-base.sql", "a"), (list, "1-base.sql\n")] {
        commit(&repo, file, text);
    }
    git(&repo, &["switch", "-qc", "topics/card"]);
    commit(&repo, "server/db/migrations/3-mine.sql", "c");
    commit(&repo, list, "1-base.sql\n3-mine.sql\n");
    git(&repo, &["switch", "-q", "main"]);
    publish(&folder, &repo);
    commit(&repo, "server/db/migrations/2-theirs.sql", "b");
    commit(&repo, list, "1-base.sql\n2-theirs.sql\n");
    git(&repo, &["push", "-q", "origin", "main"]);
    green_card(&app, &repo);
    dispatcher(&app);
    let bin = folder.0.join("bin");
    program(&bin, "bun", "ls server/db/migrations > server/db/migrations-embedded.ts");
    fake_path(&desk(&app), &bin);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let before = git(&repo, &["rev-parse", "topics/card"]);

    assert_eq!(blocking(&desk(&app), move |desk| desk.return_conflict(&project, "t1")).await, Ok(true));

    assert_eq!(status_of_card(&app), "review");
    let head = git(&repo, &["rev-parse", "topics/card"]);
    assert_ne!(head, before);
    assert_eq!(git(&folder.0.join("origin.git"), &["rev-parse", "topics/card"]), head);
    assert_eq!(git(&repo, &["show", &format!("{head}:{list}")]), "1-base.sql\n2-theirs.sql\n3-mine.sql");
    assert_eq!(value(&app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(head.clone()));
    let said = value(&app, "SELECT group_concat(content) FROM task_comments WHERE task_id = 't1' AND kind <> 'delivery'").unwrap();
    assert!(said.contains("senza un turno di agente") && said.contains(&head[..10]), "{said}"); // allow-italian: the note on the card
    assert_eq!(value(&app, "SELECT COUNT(*) || '' FROM card_step_log WHERE step = 'conflict_round'").as_deref(), Some("0"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_conflict_left_to_a_person_is_said_once_and_never_sent_back() {
    let b = Bench::new("persons");
    b.conflicting_on_github();
    sql(&b.app, "INSERT INTO card_step_owners (card_id, step, owner) VALUES ('t1', 'conflict', 'person');".into());
    assert_eq!(b.knock().await, Ok(false));
    assert_eq!((status_of_card(&b.app).as_str(), b.marks("conflict_waiting"), b.marks("conflict_round")), ("review", "1".into(), "0".into()));

    // The sweep, on a land already decided: dropped with the reason, once.
    sql(&b.app, "DELETE FROM card_step_log;".into());
    b.wants("human");
    b.sweep().await;
    b.sweep().await;
    assert_eq!((status_of_card(&b.app).as_str(), b.intent()), ("review", None));
    assert_eq!((b.said("La consegna è in conflitto con main e il conflitto è tuo"), b.said(STOPPED)), ("1".into(), "1".into())); // allow-italian: the note on the card
    assert_eq!(git(&b.tree, &["branch", "--show-current"]), "topics/card");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_decided_land_on_a_conflict_goes_back_within_one_sweep_and_the_yes_waits() {
    let b = Bench::new("swept");
    b.conflicting_on_github();
    b.wants("human");
    b.sweep().await;
    assert_ne!(status_of_card(&b.app), "review");
    assert_eq!((b.intent(), b.marks("conflict_round")), (None, "1".into()));
    assert_eq!(value(&b.app, "SELECT owner FROM card_step_log WHERE step = 'conflict_round'").as_deref(), Some("human"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_send_back_the_cap_refuses_stops_the_card_and_makes_no_branch() {
    let b = Bench::new("capped");
    for n in 0..3 {
        sql(&b.app, format!("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('s{n}', 't1', 'dispatcher', 'review→in_progress', 'status', 'x{n}');"));
    }
    assert_eq!((b.knock().await, b.knock().await), (Ok(false), Ok(false)));
    assert_eq!((status_of_card(&b.app).as_str(), b.said(STOPPED), b.marks("conflict_round")), ("review", "1".into(), "0".into()));
    assert_eq!(b.said("Rimandata da sola"), "0", "the thread says it was sent back"); // allow-italian: the note on the card
    assert_eq!(git(&b.tree, &["branch", "--show-current"]), "topics/card");

    // A card asking a person something is left as it is.
    let b = Bench::new("asking");
    sql(&b.app, "UPDATE tasks SET human_ask = 'which one?' WHERE id = 't1';".into());
    assert_eq!(b.knock().await, Ok(false));
    assert_eq!((status_of_card(&b.app).as_str(), b.said(STOPPED)), ("review", "0".into()));
}

/// With the card reconciler on, its one count replaces the cap of the red rounds
/// and of the review to work moves.
#[tokio::test(flavor = "multi_thread")]
async fn on_a_reconciled_board_the_single_count_decides() {
    let b = Bench::new("single-count");
    sql(&b.app, format!("INSERT INTO reconciler_boards (project_id, mode, updated_at) VALUES ('{}', 'on', 0);", b.project()));
    for n in 0..3 {
        sql(
            &b.app,
            format!(
                "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('s{n}', 't1', 'dispatcher', 'review→in_progress', 'status', 'x{n}');
                 INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('r{n}', 't1', 'system', 'Rimandata da sola all''agente: i check sono rossi (giro {n}).', 'comment', 'x{n}');" // allow-italian: the note on the card
            ),
        );
    }
    assert_eq!(b.knock().await, Ok(true));
    assert_eq!(value(&b.app, "SELECT cause || ':' || object || ':' || actor FROM card_bounce_log").as_deref(), Some("conflict:main:system"));

    b.redeliver("topics/card", &b.sha);
    for n in 0..5 {
        sql(&b.app, format!("INSERT INTO card_bounce_log (card_id, cause, object, actor, at) VALUES ('t1', 'other', 'o{n}', 'system', 'x');"));
    }
    assert_eq!(b.knock().await, Ok(false));
    assert_eq!((status_of_card(&b.app).as_str(), b.said(STOPPED)), ("review", "1".into()));
    let question = value(&b.app, "SELECT description FROM tasks WHERE id = 't1'").unwrap();
    assert!(question.contains("6 send-backs in all, the last for conflict: main"), "{question}");
}

/// The land itself meets the conflict: a card in review takes the step, a closed
/// one stays closed even when the machine closed it.
#[tokio::test(flavor = "multi_thread")]
async fn a_land_that_conflicts_takes_the_same_step() {
    for from in ["review", "done"] {
        let b = Bench::new("land");
        sql(&b.app, format!("UPDATE tasks SET status = '{from}', done_actor = 'system' WHERE id = 't1';"));
        let project = b.project();
        let settled = blocking(&desk(&b.app), move |desk| {
            desk.land_direct(&project, "t1", false, "me").unwrap();
            desk.queue.when_settled("t1").unwrap()
        })
        .await;
        assert_eq!(settled.outcome, Some(topics_server_landing::api::LandOutcome::Unlanded), "{:?}", settled.error);
        assert_eq!(std::fs::read_to_string(b.repo.join("card.txt")).unwrap(), "theirs\n");
        if from == "done" {
            assert_eq!((status_of_card(&b.app).as_str(), b.marks("conflict_round")), ("done", "0".into()));
            assert_eq!(value(&b.app, "SELECT landing_state FROM tasks WHERE id = 't1'").as_deref(), Some("unlanded"));
            continue;
        }
        // No chat is bound: whoever redoes the base starts from the queue.
        assert!(["todo", "in_progress"].contains(&status_of_card(&b.app).as_str()), "{from}: {}", status_of_card(&b.app));
        assert_eq!(b.marks("conflict_round"), "1");
        let told = value(&b.app, "SELECT content FROM task_comments WHERE task_id = 't1' AND content LIKE 'Il ramo consegnato%'").unwrap(); // allow-italian: the note on the card
        assert!(told.contains("- card.txt") && told.contains("git switch -c topics/card-r2"), "{told}");
    }
}

/// `mine` on the new base, delivered on `topics/card-r2`.
fn redo(b: &Bench, text: &str) -> String {
    git(&b.repo, &["switch", "-qc", "topics/card-r2", "main"]);
    commit(&b.repo, "card.txt", text);
    let sha = git(&b.repo, &["rev-parse", "HEAD"]);
    git(&b.repo, &["switch", "-q", "main"]);
    sha
}

#[tokio::test(flavor = "multi_thread")]
async fn a_persons_yes_holds_only_for_the_same_work() {
    for (withdrawn, same, kept) in [(false, true, true), (true, true, false), (false, false, false)] {
        let b = Bench::new("settle");
        // The same work on both bases: main takes back its own change first.
        git(&b.repo, &["rm", "-q", "card.txt"]);
        git(&b.repo, &["commit", "-qm", "back"]);
        git(&b.repo, &["push", "-q", "origin", "main"]);
        sql(&b.app, format!("INSERT INTO card_step_log (card_id, step, owner, actor, quote, at) VALUES ('t1', 'conflict_round', 'human', 'system', '{}', '2026-01-01');", b.sha));
        if withdrawn {
            sql(&b.app, "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c', 't1', 'user', 'do not merge it', 'comment', '2026-01-02');".into());
        }
        let again = redo(&b, if same { "card\n" } else { "something else\n" });
        b.redeliver("topics/card-r2", &again);
        b.settle().await;
        assert_eq!(b.intent().as_deref() == Some("human"), kept, "withdrawn={withdrawn} same={same}");
        assert_eq!(value(&b.app, "SELECT quote FROM card_step_log WHERE step = 'delivery_settled'"), Some(again));
        b.sweep().await;
        assert_eq!(b.marks("delivery_settled"), "1");
    }
}

/// The open pull request of the old branch is replaced by one on the delivered
/// commit, with a plain push.
#[tokio::test(flavor = "multi_thread")]
async fn the_pull_request_of_a_redone_base_replaces_the_old_one_once() {
    let b = Bench::new("pull");
    let again = redo(&b, "card\ntheirs\n");
    let (origin, log, bin) = (b.folder.0.join("origin.git"), b.folder.0.join("gh.log"), b.folder.0.join("bin"));
    program(&b.folder.0.join("ssh"), "ssh", &format!("for last; do :; done\nexec ${{last%% *}} '{}'", origin.display()));
    let url = "ssh://git@github.com/o/r.git";
    git(&b.repo, &["config", "core.sshCommand", b.folder.0.join("ssh/ssh").to_str().unwrap()]);
    git(&b.repo, &["config", &format!("url.{url}.insteadOf"), url]);
    git(&b.repo, &["remote", "set-url", "origin", url]);
    program(
        &bin,
        "gh",
        &format!(
            r#"echo "$@" >> '{}'
case "$*" in
  *'--head topics/card --state open'*) echo '[{{"number":7,"url":"u7","headRefOid":"{}"}}]' ;;
  'pr create'*) echo 'https://github.com/o/r/pull/9' ;;
  'pr list'*) echo '[]' ;;
  'pr close'*) ;;
  *) exit 1 ;;
esac"#,
            log.display(),
            b.sha
        ),
    );
    fake_path(&desk(&b.app), &bin);
    b.redeliver("topics/card-r2", &again);
    sql(&b.app, "UPDATE tasks SET past_delivery_branches = 'topics/card' WHERE id = 't1';".into());
    b.settle().await;
    b.sweep().await;

    let calls = std::fs::read_to_string(&log).unwrap();
    assert_eq!(calls.lines().filter(|c| *c == "pr close 7 --repo o/r --comment Superseded by #9.").count(), 1, "{calls}");
    assert_eq!(git(&origin, &["rev-parse", "topics/card-r2"]), again);
    assert_eq!(b.said("La PR #9 porta la consegna nuova e sostituisce #7."), "1"); // allow-italian: the note on the card
}

/// `conflict = person`: what the person pushes to the branch is the delivery at the next round.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_of_the_person_who_resolves_is_the_new_delivery() {
    let b = Bench::new("persons-push");
    sql(&b.app, "INSERT INTO card_step_owners (card_id, step, owner) VALUES ('t1', 'conflict', 'person');".into());
    git(&b.folder.0, &["clone", "-q", "-b", "topics/card", "origin.git", "theirs"]);
    let theirs = b.folder.0.join("theirs");
    commit(&theirs, "fix.txt", "by hand\n");
    git(&theirs, &["push", "-q", "origin", "topics/card"]);
    b.sweep().await;
    assert_eq!(value(&b.app, "SELECT delivery_commit FROM tasks WHERE id = 't1'"), Some(git(&theirs, &["rev-parse", "HEAD"])));
    assert!(b.tree.join("fix.txt").exists());
}

/// A delivery the reviewer cleared that does not land alone says whose turn it is.
#[tokio::test(flavor = "multi_thread")]
async fn a_cleared_delivery_that_a_person_must_see_is_left_to_them_once() {
    let b = Bench::new("left");
    let cmd = topics_server_landing::auto_merge::scheduled_review_cmd(&b.sha);
    sql(&b.app, format!(r#"DELETE FROM task_labels; UPDATE tasks SET checks_json = '[{{"name":"t","cmd":"true","ok":true}},{{"name":"r","cmd":"{cmd}","ok":true}}]' WHERE id = 't1';"#));
    program(&b.folder.0.join("bin"), "gh", "exit 1");
    fake_path(&desk(&b.app), &b.folder.0.join("bin"));
    b.sweep().await;
    b.sweep().await;
    assert_eq!((status_of_card(&b.app).as_str(), b.marks("person_look")), ("review", "1".into()));
}

/// `relaunchLand`, on a board with no CI phase.
#[tokio::test(flavor = "multi_thread")]
async fn a_decided_land_is_asked_again_and_one_nobody_decided_is_not() {
    let folder = Folder::new("relaunch");
    let app = app(&folder);
    let repo = folder.0.join("repo");
    repository(&repo);
    green_card(&app, &repo);
    dispatcher(&app);
    let project = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
    let ask = || {
        let project = project.clone();
        let desk = desk(&app);
        async move { blocking(&desk, move |desk| desk.relaunch_land(&project, "t1")).await }
    };
    assert_eq!(ask().await, Err("nobody asked for this land".into()));
    let head = git(&repo, &["rev-parse", "topics/card"]);
    sql(&app, format!("UPDATE tasks SET land_intent = 'human', land_intent_commit = '{head}', checks_state = 'fail' WHERE id = 't1';"));
    assert_eq!(ask().await, Err("the approved land cannot go on as the card stands".into()));
    sql(&app, "UPDATE tasks SET checks_state = 'pass', auto_merge_intent = 'no' WHERE id = 't1';".into());
    assert_eq!(ask().await, Err("this card waits for a person's approval".into()));
    tokio::time::sleep(STAYS / 10).await;
    assert!(!repo.join("card.txt").exists());

    sql(&app, "UPDATE tasks SET auto_merge_intent = 'board' WHERE id = 't1';".into());
    assert_eq!(ask().await, Ok(()));
    let until = std::time::Instant::now() + LANDS;
    while status_of_card(&app) != "done" && std::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!((status_of_card(&app).as_str(), repo.join("card.txt").exists()), ("done", true));
    assert!(!blocking(&desk(&app), |desk| desk.auto_land_is_waiting("t1")).await);
}

/// `reviewBounce`: the words go as they are, and no round is spent.
#[tokio::test(flavor = "multi_thread")]
async fn the_reconcilers_send_back_carries_its_own_words_and_stops_at_a_card_a_person_took() {
    let b = Bench::new("review-bounce");
    let bounce = |b: &Bench| {
        let (project, desk) = (b.project(), desk(&b.app));
        async move { blocking(&desk, move |desk| desk.review_bounce(&project, "t1", "the parser loses a line")).await }
    };
    sql(&b.app, "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x');".into());
    assert!(!bounce(&b).await);
    assert_eq!(status_of_card(&b.app), "review");
    sql(&b.app, "DELETE FROM card_holds;".into());
    assert!(bounce(&b).await);
    assert_ne!(status_of_card(&b.app), "review");
    assert_eq!(b.count("task_comments", "content = 'the parser loses a line'"), "1");
}
