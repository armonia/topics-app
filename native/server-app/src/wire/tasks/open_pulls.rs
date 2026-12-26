//! OPEN PULL REQUESTS NO CARD CARRIES (`services/reconciler-topics-pulls.ts`, the
//! "to merge" view). A request opened from a chat has no card, so the board never
//! shows it: each ready one gets who looks at it and the next step. Read only.

use serde_json::Value;
use topics_server_review::api::ci::{judge_rollup, Rollup};
use topics_server_tasks::reconciler::ReadyPull;

use super::reconciler::Run;

const FIELDS: &str = "number,title,url,headRefName,isDraft,mergeable,reviewDecision,autoMergeRequest,author,statusCheckRollup";

/// An open card, and the branch it delivered.
pub(super) struct Card {
    pub id: String,
    pub branch: Option<String>,
}

/// The eight digits of `(card 1234abcd)` in a title.
fn tag_of(title: &str) -> Option<String> {
    let lower = title.to_lowercase();
    lower.match_indices("(card ").find_map(|(at, open)| {
        let (tag, rest) = lower[at + open.len()..].split_at_checked(8)?;
        (tag.bytes().all(|b| b.is_ascii_hexdigit()) && rest.starts_with(')')).then(|| tag.to_string())
    })
}

/// `None` = git or GitHub did not answer: the stored list stays.
pub(super) fn ready_pulls(run: &Run, repo: &str, cards: &[Card]) -> Option<Vec<ReadyPull>> {
    let (code, origin, why) = run(&["git", "remote", "get-url", "origin"], repo);
    if code != 0 {
        return why.to_lowercase().contains("no such remote").then(Vec::new);
    }
    if !origin.to_lowercase().contains("github.com") {
        return Some(Vec::new());
    }
    let (code, out, _) = run(&["gh", "pr", "list", "--state", "open", "--limit", "100", "--json", FIELDS], repo);
    if code != 0 {
        return None;
    }
    let listed: Vec<Value> = serde_json::from_str(&out).map_err(|e| eprintln!("[reconciler] pull requests of {repo}: {e}")).ok()?;
    let text = |p: &Value, key: &str| p[key].as_str().unwrap_or("").to_string();
    let carried = |p: &Value| {
        let (head, tag) = (text(p, "headRefName"), tag_of(&text(p, "title")));
        cards.iter().any(|c| c.branch.as_deref().is_some_and(|b| !b.is_empty() && b == head) || tag.as_deref().is_some_and(|t| c.id.starts_with(t)))
    };
    let ready = |p: &&Value| {
        p["isDraft"] != true
            && p["autoMergeRequest"].is_null()
            && p["mergeable"] == "MERGEABLE"
            && judge_rollup(p["statusCheckRollup"].as_array().map_or(&[], Vec::as_slice)) == Rollup::Green
            && !carried(p)
    };
    let pulls = listed.iter().filter(ready).map(|p| ReadyPull {
        number: p["number"].as_i64().unwrap_or_default(),
        title: text(p, "title"),
        url: text(p, "url"),
        owner: p["author"]["login"].as_str().unwrap_or("?").to_string(),
        next: match p["reviewDecision"].as_str() {
            Some("APPROVED") => "merge",
            Some("CHANGES_REQUESTED") => "fix_review",
            _ => "review",
        }
        .to_string(),
    });
    Some(pulls.collect())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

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
        let cards = [Card { id: "abcdef12-0000".into(), branch: Some("carried".into()) }, Card { id: "x".into(), branch: None }];
        let github = (0, "git@github.com:o/r.git", "");
        let found = ready_pulls(&listing(github, Some(all)), "/r", &cards).unwrap();
        let brief: Vec<_> = found.iter().map(|p| (p.number, p.owner.as_str(), p.next.as_str())).collect();
        assert_eq!(brief, [(1, "ann", "review"), (4, "ann", "review"), (10, "ann", "merge"), (11, "?", "fix_review")]);

        assert_eq!(ready_pulls(&listing(github, None), "/r", &cards), None, "a silent GitHub empties nothing");
        assert_eq!(ready_pulls(&listing((2, "", "error: No such remote 'origin'"), None), "/r", &cards), Some(Vec::new()));
        assert_eq!(ready_pulls(&listing((128, "", "not a repository"), None), "/r", &cards), None);
        assert_eq!(ready_pulls(&listing((0, "git@example.com:o/r.git", ""), None), "/r", &cards), Some(Vec::new()));
    }
}
