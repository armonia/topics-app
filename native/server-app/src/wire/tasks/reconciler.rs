//! The card reconciler next to today's code (`server/boot/reconciler.ts`,
//! `services/reconciler-topics-facts.ts`): card rows, git and GitHub turned into
//! `CardFacts`. READ ONLY. No effect port is handed in: here it can only read
//! and record, whatever a board's mode says.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use topics_server_capacity::api::MemoryFloorHold;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{js, Db};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_landing::api::LandingPhase;
use topics_server_landing::auto_merge::{person_spoke_since_review, scheduled_review_cmd, SCHEDULED_REVIEW_PREFIX};
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{Command, Runner, ThreadComment, ThreadRules};
use topics_server_review::api::checks::is_held_by_bounce_cap;
use topics_server_shared::api::process_env;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_shared::shared::workflow::ask_needs_person;
use topics_server_tasks::pure::{board_contract, board_questions, comment_author};
use topics_server_tasks::reconciler::{
    same_commit, BranchFact, CardFacts, ChecksFact, ChecksState, Fact, Facts, Holds, Ledger, Pass, Policy, PrFact, PrState, ReviewFact,
    ReviewState, Store, READ_TIMEOUT,
};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::{ListTasksInput, Task, TaskComment};

use super::{date_ms, thread, Board};
use crate::wire::capacity::ResourceBlock;
use crate::wire::dispatcher::DispatcherHost;
use crate::wire::landing::LandingDesk;
use crate::wire::shared::SharedPorts;
use crate::App;

/// The pace of today's own review sweep: each pass may ask GitHub once per card in review.
const EVERY: Duration = Duration::from_secs(10 * 60);
const FIRST_AFTER_MS: f64 = 2.0 * 60_000.0;
const NOT_READ: &str = "not read for a card in this state";

/// What the facts ask of the rest of the server, beyond the card itself.
pub(super) trait Around: Send + Sync {
    /// An agent turn or a check round is running on the card; `None` = cannot tell.
    fn turn_alive(&self, task_id: &str) -> Option<bool>;
    /// Why no new agent can start now; the outer `None` = the gauge is not there to ask.
    fn machine_block(&self) -> Option<Option<String>>;
    fn quota_spent_until(&self) -> Option<i64>;
    fn land_pending(&self, task_id: &str) -> bool;
    fn repo_of(&self, task: &Task) -> Result<Option<String>, String>;
    fn branch_exists(&self, repo: &str, branch: &str) -> Option<bool>;
    fn on_main(&self, repo: &str, commit: &str) -> Option<bool>;
    /// A read-only git or gh command: exit code, stdout, stderr.
    fn run(&self, argv: &[&str], cwd: &str) -> (i32, String, String);
}

/// What the board says about a card's project.
pub(super) struct BoardSays {
    /// `BoardSettings` as the service answers it.
    pub settings: Value,
    /// Does the board run the scheduled reviewer on deliveries?
    pub review_required: bool,
}

struct Rules;

impl ThreadRules for Rules {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        ask_needs_person(&SharedPorts, text, class)
    }
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool {
        thread::agent_ask_in_thread(&serde_json::to_value(thread).unwrap_or_default()).is_some()
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        is_held_by_bounce_cap(description)
    }
    fn closes_alone(&self, _labels: &[String], _checks_state: Option<&str>) -> bool {
        false
    }
    fn is_ci_evidence(&self, cmd: &str) -> bool {
        board_contract::is_ci_evidence_check(cmd)
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), comment.quiet)
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.to_string()
    }
}

fn check_rows(t: &Task) -> &[Value] {
    t.checks.as_ref().and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn checks_of(t: &Task) -> ChecksFact {
    let unmeasured = ChecksFact { state: ChecksState::Unmeasured, commit: t.checks_commit.clone(), attempt: 0 };
    let state = match t.checks_state.as_deref() {
        Some("running") => return ChecksFact { state: ChecksState::Running, commit: t.delivery_commit.clone(), attempt: 0 },
        Some(state @ ("pass" | "fail")) => state,
        _ => return unmeasured,
    };
    let rows = check_rows(t);
    // The reviewer writes its verdict as a row of the bar: it is read as the review, not as a check.
    let red: Vec<&Value> = rows
        .iter()
        .filter(|c| c["ok"] != true && !c["cmd"].as_str().unwrap_or("").starts_with(SCHEDULED_REVIEW_PREFIX))
        .collect();
    let state = if state == "pass" || (!rows.is_empty() && red.is_empty()) {
        ChecksState::Pass
    } else if !red.is_empty() && red.iter().all(|c| c["notMeasured"] == true) {
        ChecksState::FailInfra
    } else {
        ChecksState::Fail
    };
    ChecksFact { state, ..unmeasured }
}

fn review_of(t: &Task) -> ReviewFact {
    let none = ReviewFact { state: ReviewState::None, commit: None };
    let Some(commit) = t.delivery_commit.as_deref().filter(|c| !c.is_empty()) else { return none };
    let cmd = scheduled_review_cmd(commit);
    match check_rows(t).iter().find(|c| c["cmd"].as_str() == Some(cmd.as_str())) {
        Some(row) => ReviewFact {
            state: if row["ok"] == true { ReviewState::Pass } else { ReviewState::Reject },
            commit: Some(commit.to_string()),
        },
        None => none,
    }
}

fn pr_of(around: &dyn Around, repo: &str, branch: &str, commit: &str) -> Fact<PrFact> {
    let pr = |state| PrFact { state, conflicting: false, behind: false };
    let (code, origin, err) = around.run(&["git", "remote", "get-url", "origin"], repo);
    // No origin, or not on GitHub: there is no pull request to ask about.
    if code != 0 {
        return if err.to_ascii_lowercase().contains("no such remote") {
            Ok(pr(PrState::None))
        } else {
            Err("git did not say where origin is".into())
        };
    }
    if !origin.to_ascii_lowercase().contains("github.com") {
        return Ok(pr(PrState::None));
    }
    let argv =
        ["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "state,mergeable,mergeStateStatus,headRefOid", "--limit", "10"];
    let (code, out, _) = around.run(&argv, repo);
    if code != 0 {
        return Err("GitHub did not answer".into());
    }
    let pulls: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    if pulls.iter().any(|p| p["state"] == "MERGED" && same_commit(p["headRefOid"].as_str(), Some(commit))) {
        return Ok(pr(PrState::Merged));
    }
    if let Some(open) = pulls.iter().find(|p| p["state"] == "OPEN") {
        if open["mergeable"] == "UNKNOWN" {
            return Err("GitHub is still computing whether the pull request merges".into());
        }
        return Ok(PrFact {
            state: PrState::Open,
            conflicting: open["mergeable"] == "CONFLICTING",
            behind: open["mergeStateStatus"] == "BEHIND",
        });
    }
    Ok(pr(if pulls.iter().any(|p| p["state"] == "CLOSED") { PrState::Closed } else { PrState::None }))
}

fn repo_facts(around: &dyn Around, t: &Task) -> (Fact<BranchFact>, Fact<PrFact>) {
    let both = |why: String| (Err(why.clone()), Err(why));
    let commit = t.delivery_commit.as_deref().filter(|c| !c.is_empty());
    let Some(commit) = commit.filter(|_| t.status == "review") else { return both(NOT_READ.into()) };
    let not_found = "the card's repository was not found";
    let (repo, why) = match around.repo_of(t) {
        Ok(repo) => (repo, not_found.to_string()),
        Err(error) => (None, error),
    };
    let (Some(repo), Some(name)) = (repo, t.delivery_branch.as_deref().filter(|b| !b.is_empty())) else { return both(why) };
    let branch = match (around.branch_exists(&repo, name), around.on_main(&repo, commit)) {
        (Some(exists), Some(on_main)) => Ok(BranchFact { exists, on_main }),
        _ => Err("git did not answer about the branch".into()),
    };
    (branch, pr_of(around, &repo, name, commit))
}

fn yes(value: &Value) -> bool {
    value.as_bool() == Some(true) || value.as_i64().is_some_and(|n| n != 0)
}

pub(super) fn facts_of(around: &dyn Around, t: &Task, comments: &[TaskComment], board: &BoardSays) -> CardFacts {
    let thread: Vec<ThreadComment> = comments
        .iter()
        .map(|c| ThreadComment {
            author: Some(c.author.clone()),
            content: c.content.clone(),
            kind: Some(c.kind.clone()),
            created_at: Some(c.created_at.clone()),
            quiet: c.quiet,
        })
        .collect();
    let status = t.status.as_str();
    let review = status == "review";
    let asks = || Rules.agent_asks(&thread);
    let ask = t.human_ask.as_deref().unwrap_or("");

    let question = if ask_needs_person(&SharedPorts, ask, t.human_ask_class.as_deref()) {
        Some(ask.to_string())
    } else if (review || status == "in_progress") && asks() {
        Some("the agent's last word is a question".into())
    } else if review && person_spoke_since_review(&Rules, t.review_at.as_deref(), &thread) {
        Some("a person wrote on the card after it was delivered".into())
    } else if review && t.dispatch_error.as_deref().is_some_and(|e| !e.trim().is_empty()) {
        Some("the run ended on an error: the delivery may be partial".into())
    } else if !review && t.dispatch_state.as_deref() == Some("needs_input") {
        Some("the card waits for an answer".into())
    } else if status == "in_progress" && t.dispatch_state.as_deref().unwrap_or("").is_empty() {
        Some("a person holds the card: no agent was dispatched".into())
    } else {
        None
    };

    let intent = if t.auto_merge_intent.is_empty() { "board" } else { t.auto_merge_intent.as_str() };
    let visible = t.labels.iter().any(|l| l["label"] == "visibile");
    let settings = &board.settings;
    let blocked = t.blocked_by.as_ref().filter(|b| !b.is_null()).is_some_and(|b| b["status"] != "done" && !yes(&b["archived"]));
    let (branch, pr) = repo_facts(around, t);
    let land_queued = around.land_pending(&t.id) || (review && t.stage.as_deref() == Some("ci"));

    CardFacts {
        card_id: t.id.clone(),
        project_id: t.project_id.clone(),
        status: t.status.clone(),
        archived: t.archived,
        round: t.dispatch_attempts,
        commit: t.delivery_commit.clone().filter(|c| !c.is_empty()),
        holds: Holds {
            question,
            bounce_cap: is_held_by_bounce_cap(t.description.as_deref()),
            deferred_until: t.dispatch_deferred_until.as_deref().and_then(date_ms).map(|ms| ms.round() as i64),
            blocked,
            open_steps: t.subtask_count > t.subtask_done_count,
        },
        policy: Policy {
            dispatch_on: yes(&settings["autoDispatch"]) && !yes(&settings["dispatchPaused"]),
            checks_declared: settings["reviewChecks"].as_array().is_some_and(|c| !c.is_empty()),
            review_required: board.review_required,
            merge_approved: t.land_intent.as_deref().is_some_and(|i| !i.is_empty())
                || (intent != "no" && (intent == "yes" || yes(&settings["dispatchAutoMerge"])) && !visible),
        },
        turn_live: around.turn_alive(&t.id).ok_or_else(|| "no liveness answer".to_string()),
        machine_block: around.machine_block().ok_or_else(|| "the resource gauge is not ready".to_string()),
        quota_spent_until: Ok(around.quota_spent_until()),
        branch,
        pr,
        checks: Ok(checks_of(t)),
        review: Ok(review_of(t)),
        land_queued: Ok(land_queued),
    }
}

/// The server's own answers.
struct Server {
    app: Arc<App>,
    runtime: tokio::runtime::Handle,
}

impl Around for Server {
    fn turn_alive(&self, task_id: &str) -> Option<bool> {
        // No check round runs in this server, so a turn is the only thing alive.
        self.app.services.find::<Dispatcher>().map(|d| d.is_in_flight(task_id))
    }
    fn machine_block(&self) -> Option<Option<String>> {
        let gauge = self.app.services.find::<ResourceBlock>()?;
        Some(gauge.verdict(&MemoryFloorHold { our_work_running: true, ..MemoryFloorHold::default() }).reason)
    }
    fn quota_spent_until(&self) -> Option<i64> {
        let holds = self.app.services.find::<ProviderHolds>()?;
        holds.provider_hold(js::now_ms() as f64, None).map(|h| h.until_ms as i64)
    }
    fn land_pending(&self, task_id: &str) -> bool {
        let ticket = self.app.services.find::<LandingDesk>().and_then(|desk| desk.status(task_id));
        ticket.is_some_and(|t| matches!(t.phase, LandingPhase::Queued | LandingPhase::Running))
    }
    fn repo_of(&self, task: &Task) -> Result<Option<String>, String> {
        let desk = self.app.services.find::<LandingDesk>().ok_or("the landing desk is not wired")?;
        Ok(desk.delivery_ref(&task.id).map(|found| found.repo_path).or_else(|| desk.host.board_repo_path(&task.project_id)))
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> Option<bool> {
        for name in [format!("refs/heads/{branch}"), format!("refs/remotes/origin/{branch}")] {
            // Not through `run`: a git that never started must not read as "no such branch".
            let run = std::process::Command::new("git").args(["rev-parse", "--verify", "--quiet", &name]).current_dir(repo).output();
            match run.ok()?.status.code() {
                Some(0) => return Some(true),
                Some(1) => {}
                _ => return None,
            }
        }
        Some(false)
    }
    fn on_main(&self, repo: &str, commit: &str) -> Option<bool> {
        use topics_server_worktrees::api::{commit_is_ancestor, published_main_ref};
        let repo = std::path::Path::new(repo);
        commit_is_ancestor(repo, commit, &published_main_ref(repo))
    }
    fn run(&self, argv: &[&str], cwd: &str) -> (i32, String, String) {
        let Some(desk) = self.app.services.find::<LandingDesk>() else { return (1, String::new(), "no runner".into()) };
        let _runtime = self.runtime.enter();
        let out = desk.runner().run(&Command { argv, cwd: Some(cwd), env: &[], stdin: None, timeout: Duration::from_secs(60) });
        (out.code, out.stdout, out.stderr)
    }
}

struct TopicsFacts {
    board: Arc<Board>,
    around: Server,
}

impl Facts for TopicsFacts {
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String> {
        let input = ListTasksInput {
            scope: "project".into(),
            project_id: Some(project_id.into()),
            roots_only: Some(true),
            ..ListTasksInput::default()
        };
        let cards = self.board.read(|svc| svc.list(&input)).map_err(|e| e.to_string())?;
        Ok(cards.into_iter().filter(|t| t.status != "done").map(|t| t.id).collect())
    }

    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        let got = self.board.read(|svc| svc.get(card_id, None)).map_err(|e| e.to_string())?;
        let Some(got) = got else { return Ok(None) };
        let project = got.task.project_id.clone();
        let settings = self.board.read(|svc| svc.get_board_settings(&project)).map_err(|e| e.to_string())?;
        let rules = self
            .around
            .app
            .ctx
            .db
            .read_blocking(|c: &Connection| Ok(read_workflow_rules(c, &project).map_err(|e| e.to_string())))
            .map_err(|e| e.to_string())??;
        let says = BoardSays { settings, review_required: rules.scheduled_review_minutes > 0 };
        Ok(Some(facts_of(&self.around, &got.task, &got.comments, &says)))
    }
}

/// The ledger's tables on this process's one writer.
struct AppStore {
    db: Db,
    runtime: tokio::runtime::Handle,
}

impl Store for AppStore {
    fn with<T: Send + 'static>(&self, work: impl FnOnce(&Ledger) -> rusqlite::Result<T> + Send + 'static) -> Result<T, String> {
        self.runtime.block_on(self.db.write(move |c| work(&Ledger(c)))).map_err(|e| e.to_string())
    }
}

/// `startReconciler`.
pub(super) fn start(app: &Arc<App>) {
    let env = process_env();
    // It asks `gh` about pull requests: quiet mode arms no timer.
    if quiet_skip("card reconciler", &env) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[reconciler] no runtime at start: not armed");
        return;
    };
    let first = Duration::from_millis(boot_timer_delay(FIRST_AFTER_MS, &env) as u64);
    let around = Server { app: app.clone(), runtime: runtime.clone() };
    let role = DispatcherHost { app: app.clone() };
    let pass = Arc::new(Pass {
        store: AppStore { db: app.ctx.db.clone(), runtime: runtime.clone() },
        facts: Arc::new(TopicsFacts { board: app.services.get::<Board>(), around }),
        effects: None,
        // `isThisServerPrimary`: the dispatcher asks the same.
        is_active: Box::new(move || role.is_active()),
        now: Box::new(js::now_ms),
        log: Box::new(|line| eprintln!("{line}")),
        read_timeout: READ_TIMEOUT,
        running: Mutex::new(()),
    });
    runtime.spawn(async move {
        tokio::time::sleep(first).await;
        let mut beat = tokio::time::interval(EVERY);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            beat.tick().await;
            let pass = pass.clone();
            if let Err(error) = tokio::task::spawn_blocking(move || pass.run()).await {
                eprintln!("[reconciler] pass failed: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COMMIT: &str = "cccccccccccccccccccccccccccccccccccccccc";

    struct Fake {
        gh: (i32, String),
        asked: Mutex<Vec<String>>,
    }

    impl Fake {
        fn new(gh: (i32, &str)) -> Fake {
            Fake { gh: (gh.0, gh.1.into()), asked: Mutex::new(vec![]) }
        }
    }

    impl Around for Fake {
        fn turn_alive(&self, _: &str) -> Option<bool> {
            Some(false)
        }
        fn machine_block(&self) -> Option<Option<String>> {
            None
        }
        fn quota_spent_until(&self) -> Option<i64> {
            None
        }
        fn land_pending(&self, _: &str) -> bool {
            false
        }
        fn repo_of(&self, _: &Task) -> Result<Option<String>, String> {
            Ok(Some("/repo".into()))
        }
        fn branch_exists(&self, _: &str, _: &str) -> Option<bool> {
            Some(true)
        }
        fn on_main(&self, _: &str, _: &str) -> Option<bool> {
            Some(false)
        }
        fn run(&self, argv: &[&str], _: &str) -> (i32, String, String) {
            self.asked.lock().unwrap().push(argv.join(" "));
            if argv[0] == "gh" {
                (self.gh.0, self.gh.1.clone(), String::new())
            } else {
                (0, "git@github.com:o/r.git\n".into(), String::new())
            }
        }
    }

    fn in_review() -> Task {
        Task {
            id: "t".into(),
            project_id: "p".into(),
            status: "review".into(),
            delivery_commit: Some(COMMIT.into()),
            delivery_branch: Some("topics/x".into()),
            ..Task::default()
        }
    }

    fn says() -> BoardSays {
        BoardSays { settings: json!({ "autoDispatch": true, "reviewChecks": [] }), review_required: false }
    }

    #[test]
    fn a_green_card_in_review_asks_git_and_github_only_to_read() {
        let around = Fake::new((0, "[]"));
        let f = facts_of(&around, &in_review(), &[], &says());
        assert_eq!(f.holds.question, None);
        assert!(!f.policy.merge_approved && f.policy.dispatch_on);
        assert_eq!(f.pr, Ok(PrFact { state: PrState::None, conflicting: false, behind: false }));
        assert!(f.machine_block.is_err());
        assert_eq!(
            *around.asked.lock().unwrap(),
            [
                "git remote get-url origin",
                "gh pr list --head topics/x --state all --json state,mergeable,mergeStateStatus,headRefOid --limit 10",
            ]
        );
    }

    #[test]
    fn github_not_answering_is_said_and_a_card_not_in_review_is_not_asked_about() {
        let around = Fake::new((1, ""));
        assert_eq!(facts_of(&around, &in_review(), &[], &says()).pr, Err("GitHub did not answer".into()));
        let todo = Task { status: "todo".into(), ..in_review() };
        let f = facts_of(&around, &todo, &[], &says());
        assert_eq!(f.branch, Err(NOT_READ.into()));
    }

    #[test]
    fn checks_and_review_are_read_from_the_bar() {
        let mut t = in_review();
        t.checks_state = Some("fail".into());
        t.checks_commit = Some(COMMIT.into());
        t.checks = Some(json!([{ "cmd": scheduled_review_cmd(COMMIT), "ok": false }, { "cmd": "test", "ok": true }]));
        assert_eq!(checks_of(&t).state, ChecksState::Pass);
        assert_eq!(review_of(&t).state, ReviewState::Reject);
        t.checks = Some(json!([{ "cmd": "test", "ok": false, "notMeasured": true }]));
        assert_eq!(checks_of(&t).state, ChecksState::FailInfra);
    }

    #[test]
    fn an_answer_the_person_left_after_delivery_holds_the_card() {
        let comment = TaskComment {
            author: "user".into(),
            content: "wait".into(),
            kind: "comment".into(),
            created_at: "2026-12-24T10:00:00.000Z".into(),
            ..TaskComment::default()
        };
        let t = Task { review_at: Some("2026-12-24T09:00:00.000Z".into()), ..in_review() };
        let f = facts_of(&Fake::new((0, "[]")), &t, &[comment], &says());
        assert_eq!(f.holds.question.as_deref(), Some("a person wrote on the card after it was delivered"));
    }
}
