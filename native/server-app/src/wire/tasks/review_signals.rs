//! What the running process knows about a card in review and no row holds
//! (`server/routes/tasks-review-signals.ts`): open turns, queued measures, lands
//! that fell, a red main.
//!
//! They are asked inside a read of the board: each one looks at memory, or reads
//! through [`Board::side`], and an owner nobody registered answers "no".

use serde_json::Value;
use topics_server_prompt::service::PromptService;
use topics_server_review::api::evidence;
use topics_server_review::checks::api::ReviewSweep;
use topics_server_review::ports::checks::SweepTask;
use topics_server_tasks::ports::ReviewedCard;

use super::Board;
use crate::wire::landing::LandingDesk;
use crate::wire::review::{remeasure_of, ReviewHost};

fn as_sweep_task(card: &ReviewedCard) -> SweepTask {
    SweepTask {
        id: card.id.clone(),
        project_id: card.project_id.clone(),
        delivery_commit: card.delivery_commit.clone(),
        delivery_branch: card.delivery_branch.clone(),
        human_ask: card.human_ask.clone(),
        checks_state: card.checks_state.clone(),
        checks_commit: card.checks_commit.clone(),
        created_at: String::new(),
        land_intent: None,
        claude_task_id: card.claude_task_id.clone(),
    }
}

impl Board {
    pub(super) fn turn_streams(&self, session_key: &str) -> bool {
        self.find::<PromptService>().is_some_and(|prompt| prompt.streams().is_streaming(session_key).is_some())
    }

    pub(super) fn measure_is_queued(&self, card: &ReviewedCard) -> bool {
        if self.find::<LandingDesk>().is_some_and(|desk| desk.measures_on_a_node(&card.id)) {
            return true;
        }
        // Without a sweep nothing measures the card again.
        let Some(sweep) = self.find::<ReviewSweep>() else { return false };
        if sweep.is_measuring(&card.id) {
            return true;
        }
        // A node's mirror and a board with no bar are never measured by the sweep.
        let Some(commit) = card.delivery_commit.as_deref().filter(|_| sweep.owes_measure(&as_sweep_task(card))) else { return false };
        self.side(|db| remeasure_of(db, &card.id)).is_some_and(|past| ReviewSweep::will_measure(past.as_ref(), commit))
    }

    pub(super) fn offered_land_fell(&self, card: &ReviewedCard) -> bool {
        self.find::<LandingDesk>().is_some_and(|desk| desk.land_fell(&card.project_id, &card.id, card.delivery_commit.as_deref()))
    }

    pub(super) fn main_was_red(&self, project_id: &str) -> bool {
        self.find::<LandingDesk>().is_some_and(|desk| desk.main_was_red(project_id))
    }

    pub(super) fn sight_was_given(&self, got: &Value) -> bool {
        let Some(review) = self.find::<ReviewHost>() else { return false };
        match serde_json::from_value::<evidence::HoldCard>(got.clone()) {
            Ok(card) => evidence::delegated_sight_of_card(&*review, &card).is_some(),
            Err(error) => {
                eprintln!("[review-place] the sight ok could not be read: {error}");
                false
            }
        }
    }
}
