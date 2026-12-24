//! `server/services/card-pull-request.ts`: the newest pull request of a card's
//! branch, and why a land stops while GitHub's merge queue holds it.

use serde_json::Value;

use super::gh::call;
use super::merge_queue_ejection::{decide_ejection, EjectionDecision, EjectionRetry, EnqueueRefusal, GhEjection};
use super::text::{head, trim};
use crate::auto_merge::LandSkipCode;
use crate::ports::{Got, QueueHold, Rearm, Runner};

const QUERY: &str = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state mergedAt baseRefName headRefOid mergeQueueEntry{state position} mergeCommit{oid} timelineItems(last:20,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason createdAt}}}}}}}";

#[derive(Debug, Default)]
struct Ejection {
    reason: String,
    at: Option<String>,
    failed_checks: bool,
    /// Removals for failed checks before this one, since the last push.
    earlier: usize,
}

#[derive(Debug, Default)]
struct Pull {
    number: Option<u64>,
    in_queue: bool,
    head: Option<String>,
    /// Open, out of the queue, and the last queue event is a removal.
    ejected: Option<Ejection>,
}

/// `/failed[\s_-]*checks?/i`.
fn failed_checks(reason: &str) -> bool {
    let low = reason.to_ascii_lowercase();
    low.match_indices("failed").any(|(at, word)| low[at + word.len()..].trim_start_matches(|c: char| c.is_whitespace() || c == '_' || c == '-').starts_with("check"))
}

fn ejection_of(nodes: &[Value]) -> Option<Ejection> {
    let kind = |n: &Value| n["__typename"].as_str().unwrap_or("").to_owned();
    let reason = |n: &Value| n["reason"].as_str().unwrap_or("").to_owned();
    let last = nodes.last().filter(|n| kind(n) == "RemovedFromMergeQueueEvent")?;
    let mut earlier = 0;
    for node in &nodes[..nodes.len() - 1] {
        match kind(node).as_str() {
            "PullRequestCommit" | "HeadRefForcePushedEvent" => earlier = 0,
            "RemovedFromMergeQueueEvent" if failed_checks(&reason(node)) => earlier += 1,
            _ => {}
        }
    }
    Some(Ejection { reason: reason(last), at: last["createdAt"].as_str().map(str::to_owned), failed_checks: failed_checks(&reason(last)), earlier })
}

fn parse(out: &str) -> Got<Option<Pull>> {
    let answer: Value = serde_json::from_str(out).map_err(|e| e.to_string())?;
    let nodes = answer["data"]["repository"]["pullRequests"]["nodes"].as_array().ok_or("no pull requests in the answer")?;
    let Some(raw) = nodes.first().filter(|n| n["state"].is_string()) else { return Ok(None) };
    let open = !matches!(raw["state"].as_str(), Some("MERGED" | "CLOSED"));
    let queued = !raw["mergeQueueEntry"].is_null();
    let events = raw["timelineItems"]["nodes"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    Ok(Some(Pull {
        number: raw["number"].as_u64(),
        in_queue: open && queued,
        head: raw["headRefOid"].as_str().map(trim).filter(|s| !s.is_empty()).map(str::to_owned),
        ejected: (open && !queued).then(|| ejection_of(events)).flatten(),
    }))
}

fn newest(runner: &dyn Runner, cwd: &str, slug: &str, branch: &str) -> Got<Option<Pull>> {
    let name = trim(branch.strip_prefix("origin/").unwrap_or(branch));
    if name.is_empty() {
        return Ok(None);
    }
    let mut parts = slug.split('/');
    let (owner, repo) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let (query, o, n, b) = (format!("query={QUERY}"), format!("o={owner}"), format!("n={repo}"), format!("b={name}"));
    call(runner, &["gh", "api", "graphql", "-f", &query, "-f", &o, "-f", &n, "-f", &b], cwd, parse)
}

fn millis(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

fn waiting(reason: String, note: Option<String>) -> QueueHold {
    QueueHold { code: LandSkipCode::PullRequestWaitingCi, reason, note }
}

/// Why the land stops before any realign, push or local gate; `None` = it goes on
/// (no pull request, GitHub silent, or a branch that moved past what the queue saw).
/// `slug` is `owner/name` of the origin.
pub fn merge_queue_hold(runner: &dyn Runner, cwd: &str, slug: &Got<String>, branch: &str, tip: Option<&str>, rearm: &Rearm<'_>) -> Option<QueueHold> {
    let slug = slug.as_ref().ok()?;
    let pull = newest(runner, cwd, slug, branch).ok().flatten()?;
    if pull.in_queue {
        let which = pull.number.map_or_else(|| format!("di '{branch}'"), |n| format!("#{n}")); // allow-italian: reason shown on the card
        return Some(waiting(format!("PR {which} nella merge queue di GitHub: decide il gruppo di merge. Niente riallineamento, niente push e nessun cancello locale finché è in coda"), None)); // allow-italian: reason shown on the card
    }
    let (ejected, pr, pr_head) = (pull.ejected?, pull.number?, pull.head?);
    // A tip past the ejected head is new work: the land judges it as any other.
    if tip != Some(pr_head.as_str()) {
        return None;
    }
    let enqueue = |pr: u64, head: &str| -> Result<(), EnqueueRefusal> {
        match (rearm.enqueue)(pr, head) {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(refused)) => Err(EnqueueRefusal { error: refused.error, later: refused.later.unwrap_or(false) }),
            Err(thrown) => Err(EnqueueRefusal { error: thrown.0, later: false }),
        }
    };
    // An approval AFTER the removal means the removal no longer keeps it out.
    let at = ejected.at.as_deref().and_then(millis);
    let after = |stamp: &Option<String>| matches!((stamp.as_deref().and_then(millis), at), (Some(s), Some(a)) if s > a);
    let forced = after(&rearm.forced_at);
    if !ejected.failed_checks || forced {
        let why = if ejected.reason.is_empty() { "motivo non detto" } else { &ejected.reason }; // allow-italian: reason shown on the card
        if forced || after(&rearm.approved_at) {
            return Some(match enqueue(pr, &pr_head) {
                Ok(()) => waiting(
                    format!("PR #{pr} rimessa nella merge queue dopo l'approvazione: decide il gruppo di merge"), // allow-italian: reason shown on the card
                    Some(format!("La PR #{pr} era uscita dalla merge queue ({why}) prima dell'approvazione: rimessa in coda sulla stessa testa, una sola volta.")), // allow-italian: note on the card
                ),
                Err(refused) => waiting(format!("PR #{pr} uscita dalla merge queue ({why}) prima dell'approvazione, ma non riesco a rimetterla in coda: {}", head(&refused.error, 200)), None), // allow-italian: reason shown on the card
            });
        }
        return Some(waiting(format!("PR #{pr} uscita dalla merge queue ({why}) sullo stesso commit del ramo: niente riallineamento, push né riarmo da parte della board"), None)); // allow-italian: reason shown on the card
    }
    let reads = GhEjection { runner, cwd, repo: slug, pr };
    let evidence = reads.evidence(ejected.at.as_deref());
    let retry = EjectionRetry { earlier_red: ejected.earlier > 0, enqueue: &enqueue };
    Some(match decide_ejection(&evidence, &reads, pr, &pr_head, slug, Some(&retry)) {
        EjectionDecision::MergeQueueEjectedRed { reason } => QueueHold { code: LandSkipCode::MergeQueueEjectedRed, reason, note: None },
        EjectionDecision::PullRequestWaitingCi { reason, note } => waiting(reason, note),
    })
}
