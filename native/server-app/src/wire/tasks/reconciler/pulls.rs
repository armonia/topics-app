//! Open pull requests no card carries (`services/reconciler-topics-pulls.ts`): a
//! request opened from a chat has no card, so the board never shows it and nobody
//! merges it. Each ready one gets who looks at it and the next step. Read only.

use serde_json::Value;
use topics_server_review::api::ci::{judge_rollup, Rollup};
use topics_server_tasks::reconciler::{PullStep, ReadyPull};

use super::facts::{Deps, OPEN_COLUMNS};
use super::Run;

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
    // A done or archived card is no longer looked at: only an open one carries its request.
    let open = || Ok(deps.cards_in(project_id, &OPEN_COLUMNS)?.into_iter().map(|t| (t.id, t.delivery_branch)).collect());
    ready_in(&deps.run, &repo, open)
}

/// `open` = the id and the delivered branch of each open card, asked only when GitHub answered.
fn ready_in(run: &Run, repo: &str, open: impl FnOnce() -> Result<Vec<(String, Option<String>)>, String>) -> Result<Option<Vec<ReadyPull>>, String> {
    let (code, out, err) = run(&["git", "remote", "get-url", "origin"], repo);
    if code != 0 {
        return Ok(err.to_lowercase().contains("no such remote").then(Vec::new));
    }
    if !out.to_lowercase().contains("github.com") {
        return Ok(Some(Vec::new()));
    }
    let (code, out, _) = run(&["gh", "pr", "list", "--state", "open", "--limit", "100", "--json", FIELDS], repo);
    if code != 0 {
        return Ok(None);
    }
    let listed: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    let open = open()?;
    let text = |p: &Value, key: &str| p[key].as_str().unwrap_or("").to_string();
    let carried = |p: &Value| {
        let head = text(p, "headRefName");
        let tag = card_tag(&text(p, "title"));
        open.iter().any(|(id, branch)| (!head.is_empty() && branch.as_deref() == Some(&head)) || tag.as_deref().is_some_and(|tag| id.starts_with(tag)))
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
    use serde_json::json;

    use super::*;

    #[test]
    fn the_card_of_a_title_is_its_eight_digit_tag() {
        assert_eq!(card_tag("Fix (Card 0A1b2c3d) now").as_deref(), Some("0a1b2c3d"));
        assert_eq!(card_tag("(card x) è (card 0a1b2c3d)").as_deref(), Some("0a1b2c3d"));
        for none in ["Fix (card 0a1b2c3)", "Fix (card 0a1b2c3dd)", "card 0a1b2c3d", "(card èèèèèèèè)"] {
            assert_eq!(card_tag(none), None, "{none}");
        }
    }

    fn listing(origin: (i32, &'static str, &'static str), answer: Option<Value>) -> Run {
        Box::new(move |argv, _| match argv[0] {
            "git" => (origin.0, origin.1.to_string(), origin.2.to_string()),
            _ => answer.as_ref().map_or((1, String::new(), "no network".into()), |a| (0, a.to_string(), String::new())),
        })
    }

    #[test]
    fn only_the_ready_requests_no_open_card_carries_are_listed() {
        let green = json!([{ "conclusion": "SUCCESS", "status": "COMPLETED" }]);
        let pull = |number: i64, title: &str, head: &str| json!({ "number": number, "title": title, "url": "u", "headRefName": head, "isDraft": false, "mergeable": "MERGEABLE", "reviewDecision": "", "autoMergeRequest": null, "author": { "login": "ann" }, "statusCheckRollup": green });
        let with = |mut p: Value, key: &str, value: Value| {
            p[key] = value;
            p
        };
        let all = json!([
            pull(1, "free", "a"),
            pull(2, "by branch", "carried"),
            pull(3, "by title (card ABCDEF12)", "b"),
            pull(4, "a card nobody has (card 00000000)", "c"),
            with(pull(5, "draft", "d"), "isDraft", json!(true)),
            with(pull(6, "conflict", "e"), "mergeable", json!("CONFLICTING")),
            with(pull(7, "red", "f"), "statusCheckRollup", json!([{ "conclusion": "FAILURE" }])),
            with(pull(8, "no checks", "g"), "statusCheckRollup", json!([])),
            with(pull(9, "armed", "h"), "autoMergeRequest", json!({})),
            with(pull(10, "approved", "i"), "reviewDecision", json!("APPROVED")),
            with(with(pull(11, "to fix", "j"), "reviewDecision", json!("CHANGES_REQUESTED")), "author", Value::Null),
        ]);
        let cards = || Ok(vec![("abcdef12-0000".to_string(), Some("carried".to_string())), ("x".to_string(), None)]);
        let github = (0, "git@github.com:o/r.git", "");
        let found = ready_in(&listing(github, Some(all)), "/r", cards).unwrap().unwrap();
        let brief: Vec<_> = found.iter().map(|p| (p.number, p.owner.as_str(), p.next)).collect();
        assert_eq!(brief, [(1, "ann", PullStep::Review), (4, "ann", PullStep::Review), (10, "ann", PullStep::Merge), (11, "?", PullStep::FixReview)]);

        assert_eq!(ready_in(&listing(github, None), "/r", cards), Ok(None), "a silent GitHub empties nothing");
        assert_eq!(ready_in(&listing((2, "", "error: No such remote 'origin'"), None), "/r", cards), Ok(Some(Vec::new())));
        assert_eq!(ready_in(&listing((128, "", "not a repository"), None), "/r", cards), Ok(None));
        assert_eq!(ready_in(&listing((0, "git@example.com:o/r.git", ""), None), "/r", cards), Ok(Some(Vec::new())));
    }
}
