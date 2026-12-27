//! An approval closes a card only over a delivery that exists.
//!
//! A delivery branch origin does not have is refused, and so is a delivered
//! commit found neither in the branch nor in main. An empty commit is refused
//! only when the card already delivered code main does not hold. Only a DEFINITE
//! answer refuses: whatever git or GitHub cannot say does not block.

use std::cell::RefCell;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::gh;
use super::text::{encode_component, filled, head, trim};
use crate::ports::{timeouts, Card, Command, GitNames, Output, Runner};

/// `None` = nobody could tell.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryFacts {
    pub branch_on_origin: Option<bool>,
    pub commit_in_branch: Option<bool>,
    pub commit_in_main: Option<bool>,
}

pub const DELIVERY_MISSING_CODE: &str = "delivery_missing";
const PREFIX: &str = "consegna mancante"; // allow-italian: refusal shown on the board

/// What the guard asks of git and GitHub.
pub trait DeliveryProbes {
    /// `(project, branch, commit)`.
    fn delivery(
        &self,
        project_id: &str,
        branch: &str,
        commit: &str,
    ) -> Result<DeliveryFacts, String>;
    /// Where the card's earlier code lives when main does not hold it, in words. `None` does not refuse.
    fn prior_work(&self, project_id: &str, card: &PriorWorkQuery)
        -> Result<Option<String>, String>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PriorWorkQuery {
    /// The branch the approve is about.
    pub delivery_branch: String,
    /// `prior_branch` and `past_delivery_branches`.
    pub earlier_branches: Vec<String>,
    /// The tip a reject sent back.
    pub prior_commit: Option<String>,
}

/// The card's earlier branches, without the one being approved and without duplicates.
pub fn earlier_branches_of(card: &Card) -> Vec<String> {
    let current = card.text("deliveryBranch").map(trim);
    let past = card
        .0
        .get("pastDeliveryBranches")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(Value::as_str);
    let mut out: Vec<String> = Vec::new();
    for name in std::iter::once(card.text("priorBranch"))
        .chain(past)
        .filter_map(filled)
    {
        if Some(name) != current && !out.iter().any(|b| b == name) {
            out.push(name.into());
        }
    }
    out
}

/// An empty commit over earlier code of the card that main does not have; `None` = nothing missing.
fn prior_work_missing(card: &Card, branch: &str, probes: &dyn DeliveryProbes) -> Option<String> {
    let query = PriorWorkQuery {
        delivery_branch: branch.into(),
        earlier_branches: earlier_branches_of(card),
        prior_commit: filled(card.text("priorCommit")).map(str::to_string),
    };
    let place = match probes.prior_work(card.project_id(), &query) {
        Ok(place) => place?,
        Err(why) => {
            eprintln!("[review] prior-work probe failed for {branch}: {why}");
            return None;
        }
    };
    // allow-italian: refusal shown on the board
    Some(format!("{PREFIX}: la card non ha nessun commit consegnato (delivery_commit vuoto) sul ramo `{branch}`, ma ha già consegnato codice che non è su main: {place}"))
}

/// The refusal text for an approve, or `None` when the delivery holds.
pub fn delivery_missing_reason(card: &Card, probes: &dyn DeliveryProbes) -> Option<String> {
    let branch = filled(card.text("deliveryBranch"))?;
    let Some(commit) = filled(card.text("deliveryCommit")) else {
        return prior_work_missing(card, branch, probes);
    };
    let facts = match probes.delivery(card.project_id(), branch, commit) {
        Ok(facts) => facts,
        Err(why) => {
            eprintln!("[review] delivery probe failed for {branch}: {why}");
            return None;
        }
    };
    if facts.commit_in_main == Some(true) {
        return None;
    }
    if facts.branch_on_origin == Some(false) {
        return Some(format!(
            "{PREFIX}: il ramo di consegna `{branch}` non esiste su origin"
        )); // allow-italian: refusal shown on the board
    }
    if facts.commit_in_branch == Some(false) && facts.commit_in_main == Some(false) {
        return Some(format!(
            "{PREFIX}: il commit consegnato {} non è contenuto né nel ramo `{branch}` né in main",
            head(commit, 12)
        )); // allow-italian: refusal shown on the board
    }
    None
}

/// A card with no branch and no commit recorded, whose history names a branch other than the one
/// a reject sent back: a later round's delivery was never written on the row, and the approve would
/// close the card without it. `priorBranch` alone is not asked about: the approve restores it as
/// the delivery. `None` = nothing of the card is outside main, or nobody could tell.
pub fn unrecorded_work_reason(card: &Card, probes: &dyn DeliveryProbes) -> Option<String> {
    if filled(card.text("deliveryBranch")).is_some()
        || filled(card.text("deliveryCommit")).is_some()
    {
        return None;
    }
    let prior = card.text("priorBranch").map(trim);
    let later: Vec<String> = earlier_branches_of(card)
        .into_iter()
        .filter(|b| Some(b.as_str()) != prior)
        .collect();
    if later.is_empty() {
        return None;
    }
    let query = PriorWorkQuery {
        delivery_branch: String::new(),
        earlier_branches: later,
        prior_commit: None,
    };
    let place = match probes.prior_work(card.project_id(), &query) {
        Ok(place) => place?,
        Err(why) => {
            eprintln!("[review] prior-work probe failed for a card with no delivery: {why}");
            return None;
        }
    };
    // allow-italian: refusal shown on the board
    Some(format!("{PREFIX}: la card non ha registrato nessun ramo né commit, ma ha consegnato codice che non è su main: {place}"))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ApproveRefusal {
    pub error: String,
    pub code: &'static str,
}

/// The approve's whole guard. A branch with no commit captured yet is captured NOW; `capture`
/// gives the card read again, or `None` when git could not say anything about the branch.
pub fn approve_delivery_guard(
    card: Card,
    capture: impl FnOnce() -> Result<Option<Card>, String>,
    probes: &dyn DeliveryProbes,
) -> (Card, Option<ApproveRefusal>) {
    let mut card = card;
    if !card.truthy("deliveryCommit") {
        match capture() {
            Ok(Some(captured)) => card = captured,
            _ => {
                let refusal = ApproveRefusal {
                    error: "this card's branch could not be read (no worktree, no branch to ask git): capture it again, or approve with `superseded` if the branch is to be discarded".into(),
                    code: "delivery_commit_missing",
                };
                return (card, Some(refusal));
            }
        }
    }
    let refusal = delivery_missing_reason(&card, probes).map(|error| ApproveRefusal {
        error,
        code: DELIVERY_MISSING_CODE,
    });
    (card, refusal)
}

/// A pull request of one of the card's branches; a merged one is closed too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchPull {
    pub number: u64,
    pub state: String,
    pub merged: bool,
    pub head_sha: Option<String>,
}

const PULLS_LIMIT: usize = 30;

/// Every pull request (any state) whose head is `branch`. `None` = GitHub could not tell.
pub fn gh_pulls_of_branch(
    runner: &dyn Runner,
    cwd: &str,
    repo: &str,
    branch: &str,
) -> Option<Vec<BranchPull>> {
    let owner = repo.split('/').next().unwrap_or("");
    let path = format!(
        "repos/{repo}/pulls?state=all&per_page={PULLS_LIMIT}&head={}",
        encode_component(&format!("{owner}:{branch}"))
    );
    let out = gh::spawn(runner, &["gh", "api", &path], cwd);
    if out.code != 0 {
        return None;
    }
    let rows: Vec<Value> = serde_json::from_str(&out.stdout).ok()?;
    let text = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    rows.iter()
        .map(|p| {
            Some(BranchPull {
                number: p.get("number")?.as_u64()?,
                state: text(p.get("state")).unwrap_or_default(),
                merged: text(p.get("merged_at")).is_some(),
                head_sha: text(p.pointer("/head/sha")),
            })
        })
        .collect()
}

pub type PullsOfBranch<'a> = &'a dyn Fn(&str, &str, &str) -> Option<Vec<BranchPull>>;

/// The real probes, on the project's checkout.
pub struct GitProbes<'a> {
    pub runner: &'a dyn Runner,
    pub names: &'a dyn GitNames,
    pub repo_path: &'a dyn Fn(&str) -> Option<String>,
    /// `(cwd, repo, branch)`: [`gh_pulls_of_branch`].
    pub pulls: PullsOfBranch<'a>,
}

fn is_hex(text: &str, lengths: std::ops::RangeInclusive<usize>) -> bool {
    lengths.contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// One checkout, with git that never prompts.
struct Repo<'a> {
    runner: &'a dyn Runner,
    path: &'a str,
}

impl Repo<'_> {
    fn git(&self, args: &[&str]) -> Output {
        let mut argv = vec!["git", "-C", self.path];
        argv.extend_from_slice(args);
        self.runner.run(&Command {
            argv: &argv,
            env: &[("GIT_TERMINAL_PROMPT", "0")],
            timeout: timeouts::COMMIT,
            ..Command::default()
        })
    }

    fn resolves(&self, reference: &str) -> bool {
        self.git(&[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{reference}^{{commit}}"),
        ])
        .code
            == 0
    }

    fn is_ancestor(&self, sha: &str, of: &str) -> i32 {
        self.git(&["merge-base", "--is-ancestor", sha, of]).code
    }

    fn fetch_branch(&self, branch: &str) {
        self.git(&[
            "fetch",
            "--no-tags",
            "origin",
            &format!("refs/heads/{branch}:refs/remotes/origin/{branch}"),
        ]);
    }

    /// Exit 2 = definitely absent.
    fn remote_branch(&self, branch: &str) -> i32 {
        self.git(&[
            "ls-remote",
            "--exit-code",
            "--heads",
            "origin",
            &format!("refs/heads/{branch}"),
        ])
        .code
    }

    /// Is `commit` in the first of these refs that exists here.
    fn first_contains(&self, commit: &str, refs: [String; 2]) -> Option<bool> {
        let reference = refs.iter().find(|r| self.resolves(r))?;
        match self.is_ancestor(commit, reference) {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        }
    }

    /// Commits of `reference` main lacks, when main does not already hold their content (a squash
    /// land leaves them "ahead"); `None` = none or unknown.
    fn ahead_of(&self, main: &str, reference: &str) -> Option<u64> {
        let count = self.git(&["rev-list", "--count", &format!("{main}..{reference}")]);
        let n = trim(&count.stdout)
            .parse::<u64>()
            .ok()
            .filter(|n| count.code == 0 && *n > 0)?;
        let base = self.git(&["merge-base", main, reference]);
        if base.code != 0 {
            return None;
        }
        let touched = self.git(&["diff", "--name-only", trim(&base.stdout), reference]);
        let files: Vec<&str> = touched
            .stdout
            .split('\n')
            .map(trim)
            .filter(|f| !f.is_empty())
            .collect();
        if touched.code != 0 || files.is_empty() {
            return None;
        }
        let mut same = vec!["diff", "--quiet", main, reference, "--"];
        same.extend(files);
        (self.git(&same).code == 1).then_some(n)
    }
}

fn refs_of(branch: &str) -> [String; 2] {
    [
        format!("refs/remotes/origin/{branch}"),
        format!("refs/heads/{branch}"),
    ]
}

impl DeliveryProbes for GitProbes<'_> {
    fn delivery(
        &self,
        project_id: &str,
        branch: &str,
        commit: &str,
    ) -> Result<DeliveryFacts, String> {
        let unknown = DeliveryFacts::default();
        let Some(path) = (self.repo_path)(project_id).filter(|p| !p.is_empty()) else {
            return Ok(unknown);
        };
        if !self.names.is_plain_branch_name(branch) || !is_hex(commit, 7..=64) {
            return Ok(unknown);
        }
        let repo = Repo {
            runner: self.runner,
            path: &path,
        };
        let branch_on_origin = match repo.remote_branch(branch) {
            0 => Some(true),
            2 => Some(false),
            _ => None,
        };
        if repo
            .git(&["cat-file", "-e", &format!("{commit}^{{commit}}")])
            .code
            != 0
        {
            let branch_ref = format!("refs/heads/{branch}:refs/remotes/origin/{branch}");
            let mut fetch = vec!["fetch", "--no-tags", "origin", "main"];
            if branch_on_origin == Some(true) {
                fetch.push(&branch_ref);
            }
            repo.git(&fetch);
        }
        let commit_in_main = repo.first_contains(commit, refs_of("main"));
        let commit_in_branch = repo.first_contains(commit, refs_of(branch));
        Ok(DeliveryFacts {
            branch_on_origin,
            commit_in_branch,
            commit_in_main,
        })
    }

    fn prior_work(
        &self,
        project_id: &str,
        card: &PriorWorkQuery,
    ) -> Result<Option<String>, String> {
        let Some(path) = (self.repo_path)(project_id).filter(|p| !p.is_empty()) else {
            return Ok(None);
        };
        let repo = Repo {
            runner: self.runner,
            path: &path,
        };
        repo.fetch_branch("main");
        let Some(main) = refs_of("main").into_iter().find(|r| repo.resolves(r)) else {
            return Ok(None);
        };

        let url = repo.git(&["config", "--get", "remote.origin.url"]);
        let slug = (url.code == 0)
            .then(|| self.names.repo_from_remote(&url.stdout))
            .flatten();
        let asked: RefCell<HashMap<String, Vec<BranchPull>>> = RefCell::default();
        let pulls = |branch: &str| -> Vec<BranchPull> {
            let Some(slug) = slug
                .as_deref()
                .filter(|_| self.names.is_plain_branch_name(branch))
            else {
                return Vec::new();
            };
            if let Some(known) = asked.borrow().get(branch) {
                return known.clone();
            }
            let got = (self.pulls)(&path, slug, branch).unwrap_or_default();
            asked.borrow_mut().insert(branch.into(), got.clone());
            got
        };
        let sent_in_a_merged_pull = |branch: &str, sha: &str| {
            pulls(branch)
                .iter()
                .filter(|p| p.merged)
                .filter_map(|p| p.head_sha.as_deref())
                .any(|tip| tip == sha || repo.is_ancestor(sha, tip) == 0)
        };

        // 1. The card's earlier branches.
        for branch in card
            .earlier_branches
            .iter()
            .filter(|b| self.names.is_plain_branch_name(b))
        {
            if repo.remote_branch(branch) == 0 {
                repo.fetch_branch(branch);
            }
            let Some(reference) = refs_of(branch).into_iter().find(|r| repo.resolves(r)) else {
                continue;
            };
            let Some(n) = repo.ahead_of(&main, &reference) else {
                continue;
            };
            let tip = repo.git(&["rev-parse", &reference]).stdout;
            if !sent_in_a_merged_pull(branch, trim(&tip)) {
                return Ok(Some(format!(
                    "il ramo precedente `{branch}` ({n} commit sopra main)"
                ))); // allow-italian: refusal shown on the board
            }
        }

        // 2. The tip a reject sent back.
        if let Some(prior) = card
            .prior_commit
            .as_deref()
            .filter(|c| is_hex(c, 7..=64) && repo.resolves(c))
        {
            let ahead = repo.ahead_of(&main, prior).is_some();
            // GitHub is asked even for a tip that is not ahead.
            let carried = card
                .earlier_branches
                .iter()
                .any(|b| sent_in_a_merged_pull(b, prior));
            if ahead && !carried {
                let home = card
                    .earlier_branches
                    .first()
                    .map(|b| format!(" (ramo `{b}`)"))
                    .unwrap_or_default(); // allow-italian: refusal shown on the board
                return Ok(Some(format!(
                    "il commit {} consegnato in precedenza{home}",
                    head(prior, 12)
                ))); // allow-italian: refusal shown on the board
            }
        }

        // 3. Pull requests of any branch of the card, open or closed, that were never merged.
        for branch in std::iter::once(&card.delivery_branch).chain(&card.earlier_branches) {
            for p in pulls(branch).iter().filter(|p| !p.merged) {
                let Some(sha) = p.head_sha.as_deref().filter(|s| is_hex(s, 40..=40)) else {
                    continue;
                };
                if !repo.resolves(sha) {
                    repo.git(&[
                        "fetch",
                        "--no-tags",
                        "origin",
                        &format!("refs/pull/{}/head", p.number),
                    ]);
                }
                if !repo.resolves(sha) {
                    continue;
                }
                let Some(n) = repo.ahead_of(&main, sha) else {
                    continue;
                };
                let state = if p.state == "open" {
                    "aperta"
                } else {
                    "chiusa senza merge"
                }; // allow-italian: refusal shown on the board
                return Ok(Some(format!(
                    "la PR #{} del ramo `{branch}` ({state}, {n} commit non su main)",
                    p.number
                ))); // allow-italian: refusal shown on the board
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Probes(
        Result<DeliveryFacts, String>,
        Result<Option<String>, String>,
    );

    impl DeliveryProbes for Probes {
        fn delivery(&self, _: &str, _: &str, _: &str) -> Result<DeliveryFacts, String> {
            self.0.clone()
        }
        fn prior_work(&self, _: &str, _: &PriorWorkQuery) -> Result<Option<String>, String> {
            self.1.clone()
        }
    }

    #[test]
    fn a_card_with_nothing_recorded_is_refused_only_over_a_later_branch_of_its_own() {
        let probes = Probes(
            Err("not asked".into()),
            Ok(Some("the branch `topics/later`".into())),
        );
        let card = |v: serde_json::Value| Card(v);
        let later = card(
            serde_json::json!({ "priorBranch": "topics/old", "pastDeliveryBranches": ["topics/old", "topics/later"] }),
        );
        assert!(unrecorded_work_reason(&later, &probes)
            .is_some_and(|r| r.contains("nessun ramo né commit") && r.contains("topics/later")));
        for row in [
            serde_json::json!({ "priorBranch": "topics/old" }),
            serde_json::json!({ "deliveryBranch": "topics/x", "pastDeliveryBranches": ["topics/later"] }),
            serde_json::json!({ "deliveryCommit": "abc", "pastDeliveryBranches": ["topics/later"] }),
        ] {
            assert_eq!(unrecorded_work_reason(&card(row), &probes), None);
        }
    }

    fn facts(branch: Option<bool>, in_branch: Option<bool>, in_main: Option<bool>) -> Probes {
        Probes(
            Ok(DeliveryFacts {
                branch_on_origin: branch,
                commit_in_branch: in_branch,
                commit_in_main: in_main,
            }),
            Ok(None),
        )
    }

    fn refused(card: Value, probes: &Probes) -> Option<&'static str> {
        approve_delivery_guard(Card(card), || Ok(None), probes)
            .1
            .map(|r| r.code)
    }

    #[test]
    fn only_a_definite_answer_refuses_a_delivered_commit() {
        let card = || json!({ "projectId": "p", "deliveryBranch": "topics/a", "deliveryCommit": "abcdef0" });
        let missing = Some(DELIVERY_MISSING_CODE);
        assert_eq!(
            refused(card(), &facts(Some(false), None, Some(false))),
            missing
        );
        assert_eq!(
            refused(card(), &facts(Some(true), Some(false), Some(false))),
            missing
        );
        assert_eq!(refused(card(), &facts(Some(false), None, Some(true))), None);
        assert_eq!(refused(card(), &facts(None, None, None)), None);
        assert_eq!(refused(card(), &Probes(Err("git".into()), Ok(None))), None);
    }

    #[test]
    fn a_branch_git_cannot_read_is_refused_and_an_empty_one_only_over_earlier_code() {
        let card = json!({ "projectId": "p", "deliveryBranch": "topics/a" });
        assert_eq!(
            refused(card.clone(), &facts(None, None, None)),
            Some("delivery_commit_missing")
        );
        let captured = |place: Option<&str>| {
            let probes = Probes(Err("unused".into()), Ok(place.map(str::to_string)));
            approve_delivery_guard(Card(card.clone()), || Ok(Some(Card(card.clone()))), &probes)
                .1
                .map(|r| r.code)
        };
        assert_eq!(captured(Some("elsewhere")), Some(DELIVERY_MISSING_CODE));
        assert_eq!(captured(None), None);
    }
}
