//! What the g4 modules ask of code owned elsewhere. Each method names the
//! TypeScript file it stands for; whoever ports that file wires it.

use std::collections::HashSet;

use topics_server_core::rusqlite::types::ValueRef;

/// `projectIdForPath` of `shared/board.ts` (card of the board).
pub trait BoardIds {
    fn project_id_for_path(&self, path: &str) -> String;
}

/// The numeric dials of the settings form that have a range and a default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dial {
    /// `shared/worktree-settings.ts`.
    WorktreeMaxPerProject,
    WorktreeDiskFloorGb,
    WorktreeQuarantineDays,
    WorktreeAbandonDays,
    /// `shared/memory-gate-settings.ts`.
    MemGatePressureLevel,
    MemGateFreeMb,
    MemGateCompressorPct,
    MemGateSwapGrowthMb,
    MemGateSwapGrowthMin,
}

/// The value lists a setting is checked against, and the default where the
/// TypeScript imports one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    /// `OUTPUT_LANGUAGES` of `shared/types.ts`.
    OutputLanguage,
    /// `DISCORD_DETAIL_LEVELS` of `shared/types.ts`.
    DiscordDetailLevel,
    /// `AGENT_RUNTIMES` and `DEFAULT_AGENT_RUNTIME` of `shared/types.ts`.
    AgentRuntime,
    /// `SUBAGENT_MODELS` of `server/lib/subagent-launch.ts`.
    SubagentModel,
    /// `CARGO_TARGET_MODES` of `shared/worktree-settings.ts`.
    CargoTargetMode,
    /// `GC_FOREIGN_MODES` of `shared/worktree-settings.ts`.
    GcForeign,
    /// `CLAUDE_WORKTREE_HOOK_MODES` of `shared/worktree-settings.ts`.
    ClaudeWorktreeHooks,
}

/// The rules of other modules the settings resolvers apply.
pub trait SettingsRules {
    fn choices(&self, choice: Choice) -> Vec<String>;
    fn default_choice(&self, choice: Choice) -> String;
    /// `clampInto(n, range, default)`; `None` is a value that is not a number.
    fn clamp_dial(&self, dial: Dial, n: Option<f64>) -> f64;
    /// `normalizeWorktreeRoot` of `server/lib/worktree-root-setting.ts`.
    fn normalize_worktree_root(&self, raw: &str) -> Option<String>;
    /// `normalizePreJobAwakeMinutes` of `server/services/power-schedule.ts`.
    fn normalize_pre_job_awake_minutes(&self, raw: Option<f64>) -> f64;
    /// `parseOwnerNames` of `shared/waits-on-person.ts`.
    fn parse_owner_names(&self, raw: Option<&str>) -> Vec<String>;
    /// `parseReservedAskClasses` of `shared/ask-class.ts`.
    fn parse_reserved_ask_classes(&self, raw: Option<&str>) -> Vec<String>;
    /// `warnDeprecatedEnv` of `server/lib/env-alias.ts`.
    fn warn_deprecated_env(&self, old: &str, new: &str);
}

/// What `createBinResolver` is told (`server/lib/cli-bin.ts`, `CliBinSpec`).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinSpec {
    pub agent_id: String,
    pub binary: String,
    pub env_var: String,
    pub windows_dirs: Vec<String>,
    pub posix_paths: Vec<String>,
}

/// `server/lib/cli-bin.ts`.
pub trait CliBin {
    fn home(&self) -> String;
    fn windows_npm_dir(&self) -> String;
    /// The memoized answer of the resolver built from `spec`.
    fn resolve(&self, spec: &BinSpec) -> Option<String>;
}

/// What the guard of a client project path asks about one request.
pub trait ClientPathGate {
    /// `ctx.requestIdentity?.(req)?.deviceId` is set.
    fn from_device(&self) -> bool;
    /// `agentAuthOk` of `server/lib/agent-auth.ts`.
    fn agent_auth_ok(&self) -> bool;
    /// `isClientProjectPathAccepted` of `server/lib/broad-cwd.ts`, with the
    /// context's `resolveProjectPath`.
    fn is_client_project_path_accepted(&self, path: &str) -> bool;
}

/// `decodeCol` of `shared/message-blob.ts`. `Err` is what it would throw.
pub trait MessageBlob {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String>;
}

/// `server/lib/slash-command-source.ts`.
pub trait SkillSources {
    fn skill_dirs(&self, home: &str) -> Vec<String>;
    fn disabled_skill_names(&self, home: &str, cwd: &str) -> HashSet<String>;
}

/// `thinkingGenerationOf` of `server/lib/thinking-generation.ts`: `legacy`,
/// `adaptive-4-6` or `adaptive`.
pub trait ThinkingGenerations {
    fn thinking_generation_of(&self, model: &str) -> String;
}

/// What a bounded process answered; `exit_code` is `None` when it did not end.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundedResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
}

/// `runBounded` of `server/lib/bounded-spawn.ts` with stdout captured and
/// stderr ignored. `Err` is its rejection.
pub trait BoundedRun {
    fn run_bounded(&self, argv: &[&str], stdin: Option<&str>, timeout_ms: u64, grace_ms: Option<u64>) -> Result<BoundedResult, String>;
}

/// `killProcessTree` of `server/lib/process-tree.ts`.
pub trait ProcessTree: Send + Sync {
    fn kill_process_tree(&self, pid: u32);
}

/// `PortVerdict` of `server/lib/port-squatter.ts`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "stato", rename_all = "lowercase")]
pub enum PortVerdict {
    Nostro,
    Estraneo { pid: Option<i64>, comando: Option<String> },
    Silenzio,
    Ignoto { perche: String },
}

/// `probePort(port, realProbeDeps(process.pid))` of the same file.
pub trait PortProbe {
    fn probe_port(&self, port: u16) -> PortVerdict;
}
