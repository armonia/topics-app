//! The card reconciler next to today's code (`boot/reconciler.ts`) and the Topics
//! side of its inputs (`services/reconciler-topics-facts.ts`): card rows, git and
//! GitHub turned into `CardFacts`. READ ONLY: no `effects` port is handed in,
//! whatever a board's mode says. What cannot be read is said so, never guessed.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::js;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_landing::auto_merge::{person_spoke_since_review, scheduled_review_cmd, SCHEDULED_REVIEW_PREFIX};
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{Command, Runner, ThreadComment, ThreadRules};
use topics_server_review::checks::api::is_held_by_bounce_cap;
use topics_server_review::checks::gate::ChecksGate;
use topics_server_shared::api::process_env;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_shared::shared::workflow;
use topics_server_tasks::pure::comment_author;
use topics_server_tasks::reconciler::{
    same_commit, BranchFact, CardFacts, ChecksFact, ChecksState, Fact, FactsPort, Holds, LandState, Policy, PrFact, PrState,
    ReadyPull, ReconcilerPass, ReviewCi, ReviewFact, ReviewState, Status, TurnState, READ_TIMEOUT_MS,
};
use topics_server_core::step_owners;
use topics_server_tasks::side::cards::workflow::read_workflow_rules;
use topics_server_tasks::ListTasksInput;

use super::open_pulls::{ready_pulls, Card};
use super::{date_ms, thread, Board};
use crate::wire::capacity::ResourceBlock;
use crate::wire::landing::LandingDesk;
use crate::wire::review_ci::{read_review_ci, Asked};
use crate::wire::shared::SharedPorts;
use crate::App;

/// The pace of today's own review sweep: each pass may ask GitHub once per card in review.
const EVERY: Duration = Duration::from_secs(10 * 60);
const FIRST_MS: f64 = 2.0 * 60_000.0;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// A read-only git or gh command: exit code, stdout, stderr.
pub(super) type Run = Box<dyn Fn(&[&str], &str) -> (i32, String, String) + Send + Sync>;

/// Everything the facts ask their neighbours (`TopicsFactsDeps`).
pub(super) struct Deps {
    pub board: Arc<Board>,
    pub review_required: Box<dyn Fn(&str) -> Result<bool, String> + Send + Sync>,
    /// An agent turn or a check round is running on the card; `None` = cannot tell.
    pub turn_alive: Box<dyn Fn(&str) -> Option<bool> + Send + Sync>,
    /// Why no new agent can start now; outer `None` = the gauge is not there to ask.
    pub machine_block: Box<dyn Fn() -> Option<Option<String>> + Send + Sync>,
    pub quota_spent_until: Box<dyn Fn() -> Option<i64> + Send + Sync>,
    pub land_pending: Box<dyn Fn(&str) -> bool + Send + Sync>,
    pub repo_of: Box<dyn Fn(&str, &str) -> Option<String> + Send + Sync>,
    pub branch_exists: Box<dyn Fn(&str, &str) -> Option<bool> + Send + Sync>,
    pub on_main: Box<dyn Fn(&str, &str) -> Option<bool> + Send + Sync>,
    pub run: Run,
}

/// How the thread of a card is read for "a person wrote after the delivery".
struct Speech;

impl ThreadRules for Speech {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool {
        workflow::ask_needs_person(&SharedPorts, text, class)
    }
    fn agent_asks(&self, _thread: &[ThreadComment]) -> bool {
        false
    }
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool {
        is_held_by_bounce_cap(description)
    }
    fn closes_alone(&self, _labels: &[String], _checks_state: Option<&str>) -> bool {
        false
    }
    fn is_ci_evidence(&self, _cmd: &str) -> bool {
        false
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        !matches!(comment.kind.as_deref(), Some("service" | "status" | "review-note"))
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        comment_author::comment_author_label(comment.author.as_deref()).kind == "user"
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.to_string()
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn filled<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    text(value, key).filter(|s| !s.is_empty())
}

fn check_rows(task: &Value) -> &[Value] {
    task["checks"].as_array().map_or(&[], Vec::as_slice)
}

fn checks_of(t: &Value) -> ChecksFact {
    let owned = |key: &str| text(t, key).map(str::to_string);
    let state = text(t, "checksState");
    if state == Some("running") {
        return ChecksFact { state: ChecksState::Running, commit: owned("deliveryCommit"), attempt: 0 };
    }
    if !matches!(state, Some("pass" | "fail")) {
        return ChecksFact { state: ChecksState::Unmeasured, commit: owned("checksCommit"), attempt: 0 };
    }
    // The reviewer writes its verdict as a row of the bar: it is read as the review, not as a check.
    let rows = check_rows(t);
    let red: Vec<&Value> = rows
        .iter()
        .filter(|c| c["ok"] != Value::Bool(true) && !text(c, "cmd").unwrap_or("").starts_with(SCHEDULED_REVIEW_PREFIX))
        .collect();
    let state = if state == Some("pass") || (!rows.is_empty() && red.is_empty()) {
        ChecksState::Pass
    } else if !red.is_empty() && red.iter().all(|c| c["notMeasured"] == Value::Bool(true)) {
        ChecksState::FailInfra
    } else {
        ChecksState::Fail
    };
    ChecksFact { state, commit: owned("checksCommit"), attempt: 0 }
}

fn review_of(t: &Value) -> ReviewFact {
    let Some(commit) = filled(t, "deliveryCommit") else { return ReviewFact { state: ReviewState::None, commit: None } };
    let cmd = scheduled_review_cmd(commit);
    match check_rows(t).iter().find(|c| text(c, "cmd") == Some(cmd.as_str())) {
        Some(row) => ReviewFact {
            state: if row["ok"] == Value::Bool(true) { ReviewState::Pass } else { ReviewState::Reject },
            commit: Some(commit.to_string()),
        },
        None => ReviewFact { state: ReviewState::None, commit: None },
    }
}

const NOT_READ: &str = "not read for a card in this state";

pub(super) struct TopicsFacts(pub(super) Deps);

impl TopicsFacts {
    fn pr_of(&self, repo: &str, branch: &str, commit: &str) -> Fact<PrFact> {
        let is = |state: PrState| Fact::Known(PrFact { state, conflicting: false, behind: false });
        let (code, out, err) = (self.0.run)(&["git", "remote", "get-url", "origin"], repo);
        // No origin, or not on GitHub: there is no pull request to ask about.
        if code != 0 {
            return if err.to_lowercase().contains("no such remote") { is(PrState::None) } else { Fact::unknown("git did not say where origin is") };
        }
        if !out.to_lowercase().contains("github.com") {
            return is(PrState::None);
        }
        let argv = ["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "state,mergeable,mergeStateStatus,headRefOid", "--limit", "10"];
        let (code, out, _) = (self.0.run)(&argv, repo);
        if code != 0 {
            return Fact::unknown("GitHub did not answer");
        }
        let pulls: Vec<Value> = match serde_json::from_str(&out) {
            Ok(pulls) => pulls,
            Err(error) => return Fact::unknown(error.to_string()),
        };
        let state = |p: &Value, wanted: &str| text(p, "state") == Some(wanted);
        if pulls.iter().any(|p| state(p, "MERGED") && same_commit(text(p, "headRefOid"), Some(commit))) {
            return is(PrState::Merged);
        }
        if let Some(open) = pulls.iter().find(|p| state(p, "OPEN")) {
            if text(open, "mergeable") == Some("UNKNOWN") {
                return Fact::unknown("GitHub is still computing whether the pull request merges");
            }
            return Fact::Known(PrFact {
                state: PrState::Open,
                conflicting: text(open, "mergeable") == Some("CONFLICTING"),
                behind: text(open, "mergeStateStatus") == Some("BEHIND"),
            });
        }
        is(if pulls.iter().any(|p| state(p, "CLOSED")) { PrState::Closed } else { PrState::None })
    }

    fn repo_facts(&self, card_id: &str, t: &Value) -> (Fact<BranchFact>, Fact<PrFact>) {
        let unread = |why: &str| (Fact::unknown(why), Fact::unknown(why));
        let Some(commit) = filled(t, "deliveryCommit").filter(|_| text(t, "status") == Some("review")) else { return unread(NOT_READ) };
        let repo = (self.0.repo_of)(card_id, text(t, "projectId").unwrap_or(""));
        let (Some(repo), Some(name)) = (repo, filled(t, "deliveryBranch")) else { return unread("the card's repository was not found") };
        let branch = match ((self.0.branch_exists)(&repo, name), (self.0.on_main)(&repo, commit)) {
            (Some(exists), Some(on_main)) => Fact::Known(BranchFact { exists, on_main }),
            _ => Fact::unknown("git did not answer about the branch"),
        };
        (branch, self.pr_of(&repo, name, commit))
    }
}

impl TopicsFacts {
    fn review_ci(&self, t: &Value, project_id: &str, pr: &Fact<PrFact>) -> Option<ReviewCi> {
        let Fact::Known(pr) = pr else { return None };
        if pr.state == PrState::Merged {
            return None;
        }
        let (commit, branch) = (filled(t, "deliveryCommit")?, filled(t, "deliveryBranch")?);
        let repo = (self.0.repo_of)(text(t, "id").unwrap_or(""), project_id)?;
        let since = filled(t, "reviewAt").and_then(date_ms).map(|ms| ms as i64);
        let run = |argv: &[&str], cwd: &str| {
            let (code, out, _) = (self.0.run)(argv, cwd);
            (code, out)
        };
        Some(read_review_ci(&Asked { repo: &repo, branch, commit, since, now: js::now_ms() }, &run))
    }
}

impl FactsPort for TopicsFacts {
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String> {
        let input = ListTasksInput { scope: "project".into(), project_id: Some(project_id.to_string()), roots_only: Some(true), ..Default::default() };
        let cards = self.0.board.read(|svc| svc.list(&input)).map_err(|e| e.message)?;
        Ok(cards.into_iter().filter(|t| t.status != "done").map(|t| t.id).collect())
    }

    fn ready_pulls(&self, project_id: &str) -> Option<Vec<ReadyPull>> {
        let Some(repo) = (self.0.repo_of)("", project_id) else { return Some(Vec::new()) };
        let input = ListTasksInput { scope: "project".into(), project_id: Some(project_id.to_string()), roots_only: Some(true), ..Default::default() };
        let cards = self.0.board.read(|svc| svc.list(&input)).map_err(|e| eprintln!("[reconciler] cards of {project_id} not read: {}", e.message)).ok()?;
        // A done card is no longer looked at: only an open one carries its request.
        let open: Vec<Card> = cards.into_iter().filter(|t| t.status != "done").map(|t| Card { id: t.id, branch: t.delivery_branch }).collect();
        ready_pulls(&self.0.run, &repo, &open)
    }

    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        let got = self
            .0
            .board
            .read(|svc| {
                let Some(detail) = svc.get(card_id, None)? else { return Ok(None) };
                let settings = svc.get_board_settings(&detail.task.project_id)?;
                Ok(Some((detail, settings)))
            })
            .map_err(|e| e.message)?;
        let Some((detail, settings)) = got else { return Ok(None) };
        let auto_merge_on = serde_json::to_value(&settings).map_err(|e| e.to_string())?["dispatchAutoMerge"] == Value::Bool(true);
        let owners = self.0.board.read(|svc| Ok(step_owners::land_owners(svc.db, card_id, auto_merge_on))).map_err(|e| e.message)?.map_err(|e| e.to_string())?.unwrap_or_default();
        let t = serde_json::to_value(&detail.task).map_err(|e| e.to_string())?;
        let comments = serde_json::to_value(&detail.comments).map_err(|e| e.to_string())?;
        let speech: Vec<ThreadComment> = detail
            .comments
            .iter()
            .map(|c| ThreadComment {
                author: Some(c.author.clone()),
                content: c.content.clone(),
                kind: Some(c.kind.clone()),
                created_at: Some(c.created_at.clone()),
                quiet: c.quiet,
            })
            .collect();

        let status = text(&t, "status").and_then(Status::parse).ok_or("a card in an unknown status")?;
        let project_id = text(&t, "projectId").unwrap_or("").to_string();
        let review = status == Status::Review;
        let in_progress = status == Status::InProgress;
        let dispatch_state = filled(&t, "dispatchState");

        let ask = text(&t, "humanAsk").unwrap_or("");
        let question = if owners.held {
            Some("a person took the card".to_string())
        } else if workflow::ask_needs_person(&SharedPorts, ask, text(&t, "humanAskClass")) {
            Some(ask.to_string())
        } else if (review || in_progress) && thread::agent_ask_in_thread(&comments).is_some() {
            Some("the agent's last word is a question".to_string())
        } else if review && person_spoke_since_review(&Speech, text(&t, "reviewAt"), &speech) {
            Some("a person wrote on the card after it was delivered".to_string())
        } else if review && !text(&t, "dispatchError").unwrap_or("").trim().is_empty() {
            Some("the run ended on an error: the delivery may be partial".to_string())
        } else if !review && dispatch_state == Some("needs_input") {
            Some("the card waits for an answer".to_string())
        } else if in_progress && dispatch_state.is_none() {
            Some("a person holds the card: no agent was dispatched".to_string())
        } else {
            None
        };

        let intent = text(&t, "autoMergeIntent").unwrap_or("board");
        let visible = t["labels"].as_array().into_iter().flatten().any(|l| text(l, "label") == Some("visibile"));
        let alive = (self.0.turn_alive)(card_id);
        let block = (self.0.machine_block)();
        let blocker = &t["blockedBy"];
        let count = |key: &str| t[key].as_i64().unwrap_or(0);
        let (branch, pr) = self.repo_facts(card_id, &t);
        let auto_merge = settings["dispatchAutoMerge"] == Value::Bool(true);

        let review_required = (self.0.review_required)(&project_id)?;
        let reviewed = review_of(&t);
        // Asked only while a reviewer is about to start: GitHub is not polled for a card already reviewed.
        let review_ci = (review_required && owners.owners.review.as_str() != "person" && reviewed.state == ReviewState::None)
            .then(|| self.review_ci(&t, &project_id, &pr))
            .flatten();

        Ok(Some(CardFacts {
            card_id: card_id.to_string(),
            status,
            archived: t["archived"] == Value::Bool(true),
            round: count("dispatchAttempts"),
            commit: text(&t, "deliveryCommit").map(str::to_string),
            holds: Holds {
                question,
                bounce_cap: is_held_by_bounce_cap(text(&t, "description")),
                deferred_until: filled(&t, "dispatchDeferredUntil").and_then(date_ms).map(|ms| ms as i64),
                blocked: blocker.is_object() && text(blocker, "status") != Some("done") && blocker["archived"] != Value::Bool(true),
                open_steps: count("subtaskCount") > count("subtaskDoneCount"),
            },
            policy: Policy {
                dispatch_on: settings["autoDispatch"] == Value::Bool(true) && settings["dispatchPaused"] != Value::Bool(true),
                checks_declared: settings["reviewChecks"].as_array().is_some_and(|c| !c.is_empty()),
                review_required,
                // Where the AI does its part and then asks a person, no land of this server stands in for the yes.
                merge_approved: intent != "no"
                    && intent != "ai_ask"
                    && !owners.held
                    && !owners.conflict_asked
                    && [&owners.owners.approval, &owners.owners.work, &owners.owners.review].iter().all(|o| o.as_str() != "ai_ask")
                    && (filled(&t, "landIntent").is_some() || ((intent == "yes" || auto_merge) && owners.owners.approval != "person" && !visible)),
            },
            turn: match alive {
                Some(true) => Fact::Known(TurnState::Live),
                Some(false) => Fact::Known(TurnState::None),
                None => Fact::unknown("no liveness answer"),
            },
            machine: match block {
                Some(block) => Fact::Known(block),
                None => Fact::unknown("the resource gauge is not ready"),
            },
            quota: Fact::Known((self.0.quota_spent_until)()),
            branch,
            pr,
            checks: Fact::Known(checks_of(&t)),
            review_ci,
            review: Fact::Known(reviewed),
            land: Fact::Known(if (self.0.land_pending)(card_id) || (review && text(&t, "stage") == Some("ci")) {
                LandState::Queued
            } else {
                LandState::Idle
            }),
            project_id,
        }))
    }
}

fn topics_deps(app: &Arc<App>) -> Deps {
    let a = || app.clone();
    let board = app.services.get::<Board>();
    let run = |app: Arc<App>| {
        move |argv: &[&str], cwd: &str| match app.services.find::<LandingDesk>() {
            Some(desk) => {
                let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
                let out = desk.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: COMMAND_TIMEOUT, ..Command::default() });
                (out.code, out.stdout, out.stderr)
            }
            None => (127, String::new(), "not wired: server-landing (no runner)".to_string()),
        }
    };
    let exists = run(a());
    Deps {
        board,
        review_required: {
            let app = a();
            Box::new(move |project| {
                let project = project.to_string();
                app.ctx
                    .db
                    .read_blocking(move |db| Ok(read_workflow_rules(db, &project).map(|r| r.scheduled_review_minutes > 0)))
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.message)
            })
        },
        turn_alive: {
            let app = a();
            Box::new(move |task| {
                let checking = app.services.find::<ChecksGate>().is_some_and(|gate| gate.is_running(task));
                // Without a dispatcher nothing is launched by this process.
                Some(checking || app.services.find::<Dispatcher>().is_some_and(|d| d.is_in_flight(task)))
            })
        },
        machine_block: {
            let app = a();
            Box::new(move || {
                let gauge = app.services.find::<ResourceBlock>()?;
                Some(gauge.verdict(&ResourceBlock::preview_hold()).reason)
            })
        },
        quota_spent_until: {
            let app = a();
            Box::new(move || {
                let holds = app.services.find::<ProviderHolds>()?;
                holds.provider_hold(holds.now(), None).map(|h| h.until_ms as i64)
            })
        },
        land_pending: {
            let app = a();
            Box::new(move |task| {
                let ticket = app.services.find::<LandingDesk>().and_then(|desk| desk.status(task));
                let phase = serde_json::to_value(ticket).unwrap_or(Value::Null);
                matches!(text(&phase, "phase"), Some("queued" | "running"))
            })
        },
        repo_of: {
            let app = a();
            Box::new(move |task, project| {
                let desk = app.services.find::<LandingDesk>()?;
                desk.delivery_ref(task).map(|found| found.repo_path).or_else(|| desk.host.board_repo_path(project))
            })
        },
        branch_exists: Box::new(move |repo, branch| {
            for reference in [format!("refs/heads/{branch}"), format!("refs/remotes/origin/{branch}")] {
                let (code, _, err) = exists(&["git", "rev-parse", "--verify", "--quiet", &reference], repo);
                match code {
                    0 => return Some(true),
                    // A git that never started says why: it must not read as "no such branch".
                    1 if err.trim().is_empty() => {}
                    _ => return None,
                }
            }
            Some(false)
        }),
        on_main: Box::new(|repo, commit| {
            let repo = Path::new(repo);
            topics_server_worktrees::api::commit_is_ancestor(repo, commit, &topics_server_worktrees::api::published_main_ref(repo))
        }),
        run: Box::new(run(a())),
    }
}

/// `startReconciler`.
pub(super) fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    // It asks `gh` about pull requests: quiet mode arms no timer.
    if quiet_skip("card reconciler", &process_env()) {
        return;
    }
    let active = app.clone();
    let pass = Arc::new(ReconcilerPass {
        db: app.ctx.db.clone(),
        facts: Arc::new(TopicsFacts(topics_deps(app))),
        effects: None,
        // Only the primary server reconciles.
        is_active: Box::new(move || active.services.find::<PrimaryRole>().is_none_or(|role| role.is_primary())),
        now: Box::new(js::now_ms),
        log: Box::new(|line| eprintln!("{line}")),
        read_timeout_ms: READ_TIMEOUT_MS,
        running: Mutex::default(),
    });
    let first = Duration::from_millis(boot_timer_delay(FIRST_MS, &process_env()) as u64);
    let beat = move |pass: Arc<ReconcilerPass>| async move {
        if let Err(error) = tokio::task::spawn_blocking(move || pass.run()).await {
            eprintln!("[reconciler] pass failed: {error}");
        }
    };
    let (once, run_once) = (pass.clone(), beat.clone());
    runtime.spawn(async move {
        tokio::time::sleep(first).await;
        run_once(once).await;
    });
    runtime.spawn(async move {
        let mut every = tokio::time::interval(EVERY);
        every.tick().await;
        loop {
            every.tick().await;
            beat(pass.clone()).await;
        }
    });
}
