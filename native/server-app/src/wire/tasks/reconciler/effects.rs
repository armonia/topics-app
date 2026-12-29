//! The Topics side of the reconciler's effects (`services/reconciler-topics-effects.ts`,
//! KANBAN-RECON-01, 07, 08). Each one goes through a door that already exists and
//! is safe to ask twice. Every other step stays with the automation that takes it.
//!
//! Blocks, and writes: a thread of the runtime's blocking pool.

use std::sync::Arc;

use serde_json::json;
use topics_server_core::js;
use topics_server_core::rusqlite::Connection;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_landing::history::carried::OutsideMain;
use topics_server_review::api::evidence as evidence_api;
use topics_server_tasks::reconciler::{
    ActionKey, CardFacts, Decision, EffectPort, Fact, NoCodeVerdict, ReviewCi, ReviewState, Step, CONFLICT_BOUNCE_REASON, MAX_CI_ATTEMPTS, PR_CI_RED_REASON,
    REVIEW_CI_UNREAD_REASON,
};
use topics_server_tasks::{AddCommentArgs, ReviewDecisionArgs, Task};

use super::ci::rerun_machine_red;
use super::facts::Deps;
use super::nocode::read_no_code;
use super::standing::{standing_reason, STANDING_NOTE_PREFIX};
use crate::wire::landing::{records, LandingDesk};
use crate::wire::review::reconciler_reviews::{rejection_message, TopicsReviews};
use crate::wire::review::ReviewHost;
use crate::wire::review_ci;
use crate::App;

const MACHINE_RED_NOTE: &str = "CI caduta per colpa delle macchine"; // allow-italian: user-facing board comment
const REVIEW_CI_UNREAD_NOTE: &str = "non letta (nessuna PR aperta o GitHub non risponde). La revisione parte senza."; // allow-italian: user-facing board comment

pub(super) struct TopicsEffects {
    pub app: Arc<App>,
    pub deps: Arc<Deps>,
}

fn short(sha: &str) -> &str {
    sha.get(..10).unwrap_or(sha)
}

/// The moment as the server prints it: `26/12, 08:05`, in this machine's time.
fn local_time(at_ms: i64) -> String {
    let read = |db: &Connection| db.query_row("SELECT strftime('%d/%m, %H:%M', ? / 1000, 'unixepoch', 'localtime')", [at_ms], |r| r.get::<_, String>(0));
    Connection::open_in_memory().and_then(|db| read(&db)).unwrap_or_else(|_| js::iso_time(at_ms))
}

fn when(resume_at: i64, now: i64) -> String {
    // Anything due within a pass is "next pass": a clock time would rewrite the note every ten minutes.
    if resume_at - now <= 10 * 60_000 {
        return "al prossimo giro (entro 10 minuti)".into(); // allow-italian: user-facing board comment
    }
    local_time(resume_at)
}

impl TopicsEffects {
    fn card(&self, card_id: &str) -> Result<Task, String> {
        let found = self.deps.board.read(|svc| svc.get(card_id, None)).map_err(|e| e.message)?;
        found.map(|detail| detail.task).ok_or_else(|| "the card is gone".to_string())
    }

    /// The card changed: redraw it.
    fn changed(&self, card_id: &str) {
        match self.card(card_id) {
            Ok(task) => self.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": task.project_id, "task": task })),
            Err(why) => eprintln!("[reconciler] card {card_id} not redrawn: {why}"),
        }
    }

    /// One note of the system; with a prefix it takes the place of the last one that opens so.
    fn say(&self, card_id: &str, content: String, replaces: Option<&str>) -> Result<(), String> {
        let note = AddCommentArgs {
            task_id: card_id.into(),
            author: "system".into(),
            kind: Some("service".into()),
            content,
            replaces: replaces.map(|slot| json!(slot)),
            once: replaces.map(|_| true),
            ..Default::default()
        };
        self.deps.board.write(move |svc| svc.add_comment(&note)).map_err(|e| e.message)?;
        self.changed(card_id);
        Ok(())
    }

    fn desk(&self) -> Result<Arc<LandingDesk>, String> {
        self.app.services.find::<LandingDesk>().ok_or_else(|| "the land queue is not ready".to_string())
    }

    fn judged_already(&self, task: &Task, commit: &str) -> bool {
        let read = || -> Option<bool> {
            let review = self.app.services.find::<ReviewHost>()?;
            let found = self.deps.board.read(|svc| svc.get(&task.id, None)).ok()??;
            let card: evidence_api::HoldCard = serde_json::from_value(serde_json::to_value(&found).ok()?).ok()?;
            Some(card.task.delivery_commit.as_deref() == Some(commit) && evidence_api::judged_with_nothing_to_land(&*review, &card))
        };
        read().unwrap_or(false)
    }

    fn reviews(&self) -> Result<Arc<TopicsReviews>, String> {
        self.app.services.find::<TopicsReviews>().ok_or_else(|| "the reviewer is not ready".to_string())
    }

    fn bounce(&self, task: &Task, key: &ActionKey, reason: &str) -> Result<(), String> {
        let desk = self.desk()?;
        if reason == CONFLICT_BOUNCE_REASON {
            return desk.return_conflict(&task.project_id, &task.id)?.then_some(()).ok_or_else(|| "the card was not sent back for its conflict".into());
        }
        if let Some(rest) = reason.strip_prefix(PR_CI_RED_REASON) {
            let said = review_ci::ci_red_message(&key.commit, rest.strip_prefix(": ").unwrap_or(rest));
            return desk.review_bounce(&task.project_id, &task.id, &said).then_some(()).ok_or_else(|| "the card was not sent back for its red CI".into());
        }
        let why = self.reviews()?.reason(&task.id, &key.commit).unwrap_or_else(|| "see the thread".into());
        // The state says whether it moved: a card the board kept is asked about again.
        desk.review_bounce(&task.project_id, &task.id, &rejection_message(&key.commit, &why));
        Ok(())
    }

    /// A delivery without code, on the same proof the decision read.
    fn close_without_code(&self, task: &Task) -> Result<(), String> {
        let proof = match read_no_code(&self.deps, &task.id) {
            Fact::Known(proof) if proof.verdict == NoCodeVerdict::Close => proof.why,
            _ => return Err("the proof does not hold any more".into()),
        };
        self.say(&task.id, format!("Consegna senza codice, chiusa con la prova: {proof}"), None)?; // allow-italian: user-facing board comment
        let approve =
            ReviewDecisionArgs { task_id: task.id.clone(), by: "system".into(), decision: "approve".into(), project_id: Some(task.project_id.clone()), ..Default::default() };
        self.deps.board.write(move |svc| svc.review_decision(&approve)).map_err(|e| e.message)?;
        self.changed(&task.id);
        Ok(())
    }

    /// Everything the card delivered is on main: the same question the decision asked, asked again.
    fn close_landed(&self, task: &Task, commit: &str) -> Result<(), String> {
        match self.deps.outside_of(task) {
            OutsideMain::Nothing => {}
            OutsideMain::Commit(sha) => return Err(format!("commit {} is not on main", short(&sha))),
            OutsideMain::Unknown => return Err("cannot tell whether the whole branch is on main".into()),
        }
        let closed = records::settle_landed(&self.deps.board, &task.id, "system", &format!("landed: the whole branch is on main ({commit})"))?;
        if closed.is_none_or(|card| card["status"] != "done") {
            return Err("the board kept the card open".into());
        }
        let (id, at) = (task.id.clone(), js::iso_time(js::now_ms()));
        self.deps.board.write(move |svc| svc.record_landing_state(&id, "landed", &at, true)).map_err(|e| e.message)?;
        let said = format!("Tutto il ramo consegnato è su main (commit `{}`): la card si chiude come fatta.", short(commit)); // allow-italian: user-facing board comment
        self.say(&task.id, said, None)
    }
}

impl EffectPort for TopicsEffects {
    fn can(&self, step: Step, facts: &CardFacts) -> bool {
        match step {
            Step::Close | Step::Review => true,
            // The bounces taken here: a conflict, a red pull request CI before the review, the reviewer's
            // rejection. A red of the bar stays with today's sweep.
            Step::Bounce => {
                facts.pr.known().is_some_and(|p| p.conflicting)
                    || matches!(facts.review_ci, Some(ReviewCi::Red { .. }))
                    || facts.review.known().is_some_and(|r| r.state == ReviewState::Reject)
            }
            // Only the pull request's own runs: a bar the machine could not measure is re-measured by today's sweep.
            Step::RerunCi => facts.checks.known().is_some_and(|c| c.head.is_some()),
            // Only a land somebody already decided is queued again: this port never decides one.
            Step::Merge => facts.policy.land_requested,
            Step::StartAgent => facts.status == topics_server_tasks::reconciler::Status::InProgress,
            Step::MeasureChecks | Step::RebaseBase => false,
        }
    }

    fn perform(&self, key: &ActionKey, reason: &str) -> Result<(), String> {
        let task = self.card(&key.card_id)?;
        match key.step {
            Step::StartAgent => {
                let dispatcher = self.app.services.find::<Dispatcher>().ok_or("the dispatcher is not ready")?;
                // Its recovery of the cards with no live turn, posted and not awaited: a pass serves every card.
                drop(Dispatch::reconcile(&*dispatcher, false));
                Ok(())
            }
            Step::Merge => self.desk()?.relaunch_land(&task.project_id, &task.id),
            Step::RerunCi => {
                let repo = (self.deps.repo_of)(&task.id, &task.project_id).ok_or("the card's repository was not found")?;
                if !rerun_machine_red(&self.deps.run, &repo, &key.commit)? {
                    return Ok(());
                }
                let said = format!("{MACHINE_RED_NOTE}: rilanciata su `{}` (rilancio {} di {MAX_CI_ATTEMPTS}).", short(&key.commit), key.round + 1); // allow-italian: user-facing board comment
                self.say(&task.id, said, Some(MACHINE_RED_NOTE))
            }
            Step::Review => {
                // A commit a reviewer already judged, whose land found nothing to merge, gets no second review.
                if !self.judged_already(&task, &key.commit) {
                    self.reviews()?.request(&task.id, &key.commit)?;
                }
                if reason == REVIEW_CI_UNREAD_REASON {
                    self.say(&task.id, format!("{} {REVIEW_CI_UNREAD_NOTE}", review_ci::NOTE_PREFIX), Some(review_ci::NOTE_PREFIX))?;
                }
                Ok(())
            }
            Step::Bounce => self.bounce(&task, key, reason),
            Step::Close if key.commit.is_empty() => self.close_without_code(&task),
            Step::Close => self.close_landed(&task, &key.commit),
            Step::MeasureChecks | Step::RebaseBase => Err(format!("step {} is not taken here", key.step.as_str())),
        }
    }

    fn explain(&self, card_id: &str, decision: &Decision) -> Result<(), String> {
        let (who, reason, resume_at) = match decision {
            Decision::Person { reason, resume_at } => ("una persona", reason, *resume_at), // allow-italian: user-facing board comment
            Decision::Wait { reason, resume_at, .. } => ("il sistema", reason, *resume_at), // allow-italian: user-facing board comment
            Decision::Act { .. } | Decision::None => return Ok(()),
        };
        let said = format!("{STANDING_NOTE_PREFIX} {}. Tocca a: {who}. Si riguarda: {}.", standing_reason(reason), when(resume_at, js::now_ms())); // allow-italian: user-facing board comment
        self.say(card_id, said, Some(STANDING_NOTE_PREFIX))
    }

    fn give_up(&self, key: &ActionKey, reason: &str) -> Result<(), String> {
        records::set_land_intent(&self.deps.board, &key.card_id, None, false)?;
        let why = standing_reason(reason);
        let said = format!("{STANDING_NOTE_PREFIX} {why} (commit `{}`). Tocca a: una persona, che può chiedere di nuovo l'unione.", short(&key.commit)); // allow-italian: user-facing board comment
        self.say(&key.card_id, said, Some(STANDING_NOTE_PREFIX))
    }
}

#[cfg(test)]
mod tests {
    use super::when;

    #[test]
    fn a_time_within_a_pass_is_the_next_pass() {
        assert_eq!(when(600_000, 0), "al prossimo giro (entro 10 minuti)"); // allow-italian: user-facing board comment
        let said = when(86_400_000, 0);
        assert!(said.len() == 12 && said.as_bytes()[2] == b'/' && said.as_bytes()[5] == b',' && said.as_bytes()[9] == b':', "{said}");
    }
}
