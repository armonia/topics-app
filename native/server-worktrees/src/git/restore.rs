//! `shared/checkpoint-plan.ts` and `checkpoint-restore-plan.ts`: which paths going
//! back to a checkpoint may touch, decided before any is. Only what this session
//! wrote and nobody changed since; everything else is named and left alone.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Serialize};
use topics_server_core::js;
use topics_server_files::paths;

use super::checkpoints::*;

/// Paths handed to one `git restore`: a turn can touch thousands.
const RESTORE_BATCH: usize = 200;

/// What undoing the turn does: `added` is deleted, the others are written back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RestorePathState {
    Added,
    Modified,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RestorePlanEntry {
    pub path: String,
    pub state: RestorePathState,
    /// `changed-after-checkpoint`, on a skipped entry.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub reason: Option<String>,
}

/// The first three stop the whole gesture; with the others only the files cannot
/// be put back, and the conversation still can.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RestoreBlockerCode {
    TurnInProgress,
    OtherSessionActive,
    NoCheckpoint,
    NotARepo,
    /// Only the routes say this one: a checkpoint from before file snapshots.
    LegacyCheckpoint,
    NoTurnMark,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RestoreBlocker {
    pub code: RestoreBlockerCode,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePlan {
    pub target_commit: String,
    pub latest_commit: Option<String>,
    pub entries: Vec<RestorePlanEntry>,
    pub skipped: Vec<RestorePlanEntry>,
    pub blockers: Vec<RestoreBlocker>,
    pub safe: bool,
}

/// What a route says next to the plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreVerdict {
    pub can_proceed: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub blocked_by: Option<RestoreBlockerCode>,
    pub files_restorable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreOutcome {
    pub restored: usize,
    pub removed: usize,
    /// `None` on a detached HEAD, which was so before.
    pub branch: Option<String>,
    /// Always false: only the files come back.
    pub conversation_rewound: bool,
    pub skipped: Vec<RestorePlanEntry>,
}

fn blocker(code: RestoreBlockerCode, detail: Option<String>) -> RestoreBlocker {
    RestoreBlocker { code, detail }
}

/// What changed between two snapshots. Without rename detection a moved file is
/// one path to delete and one to write back.
///
/// Known defect of the Bun server, reproduced on purpose: git names the paths from
/// the root of the repository, and [`apply_restore_plan`] reads them from `project`.
/// When `project` is a subfolder `pkg`, undoing `pkg/a.txt` acts on `pkg/pkg/a.txt`:
/// it deletes or overwrites that file, or fails when there is none. The cure is
/// `--relative` on both diffs, on both servers.
fn manifest_between(project: &Path, from: &str, to: &str) -> Result<Vec<RestorePlanEntry>, String> {
    let args = ["diff", "--name-status", "-z", "--no-renames", from, to];
    let out = answer_of(checkpoint_git(project, &args, Vec::new(), CHECKPOINT_GIT_TIMEOUT), "diff")?;
    let mut fields = out.split('\0');
    let mut entries = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let state = match status.chars().next() {
            Some('A') => RestorePathState::Added,
            Some('D') => RestorePathState::Deleted,
            // `T`: a file that became a link, or the other way round.
            Some('M' | 'T') => RestorePathState::Modified,
            _ => continue,
        };
        entries.push(RestorePlanEntry { path: path.to_owned(), state, reason: None });
    }
    Ok(entries)
}

/// Another session with a snapshot of this folder younger than `latest`: its turn
/// interleaves with ours. Git dates are whole seconds; the same second is not later.
fn other_session_after(project: &Path, session_key: &str, latest: &TurnCheckpoint) -> Option<RestoreBlocker> {
    let args = ["for-each-ref", "--format=%(refname)%09%(creatordate:unix)", CHECKPOINT_REF_ROOT];
    let out = checkpoint_git(project, &args, Vec::new(), CHECKPOINT_GIT_TIMEOUT);
    if !out.ok() {
        return None;
    }
    let dated: Vec<(&str, i64)> =
        out.stdout.lines().filter_map(|line| line.split_once('\t')).filter_map(|(name, at)| Some((name, at.parse().ok()?))).collect();
    let ours = session_ref_slug(session_key);
    let our_time = dated.iter().find(|(name, _)| *name == latest.reference).map(|(_, at)| *at);
    let (slug, at) = dated
        .iter()
        .filter_map(|(name, at)| Some((name.strip_prefix(CHECKPOINT_REF_ROOT)?.strip_prefix('/')?.split('/').next()?, *at)))
        .filter(|(slug, at)| *slug != ours && Some(*at) > our_time)
        .reduce(|newest, next| if next.1 > newest.1 { next } else { newest })?;
    Some(blocker(RestoreBlockerCode::OtherSessionActive, Some(format!("{slug} at {}", js::iso_time(at.saturating_mul(1000))))))
}

/// `turn_active`: this session is writing right now. Only the caller knows.
pub fn build_restore_plan(project: &Path, session_key: &str, target_commit: &str, turn_active: bool) -> Result<RestorePlan, String> {
    let refused = |code, detail| RestorePlan {
        target_commit: target_commit.to_owned(),
        latest_commit: None,
        entries: Vec::new(),
        skipped: Vec::new(),
        blockers: vec![blocker(code, detail)],
        safe: false,
    };
    if !is_git_repo(project) {
        return Ok(refused(RestoreBlockerCode::NotARepo, None));
    }
    let all = list_turn_checkpoints(project, session_key);
    let Some(latest) = all.first().filter(|_| all.iter().any(|checkpoint| checkpoint.commit == target_commit)) else {
        return Ok(refused(RestoreBlockerCode::NoCheckpoint, Some(format!("{} checkpoints in session", all.len()))));
    };
    let mut blockers = Vec::new();
    if turn_active {
        blockers.push(blocker(RestoreBlockerCode::TurnInProgress, None));
    }
    blockers.extend(other_session_after(project, session_key, latest));
    let manifest = manifest_between(project, target_commit, &latest.commit)?;
    let changed: HashSet<String> = with_worktree_index(project, |env| {
        // Known defect of the Bun server, reproduced on purpose: the output is trimmed,
        // so a first name that starts with a blank loses it, does not match its entry,
        // and a file changed after the turn is restored over instead of skipped. The
        // cure is to read this list untrimmed, on both servers.
        let args = ["diff", "--cached", "--name-only", "-z", &latest.commit];
        let out = answer_of(checkpoint_git(project, &args, env.clone(), CHECKPOINT_GIT_TIMEOUT), "diff")?;
        Ok(out.split('\0').filter(|path| !path.is_empty()).map(str::to_owned).collect())
    })?;
    // A turn that ended leaves an `after`. Without it nobody can say whose the
    // changes are, and both guesses are wrong.
    if latest.kind == CheckpointKind::Before && !changed.is_empty() && !turn_active {
        blockers.push(blocker(RestoreBlockerCode::NoTurnMark, Some(format!("{} paths", changed.len()))));
    }
    let (skipped, entries): (Vec<_>, Vec<_>) = manifest.into_iter().partition(|entry| changed.contains(&entry.path));
    let skipped = skipped.into_iter().map(|entry| RestorePlanEntry { reason: Some("changed-after-checkpoint".into()), ..entry }).collect();
    Ok(RestorePlan {
        target_commit: target_commit.to_owned(),
        latest_commit: Some(latest.commit.clone()),
        entries,
        skipped,
        safe: blockers.is_empty(),
        blockers,
    })
}

/// Carries the plan out, or refuses it whole. HEAD and the index stay where they are.
pub fn apply_restore_plan(project: &Path, plan: &RestorePlan) -> Result<RestoreOutcome, String> {
    if !plan.safe {
        let codes: Vec<String> = plan
            .blockers
            .iter()
            .filter_map(|blocker| Some(serde_json::to_value(blocker.code).ok()?.as_str()?.to_owned()))
            .collect();
        return Err(format!("restore refused: {}", codes.join(", ")));
    }
    let (added, written): (Vec<_>, Vec<_>) = plan.entries.iter().partition(|entry| entry.state == RestorePathState::Added);
    let root = paths::resolve(project);
    // Never outside the project; a file that cannot be deleted does not stop the rest.
    let removed = added
        .iter()
        .map(|entry| paths::resolve(root.join(&entry.path)))
        .filter(|path| paths::is_inside(path, &root) && path.exists() && std::fs::remove_file(path).is_ok())
        .count();
    for batch in written.chunks(RESTORE_BATCH) {
        let mut args = vec!["restore", "--source", &plan.target_commit, "--worktree", "--"];
        args.extend(batch.iter().map(|entry| entry.path.as_str()));
        // A path with `*` or `[` in it is a name, not a pattern.
        let literal = vec![("GIT_LITERAL_PATHSPECS".to_owned(), "1".to_owned())];
        answer_of(checkpoint_git(project, &args, literal, CHECKPOINT_GIT_TIMEOUT), "restore")?;
    }
    let head = checkpoint_git(project, &["symbolic-ref", "--short", "HEAD"], Vec::new(), CHECKPOINT_GIT_TIMEOUT);
    Ok(RestoreOutcome {
        restored: written.len(),
        removed,
        branch: head.ok().then_some(head.stdout),
        conversation_rewound: false,
        skipped: plan.skipped.clone(),
    })
}
