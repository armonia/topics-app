//! What the review area needs from other parts of the server.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::api::{InspectionReport, OutcomeRecord, ReplayComment, ScheduledReviewCard, SenseOptions, SenseVerdict, ThreadLine};

/// Pure rules owned elsewhere: the automatic land (`auto-land.ts`), the
/// workflow rules, the ask classes, the comment authors, the board's words and
/// the model catalog.
pub trait ReviewPolicy {
    /// `personPlace`: why a person must look at this path, or `None`.
    fn person_place(&self, path: &str, extra: &[Value]) -> Option<String>;
    /// `sameCommit`.
    fn same_commit(&self, a: Option<&str>, b: Option<&str>) -> bool;
    /// `personSpokeSinceReview`.
    fn person_spoke_since_review(&self, review_at: Option<&str>, thread: &[ReplayComment]) -> bool;
    /// `asksOnlyApproval`.
    fn asks_only_approval(&self, text: &str) -> bool;
    /// `effectiveReviewerCovers`.
    fn effective_reviewer_covers(&self, covers: &[String]) -> Vec<String>;
    /// `PERSON_ASK_CLASSES`.
    fn person_ask_classes(&self) -> Vec<String>;
    /// `isThreadSpeech`.
    fn is_thread_speech(&self, comment: &ReplayComment) -> bool;
    /// `isPersonSpeech`.
    fn is_person_speech(&self, comment: &ReplayComment) -> bool;
    /// `commentAuthorLabel(author).kind`.
    fn comment_author_kind(&self, author: &str) -> String;
    /// `REAL_DATA_RULE`.
    fn real_data_rule(&self) -> String;
    /// `newestClaudeId(family)`.
    fn newest_claude_id(&self, family: &str) -> String;
}

/// What main says of a delivery: in words, the two that close and stop nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnMain {
    No,
    Yes,
    /// In main's history, and the work was taken back since.
    Undone,
    /// In main's history, and git cannot say whether the work is still there.
    Unclear,
}

impl OnMain {
    /// The door's answer as a script writes it: `true`, `false`, `"undone"`, `"unclear"`.
    pub fn from_word(said: &Value) -> Option<Self> {
        match (said.as_bool(), said.as_str()) {
            (Some(true), _) => Some(Self::Yes),
            (Some(false), _) => Some(Self::No),
            (_, Some("undone")) => Some(Self::Undone),
            (_, Some("unclear")) => Some(Self::Unclear),
            _ => None,
        }
    }
}

/// What of a delivery's whole branch main does not have.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BranchRest {
    Nothing,
    Commit(String),
    /// Git or GitHub did not answer.
    Unknown,
}

impl BranchRest {
    /// The door's answer as a script writes it: `null`, a sha, or `"unknown"`.
    pub fn from_word(said: &Value) -> Self {
        match said.as_str() {
            Some("unknown") => Self::Unknown,
            Some(sha) => Self::Commit(sha.to_string()),
            None if said.is_null() => Self::Nothing,
            None => Self::Unknown,
        }
    }
}

/// What keeps a reviewer from starting: the CI of the delivery's pull request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrCi {
    Red(String),
    /// Running, or a wait that ran out: nothing is spent on the card.
    Held(String),
    /// Green, and the unit suite ran on the delivered commit: it is not run again here.
    UnitRan,
}

/// The doors of one review pass (`ScheduledReviewDeps`). The calls block: the
/// integrator runs a pass off the async threads. An `Err` is what `String(e)`
/// of the rejected promise reads in Bun.
pub trait ReviewDoors {
    /// `Ok(None)`: git could not say.
    fn files(&mut self, card: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String>;
    fn person_paths(&mut self, project_id: &str) -> Vec<Value>;
    /// `unit_ran_in_ci`: the pull request CI ran the unit suite green on this very commit.
    fn inspect(&mut self, card: &ScheduledReviewCard, files: &[String], unit_ran_in_ci: bool) -> Result<InspectionReport, String>;
    /// The branch the card's repository integrates on.
    fn work_branch(&mut self, _card: &ScheduledReviewCard) -> String {
        "main".to_owned()
    }
    fn false_main_claims(&mut self, card: &ScheduledReviewCard) -> Result<Option<Vec<String>>, String>;
    fn on_main(&mut self, card: &ScheduledReviewCard) -> Result<Option<OnMain>, String>;
    fn outside_main(&mut self, card: &ScheduledReviewCard) -> Result<BranchRest, String>;
    fn bounced_before(&mut self, card: &ScheduledReviewCard) -> Option<String>;
    fn sense(&mut self, card: &ScheduledReviewCard, files: &[String], options: Option<&SenseOptions>) -> Result<SenseVerdict, String>;
    fn covers(&mut self, _project_id: &str) -> Vec<String> {
        Vec::new()
    }
    fn diff_chunks(&mut self, _card: &ScheduledReviewCard) -> Result<Option<u32>, String> {
        Ok(None)
    }
    /// Whether there is a thread door at all.
    fn reads_threads(&self) -> bool {
        false
    }
    fn thread(&mut self, _card: &ScheduledReviewCard) -> Result<Option<Vec<ThreadLine>>, String> {
        Ok(None)
    }
    fn record(&mut self, _entry: OutcomeRecord) -> Result<(), String> {
        Ok(())
    }
    fn turn_is_live(&mut self, card: &ScheduledReviewCard) -> bool;
    /// Asked before anything is spent on the delivery; `None`: it may go on.
    fn pr_ci(&mut self, _card: &ScheduledReviewCard) -> Option<PrCi> {
        None
    }
    fn decided_since(&mut self, _card: &ScheduledReviewCard) -> bool {
        false
    }
    fn bounce(&mut self, card: &ScheduledReviewCard, why: &str) -> bool;
    fn answer(&mut self, card: &ScheduledReviewCard, text: &str) -> bool;
    /// Has the card used all its automatic send-backs? A refused one is then a person's turn.
    fn rounds_spent(&mut self, _card: &ScheduledReviewCard) -> bool {
        false
    }
    /// Was this very commit already left to a person with no send-back left, and has nobody spoken since?
    fn left_at_cap(&mut self, _card: &ScheduledReviewCard) -> bool {
        false
    }
    /// Write on the card why it now waits for a person, once per commit.
    fn say_capped(&mut self, _card: &ScheduledReviewCard, _why: &str) {}
    fn clear(&mut self, card: &ScheduledReviewCard, note: &str);
    fn land(&mut self, card: &ScheduledReviewCard) -> bool;
    fn close(&mut self, card: &ScheduledReviewCard, proof: &str) -> bool;
    fn close_with_proof(&mut self, _card: &ScheduledReviewCard, _proof: &str) -> bool {
        false
    }
    fn stamp(&mut self, card: &ScheduledReviewCard, at_iso: &str);
    fn log(&mut self, _line: &str) {}
}

#[derive(Debug, Clone, Default)]
pub struct GitResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct ProcessRequest {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    /// Added over the environment of the server.
    pub env: Vec<(String, String)>,
    pub stdin: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ProcessResult {
    pub spawn_failed: bool,
    pub spawn_error: Option<String>,
    pub timed_out: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// The machine: `runGit`, `runBounded`, `resolveClaudeBin`, `ensureScratchDir`.
pub trait ReviewSystem {
    fn run_git(&self, cwd: &Path, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitResult;
    fn run(&self, request: ProcessRequest) -> ProcessResult;
    fn claude_bin(&self) -> Option<String>;
    fn scratch_dir(&self, name: &str) -> Result<PathBuf, String>;
}
