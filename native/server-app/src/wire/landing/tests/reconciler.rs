//! The card reconciler acting through the real wiring: a database with the real
//! schema, real repositories, and a `gh` that is a script. One pass at a time,
//! each on a new `pass_of`: a restart, nothing but the database survives.

use topics_server_core::js;
use topics_server_tasks::reconciler::{CardFacts, Decision, Fact, FactsPort, Ledger, ReadyPull, ReconcilerMode};

use super::pulls::on_github;
use super::*;
use crate::wire::tasks::reconciler::pass_of;

const MINUTE: i64 = 60_000;

struct Rig {
    folder: Folder,
    app: Arc<App>,
    repo: PathBuf,
    board: String,
}

/// The real facts on a machine with room: the memory gauge of a server that just
/// started has not measured long enough to give any.
struct Room(Arc<dyn FactsPort>);

impl FactsPort for Room {
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String> {
        self.0.open_cards(project_id)
    }
    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        Ok(self.0.read(card_id)?.map(|facts| CardFacts { machine: Fact::Known(None), ..facts }))
    }
    fn open_pulls(&self, project_id: &str) -> Result<Option<Vec<ReadyPull>>, String> {
        self.0.open_pulls(project_id)
    }
}

impl Rig {
    /// The card `t1` delivered on `topics/card`, in a repository with no origin.
    fn new(name: &str, mode: ReconcilerMode) -> Self {
        let folder = Folder::new(name);
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        let board = value(&app, "SELECT project_id FROM tasks WHERE id = 't1'").unwrap();
        app.ctx.db.write_blocking(|db| Ledger(db).set_mode(&board, mode, 0)).unwrap();
        let rig = Self { folder, app, repo, board };
        rig.gh("echo '[]'");
        fake_path(&desk(&rig.app), &rig.folder.0.join("bin"));
        rig
    }

    /// The same on GitHub, where `gh` knows no pull request.
    fn on_github(name: &str, mode: ReconcilerMode) -> Self {
        let rig = Self::new(name, mode);
        on_github(&rig.folder, &rig.repo);
        rig
    }

    /// What `gh` answers; every call is written in `gh.log`.
    fn gh(&self, script: &str) {
        program(&self.folder.0.join("bin"), "gh", &format!("echo \"$@\" >> '{}'\n{script}", self.folder.0.join("gh.log").display()));
    }

    fn gh_calls(&self, of: &str) -> usize {
        std::fs::read_to_string(self.folder.0.join("gh.log")).unwrap_or_default().lines().filter(|l| l.starts_with(of)).count()
    }

    /// The delivery merged on `main`, here and on origin when there is one.
    fn land(&self) {
        git(&self.repo, &["merge", "--no-ff", "-qm", "the delivery", "topics/card"]);
        if !git(&self.repo, &["remote"]).is_empty() {
            git(&self.repo, &["push", "-q", "origin", "main"]);
        }
    }

    /// One pass of a server started now, with the clock moved on by `minutes`.
    async fn pass(&self, minutes: i64) {
        let mut pass = pass_of(&self.app);
        pass.facts = Arc::new(Room(pass.facts));
        pass.now = Box::new(move || js::now_ms() + minutes * MINUTE);
        tokio::task::spawn_blocking(move || pass.run()).await.unwrap();
    }

    fn decision(&self) -> Option<Decision> {
        self.app.ctx.db.read_blocking(|db| Ledger(db).card("t1")).unwrap().map(|c| c.decision)
    }

    fn reason(&self) -> String {
        match self.decision() {
            Some(Decision::Act { reason, .. } | Decision::Wait { reason, .. } | Decision::Person { reason, .. }) => reason,
            _ => String::new(),
        }
    }

    fn thread(&self) -> String {
        value(&self.app, "SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1' AND kind = 'service'").unwrap_or_default()
    }

    /// How many times a step was asked for.
    fn asked(&self, step: &str) -> i64 {
        let sum = "SELECT COALESCE(SUM(attempts), 0) FROM reconciler_actions WHERE step = ?";
        self.app.ctx.db.read_blocking(|db| db.query_row(sum, [step], |r| r.get(0))).unwrap()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_whose_delivery_is_on_main_closes_with_the_proof_on_its_thread() {
    let rig = Rig::on_github("recon-close", ReconcilerMode::On);
    rig.land();

    rig.pass(0).await;

    assert_eq!(card(&rig.app), ("done".into(), Some("landed".into())), "{}", rig.reason());
    let commit = git(&rig.repo, &["rev-parse", "--short=10", "topics/card"]);
    assert_eq!(rig.thread(), format!("Tutto il ramo consegnato è su main (commit `{commit}`): la card si chiude come fatta.")); // allow-italian: note on the card
    assert_eq!(value(&rig.app, "SELECT done_actor FROM tasks WHERE id = 't1'").as_deref(), Some("system"));
    // The next pass sees it closed and lets it go.
    rig.pass(1).await;
    assert_eq!(rig.decision(), None);
    assert_eq!(value(&rig.app, "SELECT state FROM reconciler_actions WHERE card_id = 't1'").as_deref(), Some("done"));
}

#[tokio::test(flavor = "multi_thread")]
async fn in_shadow_the_same_card_is_only_looked_at() {
    let rig = Rig::new("recon-shadow", ReconcilerMode::Shadow);
    rig.land();

    rig.pass(0).await;
    rig.pass(60).await;

    assert!(matches!(rig.decision(), Some(Decision::Act { step: topics_server_tasks::reconciler::Step::Close, .. })), "{:?}", rig.decision());
    assert_eq!(card(&rig.app), ("review".into(), None));
    assert_eq!(value(&rig.app, "SELECT COUNT(*) || '' FROM task_comments").as_deref(), Some("0"));
    assert_eq!(value(&rig.app, "SELECT COUNT(*) || '' FROM reconciler_actions").as_deref(), Some("0"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_whose_branch_has_a_commit_outside_main_stays_open_and_says_which() {
    let rig = Rig::new("recon-outside", ReconcilerMode::On);
    rig.land();
    git(&rig.repo, &["switch", "-q", "topics/card"]);
    commit(&rig.repo, "later.txt", "left behind\n");
    git(&rig.repo, &["switch", "-q", "main"]);
    let left = git(&rig.repo, &["rev-parse", "--short=10", "topics/card"]);

    rig.pass(0).await;
    assert_eq!(card(&rig.app), ("review".into(), None));
    assert_eq!(rig.reason(), format!("the branch also has commit {left}, which is not on main"));

    for minutes in [11, 22] {
        rig.pass(minutes).await;
    }
    assert_eq!(card(&rig.app), ("review".into(), None));
    // One note, the last one.
    let thread = rig.thread();
    assert!(thread.starts_with(&format!("Card ferma: sul ramo c'è il commit `{left}` che non è su main: la card resta aperta. Tocca a: una persona. Si riguarda: ")), "{thread}"); // allow-italian: note on the card
    assert_eq!(thread.matches("Card ferma:").count(), 1, "{thread}"); // allow-italian: note on the card
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_not_yet_confirmed_as_the_primary_does_not_even_look() {
    let rig = Rig::new("recon-secondary", ReconcilerMode::On);
    rig.land();
    rig.app.services.get::<topics_server_fleet::primary::role::PrimaryRole>().hold_internal_writes_until_nodes_answer();

    rig.pass(0).await;

    assert_eq!((card(&rig.app), rig.decision()), (("review".into(), None), None));
}

/// Origin not answering says nothing about what the branch holds.
#[tokio::test(flavor = "multi_thread")]
async fn a_card_is_not_closed_while_origin_cannot_say_what_its_branch_holds() {
    let rig = Rig::on_github("recon-unread", ReconcilerMode::On);
    rig.land();
    git(&rig.repo, &["config", "core.sshCommand", "false"]);

    rig.pass(0).await;

    assert_eq!(card(&rig.app), ("review".into(), None));
    assert_eq!(rig.reason(), "cannot read git: cannot tell whether the whole branch is on main");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_without_code_closes_on_the_proof_its_agent_wrote() {
    let rig = Rig::new("recon-nocode", ReconcilerMode::On);
    let say = |content: &str| {
        sql(
            &rig.app,
            format!(
                "DELETE FROM task_comments WHERE author = 'agent:t1';
                 INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('said', 't1', 'agent:t1', '{content}', 'comment', '2026-01-01T00:00:00.000Z');"
            ),
        );
    };
    sql(&rig.app, "UPDATE tasks SET delivery_commit = NULL WHERE id = 't1';".into());

    say("I think it is fine");
    rig.pass(0).await;
    assert_eq!((status(&rig), rig.reason().as_str()), ("review".into(), "delivered without a commit and without proof: a person closes it"));

    // The branch still holds a commit main does not have.
    say("Checked: `cargo test` exit 0");
    rig.pass(1).await;
    assert_eq!(status(&rig), "review");
    assert!(rig.reason().contains("which is not on main"), "{}", rig.reason());

    rig.land();
    rig.pass(2).await;
    assert_eq!(status(&rig), "done", "{}", rig.reason());
    assert!(rig.thread().contains("Consegna senza codice, chiusa con la prova: Checked: `cargo test` exit 0"), "{}", rig.thread()); // allow-italian: note on the card
}

fn status(rig: &Rig) -> String {
    card(&rig.app).0
}

/// A `gh` whose pull request 7 fell at the runner's own set-up step.
fn red_of_the_machine(rig: &Rig, step: &str) {
    let head = git(&rig.repo, &["rev-parse", "topics/card"]);
    let attempt = rig.folder.0.join("attempt");
    // Five reruns behind it: the next one is the last.
    std::fs::write(&attempt, "6").unwrap();
    rig.gh(&format!(
        r#"case "$*" in
*'--head topics/card --state all'*) echo '[{{"state":"OPEN","mergeable":"MERGEABLE","headRefOid":"{head}"}}]' ;;
*actions/runs/7/jobs*) echo '{{"jobs":[{{"id":1,"name":"unit-1","status":"completed","conclusion":"failure","steps":[{{"name":"{step}","status":"completed","conclusion":"failure"}}]}}]}}' ;;
*actions/runs*) echo "{{\"workflow_runs\":[{{\"id\":7,\"path\":\".github/workflows/ci.yml\",\"status\":\"completed\",\"conclusion\":\"failure\",\"run_attempt\":$(cat '{at}'),\"updated_at\":\"2026-01-01T00:00:00Z\"}}]}}" ;;
'run rerun'*) echo $(($(cat '{at}') + 1)) > '{at}' ;;
*) echo '[]' ;;
esac"#,
        at = attempt.display()
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ci_red_of_the_machine_is_rerun_up_to_the_cap_and_one_of_the_code_never() {
    let rig = Rig::on_github("recon-ci", ReconcilerMode::On);
    red_of_the_machine(&rig, "Unit tests");
    rig.pass(0).await;
    assert_eq!(rig.gh_calls("run rerun"), 0);

    // Another card: the first one now has a review under way, which nothing overtakes.
    let rig = Rig::on_github("recon-ci-machine", ReconcilerMode::On);
    red_of_the_machine(&rig, "Set up job");
    for minutes in [16, 32, 48] {
        rig.pass(minutes).await;
    }
    assert_eq!(rig.gh_calls("run rerun 7 --failed --repo o/r"), 1);
    assert_eq!(status(&rig), "review");
    assert!(rig.reason().starts_with("CI failed for a machine reason 6 times on this commit"), "{}", rig.reason());
    assert!(rig.thread().contains("(rilancio 6 di 6)") && rig.thread().contains("anche dopo 6 rilanci"), "{}", rig.thread()); // allow-italian: note on the card
}

/// Delivered, cleared by the reviewer and with a land decided: only a choice can stop it.
fn cleared(rig: &Rig) {
    let head = git(&rig.repo, &["rev-parse", "topics/card"]);
    let cmd = topics_server_landing::auto_merge::scheduled_review_cmd(&head);
    sql(
        &rig.app,
        format!(
            r#"DELETE FROM card_step_owners; DELETE FROM board_step_owners; DELETE FROM card_holds; DELETE FROM reconciler_actions; DELETE FROM board_settings;
               INSERT INTO board_settings (project_id, max_agents, dispatch_auto_merge) VALUES ('{}', 2, 1);
               UPDATE tasks SET auto_merge_intent = 'board', land_intent = 'auto', checks_state = 'pass', checks_commit = '{head}',
                 checks_json = '[{{"name":"Review","cmd":"{cmd}","ok":true}}]' WHERE id = 't1';"#,
            rig.board
        ),
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_land_somebody_decided_and_nobody_kept_for_themselves_is_asked_again() {
    let rig = Rig::new("recon-land", ReconcilerMode::On);
    let mut minutes = 0;
    let mut asked = async |change: String| {
        cleared(&rig);
        sql(&rig.app, change);
        minutes += 1;
        rig.pass(minutes).await;
        rig.asked("merge")
    };
    let board = rig.board.clone();
    let persons = [
        "UPDATE tasks SET auto_merge_intent = 'no' WHERE id = 't1';".to_string(),
        "UPDATE tasks SET auto_merge_intent = 'ai_ask' WHERE id = 't1';".into(),
        "INSERT INTO card_step_owners (card_id, step, owner) VALUES ('t1', 'review', 'person');".into(),
        "INSERT INTO card_step_owners (card_id, step, owner) VALUES ('t1', 'work', 'ai_ask');".into(),
        format!("INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES ('{board}', 'approval', 'ai_ask', 'x');"),
        "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'user', 'x');".into(),
    ];
    for who in ["auto", "human"] {
        for change in &persons {
            let change = format!("{change} UPDATE tasks SET land_intent = '{who}' WHERE id = 't1';");
            assert_eq!(asked(change.clone()).await, 0, "{change}");
            assert!(matches!(rig.decision(), Some(Decision::Person { .. })), "{change}: {:?}", rig.decision());
        }
    }
    // Green and allowed, but nobody decided it: today's land takes it, not this one.
    assert_eq!(asked("UPDATE tasks SET land_intent = NULL WHERE id = 't1';".into()).await, 0);
    assert_eq!(rig.reason(), "the next step is merge, left to the existing automation");
    assert_eq!(asked(String::new()).await, 1, "{}", rig.reason());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ready_pull_request_no_card_carries_is_listed() {
    let rig = Rig::on_github("recon-pulls", ReconcilerMode::Shadow);
    let pull = |number: i64, head: &str, more: &str| {
        format!(
            r#"{{"number":{number},"title":"PR","url":"u","headRefName":"{head}","isDraft":false,"mergeable":"MERGEABLE","author":{{"login":"someone"}},"statusCheckRollup":[{{"status":"COMPLETED","conclusion":"SUCCESS"}}]{more}}}"#
        )
    };
    let listed = [
        pull(1, "b1", ""),
        pull(2, "topics/card", ""),
        pull(3, "b3", r#","reviewDecision":"APPROVED""#),
        pull(4, "b4", r#","autoMergeRequest":{"by":"x"}"#),
    ];
    rig.gh(&format!("case \"$*\" in *'--state open'*) echo '[{}]' ;; *) echo '[]' ;; esac", listed.join(",")));

    rig.pass(0).await;

    let rows = "SELECT group_concat(number || owner || next_step, ',') FROM reconciler_pulls";
    assert_eq!(value(&rig.app, rows).as_deref(), Some("1someonereview,3someonemerge"));
}

/// `on` reviews every delivery, whatever pace the board has for the scheduled reviewer.
#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_nobody_reviewed_gets_its_reviewer_unless_a_person_already_did() {
    let rig = Rig::new("recon-review", ReconcilerMode::On);
    let head = git(&rig.repo, &["rev-parse", "topics/card"]);
    sql(&rig.app, format!("INSERT INTO card_review_oks (card_id, commit_sha, at) VALUES ('t1', '{head}', 'x');"));
    rig.pass(0).await;
    assert_eq!((rig.asked("review"), rig.reason().as_str()), (0, "waiting for a person to approve the merge"));

    sql(&rig.app, "DELETE FROM card_review_oks;".into());
    rig.pass(1).await;
    assert_eq!(rig.asked("review"), 1, "{}", rig.reason());
}

/// The recovery is asked for a card whose turn died, never for one that has no turn on purpose.
#[tokio::test(flavor = "multi_thread")]
async fn only_a_card_left_with_no_turn_is_handed_to_the_recovery() {
    let rig = Rig::new("recon-recover", ReconcilerMode::On);
    let board = rig.app.services.get::<Board>();
    tokio::task::spawn_blocking(move || board.write(|svc| svc.set_global_auto_dispatch(true)).unwrap()).await.unwrap();
    let on_purpose = [
        ("dispatch_state = 'delivered'", "delivered, not in review yet"),
        ("dispatch_state = 'working', machine_id = 'node-1'", "the machine that runs it decides its restart"),
        ("dispatch_state = 'queued'", "waiting for a free seat"),
        ("dispatch_state = 'failed', dispatch_error = 'no quota'", "a question for a person: the attempts are used up: no quota"),
    ];
    for (minutes, (state, why)) in (0..).zip(on_purpose) {
        sql(&rig.app, format!("UPDATE tasks SET status = 'in_progress', machine_id = NULL, {state} WHERE id = 't1';"));
        rig.pass(minutes).await;
        assert_eq!((rig.asked("start_agent"), rig.reason().as_str()), (0, why));
    }
    sql(&rig.app, "UPDATE tasks SET dispatch_state = 'working', dispatch_error = NULL WHERE id = 't1';".into());
    rig.pass(5).await;
    // No dispatcher in this process: asked, and said.
    assert_eq!((rig.asked("start_agent"), rig.reason().as_str()), (1, "start_agent failed: the dispatcher is not ready"));
}
