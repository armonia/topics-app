//! The Topics side of the reconciler's inputs (`services/reconciler-topics-facts.ts`):
//! card rows, git and GitHub turned into `CardFacts`. READ ONLY. What cannot be
//! read is said so, never guessed.

use topics_server_worktrees::api::WorkOnMain;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::step_owners::{self, LandOwners};
use topics_server_core::js;
use topics_server_landing::auto_merge::{person_spoke_since_review, scheduled_review_cmd, SCHEDULED_REVIEW_PREFIX};
use topics_server_landing::history::carried::OutsideMain;
use topics_server_landing::ports::{ThreadComment, ThreadRules};
use topics_server_review::checks::api::is_held_by_bounce_cap;
use topics_server_shared::shared::workflow;
use topics_server_tasks::pure::{board_questions, comment_author};
use topics_server_tasks::reconciler::{
    same_commit, BranchFact, CardFacts, ChecksFact, ChecksState, Fact, FactsPort, Holds, LandState, Policy, PrFact, PrState, ReadyPull, ReviewCi, ReviewFact,
    ReviewState, Status, TurnState,
};
use topics_server_tasks::{ListTasksInput, Task};

use super::ci::MachineRed;
use super::nocode::read_no_code;
use super::pulls::open_pulls;
use super::Run;
use crate::wire::review_ci::{read_review_ci, Asked};
use crate::wire::shared::SharedPorts;
use crate::wire::tasks::{date_ms, thread, Board};

/// Everything the facts ask their neighbours (`TopicsFactsDeps`).
pub(in crate::wire::tasks) struct Deps {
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
    /// Main already holds what the commit brings, though not the commit itself.
    pub carried: Box<dyn Fn(&str, &str, &str) -> bool + Send + Sync>,
    /// A commit of the branch (or the delivered one) that is not on main.
    pub outside_main: OutsideRead,
    /// The CI of a pull request head, read for a red of the machine.
    pub machine_red: Box<dyn Fn(&str, &str) -> Result<MachineRed, String> + Send + Sync>,
    /// The checkout of a board: where its open pull requests are listed.
    pub board_repo: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// Why the last land of the card did not reach main.
    pub land_failure: Box<dyn Fn(&str) -> Option<String> + Send + Sync>,
    /// What the reconciler's own reviewer said on a commit.
    pub review_fact: Box<dyn Fn(&str, &str) -> Option<ReviewFact> + Send + Sync>,
    /// Why that reviewer left the commit to a person.
    pub review_hold: Box<dyn Fn(&str, &str) -> Option<String> + Send + Sync>,
    pub run: Run,
    /// `outsideOrUndone`: whether the work of a delivered commit is all on main now.
    pub work_on_main: Box<dyn Fn(&str, &str) -> WorkOnMain + Send + Sync>,
}

type OutsideRead = Box<dyn Fn(&str, &str, Option<&str>) -> OutsideMain + Send + Sync>;

impl Deps {
    /// `services/reconciler-topics-effects.ts` asks it again before closing; `Unknown` closes nothing.
    pub fn outside_of(&self, task: &Task) -> OutsideMain {
        let filled = |v: &Option<String>| v.clone().filter(|s| !s.is_empty());
        let (Some(branch), Some(commit)) = (filled(&task.delivery_branch), filled(&task.delivery_commit)) else { return OutsideMain::Unknown };
        match (self.repo_of)(&task.id, &task.project_id) {
            Some(repo) => match (self.outside_main)(&repo, &branch, Some(&commit)) {
                OutsideMain::Nothing => match (self.work_on_main)(&repo, &commit) {
                    WorkOnMain::There => OutsideMain::Nothing,
                    WorkOnMain::Gone => OutsideMain::Commit(commit),
                    WorkOnMain::Unclear => OutsideMain::Unknown,
                },
                found => found,
            },
            None => OutsideMain::Unknown,
        }
    }

    /// The cards of a board with these statuses, in this order.
    pub fn cards_in(&self, project_id: &str, statuses: &[&str]) -> Result<Vec<Task>, String> {
        let list = |status: &&str| {
            let input = ListTasksInput {
                scope: "project".into(),
                project_id: Some(project_id.to_string()),
                roots_only: Some(true),
                status: Some(status.to_string()),
                ..Default::default()
            };
            self.board.read(|svc| svc.list(&input)).map_err(|e| e.message)
        };
        Ok(statuses.iter().map(list).collect::<Result<Vec<_>, _>>()?.into_iter().flatten().collect())
    }
}

/// Open columns only: the closed cards of a board only grow, and none has a next step.
pub(super) const OPEN_COLUMNS: [&str; 4] = ["backlog", "todo", "in_progress", "review"];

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
    fn waits_on_owner(&self, _description: Option<&str>) -> bool {
        false
    }
    fn closes_alone(&self, _labels: &[String], _checks_state: Option<&str>) -> bool {
        false
    }
    fn is_ci_evidence(&self, _cmd: &str) -> bool {
        false
    }
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_thread_speech(comment.kind.as_deref())
    }
    fn is_person_speech(&self, comment: &ThreadComment) -> bool {
        board_questions::is_person_speech(comment.kind.as_deref(), comment.author.as_deref(), comment.quiet)
    }
    fn author_kind(&self, author: Option<&str>) -> String {
        comment_author::comment_author_label(author).kind.as_str().to_string()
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
        return ChecksFact::own(ChecksState::Running, owned("deliveryCommit"));
    }
    if !matches!(state, Some("pass" | "fail")) {
        return ChecksFact::own(ChecksState::Unmeasured, owned("checksCommit"));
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
    ChecksFact::own(state, owned("checksCommit"))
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

pub(in crate::wire::tasks) struct TopicsFacts {
    deps: Arc<Deps>,
    /// A read runs on a plain thread: the ports of the board look for a runtime.
    runtime: Option<tokio::runtime::Handle>,
}

impl TopicsFacts {
    pub fn new(deps: Arc<Deps>) -> Self {
        Self { deps, runtime: tokio::runtime::Handle::try_current().ok() }
    }

    fn pr_of(&self, repo: &str, branch: &str, commit: &str) -> Fact<PrFact> {
        let is = |state: PrState| Fact::Known(PrFact { state, conflicting: false, behind: false, head: None });
        let (code, out, err) = (self.deps.run)(&["git", "remote", "get-url", "origin"], repo);
        // No origin, or not on GitHub: there is no pull request to ask about.
        if code != 0 {
            return if err.to_lowercase().contains("no such remote") { is(PrState::None) } else { Fact::unknown("git did not say where origin is") };
        }
        if !out.to_lowercase().contains("github.com") {
            return is(PrState::None);
        }
        let argv = ["gh", "pr", "list", "--head", branch, "--state", "all", "--json", "state,mergeable,mergeStateStatus,headRefOid", "--limit", "10"];
        let (code, out, _) = (self.deps.run)(&argv, repo);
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
                head: filled(open, "headRefOid").map(str::to_string),
            });
        }
        is(if pulls.iter().any(|p| state(p, "CLOSED")) { PrState::Closed } else { PrState::None })
    }

    fn repo_facts(&self, card_id: &str, t: &Value) -> (Fact<BranchFact>, Fact<PrFact>) {
        let unread = |why: &str| (Fact::unknown(why), Fact::unknown(why));
        let Some(commit) = filled(t, "deliveryCommit").filter(|_| text(t, "status") == Some("review")) else { return unread(NOT_READ) };
        let repo = (self.deps.repo_of)(card_id, text(t, "projectId").unwrap_or(""));
        let (Some(repo), Some(name)) = (repo, filled(t, "deliveryBranch")) else { return unread("the card's repository was not found") };
        let pr = self.pr_of(&repo, name, commit);
        let merged = pr.known().is_some_and(|p| p.state == PrState::Merged);
        (self.branch_of(&repo, name, commit, merged), pr)
    }

    fn branch_of(&self, repo: &str, name: &str, commit: &str, merged: bool) -> Fact<BranchFact> {
        let (Some(exists), Some(ancestor)) = ((self.deps.branch_exists)(repo, name), (self.deps.on_main)(repo, commit)) else {
            return Fact::unknown("git did not answer about the branch");
        };
        let on_main = ancestor || (self.deps.carried)(repo, commit, name);
        // Only a card that looks landed can be closed: ask about the rest of its branch.
        if !on_main && !merged {
            return Fact::Known(BranchFact { exists, on_main, outside: None });
        }
        match (self.deps.outside_main)(repo, name, Some(commit)) {
            OutsideMain::Nothing => Fact::Known(BranchFact { exists, on_main, outside: None }),
            OutsideMain::Commit(sha) => Fact::Known(BranchFact { exists, on_main, outside: Some(sha) }),
            OutsideMain::Unknown => Fact::unknown("cannot tell whether the whole branch is on main"),
        }
    }

    /// The card's own bar, unless the pull request's CI is red for the machine or running again.
    fn checks_fact(&self, t: &Value, pr: &Fact<PrFact>) -> Fact<ChecksFact> {
        let own = checks_of(t);
        let head = pr.known().filter(|p| p.state == PrState::Open).and_then(|p| p.head.as_deref());
        let (Some(head), Some(commit)) = (head, filled(t, "deliveryCommit")) else { return Fact::Known(own) };
        if matches!(own.state, ChecksState::Fail | ChecksState::Running) {
            return Fact::Known(own);
        }
        let Some(repo) = (self.deps.repo_of)(text(t, "id").unwrap_or(""), text(t, "projectId").unwrap_or("")) else { return Fact::Known(own) };
        let ci = |state: ChecksState, attempt: i64| ChecksFact { attempt, head: Some(head.to_string()), ..ChecksFact::own(state, Some(commit.to_string())) };
        match (self.deps.machine_red)(&repo, head) {
            Err(why) => Fact::Unknown(why),
            Ok(MachineRed::None | MachineRed::Running { reruns: 0 }) => Fact::Known(own),
            Ok(MachineRed::Running { reruns }) => Fact::Known(ci(ChecksState::Running, reruns)),
            Ok(MachineRed::Machine { reruns, failed_at, why, .. }) => Fact::Known(ChecksFact { failed_at, why: Some(why), ..ci(ChecksState::FailInfra, reruns) }),
        }
    }

    /// A row of the bar first; else the reconciler's reviewer, running or done.
    fn own_review(&self, card_id: &str, t: &Value) -> ReviewFact {
        let row = review_of(t);
        match filled(t, "deliveryCommit").filter(|_| row.state == ReviewState::None) {
            Some(commit) => (self.deps.review_fact)(card_id, commit).unwrap_or(row),
            None => row,
        }
    }
}

impl TopicsFacts {
    fn review_ci(&self, t: &Value, project_id: &str, pr: &Fact<PrFact>) -> Option<ReviewCi> {
        let Fact::Known(pr) = pr else { return None };
        if pr.state == PrState::Merged {
            return None;
        }
        let (commit, branch) = (filled(t, "deliveryCommit")?, filled(t, "deliveryBranch")?);
        let repo = (self.deps.repo_of)(text(t, "id").unwrap_or(""), project_id)?;
        let since = filled(t, "reviewAt").and_then(date_ms).map(|ms| ms as i64);
        let run = |argv: &[&str], cwd: &str| {
            let (code, out, _) = (self.deps.run)(argv, cwd);
            (code, out)
        };
        Some(read_review_ci(&Asked { repo: &repo, branch, commit, since, now: js::now_ms() }, &run))
    }
}

impl FactsPort for TopicsFacts {
    fn open_cards(&self, project_id: &str) -> Result<Vec<String>, String> {
        Ok(self.deps.cards_in(project_id, &OPEN_COLUMNS)?.into_iter().map(|t| t.id).collect())
    }

    fn open_pulls(&self, project_id: &str) -> Result<Option<Vec<ReadyPull>>, String> {
        let _inside = self.runtime.as_ref().map(tokio::runtime::Handle::enter);
        open_pulls(&self.deps, project_id)
    }

    fn read(&self, card_id: &str) -> Result<Option<CardFacts>, String> {
        let _inside = self.runtime.as_ref().map(tokio::runtime::Handle::enter);
        let got = self
            .deps
            .board
            .read(|svc| {
                let Some(detail) = svc.get(card_id, None)? else { return Ok(None) };
                let settings = svc.get_board_settings(&detail.task.project_id)?;
                Ok(Some((detail, settings)))
            })
            .map_err(|e| e.message)?;
        let Some((detail, settings)) = got else { return Ok(None) };
        let owned = self.deps.board.read(|svc| Ok(card_land_owners(svc.db, card_id, settings["dispatchAutoMerge"] == Value::Bool(true))));
        let land = owned.map_err(|e| e.message)?.map_err(|e| e.to_string())?;
        let owners = &land.owners;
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
        let delivered = filled(&t, "deliveryCommit");
        let run_error = text(&t, "dispatchError").unwrap_or("").trim();
        let question = if workflow::ask_needs_person(&SharedPorts, ask, text(&t, "humanAskClass")) {
            Some(ask.to_string())
        } else if !review && dispatch_state == Some("failed") {
            Some(format!("the attempts are used up: {}", if run_error.is_empty() { "no reason recorded" } else { run_error }))
        } else if (review || in_progress) && thread::agent_ask_in_thread(&comments).is_some() {
            Some("the agent's last word is a question".to_string())
        } else if review && person_spoke_since_review(&Speech, text(&t, "reviewAt"), &speech) {
            Some("a person wrote on the card after it was delivered".to_string())
        } else if review && !run_error.is_empty() {
            Some("the run ended on an error: the delivery may be partial".to_string())
        } else if let Some(why) = delivered.filter(|_| review).and_then(|commit| (self.deps.review_hold)(card_id, commit)).filter(|why| !why.is_empty()) {
            Some(why)
        } else if !review && dispatch_state == Some("needs_input") {
            Some("the card waits for an answer".to_string())
        } else if in_progress && dispatch_state.is_none() {
            Some("a person holds the card: no agent was dispatched".to_string())
        } else {
            None
        };
        let handed_over = match dispatch_state.filter(|_| in_progress) {
            Some("delivered") => Some("delivered, not in review yet"),
            _ if in_progress && filled(&t, "machineId").is_some() => Some("the machine that runs it decides its restart"),
            Some("queued") => Some("waiting for a free seat"),
            Some("waiting") => Some("declared wait"),
            _ => None,
        };

        let intent = text(&t, "autoMergeIntent").unwrap_or("board");
        let visible = t["labels"].as_array().into_iter().flatten().any(|l| text(l, "label") == Some("visibile"));
        let alive = (self.deps.turn_alive)(card_id);
        let block = (self.deps.machine_block)();
        let blocker = &t["blockedBy"];
        let count = |key: &str| t[key].as_i64().unwrap_or(0);
        let (branch, pr) = self.repo_facts(card_id, &t);
        let checks = self.checks_fact(&t, &pr);
        let no_code = (review && delivered.is_none()).then(|| read_no_code(&self.deps, card_id));

        let land_intent = filled(&t, "landIntent");
        // The AI does its part, then a person says yes: no land of this server stands in for that yes.
        let asks_person = land.conflict_asked || [&owners.approval, &owners.work, &owners.review].iter().any(|o| *o == "ai_ask");
        // A card marked "no" never merges by itself, whatever land was asked before the mark.
        let merge_approved = intent != "no"
            && !asks_person
            && (land_intent == Some("human") || (owners.approval == "ai" && (land_intent == Some("auto") || !visible)));

        // An automatic merge needs an independent verdict, so it needs the review (KANBAN-RECON-03).
        // A person who asked for the land does not wait for the scheduled reviewer.
        let review_required = land_intent != Some("human") && ((self.deps.review_required)(&project_id)? || owners.approval != "person");
        let reviewed = if same_commit(land.person_review_ok.as_deref(), delivered) {
            ReviewFact { state: ReviewState::Pass, commit: delivered.map(str::to_string) }
        } else if owners.review == "person" {
            // The AI's verdict does not stand in for a review somebody left to a person.
            ReviewFact { state: ReviewState::None, commit: None }
        } else {
            self.own_review(card_id, &t)
        };
        // Asked only while a reviewer is about to start: GitHub is not polled for a card already reviewed.
        let review_ci =
            (review_required && owners.review != "person" && reviewed.state == ReviewState::None).then(|| self.review_ci(&t, &project_id, &pr)).flatten();

        Ok(Some(CardFacts {
            card_id: card_id.to_string(),
            status,
            archived: t["archived"] == Value::Bool(true),
            round: count("dispatchAttempts"),
            commit: text(&t, "deliveryCommit").map(str::to_string),
            holds: Holds {
                taken: land.held,
                question,
                bounce_cap: is_held_by_bounce_cap(text(&t, "description")),
                deferred_until: filled(&t, "dispatchDeferredUntil").and_then(date_ms).map(|ms| ms as i64),
                blocked: blocker.is_object() && text(blocker, "status") != Some("done") && blocker["archived"] != Value::Bool(true),
                open_steps: count("subtaskCount") > count("subtaskDoneCount"),
                handed_over: handed_over.map(str::to_string),
            },
            policy: Policy {
                dispatch_on: settings["autoDispatch"] == Value::Bool(true) && settings["dispatchPaused"] != Value::Bool(true),
                checks_declared: settings["reviewChecks"].as_array().is_some_and(|c| !c.is_empty()),
                review_required,
                merge_approved,
                land_requested: merge_approved && land_intent.is_some(),
                owners: owners.clone(),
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
            quota: Fact::Known((self.deps.quota_spent_until)()),
            branch,
            pr,
            checks,
            no_code,
            review_ci,
            review: Fact::Known(reviewed),
            land: Fact::Known(if (self.deps.land_pending)(card_id) || (review && text(&t, "stage") == Some("ci")) {
                LandState::Queued
            } else {
                LandState::Idle
            }),
            conflict_stuck: same_commit(text(&t["ownership"], "conflictStuckCommit"), delivered),
            land_failure: (self.deps.land_failure)(card_id),
            project_id,
        }))
    }
}

/// `landOwners`; where the tables do not exist the card's own intent is all there is.
fn card_land_owners(db: &Connection, card_id: &str, auto_merge: bool) -> rusqlite::Result<LandOwners> {
    match step_owners::land_owners(db, card_id, auto_merge)? {
        Some(found) => Ok(found),
        None => Ok(LandOwners { owners: step_owners::card_owners(db, card_id, auto_merge)?, ..LandOwners::default() }),
    }
}
