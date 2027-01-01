//! What area `integrations` needs from parts owned by other cards.

use std::collections::HashSet;

use serde_json::Value;

use super::model_follow::{CodexRow, LiveRow};

/// What the model follow asks the providers (owners: providers, shared).
pub trait FollowModels {
    /// `parseClaudeModelId` of `shared/claude-model-id.ts`: `(family, rank)`.
    fn parse_claude_id(&self, id: &str) -> Option<(String, i64)>;
    /// `Date.parse`, `None` for `NaN`.
    fn date_ms(&self, date: &str) -> Option<i64>;
    fn now_ms(&self) -> i64;
    fn new_id(&self) -> String;
    fn live_rows(&self) -> Result<Vec<LiveRow>, String>;
    fn cli_models(&self, live_ids: &[String]) -> Result<Vec<String>, String>;
    fn codex_models(&self) -> Vec<CodexRow>;
    fn in_flight_session_keys(&self) -> HashSet<String>;
    /// The HTTP status of one probe turn, 0 for no answer.
    fn probe(&self, model: &str) -> Result<i64, String>;
}

/// What the model follow tells the open windows.
pub trait FollowWindows {
    /// `serverResumeRefusal() !== null`.
    fn resume_refused(&self) -> bool;
    fn topic(&self, id: &str) -> Result<Option<Value>, String>;
    fn broadcast(&self, frame: Value);
    fn refresh_model(&self, provider: Option<&str>, session_key: &str) -> Result<(), String>;
    fn announce_task(&self, id: &str) -> Result<(), String>;
    fn announce_board(&self, project_id: &str) -> Result<(), String>;
    fn invalidate_snapshot(&self, provider: &str);
}

/// The result of one command.
#[derive(Debug, Clone, Default)]
pub struct GitOut {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// `defaultRunGit` / `runGit` (owner: core).
pub trait Git {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<GitOut, String>;
}

/// What the production release touches (turns, restart, bundle: other owners).
pub trait ReleaseHost {
    fn run(&self, argv: &[&str], cwd: &str, cap_ms: Option<u64>) -> Result<GitOut, String>;
    /// `touchesServer` of `services/auto-land.ts`.
    fn touches_server(&self, files: Option<&[String]>) -> bool;
    fn reading(&self) -> Result<super::production_release::WindowReading, String>;
    fn request_restart(&self);
    fn sleep_ms(&self, ms: i64);
    fn now_ms(&self) -> i64;
    fn log(&self, line: &str);
    fn link_modules(&self, checkout: &str, worktree: &str) -> Result<(), String>;
    /// Publishes a staged bundle; the reason when it came out incomplete.
    fn publish(&self, staging: &str, public_dir: &str) -> Option<String>;
}

/// CI and draft PRs for the integration measure (owners: board, worktree).
pub trait IntegrationHost: Git {
    /// `INTEGRATION_BRANCH_PREFIX` of `services/own-commits.ts`.
    fn integration_branch_prefix(&self) -> String;
    /// `ensureScratchDir("integrazione")`.
    fn scratch_root(&self) -> Result<std::path::PathBuf, String>;
    /// The check runs, plus `(step, error)` when the measure never started.
    #[allow(clippy::type_complexity)]
    fn await_ci(&self, cwd: &str, sha: &str, task_id: &str, checks: &[Value]) -> Result<(Vec<Value>, Option<(String, String)>), String>;
    fn close_draft(&self, cwd: &str, branch: &str, reason: &str) -> Result<(), String>;
    fn rerun_failed(&self, cwd: &str, sha: &str) -> Result<bool, String>;
    fn describe_red(&self, runs: &[Value], commit: &str) -> String;
    fn log(&self, line: &str);
}

use topics_server_core::rusqlite::types::Value as Sql;

/// `githubGate`, `gh`, `git`, `claude` and the board (owners: board, providers).
/// The commands to run are in `revisione_pr::commands`.
pub trait PrReviewDeps {
    fn list_open_prs(&self, repo: &str) -> Result<Vec<super::revisione_pr::OpenPr>, String>;
    /// `(base commit, head ref)`.
    fn prepare_refs(&self, clone: &str, repo: &str, pr: &super::revisione_pr::OpenPr) -> Result<(String, String), String>;
    fn run_review(&self, prompt: &str, cwd: &str) -> Result<String, String>;
    fn has_board(&self, repo: &str) -> Result<bool, String>;
    fn open_card(&self, card: &super::revisione_pr::CardRequest) -> Result<(), String>;
    fn log(&self, message: &str, error: Option<&str>);
}

/// The check executor of the board's review round.
pub trait CheckRunner {
    fn run(&self, check: &Value, cwd: &str, timeout_ms: u64) -> Result<Value, String>;
    fn aborted(&self) -> bool;
    /// Held while a command runs on this machine.
    fn local_gate(&self, name: &str) -> Result<Box<dyn std::any::Any>, String>;
}

#[derive(Debug, Clone)]
pub struct SpecDoc {
    pub path: String,
    pub text: String,
}

/// `scripts/pr-overlap-lib.ts` and `shared/migration-numbers.ts`.
pub trait CollisionRules {
    fn req_id_collisions(&self, main_specs: &[SpecDoc], change_specs: &[SpecDoc]) -> Vec<String>;
    fn migrations_dir(&self) -> String;
    /// A folder they lived in before, still read on old bases and branches.
    fn legacy_migrations_dir(&self) -> Option<String> {
        None
    }
    /// `(version, files)`.
    fn number_collisions(&self, mine: &[String], base: &[String]) -> Vec<(i64, Vec<String>)>;
}

/// Where a project's pause is announced (owners: attention, push, usage).
pub trait PauseChannels {
    fn name_of(&self, project: &str) -> String;
    fn limit_of(&self, project: &str, points: Option<f64>) -> Option<f64>;
    fn unit_of(&self, project: &str) -> String;
    /// Points of the week per dollar of list price, for a limit saved in currency.
    fn points_per_usd(&self) -> Option<f64> {
        None
    }
    fn top_chats(&self, project: &str) -> Result<Vec<super::project_pause::TopChatEntry>, String>;
    fn now_ms(&self) -> i64;
    fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str) -> Result<(), String>;
    /// `Ok(None)` is "unknown, assume yes".
    fn send_alert(&self, text: &str) -> Result<Option<bool>, String>;
    /// `projectPauseActionBundle` of `shared/notify-actions.ts`: `(actions, requests)`.
    fn action_bundle(&self, project: &str) -> (Value, Value);
    /// How many devices got it, `Ok(None)` when unknown.
    fn send_push(&self, payload: &Value) -> Result<Option<i64>, String>;
    fn on_unreached(&self, text: &str) -> Result<(), String>;
}

/// The scheduled-delivery adapter (owner: schedule).
pub trait PauseDelivery {
    /// `(adapter, owner destination)`.
    fn settings(&self) -> (Option<String>, Option<Value>);
    fn now_ms(&self) -> i64;
    /// The delivery state.
    fn send(&self, request: &Value) -> Result<String, String>;
}

/// Reading an owed answer back from its message row (owner: chat).
pub trait AnswerRows {
    /// `storedToolCall` + `owedAnswerOf`: `Ok(None)` when the row owes nothing.
    fn owed_from_row(&self, tool_call_id: &str, session_key: &str, row_id: &str, tool_calls: &Sql, blocks: &Sql) -> Result<Option<Value>, String>;
}

/// `decodeCol` of `shared/message-blob.ts` and `waitingAskStartedAt` of
/// `lib/waiting-ask.ts` (live only).
pub trait AskDecoder {
    fn decode(&self, column: &Sql) -> Option<String>;
    fn waiting_since(&self, tool_calls: Option<&str>, blocks: Option<&str>, fallback: i64) -> Option<i64>;
    /// `Date.now()`, the clock of the two-day window.
    fn wall_ms(&self) -> i64;
}

/// `services/goals`, `services/open-questions`, the coordinator registry and the
/// topic lookup (owners: core, chat). A goal that does not exist is `Null`.
pub trait GoalsStore {
    fn active_goal(&self, topic: &str) -> Result<Value, String>;
    fn goal(&self, id: &str) -> Result<Value, String>;
    fn list_goals(&self, topic: &str) -> Result<Value, String>;
    fn set_goal(&self, topic: &str, content: &str, created_by: &str) -> Result<Value, String>;
    fn close_goal(&self, id: &str, status: &str) -> Result<Value, String>;
    fn reopen_goal(&self, id: &str) -> Result<Value, String>;
    fn promote_goal(&self, id: &str) -> Result<Value, String>;
    fn set_goal_loop(&self, id: &str, patch: &Value) -> Result<Value, String>;
    fn replace_steps(&self, id: &str, steps: &[Value]) -> Result<(), String>;
    fn all_open_questions(&self) -> Result<Value, String>;
    fn open_questions(&self, topic: &str) -> Result<Value, String>;
    /// `images` and `options` raw: `cleanImageRefs` and `normalizeOptions` are the owner's.
    fn ask_open_question(&self, topic: &str, question: &str, class: &str, images: Option<&Value>, options: Option<&Value>) -> Result<Value, String>;
    fn close_open_question(&self, topic: &str, id: &str, reason: &str) -> Result<bool, String>;
    fn is_coordinator_topic(&self, topic: &str) -> Result<bool, String>;
    fn is_coordinator_session(&self, session_key: &str) -> Result<bool, String>;
    fn topic_of_session(&self, session_key: &str) -> Result<Option<String>, String>;
    fn broadcast(&self, frame: Value);
}

/// The task service, the model and the clock of the backlog triage (owners:
/// board, providers, core). The payloads are those of `TaskService`.
pub trait Triage {
    fn now_ms(&self) -> i64;
    /// `Date.parse`.
    fn date_ms(&self, date: &str) -> Option<i64>;
    /// `dayOf` and `zonedParts(..).hour` of `lib/device-time-zone.ts`.
    fn local_day_and_hour(&self, ms: i64) -> (String, i64);
    /// `tier` is `triage` (cheap model) or `verify`.
    fn ask(&self, prompt: &str, tier: &str) -> Result<String, String>;
    fn commit_on_main(&self, board: &str, sha: &str) -> Result<bool, String>;
    fn has_second_model(&self) -> bool;
    fn update(&self, change: &Value) -> Result<(), String>;
    fn add_comment(&self, comment: &Value) -> Result<(), String>;
    fn archive(&self, task_id: &str) -> Result<(), String>;
    /// `ownerWordsOf(db, id).length > 0`: the card descends from a request of the owner.
    fn owner_asked(&self, task_id: &str) -> Result<bool, String>;
}

/// `splitSentences` and `isTranslatableSentence` of `shared/reasoning-sentences.ts`.
pub trait Sentences {
    fn split(&self, text: &str) -> Vec<String>;
    fn is_translatable(&self, sentence: &str) -> bool;
}

/// `ReasoningTranslator`; `AppleTranslator` is the one adapter.
pub trait Translator {
    fn available(&mut self) -> bool;
    /// `(language, confidence)`.
    fn detect(&mut self, text: &str) -> Result<Option<(String, f64)>, String>;
    fn pair_ready(&mut self, from: &str, to: &str) -> Result<bool, String>;
    fn translate(&mut self, text: &str, from: &str, to: &str) -> Result<String, String>;
}

#[derive(Debug, Clone)]
pub struct AuditLine {
    pub card_id: String,
    pub action: &'static str,
    pub target: String,
    pub bytes: u64,
    pub reason: Option<String>,
}

/// `services/mac-bridge.ts` (tokens, path rules) and what knows the cards.
pub trait BridgeRules {
    fn now_ms(&self) -> i64;
    fn random_hex(&self, bytes: usize) -> Result<String, String>;
    fn card_of_token(&self, token: &str) -> Option<String>;
    fn issue_card_token(&self, secret: &[u8], ttl_ms: i64, card: &str, now: i64, expires: i64) -> String;
    /// `verifyCardToken` with `cardInProgress`: `Err((status, reason))`.
    fn verify_card_token(&self, secret: &[u8], ttl_ms: i64, token: &str, card: &str, now: i64) -> Result<(), (u16, String)>;
    /// `checkBridgePath` with the card's roots: the real path or the reason.
    fn check_path(&self, path: &str, card: &str) -> Result<std::path::PathBuf, String>;
    fn audit(&self, line: AuditLine);
}
