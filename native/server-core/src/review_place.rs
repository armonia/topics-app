//! Where a card in review stands: it asks a person for something, or it goes on
//! by itself (`shared/review-place.ts`), on the stops of [`crate::land_stops`].

use crate::land_stops::{filled, land_stops, AutoLandBoard, AutoLandCard, LandReadings, LandStop};

/// What the land reads of a card, plus who is coming for it. An absent fact means
/// nobody.
#[derive(Clone, Debug, Default)]
pub struct ReviewFacts {
    pub card: AutoLandCard,
    /// A reviewer's delegated sight-ok stands.
    pub delegated: bool,
    /// An agent's turn is live on the card.
    pub turn_live: bool,
    /// A person already said yes and the land is on its way.
    pub approved: bool,
    /// A run of the checks is queued for the delivered commit.
    pub checks_queued: bool,
    /// A red bar goes back to the agent without anybody asking.
    pub red_goes_back: bool,
    /// An independent review will pass on this card.
    pub reviewer_comes: bool,
    /// The delivered commit was left to a person.
    pub left_to_person: bool,
    /// The delivered commit conflicts with main.
    pub conflicting: bool,
    /// The capped conflict rounds did not resolve it.
    pub conflict_stuck: bool,
    /// Main is red and this card is not its repair.
    pub main_red: bool,
    /// The automatic land of this commit was tried and fell.
    pub land_failed: bool,
    /// The question at the end of the thread, or an open one that is not in `human_ask`.
    pub question: Option<String>,
    /// The server worded `human_ask`: it can hold the card and is never quoted.
    pub system_ask: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    /// `code` of `board.review.ask.*`, and the asker's own words when there are some. `tries`: the launches a stopped card used up.
    You { code: &'static str, question: Option<String>, tries: Option<String> },
    /// `code` of `board.review.at.*`.
    Moving { code: &'static str },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReviewDecision {
    /// Does approving merge the work?
    pub lands: bool,
    pub place: Place,
}

fn you(code: &'static str) -> Place {
    Place::You { code, question: None, tries: None }
}

fn moving(code: &'static str) -> Place {
    Place::Moving { code }
}

fn asking(question: &str) -> Place {
    Place::You { code: "question", question: Some(question.to_string()), tries: None }
}

/// Opening words of the note the card's ceiling leaves, in the thread and in `human_ask`.
pub const CARD_CAP_NOTE_PREFIX: &str = "Tetto della card:"; // allow-italian: user-facing board comment

/// `launchesSpent`: how many launches a card used up before the ceiling stopped it.
fn launches_spent(human_ask: Option<&str>) -> Option<String> {
    let rest = human_ask?.trim().strip_prefix(CARD_CAP_NOTE_PREFIX)?.trim_start();
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    (!digits.is_empty()).then_some(digits)
}

/// `decideReview`; `None` for a card that is not in review.
pub fn decide_review(facts: &ReviewFacts, board: &AutoLandBoard, read: &LandReadings) -> Option<ReviewDecision> {
    let card = &facts.card;
    if card.status != "review" || card.archived == Some(true) {
        return None;
    }
    let stops = land_stops(card, board, read, facts.delegated);
    let place = asks(facts, read).or_else(|| under_way(facts, board, read, &stops)).unwrap_or_else(|| approval(facts, &stops));
    Some(ReviewDecision { lands: board.auto_merge && card.has_branch(), place })
}

/// A question a person owns.
fn asks(facts: &ReviewFacts, read: &LandReadings) -> Option<Place> {
    // Out of launches: nobody starts it again by itself. Asked as a choice, never with the ceiling's own accounts.
    if let Some(tries) = launches_spent(facts.card.human_ask.as_deref()) {
        return Some(Place::You { code: "spent", question: None, tries: Some(tries) });
    }
    if let Some(asked) = filled(facts.question.as_deref()) {
        return Some(asking(asked));
    }
    read.asks_person.then(|| if facts.system_ask { you("asks_to_look") } else { asking(filled(facts.card.human_ask.as_deref()).unwrap_or_default()) })
}

/// Why the bar is not green yet, and whether somebody is on it.
fn bar_wait(facts: &ReviewFacts) -> Place {
    match facts.card.checks_state.as_deref() {
        Some("running") => moving("checks"),
        _ if facts.checks_queued => moving("checks_queued"),
        Some("fail") if facts.red_goes_back => moving("checks_red_back"),
        Some("fail") => you("checks_red"),
        _ => you("checks_missing"),
    }
}

/// Before the approval: what a person did, who is on it, and the checks. Nobody
/// is asked to approve a bar that is still running.
fn under_way(facts: &ReviewFacts, board: &AutoLandBoard, read: &LandReadings, stops: &[LandStop]) -> Option<Place> {
    let card = &facts.card;
    let state = card.checks_state.as_deref();
    let conflict_is_persons = card.owners.as_ref().is_some_and(|o| o.conflict == "person");
    Some(if facts.approved {
        match state {
            _ if facts.main_red => moving("main_red"),
            Some("fail") if !facts.turn_live => bar_wait(facts),
            _ => moving("approved"),
        }
    } else if card.held == Some(true) {
        you("taken")
    } else if read.bounce_cap {
        you("bounce_cap")
    } else if read.person_spoke {
        if facts.turn_live { moving("agent_answering") } else { you("you_wrote") }
    } else if stops.contains(&LandStop::ConflictAsks) {
        you("conflict_resolved")
    } else if facts.conflict_stuck || (facts.conflicting && conflict_is_persons) {
        you("conflict_stuck")
    } else if facts.left_to_person {
        you("reserved")
    } else if facts.land_failed {
        you("land_failed")
    } else if facts.turn_live {
        moving("agent_working")
    } else if facts.conflicting {
        moving("conflict")
    } else if stops.contains(&LandStop::RunError) {
        you("run_error")
    } else if stops.contains(&LandStop::OpenSteps) {
        you("open_steps")
    } else if state == Some("running") {
        moving("checks")
    } else if board.declared_checks > 0 && state != Some("pass") {
        bar_wait(facts)
    } else {
        return None;
    })
}

/// The approval, and the waits that end by themselves only while somebody is coming.
fn approval(facts: &ReviewFacts, stops: &[LandStop]) -> Place {
    use LandStop::*;
    let has = |codes: &[LandStop]| codes.iter().any(|c| stops.contains(c));
    let reviewer_or = |otherwise: &'static str| if facts.reviewer_comes { moving("review") } else { you(otherwise) };
    if has(&[ReviewByPerson]) {
        you("review_yours")
    } else if has(&[IntentOff, ApprovalByPerson, BoardOff, NoBar, NoCiRow, NoDelivery]) {
        // While the reviewer is still to look, the card is the reviewer's: the approval comes after.
        if has(&[NoReviewRow, NoVerdict, NoDelivery]) { reviewer_or("approve") } else { you("approve") }
    } else if has(&[VisibleOrRed, NotInvisible]) && facts.card.is_visible() {
        you("look")
    } else if has(&[NotInvisible]) {
        you("approve")
    } else if has(&[NoReviewRow, NoVerdict]) {
        reviewer_or("no_reviewer")
    } else if has(&[ApprovalAfterVerdict, WorkAsks]) {
        you("approve")
    } else if has(&[BarIncomplete, StaleChecks]) {
        bar_wait(facts)
    } else if facts.main_red {
        moving("main_red")
    } else if stops.is_empty() {
        moving("queued")
    } else {
        you("approve")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::land_stops::{scheduled_review_cmd, CardCheck, CardLabel};
    use crate::step_owners::StepOwners;

    const COMMIT: &str = "abcdef1234567";

    /// Where a green, reviewed, invisible delivery stands, on a board that merges by itself, after `change`.
    fn place(change: impl FnOnce(&mut ReviewFacts, &mut AutoLandBoard)) -> Option<Place> {
        let row = |cmd: &str| CardCheck { ok: true, cmd: Some(cmd.into()), skipped: None };
        let card = AutoLandCard {
            status: "review".into(),
            labels: vec![CardLabel { label: "invisibile".into() }], // allow-italian: the label's own name
            owners: Some(StepOwners::default()),
            checks_state: Some("pass".into()),
            checks_commit: Some(COMMIT.into()),
            checks: Some(vec![row("test"), row(&scheduled_review_cmd(COMMIT))]),
            delivery_branch: Some("topics/x".into()),
            delivery_commit: Some(COMMIT.into()),
            ..Default::default()
        };
        let mut facts = ReviewFacts { card, ..Default::default() };
        let mut board = AutoLandBoard { auto_merge: true, declared_checks: 1, scheduled_review: Some(true), require_verdict: true };
        change(&mut facts, &mut board);
        decide_review(&facts, &board, &LandReadings { closes_alone: true, ..Default::default() }).map(|d| d.place)
    }

    #[test]
    fn a_delivery_with_nothing_missing_goes_on_by_itself() {
        assert_eq!(place(|_, _| {}), Some(moving("queued")));
        assert_eq!(place(|f, _| f.card.status = "done".into()), None);
        assert_eq!(place(|_, b| b.auto_merge = false), Some(you("approve")));
    }

    #[test]
    fn a_wait_moves_only_while_somebody_is_coming() {
        let unreviewed = |coming: bool| {
            place(|f, _| {
                f.card.checks.as_mut().expect("rows").truncate(1);
                f.reviewer_comes = coming;
            })
        };
        assert_eq!((unreviewed(false), unreviewed(true)), (Some(you("no_reviewer")), Some(moving("review"))));
        let red = |back: bool| {
            place(|f, _| {
                f.card.checks_state = Some("fail".into());
                f.red_goes_back = back;
            })
        };
        assert_eq!((red(false), red(true)), (Some(you("checks_red")), Some(moving("checks_red_back"))));
    }

    #[test]
    fn a_question_comes_before_everything_and_keeps_its_words() {
        let asked = place(|f, _| {
            f.question = Some(" which? ".into());
            f.approved = true;
        });
        assert_eq!(asked, Some(asking("which?")));
    }

    #[test]
    fn a_card_out_of_launches_asks_whether_to_go_on() {
        let spent = place(|f, _| f.card.human_ask = Some("Tetto della card: 17 tentativi, $4.32 spesi.".into())); // allow-italian: the server's note
        assert_eq!(spent, Some(Place::You { code: "spent", question: None, tries: Some("17".into()) }));
    }
}
