//! The host of the conflict step (`server-review::conflict`), and the doors
//! that lead to it: the review sweep and the land that met a conflict.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{js, step_owners};
use topics_server_landing::auto_merge::{normalize_patch, run_repo_script};
use topics_server_landing::ports::flow::LandConflict;
use topics_server_landing::ports::{Command, Runner as _};
use topics_server_review::api::ci as ci_api;
use topics_server_review::checks::api::is_held_by_bounce_cap;
use topics_server_review::conflict::{ConflictCard, ConflictHost, Conflicts, GitOut, LogRow, Plan, SendBack, Span};
use topics_server_shared::services::red_bounce;
use topics_server_tasks::AddCommentArgs;

use super::super::review::ReviewHost;
use super::super::shared::SharedPorts;
use super::flow::Host;

/// Send backs planned for a land, waiting for the board to take or refuse them.
static PLANNED: LazyLock<Mutex<HashMap<String, Box<SendBack>>>> = LazyLock::new(Default::default);

fn said<T: Default>(what: &str, result: Result<T, String>) -> T {
    result.unwrap_or_else(|error| {
        eprintln!("[conflict-step] {what}: {error}");
        T::default()
    })
}

fn comment_of(comment: &Value) -> red_bounce::RedBounceComment {
    let text = |key: &str| comment[key].as_str().map(str::to_string);
    red_bounce::RedBounceComment { author: text("author"), kind: text("kind"), origin: text("origin"), content: text("content").unwrap_or_default() }
}

impl Host {
    fn step(&self) -> Conflicts {
        Conflicts::new(Arc::new(self.clone()))
    }

    fn write(&self, what: &str, change: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<()>) {
        said(what, self.app().and_then(|app| app.ctx.db.write_blocking(change).map_err(|e| e.to_string())));
    }

    fn publish_card(&self, task_id: &str) {
        let Ok(app) = self.app() else { return };
        let id = task_id.to_string();
        let found = self.change(move |svc| svc.get(&id, None)).map(|d| d.and_then(|d| serde_json::to_value(d).ok()));
        let Ok(Some(detail)) = found else { return };
        app.ctx.events.publish(json!({ "type": "task:updated", "projectId": detail["task"]["projectId"], "task": detail["task"] }));
    }

    fn conflict_owner(&self, project_id: &str, task_id: &str) -> Result<String, String> {
        let id = project_id.to_string();
        let settings = said("board settings", self.change(move |svc| svc.get_board_settings(&id)).map(|s| serde_json::to_value(s).ok()));
        let auto_merge = settings.is_some_and(|s| s["dispatchAutoMerge"] == true);
        self.read(|db| step_owners::card_owners(db, task_id, auto_merge).map(|o| o.conflict))
    }

    fn barred(&self, task_id: &str) -> bool {
        // Owners that cannot be read bar the card: nothing automatic runs on a guess.
        self.read(|db| step_owners::agent_barred(db, task_id)).unwrap_or(true)
    }

    fn mark_by_ai(&self, task_id: &str) {
        self.write("conflict_by_ai", |db| step_owners::log_step(db, task_id, "conflict_by_ai", Some("ai_ask"), None, &js::iso_time(js::now_ms())));
    }

    /// The send back just refused met one of the two caps.
    fn capped_out(&self, task_id: &str) -> bool {
        let Some(card) = self.card(task_id).filter(|c| c.status == "review") else { return false };
        let description = self.read(|db| db.query_row("SELECT description FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<String>>(0)));
        if is_held_by_bounce_cap(description.ok().flatten().as_deref()) {
            return true;
        }
        let thread: Vec<red_bounce::RedBounceComment> = card.comments.iter().map(comment_of).collect();
        red_bounce::bounces_since_human(&SharedPorts, &thread) >= red_bounce::MAX_AUTO_BOUNCES
    }

    /// `returnConflict`: a delivery in review that does not merge goes back to
    /// its author. `true` when the card moved.
    pub(crate) async fn return_conflict(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let Some(card) = self.card(task_id).filter(|c| c.status == "review") else { return Ok(false) };
        if self.turn_may_be_live(task_id) || self.assigned_session_is_live(task_id) {
            return Ok(false);
        }
        let owner = self.conflict_owner(project_id, task_id)?;
        // `conflict = person`: nothing automatic, the card only says it is theirs.
        if owner == "person" || self.barred(task_id) {
            self.mark_for_person(task_id, card.delivery_commit.as_deref().unwrap_or_default());
            return Ok(false);
        }
        let step = self.step();
        let send = match step.plan(task_id, Vec::new(), false).await {
            Plan::Refreshed => return Ok(true),
            Plan::Send(send) => send,
            Plan::Exhausted => return Ok(false),
            Plan::Wait(why) => {
                eprintln!("[conflict-step] {task_id}: {why}");
                return Ok(false);
            }
        };
        // A card already asking a person something is refused for that, not for a cap.
        let asking = self.read(|db| db.query_row("SELECT TRIM(COALESCE(human_ask, '')) <> '' FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, bool>(0)))?;
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| "the CI phase is not wired".to_string())?;
        if !phase.bounce_with_reason(project_id, task_id, &send.message, ci_api::BounceAs::Red).await {
            if !asking && self.capped_out(task_id) {
                step.capped(&send);
            }
            return Ok(false);
        }
        step.sent(&send).await;
        if owner == "ai_ask" {
            self.mark_by_ai(task_id);
        }
        Ok(true)
    }

    /// What the land does with the conflict it met, before it moves the card.
    pub(super) fn plan_land_conflict(&self, project_id: &str, task_id: &str, files: &[String], commit: Option<&str>) -> LandConflict {
        let status = self.card(task_id).map(|c| c.status).unwrap_or_default();
        let owner = said("owners", self.conflict_owner(project_id, task_id));
        if owner == "person" || self.barred(task_id) {
            self.mark_for_person(task_id, commit.unwrap_or_default());
            return LandConflict::Person;
        }
        // A merge can start from `done` too: a card the machine closed gets the same step.
        let step = self.step();
        let files = files.to_vec();
        let plan = if status == "review" || status == "done" {
            said("plan", self.wait(async { step.plan(task_id, files, true).await }).map(Some))
        } else {
            None
        };
        if matches!(plan, Some(Plan::Refreshed | Plan::Exhausted)) {
            return LandConflict::Held;
        }
        if owner == "ai_ask" {
            self.mark_by_ai(task_id);
        }
        match plan {
            Some(Plan::Send(send)) => {
                let message = send.message.clone();
                if let Ok(mut planned) = PLANNED.lock() {
                    planned.insert(task_id.to_string(), send);
                }
                LandConflict::Send(message)
            }
            _ => LandConflict::Unknown,
        }
    }

    /// The board took (`true`) or refused the send back planned by the land.
    pub(super) fn answer_land_conflict(&self, task_id: &str, taken: bool) {
        let Some(send) = PLANNED.lock().ok().and_then(|mut planned| planned.remove(task_id)) else { return };
        let step = self.step();
        if !taken {
            return step.capped(&send);
        }
        said("sent", self.wait(async { step.sent(&send).await }));
    }

    /// A card back in review: the earlier yes and the pull request are settled
    /// before anything lands it. `true` = the card changed.
    pub(super) fn settle_conflict(&self, project_id: &str, task_id: &str) -> bool {
        // Nearly every card never met a conflict: one read and nothing more.
        if self.log_rows(task_id, "conflict_round").is_empty() || self.turn_may_be_live(task_id) || self.barred(task_id) {
            return false;
        }
        let commit = self.card(task_id).and_then(|c| c.delivery_commit).unwrap_or_default();
        let waits = self.read(|db| step_owners::approval_is_persons(db, task_id)).unwrap_or(true)
            && self.review_ok(task_id).is_none_or(|ok| ok != commit);
        let no_merge = self.read(|db| db.query_row("SELECT auto_merge_intent = 'no' FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<bool>>(0)));
        if waits && !(no_merge.ok().flatten() == Some(true) && self.conflict_owner(project_id, task_id).is_ok_and(|o| o != "person")) {
            return false;
        }
        let step = self.step();
        said("settle", self.wait(async { step.settle(task_id).await }))
    }
}

#[async_trait]
impl ConflictHost for Host {
    async fn git(&self, cwd: &str, args: Vec<String>, span: Span) -> GitOut {
        let limit = Duration::from_secs(match span {
            Span::Query => 30,
            Span::Write => 120,
            Span::Long => 300,
        });
        let failed = || GitOut { code: -1, stdout: String::new(), stderr: "git was not run".into() };
        let Ok(desk) = self.desk() else { return failed() };
        let runner = desk.host.runner.clone();
        let cwd = cwd.to_string();
        tokio::task::spawn_blocking(move || {
            let mut argv = vec!["git"];
            argv.extend(args.iter().map(String::as_str));
            let out = runner.run(&Command { argv: &argv, cwd: Some(&cwd), timeout: limit, ..Command::default() });
            GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr }
        })
        .await
        .unwrap_or_else(|_| failed())
    }

    fn card(&self, task_id: &str) -> Option<ConflictCard> {
        let id = task_id.to_string();
        let detail = said("card", self.change(move |svc| svc.get(&id, None)).map(|d| d.and_then(|d| serde_json::to_value(d).ok())))?;
        let task = &detail["task"];
        let text = |key: &str| task[key].as_str().filter(|v| !v.is_empty()).map(str::to_string);
        let at = self.read(|db| db.query_row("SELECT land_intent_at FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<String>>(0)).optional());
        Some(ConflictCard {
            id: text("id")?,
            text: text("text").unwrap_or_default(),
            status: text("status").unwrap_or_default(),
            delivery_branch: text("deliveryBranch"),
            delivery_commit: text("deliveryCommit"),
            past_branches: task["pastDeliveryBranches"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
            land_intent: text("landIntent"),
            land_intent_at: at.ok().flatten().flatten(),
            comments: detail["comments"].as_array().cloned().unwrap_or_default(),
        })
    }

    fn repo_of(&self, task_id: &str) -> Option<String> {
        self.desk().ok()?.delivery_ref(task_id).map(|found| found.repo_path)
    }

    fn scratch_dir(&self) -> Result<PathBuf, String> {
        let dir = std::env::temp_dir().join("topics-realign");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }

    async fn regenerate(&self, cwd: &str) -> bool {
        let Ok(desk) = self.desk() else { return false };
        let cwd = cwd.to_string();
        tokio::task::spawn_blocking(move || {
            let host = &desk.host;
            run_repo_script(host.runner.as_ref(), host, &cwd, &["scripts/gen-migrations-manifest.ts"]).is_ok_and(|out| out.code == 0)
        })
        .await
        .unwrap_or(false)
    }

    fn normalize_patch(&self, diff: &str) -> Option<String> {
        normalize_patch(diff)
    }

    fn log_rows(&self, task_id: &str, step: &str) -> Vec<LogRow> {
        let rows = self.read(|db| step_owners::step_log(db, task_id, step));
        said("log", rows.map(|rows| rows.into_iter().map(|r| LogRow { owner: r.owner, quote: r.quote, at: r.at }).collect()))
    }

    fn log(&self, task_id: &str, step: &str, owner: Option<&str>, quote: &str) {
        self.write(step, |db| step_owners::log_step(db, task_id, step, owner, Some(quote), &js::iso_time(js::now_ms())));
    }

    fn mark_for_person(&self, task_id: &str, commit: &str) {
        self.write("conflict_waiting", |db| step_owners::mark_conflict_for_person(db, task_id, Some(commit), &js::iso_time(js::now_ms())).map(|_| ()));
        self.publish_card(task_id);
    }

    fn review_ok(&self, task_id: &str) -> Option<String> {
        said("review ok", self.read(|db| step_owners::review_ok_commit(db, task_id)))
    }

    fn set_review_ok(&self, task_id: &str, commit: &str) {
        self.write("review ok", |db| step_owners::set_review_ok(db, task_id, commit, &js::iso_time(js::now_ms())));
    }

    fn card_of_commit(&self, sha: &str) -> Option<(String, String)> {
        said("card of commit", self.read(|db| db.query_row("SELECT id, text FROM tasks WHERE delivery_commit = ? LIMIT 1", [sha], |r| Ok((r.get(0)?, r.get(1)?))).optional()))
    }

    fn set_land_intent(&self, task_id: &str, who: Option<&str>) {
        let now = js::iso_time(js::now_ms());
        self.write("land intent", |db| {
            match who {
                None => db.execute(
                    "UPDATE tasks SET land_intent = NULL, land_intent_at = NULL, land_intent_commit = NULL, stage = CASE WHEN stage = 'ci' THEN NULL ELSE stage END, updated_at = ? WHERE id = ?",
                    [now.as_str(), task_id],
                ),
                // A person's decision is never downgraded to the machine's.
                Some(who) => db.execute(
                    "UPDATE tasks SET land_intent = CASE WHEN land_intent = 'human' THEN 'human' ELSE ? END, land_intent_at = COALESCE(land_intent_at, ?), land_intent_commit = delivery_commit, updated_at = ? WHERE id = ?",
                    [who, now.as_str(), now.as_str(), task_id],
                ),
            }
            .map(|_| ())
        });
        self.publish_card(task_id);
    }

    fn say(&self, task_id: &str, content: &str, replaces: Option<&str>) {
        let args = AddCommentArgs {
            task_id: task_id.to_string(),
            author: "system".into(),
            kind: Some("service".into()),
            content: content.to_string(),
            replaces: replaces.map(|r| json!(r)),
            once: replaces.map(|_| true),
            ..Default::default()
        };
        said("comment", self.change(move |svc| svc.add_comment(&args)).map(|_| ()));
        self.publish_card(task_id);
    }

    fn set_delivery_branch(&self, task_id: &str, branch: &str) {
        let (id, branch) = (task_id.to_string(), branch.to_string());
        said("delivery branch", self.change(move |svc| svc.set_delivery_branch(&id, &branch)).map(|_| ()));
    }

    fn capture(&self, task_id: &str) {
        said("capture", self.desk().and_then(|desk| desk.capture_delivery(task_id)).map(|_| ()));
    }

    async fn switch_branch(&self, task_id: &str, branch: &str) {
        let Ok(desk) = self.desk() else { return };
        let Some(worktree) = desk.host.worktree_of(task_id).ok().flatten().filter(|w| w.mode == "branch") else { return };
        // `-C`: the same name asked twice lands on the branch already made.
        let made = self.git(&worktree.abs_path, vec!["switch".into(), "-C".into(), branch.into()], Span::Write).await;
        if made.code == 0 {
            self.write("worktree branch", |db| db.execute("UPDATE worktrees SET branch_name = ? WHERE abs_path = ?", [branch, worktree.abs_path.as_str()]).map(|_| ()));
        }
    }

    fn on_node(&self, task_id: &str) -> bool {
        let found = self.read(|db| db.query_row("SELECT node_id IS NOT NULL FROM task_attempts WHERE task_id = ? ORDER BY started_at DESC LIMIT 1", [task_id], |r| r.get::<_, bool>(0)).optional());
        said("node", found) == Some(true)
    }

    fn is_person_word(&self, comment: &Value) -> bool {
        red_bounce::is_person_word(&SharedPorts, &comment_of(comment))
    }

    fn github(&self) -> Option<Arc<dyn ci_api::GithubPort>> {
        self.find::<ReviewHost>().map(|review| review.github() as Arc<dyn ci_api::GithubPort>)
    }
}
