//! The two reviewers of a delivery on the real wiring: the reconciler's
//! (`tasks.reconciler-review.test.ts`) and the scheduled one
//! (`tasks.scheduled-review.test.ts`). Git, the database and the land are real;
//! `claude`, `bun` and `gh` are scripts.

use serde_json::{json, Value};
use topics_server_shared::server::provider_hold::ProviderHolds;

use super::passes::{dispatcher, green_card, status_of_card, until, LANDS};
use super::pulls::on_github;
use super::*;
use crate::wire::review::reconciler_reviews::TopicsReviews;
use crate::wire::review::reviewer_tools::StagedReview;

/// A probe that passes only where the delivery's `card.txt` is.
const BUN: &str = r#"if [ -f card.txt ]; then echo ' 1 pass'; else echo '(fail) the reported case'; exit 1; fi"#;

struct Rig {
    folder: Folder,
    app: Arc<App>,
    repo: PathBuf,
    head: String,
    bounces: Arc<Mutex<Vec<String>>>,
}

fn probe() -> Value {
    json!({ "nonce": "NONCE", "action": "probe", "dir": "server", "content": "import { test } from 'bun:test';" })
}

fn clear() -> Value {
    json!({ "nonce": "NONCE", "action": "verdict", "verdict": "ok", "probe": 1, "case": "the empty list" })
}

fn reject() -> Value {
    json!({ "nonce": "NONCE", "action": "verdict", "verdict": "reject", "why": "the empty list still crashes", "object": "card.txt" })
}

fn person() -> Value {
    json!({ "nonce": "NONCE", "action": "verdict", "verdict": "person", "class": "money", "why": "it changes a price" })
}

impl Rig {
    /// The green card `t1` of a repository with an origin, on a board that lands
    /// alone, and a `claude` that gives these answers in turn, the last one for ever.
    fn new(name: &str, answers: &[Value]) -> Self {
        Self::with(name, answers, |folder, repo| {
            git(&folder.0, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
            git(repo, &["remote", "add", "origin", folder.0.join("origin.git").to_str().unwrap()]);
            git(repo, &["push", "-q", "origin", "main"]);
        })
    }

    fn with(name: &str, answers: &[Value], origin: impl FnOnce(&Folder, &Path)) -> Self {
        let folder = Folder::new(name);
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        origin(&folder, &repo);
        green_card(&app, &repo);
        dispatcher(&app);
        let hour_ago = topics_server_core::js::iso_time(topics_server_core::js::now_ms() - 3_600_000);
        sql(
            &app,
            format!(
                "-- Green, and no reviewer has seen it yet.
                 UPDATE tasks SET review_at = '{hour_ago}', text = 'sum of an empty list', checks_json = '[{{\"name\":\"t\",\"cmd\":\"true\",\"ok\":true}}]' WHERE id = 't1';"
            ),
        );
        let (bin, at) = (folder.0.join("bin"), folder.0.display().to_string());
        for (turn, answer) in answers.iter().enumerate() {
            std::fs::write(folder.0.join(format!("answer.{}", turn + 1)), json!({ "result": answer.to_string() }).to_string()).unwrap();
        }
        // Answers with the nonce of the prompt it was given; waits while `held` is there.
        program(
            &bin,
            "claude",
            &format!(
                r#"cat > '{at}/prompt'
echo "$@" >> '{at}/asked'
while [ -f '{at}/held' ]; do sleep 0.05; done
if [ -f '{at}/spent' ]; then cat '{at}/spent'; exit 1; fi
turn=$(wc -l < '{at}/asked')
while [ ! -f "{at}/answer.$((turn))" ]; do turn=$((turn - 1)); done
nonce=$(sed -n 's/.*"nonce":"\([0-9a-f]\{{24\}}\)".*/\1/p' '{at}/prompt' | head -1)
sed "s/NONCE/$nonce/" "{at}/answer.$((turn))""#
            ),
        );
        program(&bin, "bun", BUN);
        program(&bin, "gh", "exit 1");
        fake_path(&desk(&app), &bin);
        let bounces = Arc::new(Mutex::new(Vec::new()));
        let heard = bounces.clone();
        let bounce = move |card: &str, why: &str| {
            heard.lock().unwrap().push(format!("{card}: {why}"));
            true
        };
        app.services.put(Arc::new(StagedReview {
            claude: Some(bin.join("claude").display().to_string()),
            path: Some(bin.display().to_string()),
            has_room: true,
            bounces: Some(Arc::new(bounce)),
        }));
        let head = git(&repo, &["rev-parse", "topics/card"]);
        Self { folder, app, repo, head, bounces }
    }

    /// The board's card reconciler acts.
    fn reconciled(self) -> Self {
        sql(&self.app, "INSERT INTO reconciler_boards (project_id, mode, updated_at) SELECT project_id, 'on', 0 FROM tasks WHERE id = 't1';".into());
        self
    }

    /// The board's scheduled review is on.
    fn scheduled(self) -> Self {
        sql(&self.app, "INSERT INTO board_workflow_rules (scope, scheduled_review_minutes, updated_at) VALUES ('*', 10, 'x');".into());
        self
    }

    fn flag(&self, name: &str, text: &str) {
        std::fs::write(self.folder.0.join(name), text).unwrap();
    }

    fn unflag(&self, name: &str) {
        std::fs::remove_file(self.folder.0.join(name)).unwrap();
    }

    /// Model calls made.
    fn asked(&self) -> usize {
        std::fs::read_to_string(self.folder.0.join("asked")).unwrap_or_default().lines().count()
    }

    fn one(&self, sql: &str) -> Option<String> {
        value(&self.app, sql)
    }

    fn state(&self) -> Option<String> {
        self.one("SELECT group_concat(state) FROM card_reviews")
    }

    fn thread(&self) -> String {
        self.one("SELECT group_concat(content, ' | ') FROM task_comments WHERE task_id = 't1'").unwrap_or_default()
    }

    /// `ok` of the review's own row on the delivered commit.
    fn row(&self) -> Option<bool> {
        let rows: Value = serde_json::from_str(&self.one("SELECT checks_json FROM tasks WHERE id = 't1'")?).unwrap();
        let cmd = format!("scheduled-review:{}", &self.head[..8]);
        rows.as_array().unwrap().iter().find(|r| r["cmd"] == cmd.as_str())?["ok"].as_bool()
    }

    async fn on_reviews<T: Send + 'static>(&self, ask: impl FnOnce(&TopicsReviews) -> T + Send + 'static) -> T {
        let reviews = self.app.services.get::<TopicsReviews>();
        tokio::task::spawn_blocking(move || ask(&reviews)).await.unwrap()
    }

    /// The reconciler asks for the review of the delivered commit, and it ends.
    async fn reviewed(&self) {
        let head = self.head.clone();
        self.on_reviews(move |reviews| {
            reviews.request("t1", &head).unwrap();
            reviews.idle();
        })
        .await;
    }

    async fn sweep(&self) {
        blocking(&desk(&self.app), |desk| desk.sweep_auto_land()).await.unwrap();
    }

    /// Sweeps until it holds: a loaded machine holds a pass back, and the next round takes it.
    async fn swept_until(&self, holds: impl Fn(&Self) -> bool) {
        let end = std::time::Instant::now() + LANDS * 2;
        while !holds(self) {
            assert!(std::time::Instant::now() < end, "it never held: {} / {}", status_of_card(&self.app), self.thread());
            self.sweep().await;
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    }

    fn not_merged(&self) {
        assert!(!self.repo.join("card.txt").exists(), "main has the delivery");
    }

    fn leaves_no_checkout(&self) {
        assert_eq!(git(&self.repo, &["worktree", "list"]).lines().count(), 1);
    }
}

// ---- the reconciler's reviewer ----

#[tokio::test(flavor = "multi_thread")]
async fn a_delivery_cleared_on_a_run_probe_gets_its_green_row_and_lands() {
    let rig = Rig::new("review-clear", &[probe(), clear()]).reconciled();
    // With the reconciler on, a green bar alone does not land the card.
    rig.sweep().await;
    assert_eq!(desk(&rig.app).status("t1"), None, "no land is queued");

    rig.reviewed().await;

    assert_eq!(rig.row(), Some(true), "{}", rig.thread());
    let said = rig.thread();
    assert!(said.contains("zz-review-probe-1.test.ts` -> exit 0") && said.contains("-> exit 1 (base, without the change)"), "{said}");
    until(|| status_of_card(&rig.app) == "done").await;
    assert!(rig.repo.join("card.txt").exists());
    assert_eq!(rig.asked(), 2);
    assert_eq!(rig.one("SELECT CAST(COUNT(*) AS TEXT) FROM scheduled_review_judgments").as_deref(), Some("1"));
    let argv = std::fs::read_to_string(rig.folder.0.join("asked")).unwrap();
    assert!(argv.contains("--tools  --strict-mcp-config"), "the model has no tools: {argv}");
    rig.leaves_no_checkout();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_delivery_is_sent_back_with_the_finding_and_the_proof() {
    let rig = Rig::new("review-reject", &[probe(), reject()]).reconciled();

    rig.reviewed().await;

    let said = rig.thread();
    assert!(said.contains("rejected. the empty list still crashes") && said.contains("zz-review-probe-1.test.ts` -> exit 0"), "{said}");
    assert_eq!(rig.row(), Some(false));
    let bounces = rig.bounces.lock().unwrap().clone();
    assert_eq!(bounces.len(), 1, "{bounces:?}");
    assert!(bounces[0].starts_with("t1: ") && bounces[0].contains(&format!("The reviewer rejected `{}`: the empty list still crashes", &rig.head[..8])), "{bounces:?}");
    let head = rig.head.clone();
    let (fact, reason) = rig.on_reviews(move |r| (r.fact("t1", &head), r.reason("t1", &head))).await;
    assert_eq!(fact.map(|f| f.state), Some(topics_server_tasks::reconciler::ReviewState::Reject));
    assert_eq!(reason.as_deref(), Some("the empty list still crashes"));
    rig.sweep().await;
    rig.not_merged();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejection_of_what_main_already_has_sends_nothing_back() {
    let rig = Rig::new("review-carried", &[reject()]).reconciled();
    // The same change reached main under another commit.
    std::fs::write(rig.repo.join("card.txt"), "card\n").unwrap();
    git(&rig.repo, &["add", "card.txt"]);
    git(&rig.repo, &["commit", "-qm", "a group, squashed"]);
    git(&rig.repo, &["push", "-q", "origin", "main"]);

    rig.reviewed().await;

    assert_eq!(rig.state().as_deref(), Some("reject"));
    assert!(rig.bounces.lock().unwrap().is_empty());
    assert_eq!((rig.row(), rig.thread().contains("still crashes")), (None, false));
}

/// Whatever changes under the reviewer's eyes, its verdict touches nothing and it asks no more.
#[tokio::test(flavor = "multi_thread")]
async fn a_verdict_that_comes_after_a_person_does_nothing() {
    let changes = [
        "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c1', 't1', 'user', 'wait, not this way', 'comment', '9999')",
        "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x')",
        "UPDATE tasks SET land_intent = 'human' WHERE id = 't1'",
        "UPDATE reconciler_boards SET mode = 'off'",
        "UPDATE tasks SET delivery_commit = 'fff9999' WHERE id = 't1'",
    ];
    for change in changes {
        let rig = Rig::new("review-late", &[probe(), reject()]).reconciled();
        rig.flag("held", "");
        let head = rig.head.clone();
        rig.on_reviews(move |reviews| reviews.request("t1", &head)).await.unwrap();
        until(|| rig.asked() == 1).await;
        sql(&rig.app, format!("{change};"));
        rig.unflag("held");
        rig.on_reviews(|reviews| reviews.idle()).await;

        assert_eq!(rig.state().as_deref(), Some("unmeasured"), "{change}");
        assert_eq!((rig.asked(), rig.row()), (1, None), "{change}");
        assert_eq!(status_of_card(&rig.app), "review", "{change}");
        assert!(!rig.thread().contains("Review of"), "{change}: {}", rig.thread());
        assert!(rig.bounces.lock().unwrap().is_empty(), "{change}");
        rig.not_merged();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_a_restart_cut_starts_again_once() {
    let rig = Rig::new("review-restart", &[person()]).reconciled();
    // What the process before left: a run of its own, and nobody in it.
    sql(&rig.app, format!("INSERT INTO card_reviews (card_id, commit_sha, state, owner, created_at, updated_at) VALUES ('t1', '{}', 'running', 'gone', 'x', 'x');", rig.head));

    rig.on_reviews(|reviews| {
        reviews.pump();
        reviews.pump();
        reviews.idle();
        reviews.pump();
        reviews.idle();
    })
    .await;

    assert_eq!((rig.asked(), rig.state().as_deref()), (1, Some("person")));
    let head = rig.head.clone();
    let (fact, hold) = rig.on_reviews(move |r| (r.fact("t1", &head), r.hold("t1", &head))).await;
    assert_eq!((fact, hold.as_deref()), (None, Some("money: it changes a price")));
    // The card says it is a person's turn on this commit.
    assert_eq!(rig.one("SELECT quote FROM card_step_log WHERE card_id = 't1' AND step = 'person_look'"), Some(rig.head.clone()));
    // Asked again, a commit already reviewed is left as it is.
    rig.reviewed().await;
    assert_eq!(rig.asked(), 1);
}

/// A server that stops writes no verdict of a review it cut: the next one takes it up.
#[tokio::test(flavor = "multi_thread")]
async fn a_review_the_shutdown_cuts_stays_to_be_taken_up() {
    let rig = Rig::new("review-shutdown", &[probe(), reject()]).reconciled();
    rig.flag("held", "");
    let head = rig.head.clone();
    rig.on_reviews(move |reviews| reviews.request("t1", &head)).await.unwrap();
    until(|| rig.asked() == 1).await;
    rig.app.services.get::<topics_server_review::api::checks::Brakes>().stop_review_checks().await;
    rig.unflag("held");
    rig.on_reviews(|reviews| reviews.idle()).await;
    assert_eq!((rig.asked(), rig.state().as_deref()), (1, Some("running")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_spent_plan_leaves_the_review_in_the_queue() {
    let rig = Rig::new("review-spent", &[person()]).reconciled();
    rig.flag("spent", r#"{"is_error":true,"result":"You've hit your limit · resets 3pm (UTC)"}"#);

    rig.reviewed().await;
    for _ in 0..3 {
        rig.on_reviews(|reviews| {
            reviews.pump();
            reviews.idle();
        })
        .await;
    }
    assert_eq!((rig.asked(), rig.state().as_deref()), (1, Some("queued")));
    let holds = rig.app.services.get::<ProviderHolds>();
    assert_eq!(holds.provider_hold(holds.now(), None).map(|h| h.window), Some("usage_limit".to_string()));
    assert!(!rig.thread().contains("Review of"), "{}", rig.thread());

    // The plan opens: the same review goes on.
    rig.unflag("spent");
    holds.clear_provider_hold(None);
    rig.on_reviews(|reviews| {
        reviews.pump();
        reviews.idle();
    })
    .await;
    assert_eq!((rig.asked(), rig.state().as_deref()), (2, Some("person")));
}

#[tokio::test(flavor = "multi_thread")]
async fn no_review_starts_past_sixty_in_a_day() {
    let rig = Rig::new("review-cap", &[person()]).reconciled();
    let now = topics_server_core::js::now_ms();
    sql(&rig.app, format!("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60) INSERT INTO scheduled_review_judgments (at) SELECT {now} FROM n;"));
    rig.reviewed().await;
    assert_eq!((rig.asked(), rig.state().as_deref()), (0, Some("queued")));
    // The window slides.
    sql(&rig.app, format!("UPDATE scheduled_review_judgments SET at = {} WHERE rowid = 1;", now - 90_000_000));
    rig.on_reviews(|reviews| {
        reviews.pump();
        reviews.idle();
    })
    .await;
    assert_eq!((rig.asked(), rig.state().as_deref()), (1, Some("person")));
}

/// A `gh` that knows one CI run of the commit, number 5, with these jobs.
fn gh_with_jobs(rig: &Rig, jobs: &str, log: &str) {
    let at = rig.folder.0.display();
    rig.flag("job.log", log);
    program(
        &rig.folder.0.join("bin"),
        "gh",
        &format!(
            r#"echo "$@" >> '{at}/gh.log'
case "$*" in
*'/actions/jobs/9/logs'*) cat '{at}/job.log' ;;
*'/actions/runs/5/jobs'*) printf 'HTTP/2 200\n\n{{"jobs":{jobs}}}' ;;
*'/actions/runs?head_sha='*) printf 'HTTP/2 200\n\n{{"workflow_runs":[{{"id":5,"path":".github/workflows/ci.yml","status":"completed","conclusion":"failure","event":"pull_request"}}]}}' ;;
'run rerun 5'*) exit 0 ;;
*) exit 1 ;;
esac"#
        ),
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn failures_hidden_by_a_green_screens_job_reject_with_no_model() {
    let rig = Rig::with("review-screens", &[probe(), clear()], |folder, repo| drop(on_github(folder, repo))).reconciled();
    gh_with_jobs(
        &rig,
        r#"[{"id":9,"name":"e2e screens","status":"completed","conclusion":"success"}]"#,
        "2026-12-24T10:00:01.0Z   1 failed\n2026-12-24T10:00:01.0Z     [chromium] › tests/e2e/board.spec.ts:12:3 › board › moves a card \n2026-12-24T10:00:01.0Z   7 passed (1.2m)\n",
    );
    rig.reviewed().await;
    assert_eq!((rig.asked(), rig.state().as_deref()), (0, Some("reject")));
    assert!(rig.thread().contains("tests/e2e/board.spec.ts › board › moves a card"), "{}", rig.thread());
}

// ---- the scheduled review ----

fn judged(word: &str, field: &str, text: &str) -> Value {
    json!({ "nonce": "NONCE", "verdict": word, field: text })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_scheduled_pass_clears_a_green_card_and_lands_it() {
    let rig = Rig::new("scheduled-clear", &[judged("ok", "note", "fatta: the card (prova: card.txt)")]).scheduled(); // allow-italian: the reviewer's vocabulary

    rig.swept_until(|rig| status_of_card(&rig.app) == "done").await;

    assert!(rig.repo.join("card.txt").exists());
    assert_eq!((rig.asked(), rig.row()), (1, Some(true)));
    let outcome = rig.one("SELECT outcome || ' ' || commit_sha FROM scheduled_review_outcomes ORDER BY id LIMIT 1");
    assert_eq!(outcome, Some(format!("landed {}", rig.head)));
    assert_eq!(rig.one("SELECT CAST(COUNT(*) AS TEXT) FROM scheduled_review_judgments").as_deref(), Some("1"));
    // `gh` said nothing of a pull request: the card says the review went without its CI.
    assert!(rig.thread().contains("CI della PR: non letta"), "{}", rig.thread());
}

/// @covers KANBAN-REVIEW-REQUESTS-02
#[tokio::test(flavor = "multi_thread")]
async fn a_scheduled_ok_with_no_list_of_the_requests_clears_nothing() {
    let rig = Rig::new("scheduled-unlisted", &[judged("ok", "note", "does what the card asks")]).scheduled();

    rig.swept_until(|rig| rig.one("SELECT (SELECT outcome FROM scheduled_review_outcomes LIMIT 1)").is_some()).await;

    assert_eq!(rig.one("SELECT outcome FROM scheduled_review_outcomes ORDER BY id LIMIT 1").as_deref(), Some("unmeasured"));
    assert_eq!((status_of_card(&rig.app).as_str(), rig.row()), ("review", None));
    rig.not_merged();
}

/// @covers KANBAN-REVIEW-REQUESTS-02
#[tokio::test(flavor = "multi_thread")]
async fn three_reads_with_no_verdict_leave_the_card_to_a_person() {
    let answer = judged("ok", "note", "does what the card asks");
    let rig = Rig::new("scheduled-unread-thrice", &[answer.clone(), answer.clone(), answer]).scheduled();

    rig.swept_until(|rig| {
        // Each pass is due again at once: the interval is not what is measured here.
        sql(&rig.app, "UPDATE tasks SET ai_review_reminded_at = NULL WHERE id = 't1';".into());
        rig.one("SELECT ai_review_person_commit FROM tasks WHERE id = 't1'").is_some()
    })
    .await;

    assert!(rig.thread().contains("3 tentativi") && rig.thread().contains("no outcome line"), "{}", rig.thread());
    assert_eq!(rig.one("SELECT quote FROM card_step_log WHERE card_id = 't1' AND step = 'person_look'"), Some(rig.head.clone()));
    assert_eq!(rig.one("SELECT CAST(COUNT(*) AS TEXT) FROM scheduled_review_outcomes").as_deref(), Some("3"));
    assert_eq!((status_of_card(&rig.app).as_str(), rig.row()), ("review", None));
    rig.not_merged();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_scheduled_reject_goes_back_to_the_agent_with_the_reason() {
    let rig = Rig::new("scheduled-reject", &[judged("reject", "why", "it counts cards in review as taking places")]).scheduled();

    rig.swept_until(|rig| status_of_card(&rig.app) != "review").await;

    assert!(["in_progress", "todo"].contains(&status_of_card(&rig.app).as_str()));
    assert!(rig.thread().contains("taking places"), "{}", rig.thread());
    assert_eq!(rig.one("SELECT outcome FROM scheduled_review_outcomes").as_deref(), Some("bounced"));
    rig.not_merged();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_scheduled_pass_hands_a_card_to_a_person_and_the_card_says_so() {
    let answer = json!({ "nonce": "NONCE", "verdict": "person", "class": "money", "why": "it changes the plan price" });
    let rig = Rig::new("scheduled-person", &[answer]).scheduled();

    let look = "SELECT quote FROM card_step_log WHERE card_id = 't1' AND step = 'person_look'";
    rig.swept_until(|rig| rig.one("SELECT ai_review_person_commit FROM tasks WHERE id = 't1'").is_some()).await;

    assert_eq!(value(&rig.app, look), Some(rig.head.clone()));
    assert_eq!((status_of_card(&rig.app).as_str(), rig.row()), ("review", None));
    rig.not_merged();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_red_pull_request_goes_back_before_the_reviewer_is_asked() {
    let rig = Rig::new("scheduled-red-ci", &[judged("ok", "note", "fine")]).scheduled();
    let pr = json!({ "state": "OPEN", "mergeable": "MERGEABLE", "headRefOid": rig.head, "statusCheckRollup": [{ "name": "unit", "status": "COMPLETED", "conclusion": "FAILURE" }] });
    program(&rig.folder.0.join("bin"), "gh", &format!("case \"$1 $2\" in 'pr view') echo '{pr}' ;; *) exit 1 ;; esac"));

    rig.swept_until(|rig| status_of_card(&rig.app) != "review").await;

    assert_eq!(rig.asked(), 0);
    assert!(rig.thread().contains("check `unit`"), "{}", rig.thread());
    rig.not_merged();
}

impl Rig {
    /// Green written on the card by the round that measured it.
    async fn turns_green(&self) {
        let board = self.app.services.get::<Board>();
        let green = json!({ "taskId": "t1", "state": "pass", "commit": self.head, "runs": [{ "name": "t", "cmd": "true", "ok": true }] });
        tokio::task::spawn_blocking(move || board.write(move |svc| svc.record_checks(&green).map(drop))).await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// No sweep is needed. With the board's rule off, a card that would merge alone is
/// reviewed all the same, and one that waits for a person is not.
#[tokio::test(flavor = "multi_thread")]
async fn the_bar_turning_green_starts_the_review() {
    for on in [true, false] {
        let mut rig = Rig::new("scheduled-green", &[judged("ok", "note", "fine")]);
        if on {
            rig = rig.scheduled();
        }
        let end = std::time::Instant::now() + LANDS;
        while rig.one("SELECT MAX(outcome) FROM scheduled_review_outcomes").is_none() {
            assert!(std::time::Instant::now() < end, "no pass started, rule on: {on}");
            rig.turns_green().await;
        }
        assert_eq!(rig.asked(), 1);
    }
    let rig = Rig::new("scheduled-green-visible", &[judged("ok", "note", "fine")]);
    sql(&rig.app, "DELETE FROM task_labels;".into());
    rig.turns_green().await;
    assert_eq!(rig.asked(), 0);
}

/// On a board whose reconciler is on, the one reviewer is the reconciler's; on a card
/// a person took, or whose review is theirs, none runs.
#[tokio::test(flavor = "multi_thread")]
async fn the_scheduled_review_leaves_what_is_somebody_elses() {
    for owned in [
        "INSERT INTO reconciler_boards (project_id, mode, updated_at) SELECT project_id, 'on', 0 FROM tasks WHERE id = 't1'",
        "INSERT INTO card_holds (card_id, held_by, held_at) VALUES ('t1', 'me', 'x')",
        "INSERT INTO card_step_owners (card_id, step, owner) VALUES ('t1', 'review', 'person')",
    ] {
        let rig = Rig::new("scheduled-owned", &[judged("ok", "note", "fine")]).scheduled();
        sql(&rig.app, format!("{owned};"));
        for _ in 0..3 {
            rig.sweep().await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        assert_eq!((rig.asked(), rig.one("SELECT ai_review_reminded_at FROM tasks WHERE id = 't1'")), (0, None), "{owned}");
        rig.not_merged();
    }
}

// ---- what the sweep asks of the review ----

/// @covers KANBAN-REVIEW-ASK-01
#[tokio::test(flavor = "multi_thread")]
async fn a_technical_question_of_the_agent_goes_back_to_it() {
    for (by, class, back) in [("agent", "technical", true), ("agent", "money", false), ("system", "technical", false)] {
        let rig = Rig::new("technical-ask", &[person()]);
        sql(&rig.app, format!("UPDATE tasks SET human_ask = 'one table or two?', human_ask_class = '{class}', human_ask_by = '{by}' WHERE id = 't1';"));
        rig.sweep().await;
        assert_eq!(status_of_card(&rig.app) != "review", back, "{by} {class}: {}", rig.thread());
        assert_eq!(rig.thread().contains("Decidi tu, con la consigliata"), back, "{by} {class}: {}", rig.thread());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ci_that_closed_with_no_job_is_asked_to_run_again() {
    let rig = Rig::with("zero-jobs", &[person()], |folder, repo| drop(on_github(folder, repo)));
    gh_with_jobs(&rig, "[]", "");
    sql(
        &rig.app,
        r#"UPDATE tasks SET checks_state = 'unknown', checks_json = '[{"name":"unit","cmd":"github-ci: unit","ok":false,"notMeasured":true}]' WHERE id = 't1';"#.into(),
    );
    rig.sweep().await;
    let calls = std::fs::read_to_string(rig.folder.0.join("gh.log")).unwrap_or_default();
    assert!(calls.contains("run rerun 5 --repo o/r"), "{calls}");
    assert!(rig.thread().contains("(tentativo 1 di 6)"), "{}", rig.thread());
}
