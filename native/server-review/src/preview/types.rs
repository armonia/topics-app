//! The values the preview manager exchanges with its host.

use std::collections::BTreeMap;

use super::abort::AbortSignal;

/// What every note about the preview opens with. One shared opening makes them
/// one slot: a new note replaces the previous one instead of piling up.
pub const PREVIEW_NOTE_PREFIX: &str = "Anteprima:";

/// Every opening the slot answers to: the current one, then those of notes
/// written before the slot existed.
pub const PREVIEW_NOTE_SLOT: &[&str] =
    &[PREVIEW_NOTE_PREFIX, "Anteprima viva", "Anteprima non allegata", "⚠️ Nessuna anteprima allegata", "⚠️ output_url rimosso"];

/// The visual proof has its own slot: it reports on `visual-proof.json`, not on
/// the thumbnail, and one must not erase the other.
pub const VISUAL_PROOF_NOTE_PREFIX: &str = "Prova visiva D20:";
pub const VISUAL_PROOF_NOTE_SLOT: &[&str] = &[VISUAL_PROOF_NOTE_PREFIX];

/// The folder a preview server runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewWorktree {
    pub id: String,
    pub abs_path: String,
    pub branch_name: Option<String>,
    pub project_id: String,
    /// Only `branch` can be previewed.
    pub mode: String,
}

/// How to start a preview. `{port}` in any argument becomes the chosen port.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PreviewCommand {
    pub cmd: Vec<String>,
    /// Run one after the other before the server; a failure ends the boot.
    pub prepare: Vec<Vec<String>>,
    /// Where the command writes the page to show (`/` and its query), once its data exists.
    pub deep_link_file: Option<String>,
    /// Cap of each step. Default 300000.
    pub prepare_timeout_ms: Option<i64>,
    /// Default: the manager's.
    pub ready_timeout_ms: Option<i64>,
    pub deep_link_path: String,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepOutcome {
    pub ok: bool,
    pub tail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewPage {
    pub status: u16,
    pub body: String,
}

/// The entry of the Processes panel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredPreview {
    pub source_id: String,
    pub port: u16,
    pub pid: Option<u32>,
    pub command: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteKind {
    /// In evidence: a person has to read it.
    ReviewNote,
    /// Folded with the other service lines of the thread.
    Service,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewNote {
    pub content: String,
    pub media: Vec<String>,
    pub kind: NoteKind,
    /// Openings whose previous notes go before this one is written.
    pub replaces: &'static [&'static str],
}

pub struct VisualProofRequest<'a> {
    pub task_id: &'a str,
    pub wt: &'a PreviewWorktree,
    /// `None`: no page worth a photo, and `unavailable_reason` says why.
    pub url: Option<&'a str>,
    pub unavailable_reason: Option<&'a str>,
}

#[derive(Debug, Clone, Default)]
pub struct PreviewConfig {
    /// Absolute, inside the folders the media route serves.
    pub media_dir: String,
    /// Inclusive. Default: `TOPICS_PREVIEW_PORTS`, else 3400-3450.
    pub port_range: Option<(u16, u16)>,
    /// Default 30 minutes.
    pub chat_idle_ms: Option<u64>,
    /// Default 2, at least 1. Cards are not counted.
    pub max_chat_previews: Option<usize>,
    /// Default 40000.
    pub ready_timeout_ms: Option<i64>,
    /// Default 500.
    pub ready_poll_ms: Option<u64>,
}

#[derive(Clone, Default)]
pub struct PrepareOptions {
    /// A person asked (the recapture button): a "no" is always answered.
    pub explain: bool,
    /// Aborted at the caller's deadline: kills the server this run started and
    /// stops the run. [`super::manager::PreviewManager::abort_settled`] waits for that.
    pub signal: Option<AbortSignal>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatPreview {
    pub topic_id: String,
    pub port: u16,
    pub url: String,
}
