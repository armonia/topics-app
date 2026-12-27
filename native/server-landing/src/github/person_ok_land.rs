//! A person's ok on a card in review: the land, by the same road as the button.
//! A hold leaves a line on the card, which stays in review.

use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

use super::land_gate::{gate_then_load_before_land, ChecksGate};
use crate::api::LandingTicket;
use crate::ports::{Card, CardNote, Cards, ChatBoards};

/// `PERSON_SIGNER` of `lib/request-signer.ts`.
const PERSON_SIGNER: &str = "user";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CardVerdict {
    NotFound,
    OtherProject,
    NotInReview,
    Approvable,
}

/// What a person sees named under an option before the click. The title travels only for a card
/// of the chat's own board.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovableCard {
    pub task_id: String,
    pub verdict: CardVerdict,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PersonOk {
    Landing(LandingTicket),
    Held(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardApproval {
    pub task_id: String,
    /// `landing`, `held`, or the verdict that refused it.
    pub outcome: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub struct PersonOkLand {
    pub cards: Arc<dyn Cards>,
    pub chats: Arc<dyn ChatBoards>,
    /// The checks and the queue's gate, composed by the routes.
    pub gate: Box<dyn Fn(&str, &str, bool) -> Option<super::land_gate::Refusal> + Send + Sync>,
    /// `(project, task)`: the landing queue.
    pub enqueue_land: Box<dyn Fn(&str, &str) -> LandingTicket + Send + Sync>,
}

impl PersonOkLand {
    /// ONE check for the panel and for the answer: what the person sees named is exactly what the
    /// click can approve.
    fn check(&self, session_key: &str, reference: &str) -> (ApprovableCard, Option<Card>) {
        let answer = |verdict, title: Option<&str>| ApprovableCard {
            task_id: reference.into(),
            verdict,
            title: title.map(str::to_string),
        };
        let board = self
            .chats
            .board_of_session(session_key)
            .filter(|b| !b.is_empty());
        let Some(card) = self
            .cards
            .card(&self.chats.full_id(reference, board.as_deref()), None)
        else {
            return (answer(CardVerdict::NotFound, None), None);
        };
        if board.as_deref() != Some(card.project_id()) {
            return (answer(CardVerdict::OtherProject, None), None);
        }
        let landed = card.text("landingState") == Some("landed");
        if card.text("status") != Some("review")
            || card.truthy("parentTaskId")
            || landed
            || card.truthy("archived")
        {
            return (answer(CardVerdict::NotInReview, card.text("text")), None);
        }
        (
            answer(CardVerdict::Approvable, card.text("text")),
            Some(card),
        )
    }

    pub fn approvable_cards(
        &self,
        session_key: &str,
        references: &[String],
    ) -> Vec<ApprovableCard> {
        references
            .iter()
            .map(|r| self.check(session_key, r).0)
            .collect()
    }

    fn publish_now(&self, project_id: &str, task_id: &str, otherwise: Option<&Card>) {
        if let Some(card) = self
            .cards
            .card(task_id, Some(project_id))
            .as_ref()
            .or(otherwise)
        {
            self.cards.publish(project_id, card);
        }
    }

    /// The card stays in review and the land closes it. `origin`: `interface` or `api`.
    pub fn land_after_person_ok(&self, project_id: &str, task_id: &str, origin: &str) -> PersonOk {
        let checks: ChecksGate<'_> = &*self.gate;
        match gate_then_load_before_land(&*self.cards, checks, None, project_id, task_id, false) {
            Err(refusal) => {
                let why = refusal
                    .body
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let end = if why.is_empty() {
                    ".".to_string()
                } else {
                    format!(": {why}")
                };
                let content = format!(
                    "Ok a vista registrato: la card resta in review, ma il land è fermo{end}"
                ); // allow-italian: line shown on the board
                   // The line is an explanation: it never fails the saved comment.
                let _ = self.cards.add_comment(&CardNote {
                    task_id,
                    author: "system",
                    kind: Some("service"),
                    project_id: Some(project_id),
                    origin: Some(origin),
                    content: &content,
                });
                self.publish_now(project_id, task_id, None);
                PersonOk::Held(if why.is_empty() {
                    "the land is held".into()
                } else {
                    why.into()
                })
            }
            Ok((card, _)) => {
                let ticket = (self.enqueue_land)(project_id, task_id);
                self.publish_now(project_id, task_id, Some(&card));
                PersonOk::Landing(ticket)
            }
        }
    }

    /// The caller has already established that a PERSON answered; this writes the ok in their
    /// name and lands.
    pub fn approve_card_as_person(
        &self,
        reference: &str,
        content: &str,
        session_key: &str,
    ) -> Result<CardApproval, String> {
        let answer = |outcome: Value, reason: Option<String>| CardApproval {
            task_id: reference.into(),
            outcome,
            reason,
        };
        let (check, card) = self.check(session_key, reference);
        let Some(card) = card else {
            return Ok(answer(
                serde_json::to_value(check.verdict).unwrap_or_default(),
                None,
            ));
        };
        let (id, project_id) = (card.id(), card.project_id());
        self.cards.add_comment(&CardNote {
            task_id: id,
            author: PERSON_SIGNER,
            kind: None,
            project_id: Some(project_id),
            origin: Some("interface"),
            content,
        })?;
        self.publish_now(project_id, id, None);
        Ok(
            match self.land_after_person_ok(project_id, id, "interface") {
                PersonOk::Landing(_) => answer("landing".into(), None),
                PersonOk::Held(why) => answer("held".into(), Some(why)),
            },
        )
    }
}
