//! A card whose pull request entered main is done, whatever column it sits in:
//! GitHub's queue can merge what the board had declared failed. Any other answer
//! leaves the card exactly as it was.

use super::carried::OutsideMain;
use super::text::{filled, parse_date};
use crate::ports::history::{CardPullRequest, CardPullRequests, LandedCards};

#[derive(Clone, Debug, Default)]
pub struct MergedPrCandidate {
    pub id: String,
    pub status: String,
    pub landing_state: Option<String>,
    pub branch: String,
    /// The checkout whose origin answers for the branch.
    pub repo_path: String,
    pub project_id: Option<String>,
    pub delivery_commit: Option<String>,
    pub reopened_at: Option<String>,
}

/// Is the merge this card's work and not an older round on the same branch name.
/// A merge before the last reopening never counts, even on the same head.
pub fn merged_pr_is_cards(card: &MergedPrCandidate, pull_request: &CardPullRequest) -> bool {
    let reopened = card.reopened_at.as_deref().and_then(parse_date);
    let merged = pull_request.merged_at.as_deref().and_then(parse_date);
    let after = reopened.zip(merged).map(|(reopened, merged)| merged > reopened);
    if after == Some(false) {
        return false;
    }
    let delivered = filled(card.delivery_commit.as_deref());
    (delivered.is_some() && delivered == pull_request.head_ref_oid.as_deref()) || after == Some(true)
}

fn column(status: &str) -> &str {
    match status {
        "in_progress" => "in lavorazione", // allow-italian: comment on the card
        "review" => "in review",
        "todo" => "da fare", // allow-italian: comment on the card
        "done" => "fatta",   // allow-italian: comment on the card
        other => other,
    }
}

/// Closes one card on a merged pull request. The status it ended in.
pub fn close_card_merged_on_github(
    cards: &dyn LandedCards, card: &MergedPrCandidate, pull_request: &CardPullRequest, merge_commit: &str, now: &dyn Fn() -> String,
) -> Option<String> {
    // Close first: a card the board keeps open gets neither the mark nor the comment.
    let status = cards.settle_landed(&card.id, "system", &format!("landed: pull request merged into main ({merge_commit})"))?;
    if status != "done" {
        return Some(status);
    }
    cards.witness_landed(&card.id, &now());
    let which = match pull_request.number {
        Some(number) if number != 0 => format!("La PR #{number}"), // allow-italian: comment on the card
        _ => format!("La PR di `{}`", card.branch),                // allow-italian: comment on the card
    };
    let when = filled(pull_request.merged_at.as_deref()).map(|at| format!(" ({at})")).unwrap_or_default();
    let mut was = vec![column(&card.status)];
    was.retain(|name| !name.is_empty());
    if card.landing_state.as_deref() == Some("unlanded") {
        was.push("land «unlanded»");
    }
    let was = was.join(", ");
    let content = format!("{which} è entrata su main: commit `{merge_commit}`{when}. La card si chiude come fatta (era {was})."); // allow-italian: comment on the card
    cards.add_service_comment(&card.id, &content);
    Some(status)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SettleSummary {
    pub merged: usize,
    pub open: usize,
    pub unknown: usize,
}

/// One GitHub question per card; `on_merged` gets the commit on main. `outside_main`
/// says what of the card's branch main does not have.
pub fn settle_merged_pull_requests(
    cards: &[MergedPrCandidate], reader: &dyn CardPullRequests, outside_main: &dyn Fn(&MergedPrCandidate) -> OutsideMain, on_merged: &mut dyn FnMut(&MergedPrCandidate, &CardPullRequest, &str),
) -> SettleSummary {
    let mut out = SettleSummary::default();
    for card in cards {
        let Ok(got) = reader.newest(&card.repo_path, &card.branch) else {
            out.unknown += 1;
            continue;
        };
        let merged = got.as_ref().filter(|pr| merged_pr_is_cards(card, pr)).and_then(|pr| Some((pr, reader.merged_commit(pr)?)));
        let Some((pull_request, commit)) = merged else {
            out.open += 1;
            continue;
        };
        // The pull request entered main; the card closes only if the whole branch did.
        match outside_main(card) {
            OutsideMain::Nothing => {
                out.merged += 1;
                on_merged(card, pull_request, &commit);
            }
            OutsideMain::Commit(_) => out.open += 1,
            OutsideMain::Unknown => out.unknown += 1,
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn card(delivery: Option<&str>, reopened: Option<&str>) -> MergedPrCandidate {
        MergedPrCandidate { id: "t".into(), status: "in_progress".into(), landing_state: Some("unlanded".into()), branch: "b".into(), delivery_commit: delivery.map(Into::into), reopened_at: reopened.map(Into::into), ..Default::default() }
    }

    fn pr(head: &str, merged: Option<&str>) -> CardPullRequest {
        CardPullRequest { number: Some(7), merged_at: merged.map(Into::into), merge_commit: Some("m".into()), head_ref_oid: Some(head.into()) }
    }

    const EARLY: &str = "2026-01-01T00:00:00Z";
    const LATE: &str = "2026-01-02T00:00:00Z";

    #[test]
    fn the_merge_of_an_older_round_closes_nothing() {
        assert!(merged_pr_is_cards(&card(Some("h"), None), &pr("h", Some(LATE))));
        assert!(merged_pr_is_cards(&card(Some("h"), Some(EARLY)), &pr("other", Some(LATE))));
        assert!(!merged_pr_is_cards(&card(Some("h"), Some(LATE)), &pr("h", Some(EARLY))));
        assert!(!merged_pr_is_cards(&card(Some("h"), Some(LATE)), &pr("h", Some(LATE))));
        assert!(!merged_pr_is_cards(&card(Some("h"), None), &pr("other", Some(LATE))));
        assert!(!merged_pr_is_cards(&card(None, None), &pr("h", Some(LATE))));
    }

    struct Cards(Option<&'static str>, RefCell<Vec<String>>);

    impl LandedCards for Cards {
        fn settle_landed(&self, _: &str, _: &str, _: &str) -> Option<String> {
            self.0.map(Into::into)
        }
        fn witness_landed(&self, _: &str, at: &str) {
            self.1.borrow_mut().push(at.into());
        }
        fn add_service_comment(&self, _: &str, content: &str) {
            self.1.borrow_mut().push(content.into());
        }
    }

    #[test]
    fn a_card_the_board_keeps_open_gets_no_mark() {
        for (status, marks) in [(Some("done"), 2), (Some("review"), 0), (None, 0)] {
            let cards = Cards(status, RefCell::default());
            let got = close_card_merged_on_github(&cards, &card(Some("h"), None), &pr("h", Some(LATE)), "m", &|| "now".into());
            assert_eq!((got.as_deref(), cards.1.borrow().len()), (status, marks));
        }
    }

    struct Reader(Result<Option<CardPullRequest>, String>, bool);

    impl CardPullRequests for Reader {
        fn newest(&self, _: &str, _: &str) -> Result<Option<CardPullRequest>, String> {
            self.0.clone()
        }
        fn merged_commit(&self, pr: &CardPullRequest) -> Option<String> {
            pr.merge_commit.clone().filter(|_| self.1)
        }
    }

    #[test]
    fn only_a_merged_answer_changes_anything() {
        let ask_with = |reader: Reader, outside: OutsideMain| {
            let mut closed = 0;
            let out = settle_merged_pull_requests(&[card(Some("h"), None)], &reader, &|_| outside.clone(), &mut |_, _, _| closed += 1);
            (out.merged, out.open, out.unknown, closed)
        };
        let ask = |reader: Reader| ask_with(reader, OutsideMain::Nothing);
        let merged = || Reader(Ok(Some(pr("h", Some(LATE)))), true);
        assert_eq!(ask_with(merged(), OutsideMain::Commit("later".into())), (0, 1, 0, 0), "the branch has more");
        assert_eq!(ask_with(merged(), OutsideMain::Unknown), (0, 0, 1, 0));
        assert_eq!(ask(Reader(Ok(Some(pr("h", Some(LATE)))), true)), (1, 0, 0, 1));
        assert_eq!(ask(Reader(Ok(Some(pr("h", None))), false)), (0, 1, 0, 0));
        assert_eq!(ask(Reader(Ok(None), true)), (0, 1, 0, 0));
        assert_eq!(ask(Reader(Err("silent".into()), true)), (0, 0, 1, 0));
    }
}
