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
    /// The tags of `pickFeedback(comments)`.
    fn feedback_tags(&self, comments: &[Value]) -> Vec<String>;
    fn acceptance_bar_line(&self, bar: &str) -> String;
    fn format_kickoff_rules(&self, rules: &str) -> Vec<String>;
    fn is_ci_evidence_check(&self, check: &Value) -> bool;
    fn lessons_block(&self) -> Vec<String>;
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
    fn process_platform(&self) -> String {
        "linux".into()
    }
}
