//! `services/reconciler-topics-review.ts`: the reviews the card reconciler asks
//! for, one per delivered commit. In the registry as [`TopicsReviews`].

use std::sync::{Arc, Weak};

use topics_server_tasks::reconciler::ReviewFact;

use crate::App;

pub(crate) struct TopicsReviews {
    _app: Weak<App>,
}

impl TopicsReviews {
    pub(crate) fn new(app: &Arc<App>) -> Self {
        Self { _app: Arc::downgrade(app) }
    }
    /// Starts what is queued, as far as there is room; takes up what a restart cut.
    pub(crate) fn pump(&self) {}
    /// Asks for the review of a commit. One already reviewed or waiting is left as it is.
    pub(crate) fn request(&self, _card_id: &str, _commit: &str) -> Result<(), String> {
        Err("not wired: the reviewer of a delivery".into())
    }
    /// What the reconciler reads; `None` = no reviewer has spoken or is speaking.
    pub(crate) fn fact(&self, _card_id: &str, _commit: &str) -> Option<ReviewFact> {
        None
    }
    /// Why the reviewer left this commit to a person.
    pub(crate) fn hold(&self, _card_id: &str, _commit: &str) -> Option<String> {
        None
    }
    /// The reason stored with the verdict on this commit.
    pub(crate) fn reason(&self, _card_id: &str, _commit: &str) -> Option<String> {
        None
    }
}

/// `rejectionMessage`: what the author reads when the reviewer rejects.
pub(crate) fn rejection_message(commit: &str, reason: &str) -> String {
    let short = commit.get(..8).unwrap_or(commit);
    format!(
        "{}. The reviewer rejected `{short}`: {reason}\n\nFix it on your branch, commit and put the card back in review.",
        topics_server_shared::services::red_bounce::SCHEDULED_BOUNCE_NOTE
    )
}
