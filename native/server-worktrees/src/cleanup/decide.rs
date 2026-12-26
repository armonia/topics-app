//! The pure decisions of `server/services/worktree-gc.ts`.

use serde::{Deserialize, Serialize};

pub const REVIEW_ON_MAIN_REASON: &str = "card in review con il ramo già su main: checkout liberato, branch conservato";
/// `MIN_REMOVAL_AGE_MS` of `worktree-root-gc.ts`.
pub const MIN_REMOVAL_AGE_MS: i64 = 24 * 3_600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReapAction {
    Reap,
    ArchiveThenFree,
    FreeCheckout,
    CommitResidue,
    Abandon,
    Keep,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReapDecision {
    pub action: ReapAction,
    pub reason: String,
}

fn decision(action: ReapAction, reason: impl Into<String>) -> ReapDecision {
    ReapDecision { action, reason: reason.into() }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Backlog,
    Todo,
    InProgress,
    Review,
    Done,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Backlog => "backlog",
            TaskStatus::Todo => "todo",
            TaskStatus::InProgress => "in_progress",
            TaskStatus::Review => "review",
            TaskStatus::Done => "done",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Branch,
    Reuse,
    Detached,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReapInput {
    #[serde(default)]
    pub task_status: Option<TaskStatus>,
    #[serde(default)]
    pub task_archived: bool,
    #[serde(default)]
    pub has_real_dirt: bool,
    #[serde(default)]
    pub unregistered: bool,
    #[serde(default)]
    pub merged_into_main: bool,
    #[serde(default)]
    pub branch_gone: bool,
    #[serde(default)]
    pub can_commit_residue: bool,
    pub mode: Mode,
    #[serde(default)]
    pub idle_days: Option<f64>,
    #[serde(default)]
    pub abandon_after_days: f64,
}

fn abandoned_days(input: &ReapInput) -> Option<f64> {
    let days = input.idle_days?;
    let abandoned = input.abandon_after_days > 0.0
        && input.task_status == Some(TaskStatus::InProgress)
        && days >= input.abandon_after_days
        && !input.has_real_dirt
        && input.mode != Mode::Detached;
    abandoned.then_some(days)
}

pub fn decide_worktree_reap(input: &ReapInput) -> ReapDecision {
    use ReapAction::*;
    let terminal = matches!(input.task_status, None | Some(TaskStatus::Done)) || input.task_archived;
    let own_branch = input.mode == Mode::Branch && !input.branch_gone;
    if !terminal {
        if let Some(days) = abandoned_days(input) {
            return decision(Abandon, format!("task fermo in 'in_progress' da {} giorni", days.floor()));
        }
        if input.task_status == Some(TaskStatus::Review) && input.merged_into_main && !input.has_real_dirt && !input.unregistered && own_branch {
            return decision(FreeCheckout, REVIEW_ON_MAIN_REASON);
        }
        // `terminal` is false only with a status.
        let status = input.task_status.map_or("", TaskStatus::as_str);
        return decision(Keep, format!("task '{status}' attivo"));
    }
    if input.unregistered {
        if input.merged_into_main {
            return decision(Reap, "cartella non più registrata in git, lavoro già su main");
        }
        if own_branch {
            return decision(FreeCheckout, "cartella non più registrata in git: branch conservato, checkout liberato");
        }
        return decision(Keep, "cartella non più registrata in git e nessun ramo che ne conservi i commit");
    }
    if input.has_real_dirt {
        let orphan = input.task_status.is_none() && !input.task_archived;
        if orphan && input.can_commit_residue && own_branch {
            return decision(CommitResidue, "modifiche non committate: si salvano sul branch, poi il checkout è una copia in più");
        }
        return decision(Keep, "modifiche non committate (junk escluso)");
    }
    if input.merged_into_main {
        return decision(Reap, "già interamente su main");
    }
    if own_branch {
        return decision(ArchiveThenFree, "closed task with commits not on main: archive the branch, then free the checkout");
    }
    decision(Keep, "unmerged commits with no branch of their own to archive: human decision")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GhostAction {
    None,
    Park,
    Unbind,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Ghost {
    pub task: GhostAction,
    pub reason: &'static str,
}

/// A worktree row whose branch is gone.
pub fn decide_ghost_row(status: Option<TaskStatus>, archived: bool, delivery_landed: Option<bool>) -> Ghost {
    if matches!(status, None | Some(TaskStatus::Done)) || archived {
        return Ghost { task: GhostAction::None, reason: "branch già sparito (riga fantasma)" };
    }
    if delivery_landed == Some(true) {
        return Ghost { task: GhostAction::Unbind, reason: "il ramo è stato potato dopo un atterraggio riuscito" };
    }
    let task = if status == Some(TaskStatus::Review) { GhostAction::Unbind } else { GhostAction::Park };
    Ghost { task, reason: "il branch del worktree non esiste più" }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LandOutcome {
    Landed,
    Nothing,
    Conflict,
    Skipped,
}

impl LandOutcome {
    fn as_str(self) -> &'static str {
        match self {
            LandOutcome::Landed => "landed",
            LandOutcome::Nothing => "nothing",
            LandOutcome::Conflict => "conflict",
            LandOutcome::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BranchState {
    Gone,
    Merged,
    Unmerged,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostLandInput {
    pub outcome: LandOutcome,
    pub branch_after: BranchState,
    #[serde(default)]
    pub dirt_after: Vec<String>,
    #[serde(default)]
    pub dirt_readable: Option<bool>,
    /// Why an unmerged branch is so although its pull request was merged.
    #[serde(default)]
    pub merged_pr_note: Option<String>,
}

pub fn decide_post_land_reap(input: &PostLandInput) -> ReapDecision {
    use ReapAction::*;
    if input.dirt_readable == Some(false) {
        return decision(Keep, "stato dell'albero illeggibile dopo il land (git status non ha risposto)");
    }
    if !input.dirt_after.is_empty() {
        return decision(Keep, format!("modifiche non committate dopo il land ({} file)", input.dirt_after.len()));
    }
    let outcome = input.outcome.as_str();
    if matches!(input.outcome, LandOutcome::Conflict | LandOutcome::Skipped) {
        return if input.branch_after == BranchState::Gone {
            decision(Keep, format!("land {outcome} e branch sparito: la cartella è l'unica copia"))
        } else {
            decision(FreeCheckout, format!("land {outcome}: branch conservato, checkout liberato"))
        };
    }
    if input.branch_after == BranchState::Unmerged {
        let reason = match input.merged_pr_note.as_deref().filter(|n| !n.is_empty()) {
            Some(note) => format!("land '{outcome}': {note}"),
            None => format!("land '{outcome}' ma il contenuto NON risulta su main: branch conservato, checkout liberato"),
        };
        return decision(FreeCheckout, reason);
    }
    decision(Reap, format!("land '{outcome}' verificato su main"))
}

pub fn should_slim_on_keep(status: Option<TaskStatus>, archived: bool) -> bool {
    archived || matches!(status, None | Some(TaskStatus::Review | TaskStatus::Done))
}

/// The digits of a reason become `N`, so that equal reasons count together.
pub fn normalize_keep_reason(reason: &str) -> String {
    // A reason that names a file or a command is shown as it is, digits included.
    let names = [crate::ports::OWN_FILE_REASON, crate::ports::HIDDEN_FILE_REASON, super::holders::PROCESS_INSIDE_REASON];
    if names.iter().any(|prefix| reason.starts_with(prefix)) {
        return reason.to_owned();
    }
    let mut out = String::with_capacity(reason.len());
    let mut in_number = false;
    for c in reason.chars() {
        if c.is_ascii_digit() {
            if !in_number {
                out.push('N');
            }
            in_number = true;
        } else {
            in_number = false;
            out.push(c);
        }
    }
    out.trim().to_owned()
}
