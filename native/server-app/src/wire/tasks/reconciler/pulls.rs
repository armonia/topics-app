//! Open pull requests no card carries (`services/reconciler-topics-pulls.ts`): a
//! request opened from a chat has no card, so the board never shows it and nobody
//! merges it. Each ready one gets who looks at it and the next step. Read only.

use serde_json::Value;
use topics_server_review::api::ci::{judge_rollup, Rollup};
use topics_server_tasks::reconciler::{PullStep, ReadyPull};

use super::facts::{Deps, OPEN_COLUMNS};

const FIELDS: &str = "number,title,url,headRefName,isDraft,mergeable,reviewDecision,autoMergeRequest,author,statusCheckRollup";

/// The short id of `(card 0a1b2c3d)` in a title.
fn card_tag(title: &str) -> Option<String> {
    let title = title.to_ascii_lowercase();
    title.match_indices("(card ").find_map(|(at, open)| {
        let rest = title.get(at + open.len()..)?;
        let id = rest.get(..8).filter(|id| id.bytes().all(|b| b.is_ascii_hexdigit()))?;
        rest[8..].starts_with(')').then(|| id.to_string())
    })
}

/// `None` = cannot tell.
pub(super) fn open_pulls(deps: &Deps, project_id: &str) -> Result<Option<Vec<ReadyPull>>, String> {
    let Some(repo) = (deps.board_repo)(project_id) else { return Ok(Some(Vec::new())) };
    let (code, out, err) = (deps.run)(&["git", "remote", "get-url", "origin"], &repo);
    if code != 0 {
        return Ok(err.to_lowercase().contains("no such remote").then(Vec::new));
    }
    if !out.to_lowercase().contains("github.com") {
        return Ok(Some(Vec::new()));
    }
    let (code, out, _) = (deps.run)(&["gh", "pr", "list", "--state", "open", "--limit", "100", "--json", FIELDS], &repo);
    if code != 0 {
        return Ok(None);
    }
    let listed: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    // A done or archived card is no longer looked at: only an open one carries its request.
    let open = deps.cards_in(project_id, &OPEN_COLUMNS)?;
    let text = |p: &Value, key: &str| p[key].as_str().unwrap_or("").to_string();
    let carried = |p: &Value| {
        let head = text(p, "headRefName");
        let tag = card_tag(&text(p, "title"));
        open.iter().any(|t| (!head.is_empty() && t.delivery_branch.as_deref() == Some(&head)) || tag.as_deref().is_some_and(|tag| t.id.starts_with(tag)))
    };
    let ready = |p: &Value| {
        p["isDraft"] != Value::Bool(true)
            && p["autoMergeRequest"].is_null()
            && p["mergeable"] == "MERGEABLE"
            && judge_rollup(p["statusCheckRollup"].as_array().map(Vec::as_slice).unwrap_or_default()) == Rollup::Green
            && !carried(p)
    };
    let pull = |p: &Value| {
        Some(ReadyPull {
            number: p["number"].as_i64()?,
            title: text(p, "title"),
            url: text(p, "url"),
            owner: p["author"]["login"].as_str().unwrap_or("?").to_string(),
            next: match p["reviewDecision"].as_str() {
                Some("APPROVED") => PullStep::Merge,
                Some("CHANGES_REQUESTED") => PullStep::FixReview,
                _ => PullStep::Review,
            },
        })
    };
    Ok(Some(listed.iter().filter(|p| ready(p)).filter_map(pull).collect()))
}

#[cfg(test)]
mod tests {
    use super::card_tag;

    #[test]
    fn the_card_of_a_title_is_its_eight_digit_tag() {
        assert_eq!(card_tag("Fix (Card 0A1b2c3d) now").as_deref(), Some("0a1b2c3d"));
        assert_eq!(card_tag("(card x) è (card 0a1b2c3d)").as_deref(), Some("0a1b2c3d"));
        for none in ["Fix (card 0a1b2c3)", "Fix (card 0a1b2c3dd)", "card 0a1b2c3d", "(card èèèèèèèè)"] {
            assert_eq!(card_tag(none), None, "{none}");
        }
    }
}
