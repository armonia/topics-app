//! Ports of the `evidence` group: what it needs from files other groups own.
//! Each trait says which TypeScript file its host implementation comes from.
//!
//! The synchronous ones are called off the async threads (inside `Db::read` or
//! `spawn_blocking`), next to the query that needs them.

use std::future::Future;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use topics_server_core::rusqlite::Connection;

/// `Err` stands for what the TypeScript function throws.
pub type PortResult<T> = Result<T, String>;

/// `shared/comment-author.ts` and `isPersonSpeech` of `shared/board-questions.ts`.
pub trait CommentAuthors {
    /// `agentAuthor`: `agent:<id>`, the unknown id when there is none.
    fn agent_author(&self, id: Option<&str>) -> String;
    /// `canonicalAgentAuthor`: `None` when the author is not an agent signature.
    fn canonical_agent_author(&self, author: Option<&str>) -> Option<String>;
    /// `UNKNOWN_AGENT_ID` and `UNIDENTIFIED_AGENT_ID`: signatures that name nobody.
    fn unnamed_agent_ids(&self) -> Vec<String>;
    fn is_person_speech(&self, kind: Option<&str>, author: Option<&str>, quiet: bool) -> bool;
}

/// `shared/media-kind.ts`.
pub trait MediaPaths {
    fn is_delivery_sheet(&self, path: &str) -> bool;
    fn is_auto_captured(&self, path: &str) -> bool;
    fn is_previewable(&self, path: &str) -> bool;
}

/// `shared/ask-class.ts` and the question block of `shared/board-questions.ts`.
pub trait AskClasses {
    /// `parseAskClass`.
    fn parse(&self, raw: Option<&str>) -> Option<String>;
    /// `askClassNeedsPerson`, for a class [`AskClasses::parse`] returned.
    fn needs_person(&self, class: &str) -> Option<bool>;
    /// `SYSTEM_ASK_CLASS`.
    fn system_class(&self) -> String;
    /// `PERSON_ASK_CLASSES`.
    fn person_classes(&self) -> Vec<String>;
    /// `parseQuestionBlock` then `questionAsksHuman`; `None` when no block parses.
    fn block_asks_person(&self, text: &str) -> Option<bool>;
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionOptions {
    pub timeout_ms: u64,
    pub isolated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// `server/providers` and `CHEAP_MODEL` of `server/services/backlog-triage.ts`.
pub trait ModelRunner: Send + Sync {
    /// `tryGetProvider()`: the name of the default provider, only when it is connected.
    fn connected_provider(&self) -> PortResult<Option<String>>;
    fn cheap_model(&self, provider: &str) -> Option<String>;
    /// One user message; the content of the answer, `None` when it has none.
    fn complete(&self, provider: &str, prompt: &str, options: &CompletionOptions) -> impl Future<Output = PortResult<Option<String>>> + Send;
}

/// Four bytes per pixel, RGBA, row by row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Raster {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

/// `server/lib/png-pixels.ts`.
pub trait PngCodec {
    fn decode(&self, bytes: &[u8]) -> PortResult<Raster>;
    fn encode(&self, raster: &Raster) -> PortResult<Vec<u8>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct ImageShape {
    pub width: f64,
    pub height: f64,
    /// Height over width.
    pub ratio: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverySheetData {
    pub task_id: String,
    pub title: String,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub files_changed: Option<i64>,
    pub insertions: Option<i64>,
    pub deletions: Option<i64>,
    pub uncommitted_files: Option<i64>,
    pub subtasks_total: usize,
    pub subtasks_done: usize,
    pub labels: Vec<String>,
    pub summary: Option<String>,
    /// The thread holds a delivery summary written in the current turn.
    pub has_delivery_summary: bool,
}

/// The owner of `tasks` and `task_comments`: every write of this group on them
/// goes through here (`server/services/tasks/shared-core.ts`).
pub trait TaskCards {
    /// `fileExists` of the service options.
    fn file_exists(&self, path: &str) -> bool;
    /// `imageShape` (`server/services/image-shape.ts`).
    fn image_shape(&self, path: &str) -> Option<ImageShape>;
    /// `PREVIEW_CARD_MAX_RATIO` (`shared/board-base.ts`).
    fn card_max_ratio(&self) -> f64;
    /// `lastWordOfThread`.
    fn last_word_of_thread(&self, db: &Connection, task_id: &str) -> Option<String>;
    /// `hasDeliveryThisTurn`: an earlier turn's report says nothing about what this one
    /// handed in.
    fn has_delivery_this_turn(&self, _db: &Connection, _task_id: &str) -> bool {
        false
    }
    /// `reviewNote`: the same note is never written twice on a card.
    fn review_note(&self, task_id: &str, content: &str) -> PortResult<()>;
    /// `duplicatePreviewNote` (`shared/person-copy.ts`).
    fn duplicate_preview_note(&self, other_title: &str) -> String;
    /// Is `writeDeliverySheet` there at all? Without it no sheet is drawn.
    fn draws_sheets(&self) -> bool;
    /// `renderDeliverySheet` (`server/services/delivery-sheet.ts`).
    fn render_sheet(&self, data: &DeliverySheetData) -> PortResult<String>;
    /// `writeDeliverySheet`: the path it was written to.
    fn write_sheet(&self, task_id: &str, svg: &str) -> PortResult<Option<String>>;
    /// `UPDATE tasks SET preview_image, updated_at`: the retirement stays on.
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> PortResult<()>;
    /// As above, and `preview_retired_at` and `preview_retired_reason` become NULL.
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> PortResult<()>;
}

/// `shared/error-text.ts`, `shared/open-questions.ts`, `shared/prompt-number.ts`.
pub trait ChatTexts: Send + Sync + 'static {
    fn readable_error_text(&self, raw: &str) -> String;
    fn readable_answers(&self, raw: &str) -> String;
    /// `MACHINE_ROW_SQL`, on a column called `blocks`.
    fn machine_row_sql(&self) -> String;
}

/// A Discord thread the bridge opened for a card.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CardThread {
    pub chat: String,
    pub thread: String,
}

/// `server/routes/agent-channels.ts`, `server/services/channels-db-path.ts` and
/// the bridge command.
pub trait ChannelBridge: Send + Sync {
    /// `channelsDbPath`: `topics.json` is read next to it.
    fn channels_db_path(&self) -> PathBuf;
    /// `readCardThreads`, newest last.
    fn card_threads(&self, card_id: &str) -> Vec<CardThread>;
    /// Exit code of the command; `Err` when it did not start. `None` when it was
    /// ended by a signal.
    fn run(&self, argv: &[String]) -> impl Future<Output = PortResult<Option<i32>>> + Send {
        crate::evidence::review_thread::run_bridge(argv.to_vec())
    }
    /// The one write on `tasks`: `channel_topic_id`, only where it is NULL.
    fn link_card_topic(&self, card_id: &str, topic_id: &str) -> impl Future<Output = PortResult<()>> + Send;
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct GitOutcome {
    pub code: i32,
    #[serde(default)]
    pub stderr: String,
}

/// What the writer of the visual proof needs around it.
pub trait ProofTools: Send + Sync {
    /// The names touched by the branch since `base_ref`; [`crate::evidence::api::git_diff_names`]
    /// unless a test says otherwise.
    fn diff_names(&self, cwd: &Path, base_ref: &str) -> impl Future<Output = Vec<String>> + Send;
    /// `PreviewBrowser.screenshot` (group `preview`), JPEG.
    fn screenshot(&self, url: &str, out: &Path, width: u32, quality: u8) -> impl Future<Output = PortResult<bool>> + Send;
    /// `runGit` (`scripts/lib/git/run-git.ts`); `identity` gives git a committer where the machine has none.
    fn run_git(&self, cwd: &Path, args: &[String], timeout_ms: u64, identity: bool) -> impl Future<Output = GitOutcome> + Send;
    fn log(&self, message: &str, error: Option<&str>);
}

/// The files of a delivered commit (group `landing`). `Ok(None)`: not known.
pub trait DeliveryFiles: Send + Sync {
    fn files(&self, task_id: &str, commit: &str) -> impl Future<Output = PortResult<Option<Vec<String>>>> + Send;
}

/// The readings of the dispatch admission (`task-dispatcher-admission.ts`,
/// `dispatch-capacity.ts`, `shared/dispatch-pressure.ts`).
pub trait AdmissionReadings {
    /// The opaque machine-wide cap (`GlobalDispatchCap`).
    type Cap;
    fn drain_block(&self) -> PortResult<Option<String>>;
    fn frozen_count(&self) -> PortResult<f64>;
    fn floor_verdict(&self) -> PortResult<Option<FloorVerdict>>;
    fn global_cap(&self) -> PortResult<Self::Cap>;
    /// `capMode(cap) === "resources"`.
    fn counts_resources(&self, cap: &Self::Cap) -> bool;
    fn budget_verdict(&self, cap: &Self::Cap) -> PortResult<Option<BudgetVerdict>>;
    /// True when the asked board's project is paused at its quota limit.
    fn project_paused(&self) -> PortResult<bool> {
        Ok(false)
    }
    /// `"quota"`, `"footprint"` or nothing.
    fn memory_clause(&self, verdict: &AdmissionVerdict, mem: &MemoryUse) -> PortResult<Option<String>>;
}

/// `ResourceFloorVerdict`, the three fields read here.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloorVerdict {
    pub reason: Option<String>,
    pub memory_first_card_exempt: bool,
    #[serde(rename = "removedFoldersGB")]
    pub removed_folders_gb: Option<f64>,
}

/// `AdmissionVerdict`, the fields read here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionVerdict {
    pub admit: bool,
    pub blocked_by: Option<String>,
    pub first_agent_exempt: bool,
    pub used_core_units: f64,
    pub usable_core_units: f64,
    pub cost_core_units: f64,
    #[serde(rename = "costMemGB")]
    pub cost_mem_gb: f64,
    #[serde(rename = "freeQuotaMemGB")]
    pub free_quota_mem_gb: Option<f64>,
    pub pending_admissions: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MemoryUse {
    #[serde(rename = "ourMemGB")]
    pub our_mem_gb: f64,
    #[serde(rename = "usableMemGB")]
    pub usable_mem_gb: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BudgetVerdict {
    pub verdict: AdmissionVerdict,
    pub mem: MemoryUse,
}
