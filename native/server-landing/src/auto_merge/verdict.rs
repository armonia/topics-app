//! May a card land with nobody pressing the button. Pure: every refusal has a
//! reason, for the log, and leaves the card in review.

use serde::{Deserialize, Serialize};
use topics_server_core::step_owners::StepOwners;

use super::text::{filled, head};
use crate::api::same_commit;
use crate::ports::{ThreadComment, ThreadRules};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CardLabel {
    pub label: String,
}

/// One row of the bar.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CardCheck {
    pub ok: bool,
    pub cmd: Option<String>,
    /// It measured nothing.
    pub skipped: Option<bool>,
}

/// What the verdict reads off a card, and nothing else.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoLandCard {
    pub status: String,
    pub archived: Option<bool>,
    pub labels: Vec<CardLabel>,
    /// `yes` and `no` replace the board's switch, and only that.
    pub auto_merge_intent: Option<String>,
    /// A person took the card.
    pub held: Option<bool>,
    /// The owners in force on the card.
    pub owners: Option<StepOwners>,
    /// The commit a person cleared, when the review is theirs.
    pub person_review_ok: Option<String>,
    /// The AI resolved a conflict and a person is asked before the land.
    pub conflict_asked: Option<bool>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub checks: Option<Vec<CardCheck>>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub human_ask: Option<String>,
    pub description: Option<String>,
    pub human_ask_class: Option<String>,
    pub dispatch_error: Option<String>,
    pub review_at: Option<String>,
    pub subtask_count: Option<i64>,
    pub subtask_done_count: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoLandBoard {
    pub auto_merge: bool,
    /// How many commands the board's bar declares.
    pub declared_checks: usize,
    /// The scheduled review must clear every commit that lands alone.
    pub scheduled_review: Option<bool>,
    /// An automatic merge needs a reviewer that is not the author, on the commit that lands.
    pub require_verdict: bool,
}

/// The reason for a bar that measured another commit than the delivered one: the
/// lander matches on it to say so on the card.
pub const STALE_CHECKS_REASON: &str = "the bar measured another commit than the delivered one";

pub const SCHEDULED_REVIEW_PREFIX: &str = "scheduled-review:";

/// The bar row the scheduled review writes for the commit it cleared.
pub fn scheduled_review_cmd(commit: &str) -> String {
    format!(
        "{SCHEDULED_REVIEW_PREFIX}{}",
        head(commit, 8).to_lowercase()
    )
}

/// `delegated`: an independent reviewer's ok stands in for the eyes of a person.
pub fn auto_land_verdict(
    rules: &dyn ThreadRules,
    card: &AutoLandCard,
    board: &AutoLandBoard,
    thread: &[ThreadComment],
    delegated: bool,
) -> Result<(), String> {
    let refuse = |when: bool, reason: &str| if when { Err(reason.to_owned()) } else { Ok(()) };
    refuse(
        card.status != "review" || card.archived == Some(true),
        "the card is not in review",
    )?;
    refuse(card.held == Some(true), "a person took the card")?;
    let intent = card.auto_merge_intent.as_deref().unwrap_or("board");
    refuse(intent == "no", "the card's own auto-merge intent is off")?;
    let owner = |pick: fn(&StepOwners) -> &str| card.owners.as_ref().map(pick);
    refuse(
        intent == "ai_ask" || owner(|o| &o.approval) == Some("ai_ask"),
        "the approval asks a person after the AI's verdict",
    )?;
    refuse(
        owner(|o| &o.approval) == Some("person"),
        "the approval is a person's",
    )?;
    refuse(
        owner(|o| &o.work) == Some("ai_ask") || owner(|o| &o.review) == Some("ai_ask"),
        "the AI's work waits for a person's yes",
    )?;
    refuse(
        card.conflict_asked == Some(true),
        "the AI resolved a conflict and asks a person before landing",
    )?;
    let person_reviewed = card
        .person_review_ok
        .as_deref()
        .is_some_and(|ok| !ok.is_empty() && same_commit(Some(ok), card.delivery_commit.as_deref()));
    refuse(
        owner(|o| &o.review) == Some("person") && !person_reviewed,
        "the review is a person's and they have not cleared this commit",
    )?;
    refuse(
        intent == "board" && !board.auto_merge,
        "the board's automatic merge is off",
    )?;
    refuse(board.declared_checks < 1, "the board declares no bar")?;

    let labels: Vec<String> = card.labels.iter().map(|l| l.label.clone()).collect();
    let green = card.checks_state.as_deref() == Some("pass");
    let reviewed = board.scheduled_review == Some(true);
    if reviewed {
        let visible = labels.iter().any(|l| l == "visibile"); // allow-italian: the label's own name
        refuse(
            (visible && !delegated) || !green,
            "the card is visible or its bar is not green",
        )?;
    } else if delegated {
        refuse(!green, "the bar is not green")?;
    } else {
        refuse(
            !rules.closes_alone(&labels, card.checks_state.as_deref()),
            "the card is not invisible with a green bar",
        )?;
    }

    // In full: a row for every declared command, and every row green. The review's own row is not a declared one.
    let all = card.checks.as_deref().unwrap_or_default();
    let cmd = |row: &CardCheck| row.cmd.clone().unwrap_or_default();
    let declared = all
        .iter()
        .filter(|r| !cmd(r).starts_with(SCHEDULED_REVIEW_PREFIX))
        .count();
    refuse(
        declared < board.declared_checks || !all.iter().all(|r| r.ok),
        "the bar is not green in full",
    )?;
    let own_ci = || {
        all.iter()
            .any(|r| rules.is_ci_evidence(&cmd(r)) && r.ok && r.skipped != Some(true))
    };
    refuse(
        intent == "yes" && !board.auto_merge && !own_ci(),
        "the board has no green CI row of its own",
    )?;

    let some = |text: &Option<String>| text.clone().filter(|t| !t.is_empty());
    let (Some(_), Some(commit)) = (some(&card.delivery_branch), some(&card.delivery_commit)) else {
        return Err("the delivery has no branch and commit of its own".into());
    };
    let cleared = scheduled_review_cmd(&commit);
    let verdict = all
        .iter()
        .any(|r| r.ok && r.cmd.as_deref() == Some(cleared.as_str()));
    refuse(
        reviewed && !verdict,
        "the scheduled review has not cleared this commit",
    )?;
    refuse(
        !same_commit(card.checks_commit.as_deref(), Some(&commit)),
        STALE_CHECKS_REASON,
    )?;
    // Author and judge are never the same.
    let persons_word = owner(|o| &o.review) == Some("person") && person_reviewed;
    refuse(
        board.require_verdict && !delegated && !persons_word && !verdict,
        "no independent review has cleared this commit",
    )?;
    refuse(
        rules.ask_needs_person(
            card.human_ask.as_deref().unwrap_or_default(),
            card.human_ask_class.as_deref(),
        ),
        "the card asks the person something",
    )?;
    refuse(
        rules.held_by_bounce_cap(card.description.as_deref()),
        "the bounce cap left the card waiting for a person",
    )?;
    refuse(
        filled(card.dispatch_error.as_deref()).is_some(),
        "the run ended on an error: the delivery may be partial",
    )?;
    refuse(
        person_spoke_since_review(rules, card.review_at.as_deref(), thread),
        "a person wrote on the card after it entered review",
    )?;
    refuse(
        rules.agent_asks(thread),
        "the agent's last word is a question",
    )?;
    refuse(
        card.subtask_count.unwrap_or(0) > card.subtask_done_count.unwrap_or(0),
        "the card still has open steps",
    )
}

/// Whoever wrote after the card entered review waits for an answer, not for a
/// merge. With no review stamp, only a person speaking LAST counts.
pub fn person_spoke_since_review(
    rules: &dyn ThreadRules,
    review_at: Option<&str>,
    thread: &[ThreadComment],
) -> bool {
    if let Some(since) = review_at.filter(|s| !s.is_empty()) {
        return thread.iter().any(|c| {
            rules.is_person_speech(c)
                && c.created_at
                    .as_deref()
                    .is_some_and(|at| !at.is_empty() && at >= since)
        });
    }
    for comment in thread.iter().rev().filter(|c| rules.is_thread_speech(c)) {
        if matches!(
            rules.author_kind(comment.author.as_deref()).as_str(),
            "system" | "dispatcher" | "verifier"
        ) {
            continue;
        }
        return rules.is_person_speech(comment);
    }
    false
}
