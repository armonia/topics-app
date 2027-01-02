//! Foreign functions used by the kickoff: the shared board texts
//! (`shared/board.ts`), `delivery-feedback.ts` and `kickoff-lessons.ts`.

use serde_json::Value;

pub trait KickoffPorts: Send + Sync {
    /// The shared constants the kickoff quotes, as an object: `landActionLabel`,
    /// `commentAudienceRule`, `reviewCardFields` (array), `reviewCardNoDecision`,
    /// `genericGatesRule`, `acceptanceBarRule`, `e2eCiCmd`, `unitCiCmd`,
    /// `mainClaimRule`, `mainSyncRule`, `realDataRule`, `planApproveLabel`,
    /// `planReviseLabel`, `outboundToolsRule`, `workRefRule`, `feedbackAnswerRule`.
    fn board_text(&self) -> Value;
    /// The branch the project's repository integrates on (`work_branch::of`).
    fn work_branch(&self, _project_id: &str) -> String {
        "main".to_owned()
    }
    /// The tags of `pickFeedback(comments)`.
    fn feedback_tags(&self, comments: &[Value]) -> Vec<String>;
    fn acceptance_bar_line(&self, bar: &str) -> String;
    fn format_kickoff_rules(&self, rules: &str) -> Vec<String>;
    fn is_ci_evidence_check(&self, check: &Value) -> bool;
    fn lessons_block(&self) -> Vec<String>;
    /// `cardEvidenceDir(taskId)` (`card-close.ts`): the folder the closing of the card removes.
    fn card_evidence_dir(&self, task_id: &str) -> String;
    /// `process.platform`.
    fn process_platform(&self) -> String;
}

#[cfg(any(test, feature = "fake"))]
impl KickoffPorts for crate::fake::Fake {
    fn board_text(&self) -> Value {
        serde_json::json!({
            "landActionLabel": "Land", "planApproveLabel": "Approve", "planReviseLabel": "Revise",
            "reviewCardFields": ["**A**", "**B**"], "e2eCiCmd": "github-ci:e2e", "unitCiCmd": "github-ci:unit"
        })
    }
    fn feedback_tags(&self, _comments: &[Value]) -> Vec<String> {
        Vec::new()
    }
    fn acceptance_bar_line(&self, bar: &str) -> String {
        format!("Acceptance bar: {bar}")
    }
    fn format_kickoff_rules(&self, rules: &str) -> Vec<String> {
        rules.lines().filter(|l| !l.trim().is_empty()).map(|l| format!("- {l}")).collect()
    }
    fn is_ci_evidence_check(&self, check: &Value) -> bool {
        check["cmd"].as_str().is_some_and(|c| c.starts_with("github-ci:"))
    }
    fn lessons_block(&self) -> Vec<String> {
        Vec::new()
    }
    fn card_evidence_dir(&self, task_id: &str) -> String {
        format!("/data/media/card-evidence/{task_id}")
    }
    fn process_platform(&self) -> String {
        "linux".into()
    }
}
