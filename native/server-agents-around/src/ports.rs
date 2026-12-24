//! What this crate needs from other slices. The server connects these; tests
//! use fakes.

// --- services ----------------------------------------------------------------

/// `agentAuthOk` of `server/lib/agent-auth.ts`. Headers as `(name, value)`.
pub trait AgentAuth {
    fn agent_auth_ok(&self, headers: &[(String, String)]) -> bool;
}

/// `shared/created-by.ts`.
pub trait CreatedByGrammar {
    fn parse_created_by(&self, value: &str) -> Option<String>;
    /// `CREATED_BY_HUMAN`.
    fn human(&self) -> String;
    /// `API_CALLER_CREATED_BY`.
    fn api_caller(&self) -> String;
}

/// `validateDirectEndpoint` of `shared/direct-endpoints.ts`: the normalized
/// endpoint, or `None` when it is not one.
pub trait EndpointValidation {
    fn validate(&self, input: &serde_json::Value) -> Option<serde_json::Value>;
}

/// `writeFileAtomic` of `server/lib/atomic-write.ts`.
pub trait AtomicWrite {
    fn write_file_atomic(&self, path: &std::path::Path, data: &[u8], mode: u32) -> std::io::Result<()>;
}

/// `isMergeMode` of `shared/project-family.ts`.
pub trait MergeModes {
    fn is_merge_mode(&self, value: &str) -> bool;
}

/// What `delegatedSightOfCard` (`visual-ok-gate.ts`) answers.
pub struct DelegatedSightOk {
    pub verdict_id: Option<String>,
    pub reviewer: String,
    pub proofs: Vec<String>,
}

/// The card service as the sight-ok delegation reads and writes it.
pub trait SightBoard {
    /// The board switch; false when it has no settings row.
    fn delegates_sight_ok(&self, project_id: &str) -> bool;
    /// A review-note of the card contains `marker`.
    fn has_review_note(&self, project_id: &str, task_id: &str, marker: &str) -> bool;
    fn add_review_note(&self, project_id: &str, task_id: &str, content: &str);
    fn has_delegated_sight_ok(&self, project_id: &str, task_id: &str) -> bool;
}

/// What `freeGateOutcome` of `shared/free-models.ts` answers.
pub struct FreeGateOutcome {
    pub pass: bool,
    pub comments: Vec<String>,
    /// `Some(None)`: the card's model goes back to Auto.
    pub fallback_model: Option<Option<String>>,
}

/// The free-model rules of `shared/free-models.ts`.
pub trait FreeModelRules {
    fn is_free_task_model(&self, model: Option<&str>) -> bool;
    fn count_free_gate_rejections(&self, comments: &[Option<String>]) -> usize;
    fn free_gate_outcome(
        &self,
        verifier: Option<&crate::services::free_gate::FreeGateVerdict>,
        prior_rejections: usize,
    ) -> FreeGateOutcome;
}

/// The card service as the free gate writes it.
pub trait FreeGateBoard {
    fn add_comment(&self, task_id: &str, content: &str) -> Result<(), String>;
    fn set_model(&self, task_id: &str, model: Option<&str>) -> Result<(), String>;
}

/// The paid runtimes that read a free model's diff.
pub trait PaidRuntimes {
    /// The card's diff against main.
    fn diff(&self, cwd: &str) -> Result<String, String>;
    /// `(provider, model)`, cheapest capable reader first: claude-code and
    /// topics with their newest Sonnet, then codex.
    fn billed_verifiers(&self) -> Vec<(String, Option<String>)>;
    fn is_held(&self, provider: &str) -> bool;
    fn is_connected(&self, provider: &str) -> bool;
    fn complete(&self, provider: &str, model: Option<&str>, prompt: &str, timeout_ms: u64) -> Result<String, String>;
}

pub struct GitOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum QueueMode {
    On,
    Off,
    Unknown,
}

/// Git and branch knowledge behind the push of main (`run-git`,
/// `integration-branch`, `branch-status`, `ci-evidence`).
pub trait MainPushRepo {
    /// Bounded, without prompts.
    fn git(&self, cwd: &str, args: &[&str]) -> Result<GitOutput, String>;
    fn integration_branch(&self, repo: &str) -> Result<String, String>;
    fn publish_main_disabled(&self, repo: &str) -> Result<bool, String>;
    fn queue_mode(&self, repo: &str) -> Result<QueueMode, String>;
}

/// Spawning for the work-ref gate (`run-git`, `bounded-spawn`).
pub trait WorkRefRunner {
    fn git(&self, cwd: &std::path::Path, args: &[&str]) -> GitOutput;
    fn spec_flow_cli(&self) -> Option<std::path::PathBuf>;
    /// `<bun> <cli> check-work-ref --base <base>` in the worktree, bounded.
    fn run_check(&self, cli: &std::path::Path, worktree: &std::path::Path, base: &str) -> crate::services::work_ref_gate::BoundedOutput;
}

/// The headless screenshot of the Mac bridge (Playwright in the TypeScript).
/// It must abort every request towards a host `is_private_host` refuses.
pub trait Shooter {
    fn shoot(&self, url: &str, out: &std::path::Path) -> Result<(), String>;
}
