//! Public surface of the `evidence` group.

/// `server/services/dispatch-admission-preview.ts`.
pub use super::admission_preview::{build_dispatch_admission_preview, DispatchAdmission};
/// `server/services/review-ask-classifier.ts`.
pub use super::ask_classifier::{
    ask_is_agents_own, build_classify_prompt, classify_ask, open_question_of, parse_owner, technical_ask_note, AskOwner,
    MAX_TECHNICAL_BOUNCES, TECHNICAL_ASK_NOTE,
};
/// `server/services/task-local-files-verdict.ts`.
pub use super::local_files::{ask_local_files_verdict, LocalFilesModel};
/// `server/services/preview-own-evidence.ts`.
pub use super::own_evidence::{holds_own_evidence, is_durable_preview_evidence, preview_file_exists};
/// `server/services/review-discord-thread.ts`.
pub use super::review_thread::{open_review_thread, read_review_thread_config, ReviewThreadCard, ReviewThreadConfig};
/// `server/services/tasks/shared-previews.ts`.
pub use super::shared_previews::{rejected_paths, DuplicatePreview, SharedPreviews};
/// `server/routes/topics-preview.ts`.
pub use super::topic_previews::{topic_preview_text, TopicPreview, TopicPreviews, TopicPreviewsBody};
/// `server/services/visual-ok-gate.ts`.
pub use super::visual_ok::{
    approvers_from, asks_sight_ok, brief_asks_sight_ok, carries_agent_credential, delegated_sight_of_card, delegated_sight_ok,
    has_sight_ok, is_sight_ok_yes, judged_with_nothing_to_land, merge_verdict_stands, needs_sight_ok, non_visual_evidence_of,
    sight_ok_hold_of, visual_ok_hold, Delegation, DelegatedSightOk, HoldCard, HoldTask, MissingSight, SightAsk, SightOkTrace, VisualOkComment,
};
/// `server/services/visual-proof.ts`.
pub use super::visual_proof::{
    git_diff_names, has_touched_ui_files, proof_base_ref, proof_dir_for, write_visual_proof, ProofRequest, VisualProofResult, PROOF_WIDTHS,
};
/// `server/services/visual-zone-check.ts`.
pub use super::zone_check::{
    compare_outside_zone, parse_zone, pick_before_after, read_thread_media, run_zone_check, ThreadMedia, ZoneCheckOutcome, ZoneRect,
    ZoneResult, ZONE_OUTSIDE_THRESHOLD,
};
