//! A new attempt on the same card starts from the previous attempt's work
//! (`task-dispatcher-carryover.ts`): the previous worktree, else its branch in a
//! new folder, else from scratch. Fail-closed: when in doubt, from scratch with
//! the reason in the kickoff.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::ports_helpers::{Attempt, CarryHost, GitOutput, ResumeGit};
use crate::support::{js_trim, utf16_prefix};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CarriedWorktree {
    pub worktree_id: String,
    /// The branch the work resumes from; `None` = fresh worktree.
    pub carried_branch: Option<String>,
    pub reused: bool,
    /// A new directory on the previous attempt's branch.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revived: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_conflict: Option<Vec<String>>,
    /// Why a previous attempt was not resumed; `None` = nothing to resume or resumed.
    pub fresh_reason: Option<String>,
    /// The previous branch is alive and could not be reopened: said on the card.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncommitted: Option<Vec<String>>,
    /// `merge_conflict` is against the local base, not origin's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_base: Option<bool>,
}

/// What git says about the previous branch before resuming it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ResumeFacts {
    pub pending_op: Option<String>,
    /// The branch is already in the base.
    pub landed: bool,
    /// The base the branch was born from; `None` = unknown, which blocks.
    pub base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_derived: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncommitted: Option<Vec<String>>,
    pub worktree_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_gone: Option<bool>,
    /// The judgment was made against the local base: origin's shares no commit with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_base: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn set(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn indented(lines: &[String]) -> String {
    lines.iter().take(30).map(|l| format!("    {l}")).collect::<Vec<_>>().join("\n")
}

/// `None` = the branch can be resumed; else the reason to start from scratch.
pub fn resume_block_reason(facts: &ResumeFacts, base_branch: &str) -> Option<String> {
    if let Some(error) = set(&facts.error) {
        return Some(format!("the checks on the previous branch failed ({error})"));
    }
    if let Some(op) = set(&facts.pending_op) {
        return Some(format!("an interrupted {op} was left in the previous worktree"));
    }
    if facts.landed {
        if let Some(lines) = facts.uncommitted.as_deref().filter(|l| !l.is_empty()) {
            return Some(format!(
                "the previous branch is already in {base_branch}, but its worktree `{}` still has uncommitted changes. That worktree was left untouched: copy from it whatever is still needed. Its `git status --short`:\n{}",
                facts.worktree_path.as_deref().unwrap_or("?"),
                indented(lines)
            ));
        }
        return Some(format!("the previous branch is already in {base_branch}"));
    }
    let Some(base) = set(&facts.base) else { return Some("the previous branch's base is not a known branch".into()) };
    (base != base_branch).then(|| format!("the previous branch was based on {base}, the card asks for {base_branch}"))
}

fn is_sha(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn strip<'a>(s: &'a str, prefix: &str) -> &'a str {
    s.strip_prefix(prefix).unwrap_or(s)
}

/// Normalizes a stored baseRef: `origin/main` to `main`; a sha or an attempt branch is unknown.
pub fn normalize_base_ref(reference: Option<&str>) -> Option<String> {
    let r = reference.filter(|r| !r.is_empty())?;
    if r.starts_with("refs/topics/") {
        return None;
    }
    let name = strip(strip(strip(r, "refs/remotes/"), "refs/heads/"), "origin/");
    (!is_sha(name) && !name.starts_with("topics/")).then(|| name.to_owned())
}

pub const RESUME_FETCH_TIMEOUT_MS: u64 = 10_000;

pub struct ProbeInput<'a> {
    pub repo_path: &'a str,
    pub worktree_path: Option<&'a str>,
    pub branch: &'a str,
    pub base_branch: &'a str,
    pub recorded_base: Option<&'a str>,
    pub fetch_timeout_ms: Option<u64>,
}

fn non_blank_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').filter(|l| !js_trim(l).is_empty())
}

/// What git itself said, for a reason a person can act on.
fn said(output: &GitOutput) -> String {
    let line = non_blank_lines(&output.out).next().map(|l| utf16_prefix(js_trim(l), 160));
    line.map_or_else(String::new, |l| format!(": {l}"))
}

/// The questions to git, on the real repo. Any failure lands in `error` and blocks the resume.
pub async fn probe_resume_git(git: &dyn ResumeGit, input: ProbeInput<'_>) -> ResumeFacts {
    let base = normalize_base_ref(input.recorded_base);
    let worktree_gone = !input.worktree_path.is_some_and(|p| !p.is_empty() && Path::new(p).exists());
    let mut facts = ResumeFacts {
        base: base.clone(),
        worktree_path: input.worktree_path.map(str::to_owned),
        worktree_gone: Some(worktree_gone),
        ..ResumeFacts::default()
    };
    macro_rules! fail {
        ($($why:tt)*) => {{
            facts.error = Some(format!($($why)*));
            return facts;
        }};
    }
    // No usable recorded base: it is read from git below.
    let derive_base = base.is_none();
    if !derive_base && base.as_deref().is_none_or(|b| b.is_empty() || b != input.base_branch) {
        return facts;
    }
    if let (false, Some(worktree)) = (worktree_gone, input.worktree_path) {
        let gd = git.git(worktree, &["rev-parse", "--absolute-git-dir"], None).await;
        if gd.code != 0 {
            fail!("cannot read the previous worktree's git dir");
        }
        let dir = Path::new(js_trim(&gd.out));
        let ops = [("rebase-merge", "rebase"), ("rebase-apply", "rebase"), ("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick")];
        facts.pending_op = ops.iter().find(|(file, _)| dir.join(file).exists()).map(|(_, op)| (*op).to_owned());
        let st = git.git(worktree, &["status", "--short"], None).await;
        if st.code != 0 {
            fail!("git status failed in the previous worktree");
        }
        facts.uncommitted = Some(non_blank_lines(&st.out).map(str::to_owned).collect());
    }
    let (repo, branch, base_branch) = (input.repo_path, input.branch, input.base_branch);
    let local = format!("refs/heads/{branch}");
    if git.git(repo, &["rev-parse", "--verify", "--quiet", &local], None).await.code != 0 {
        fail!("branch {branch} not found");
    }
    // "Already in main" is only true against a fresh main.
    let timeout = input.fetch_timeout_ms.unwrap_or(RESUME_FETCH_TIMEOUT_MS);
    let fetched = git.git(repo, &["fetch", "--quiet", "origin", base_branch], Some(timeout)).await;
    let (own_base, tracking) = (format!("refs/heads/{base_branch}"), format!("refs/remotes/origin/{base_branch}"));
    // Exit 1 is git's definite "no common commit": origin is not where this project
    // merges (a mirror born again from one commit), so the local base is.
    let unrelated = git.git(repo, &["merge-base", &own_base, &tracking], None).await.code == 1;
    if fetched.code != 0 && !unrelated {
        fail!("git fetch origin {base_branch} failed{}", said(&fetched));
    }
    let upstream = if unrelated { own_base } else { format!("origin/{base_branch}") };
    facts.local_base = unrelated.then_some(true);
    if git.git(repo, &["rev-parse", "--verify", "--quiet", &upstream], None).await.code != 0 {
        fail!("{upstream} not found");
    }
    if derive_base {
        // The card's base, unless git shows the branch was born from another branch.
        let recorded = input.recorded_base.map(|r| strip(strip(r, "refs/remotes/"), "origin/"));
        if let Some(recorded) = recorded.filter(|r| !r.is_empty() && (is_sha(r) || r.starts_with("refs/topics/"))) {
            for (a, b) in [(recorded, branch), (recorded, upstream.as_str())] {
                if git.git(repo, &["merge-base", "--is-ancestor", a, b], None).await.code != 0 {
                    return facts;
                }
            }
        }
        let mb = git.git(repo, &["merge-base", branch, &upstream], None).await;
        if mb.code != 0 || js_trim(&mb.out).is_empty() {
            return facts;
        }
        let mut tips = Vec::new();
        for reference in [branch, upstream.as_str()] {
            let r = git.git(repo, &["for-each-ref", "--merged", reference, "--format=%(refname)", "refs/heads", "refs/remotes"], None).await;
            tips.push((r.code == 0).then_some(r.out));
        }
        let (Some(Some(in_branch)), Some(Some(in_base))) = (tips.first(), tips.get(1)) else { fail!("git for-each-ref failed") };
        let in_base: HashSet<&str> = non_blank_lines(in_base).collect();
        let suffix = format!("/{branch}");
        let own = |r: &str| r == local || (r.ends_with(&suffix) && r.starts_with("refs/remotes/"));
        if non_blank_lines(in_branch).any(|r| !in_base.contains(r) && !own(r)) {
            return facts;
        }
        facts.base = Some(base_branch.to_owned());
        facts.base_derived = Some(true);
    }
    let asked = git.git(repo, &["merge-base", "--is-ancestor", branch, &upstream], None).await;
    let ancestor = asked.code;
    if ancestor == 0 {
        facts.landed = true;
    } else if ancestor != 1 {
        fail!("git merge-base failed{}", said(&asked));
    } else {
        // Squash-landed = merging the branch into the base changes nothing. A conflict = not landed.
        let merged = git.git(repo, &["merge-tree", "--write-tree", &upstream, branch], None).await;
        if merged.code != 0 && merged.code != 1 {
            fail!("git merge-tree failed{}", said(&merged));
        }
        let tree = format!("{upstream}^{{tree}}");
        let base_tree = git.git(repo, &["rev-parse", &tree], None).await;
        if base_tree.code != 0 {
            fail!("git rev-parse of the base tree failed");
        }
        facts.landed = merged.code == 0 && js_trim(merged.out.split('\n').next().unwrap_or_default()) == js_trim(&base_tree.out);
    }
    facts
}

/// The latest attempt with a worktree whose work still belongs to the card.
pub fn previous_attempt_with_worktree(attempts: &[Attempt]) -> Option<&Attempt> {
    let mut usable: Vec<&Attempt> =
        attempts.iter().filter(|a| set(&a.worktree_id).is_some() && a.state != "discarded").collect();
    usable.sort_by_key(|a| std::cmp::Reverse(a.idx));
    usable.first().copied()
}

#[derive(Default)]
pub struct CarryInput<'a> {
    pub task_id: &'a str,
    pub project_store_id: &'a str,
    pub base_branch: Option<&'a str>,
    /// The work branch of the repository, for a card that names no base.
    pub work_branch: &'a str,
    /// A node's mirror card: its branch is born from what origin published.
    pub published_only: bool,
    pub landing_state: Option<&'a str>,
    pub land_intent: Option<&'a str>,
}

async fn fresh(host: &dyn CarryHost, input: &CarryInput<'_>, reason: Option<String>) -> Result<CarriedWorktree, String> {
    if let Some(reason) = reason.as_deref().filter(|r| !r.is_empty()) {
        host.log(&format!("not resuming previous attempt for {}: {reason}", input.task_id), None);
    }
    let born = input.base_branch.filter(|b| !b.is_empty());
    let worktree_id = host.create_worktree(input.project_store_id, born, input.published_only).await?;
    Ok(CarriedWorktree {
        worktree_id,
        carried_branch: None,
        reused: false,
        revived: None,
        merge_conflict: None,
        fresh_reason: reason,
        card_note: None,
        uncommitted: None,
        local_base: None,
    })
}

pub async fn resolve_carried_worktree(host: &dyn CarryHost, input: CarryInput<'_>) -> Result<CarriedWorktree, String> {
    let base_branch = input.base_branch.filter(|b| !b.is_empty()).unwrap_or(input.work_branch);
    let attempts = host.attempts(input.task_id).unwrap_or_default();
    let prev = previous_attempt_with_worktree(&attempts);
    let Some((prev, worktree)) = prev.and_then(|p| Some((p, set(&p.worktree_id)?))) else {
        return fresh(host, &input, None).await;
    };
    if !host.has_resume_probe() {
        return fresh(host, &input, Some("the resume checks are not available".into())).await;
    }
    // The land squashes the branch into the base and deletes it: resuming it would race the land.
    if input.landing_state == Some("landed") {
        return fresh(host, &input, Some(format!("the card's work is already landed in {base_branch}"))).await;
    }
    if input.land_intent.is_some_and(|i| !i.is_empty()) {
        return fresh(host, &input, Some("a land of this card is queued: its branch belongs to the land now".into())).await;
    }
    let registered = host.worktree_branch(worktree).ok().flatten();
    let Some(branch) = registered.clone().or_else(|| prev.branch.clone()).filter(|b| !b.is_empty()) else {
        return fresh(host, &input, Some("the previous branch is not known".into())).await;
    };
    let facts = match host.resume_probe(input.project_store_id, worktree, &branch, base_branch).await {
        Ok(facts) => facts,
        Err(err) => {
            host.log(&format!("resume probe failed for {}", input.task_id), Some(&err));
            None
        }
    };
    let Some(facts) = facts else {
        return fresh(host, &input, Some("the checks on the previous branch could not run".into())).await;
    };
    if let Some(reason) = resume_block_reason(&facts, base_branch) {
        return fresh(host, &input, Some(reason)).await;
    }
    if facts.worktree_gone == Some(true) || registered.as_deref().is_none_or(str::is_empty) {
        // The branch is alive and not landed: a new folder on it, never a restart from main.
        let mut card_note = None;
        if host.has_revive_worktree() {
            match host.revive_worktree(input.project_store_id, &branch, base_branch).await {
                Ok((worktree_id, merge_conflict)) => {
                    return Ok(CarriedWorktree {
                        worktree_id,
                        carried_branch: Some(branch),
                        reused: false,
                        revived: Some(true),
                        merge_conflict: Some(merge_conflict),
                        fresh_reason: None,
                        card_note: None,
                        uncommitted: Some(Vec::new()),
                        local_base: facts.local_base,
                    })
                }
                Err(err) => {
                    host.log(&format!("reviving branch {branch} failed for {}", input.task_id), Some(&err));
                    card_note = Some(branch_not_reopened_note(&branch, base_branch));
                }
            }
        }
        let reason = format!("the previous worktree folder is gone; its branch `{branch}` is still in the repo: inspect it with `git log {base_branch}..{branch}` and cherry-pick what is still needed");
        return Ok(CarriedWorktree { card_note, ..fresh(host, &input, Some(reason)).await? });
    }
    Ok(CarriedWorktree {
        worktree_id: worktree.to_owned(),
        carried_branch: Some(branch),
        reused: true,
        revived: None,
        merge_conflict: None,
        fresh_reason: None,
        card_note: None,
        uncommitted: Some(facts.uncommitted.unwrap_or_default()),
        local_base: None,
    })
}

/// The worktree to clean after a launch was deferred: only one born for this launch.
pub fn release_deferred_worktree(carried: &CarriedWorktree) -> Option<&str> {
    (!carried.reused && carried.revived != Some(true)).then_some(carried.worktree_id.as_str())
}

/// The first line the new agent reads: work exists, do not redo it.
pub fn carry_over_kickoff_note(branch: &str, uncommitted: &[String]) -> String {
    let dirty = if uncommitted.is_empty() {
        String::new()
    } else {
        format!("It also left uncommitted changes (`git status --short`):\n{}\n", indented(uncommitted))
    };
    format!("A previous attempt on this card already worked on branch `{branch}` and its commits are in your working tree. Read `git log main..HEAD`, `git status --short` (uncommitted changes count as work too) and the card's comments first, then continue from there: do not redo work that is already committed or already in the tree.\n{dirty}\n")
}

/// A revived branch whose merge of the base stopped on a conflict.
pub fn merge_conflict_note(branch: &str, base_branch: &str, local_base: bool, files: &[String]) -> String {
    let files = files.iter().map(|f| format!("`{f}`")).collect::<Vec<_>>().join(", ");
    let remote = if local_base { "" } else { "origin/" };
    format!("Ripreso il tuo ramo `{branch}`; {base_branch} non si fonde da solo: conflitto in {files}, fondi tu (`git merge {remote}{base_branch}`).") // allow-italian: kickoff line
}

/// On the card, for the person: its work is on a branch this attempt does not start from.
fn branch_not_reopened_note(branch: &str, base_branch: &str) -> String {
    format!("Il ramo `{branch}` di questa card esiste ancora, ma non si è potuto riaprire: questo tentativo riparte da {base_branch}.") // allow-italian: card thread text
}

pub fn fresh_start_kickoff_note(reason: &str) -> String {
    format!("A previous attempt on this card exists but was NOT resumed: {reason}. This attempt starts from scratch on the card's base branch.\n\n")
}

/// The session of a previous attempt that still has a live turn.
pub fn live_attempt_session(attempts: &[Attempt], is_session_busy: Option<&dyn Fn(&str) -> Result<bool, String>>) -> Option<String> {
    let busy = is_session_busy?;
    attempts
        .iter()
        .filter(|a| a.state == "running")
        .filter_map(|a| set(&a.topic_id))
        .map(|topic| format!("topic:{}", utf16_prefix(topic, 8)))
        .find(|key| busy(key).unwrap_or(false)) // when unsure, do not block
}
