//! What this crate needs from parts of the server it does not own. One trait per
//! need, with only the functions used; the director wires them.

// ---- attention ----
/// `readMonitorEnd` of the claude provider (`providers/claude/wake-source.ts`).
pub trait MonitorEnds {
    /// Is `summary` a Monitor's end as the CLI words it?
    fn is_monitor_end(&self, summary: &str) -> bool;
}

/// What the attention store is given from outside (`AttentionStoreDeps`).
pub trait AttentionPorts: Send {
    /// Runs `work` on the database, on a connection that may write
    /// `subject_attention`. `false` (and no run): the store lives in memory.
    fn with_db(&self, work: &mut dyn FnMut(&topics_server_core::rusqlite::Connection)) -> bool;
    /// Changes when the database is another one.
    fn db_generation(&self) -> u64 {
        0
    }
    /// To every socket of the person.
    fn broadcast(&self, frame: serde_json::Value);
    fn now_ms(&self) -> i64;
    /// The chat's unread counter (`topics`, another slice).
    fn unread_of(&self, topic_id: &str) -> i64;
    /// The chats with unread messages in one read; `None`: asked one by one.
    fn unread_topics(&self) -> Option<std::collections::HashSet<String>>;
    fn reset_unread(&self, topic_id: &str);
    /// `recordNotificationRow`: the stored row, `None` when not written.
    fn record_row(&self, input: &serde_json::Value) -> Result<Option<serde_json::Value>, String>;
    /// `markGroupNotificationsSeen`.
    fn mark_rows_seen(&self, subject: &str, before: Option<&str>);
    /// `sendNotice`, without waiting for it.
    fn send_push(&self, payload: serde_json::Value, notice: crate::notices::types::NoticeType) -> Result<(), String>;
    /// `SubjectDescription`: `{name, silenced, projectId, question, isAsk, parkState}`.
    fn describe(&self, subject: &str) -> Option<serde_json::Value>;
    /// `buildAnnouncement` of `push-triggers`: `{push: {title, body, url?, …}, record}`.
    fn build_announcement(&self, fact: &serde_json::Value) -> Option<serde_json::Value>;
    /// `isChatServerTask`: a chat's server is never in its task map.
    fn is_server_task(&self, _subject: &str, _task_id: &str) -> bool {
        false
    }
    /// When the turn that opens now began: a turn picked up after a restart is
    /// older than the pick-up. `last_end`: when the turn before it closed.
    fn turn_began(&self, _subject: &str, _last_end: Option<&str>) -> Option<String> {
        None
    }
    fn is_subagent(&self, _subject: &str) -> bool {
        false
    }
    /// Writes down that a person engaged with this sub-agent (`subagents`).
    fn engage_subagent(&self, _subject: &str) {}
    fn subagent_engaged(&self, _subject: &str) -> bool {
        false
    }
    /// Does the turn that just closed answer the agent this sub-agent reports to, whose chat is open?
    fn answers_parent(&self, _subject: &str) -> bool {
        false
    }
}

/// What the boot and the card sync ask the task service.
pub trait CardTasks {
    /// `service.get(id).task.waitOnPerson.reason`.
    fn wait_on_person(&self, task_id: &str) -> Result<Option<String>, String>;
    /// `pendingQuestion(comments)` and whether the agent's last word asks
    /// (`commentAsksHuman` on the last `isThreadSpeech` comment).
    fn review_words(&self, task_id: &str) -> Result<(serde_json::Value, bool), String>;
}

/// What the boot reader reads from topics, chats and the live registries
/// (`AttentionBootSources`).
pub trait BootSources: CardTasks {
    /// `None`: no such topic. Otherwise `(sessionKey, archived)`.
    fn topic(&self, topic_id: &str) -> Option<(Option<String>, bool)>;
    fn cli_has_work(&self, session_key: &str) -> bool;
    fn command_owes_wake(&self, session_key: &str) -> bool;
    fn subagent_owes_wake(&self, session_key: &str) -> bool;
    /// `toolCallWaitingOnRows(recentActiveRows(…))`.
    fn plan_waiting(&self, session_key: &str, tool_call_id: &str) -> bool;
    fn dispatched_subjects(&self) -> Vec<String>;
}

/// The lookups of the event wiring (`AttentionWireDeps`).
pub trait SessionSubjects {
    fn subject_for_session_key(&self, session_key: &str) -> Option<String>;
    /// The card a board agent's session works for, while its turn runs.
    fn card_for_session(&self, session_key: &str) -> Option<String>;
}

/// What the external wait registry calls back (`ExternalWaitsConfig`).
pub trait ExternalWaitsHost {
    /// `checksGate.isRunning`; `None` while the route is not built.
    fn checks_running(&self, task_id: &str) -> Option<bool>;
    /// A session whose external waits changed.
    fn changed(&mut self, session_key: &str);
    /// Sessions whose saved task map still holds external waits.
    fn persisted(&self) -> Vec<String>;
}

/// `updateNotificationByDedupeKey` (`server/db/notification-log.ts`).
pub trait NoticeLog {
    fn update_by_dedupe_key(&self, dedupe_key: &str, title: &str, body: Option<&str>) -> bool;
}

// ---- attention end ----



// ---- notify ----

/// `server/db/notification-log.ts` (the one writer of the table) and the topics.
pub trait NotificationPorts: Send + Sync {
    fn is_topic_archived(&self, topic_id: &str) -> bool;
    /// `recordNotification`: the new row, `None` for a duplicate or a failed write.
    fn record_notification(&self, input: &crate::api::NotificationRecordInput) -> Option<serde_json::Value>;
}

/// Two text rules of other owners.
pub trait TurnWords: Send + Sync {
    /// `noticePromisesResume` of `server/lib/cancelled-notice.ts`.
    fn notice_promises_resume(&self, text: &str) -> bool;
    /// `questionAsksHuman` of `shared/board.ts`.
    fn question_asks_human(&self, question: Option<&crate::notify::triggers::Question>) -> bool;
}

/// `server/services/finished-session-archive.ts`.
pub trait FinishedPhrases: Send + Sync {
    /// `DEFAULT_FINISHED_PHRASES`.
    fn default_phrases(&self) -> Vec<String>;
    fn parse_phrases(&self, raw: &str) -> Vec<String>;
}

/// What the push sender needs from the server around it.
pub trait PushPorts: Send + Sync {
    /// `quietSkip` of `scripts/lib/db/quiet-mode.ts`.
    fn quiet_skip(&self, what: &str) -> bool;
    /// `instanceEntryPath(VAPID_KEYS, …)`.
    fn vapid_keys_path(&self) -> std::path::PathBuf;
    /// Where older releases kept the keys (`server/vapid-keys.json` or the data folder).
    fn legacy_vapid_keys_path(&self) -> Option<std::path::PathBuf>;
    /// `VAPID_SUBJECT`.
    fn vapid_subject(&self) -> Option<String>;
    /// Runs `work` on the database, to read the notice preferences. `false`: there is none.
    fn with_db(&self, work: &mut dyn FnMut(&topics_server_core::rusqlite::Connection)) -> bool;
    /// [`crate::notify::devices::deliverable_subscriptions`] on the database.
    fn deliverable_subscriptions(&self) -> Result<Vec<crate::notify::devices::DeliverableSubscription>, String>;
    /// Ask the writer of `push_subscriptions` to delete a gone endpoint.
    fn remove_subscription(&self, endpoint: &str);
    /// [`crate::notify::transport::HttpTransport`] in production.
    fn transport(&self) -> std::sync::Arc<dyn crate::notify::delivery::PushTransport>;
}

pub struct GitOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub struct HookOutput {
    pub spawn_failed: bool,
    /// `None` when a deadline or a signal ended it.
    pub exit_code: Option<i32>,
    pub stderr: String,
    pub spawn_error: Option<String>,
}

/// `runGit` (`scripts/lib/git/run-git.ts`) and `runBounded` (`scripts/lib/git/bounded-spawn.ts`).
pub trait PrePushRunner: Send + Sync {
    /// `identity`: the commit identity of the repo goes in the environment.
    fn git(&self, cwd: &std::path::Path, args: &[&str], timeout: std::time::Duration, identity: bool) -> GitOutput;
    fn hook(&self, cwd: &std::path::Path, argv: &[String], stdin: &str, timeout: std::time::Duration) -> HookOutput;
}

/// `scripts/lib/git/branch-status.ts` and `task-diff-range.ts`.
pub trait LandedState: Send + Sync {
    fn published_main_ref(&self, repo: &std::path::Path) -> String;
    fn commit_is_ancestor(&self, repo: &std::path::Path, commit: &str, main_ref: &str) -> Option<bool>;
    /// `landedMergeRange(...) != null`, an error counting as none.
    fn has_landed_merge(&self, repo: &std::path::Path, task_id: &str, main_ref: &str) -> bool;
}

// ---- notify end ----



// ---- inbox ----
pub mod inbox {
    use std::future::Future;
    use std::pin::Pin;

    use serde_json::Value;
    use topics_server_core::rusqlite::Connection;

    pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

    /// `AdapterCall` of `scripts/mail-adapters/lib/delivery-adapter.ts`.
    pub struct AdapterCall {
        pub argv: Vec<String>,
        pub env: Vec<(String, String)>,
        pub stdin: String,
    }

    pub struct AdapterResult {
        pub exit_code: i64,
        pub timed_out: bool,
        pub stdout: String,
    }

    /// Spawning a mail or model command: `createSpawnAdapter`, `Bun.which` and
    /// `withoutGatewayToken`.
    pub trait Commands: Send + Sync {
        /// The process environment without the secrets no child may see.
        fn base_env(&self) -> Vec<(String, String)>;
        fn which(&self, name: &str) -> Option<String>;
        /// Runs one call with the limits of `createSpawnAdapter`.
        fn run(&self, call: AdapterCall, timeout_ms: u64) -> BoxFuture<'_, Result<AdapterResult, String>>;
    }

    /// The settings and the environment that declare mailboxes.
    pub trait MailSettings: Send + Sync {
        /// The `mailboxes` app setting.
        fn mailboxes_setting(&self) -> Option<String>;
        /// `(name, address)` of `readMailConfig(env).accounts`, empty when it throws.
        fn env_accounts(&self) -> Vec<(String, String)>;
    }

    /// `server/services/bridge-topic-map.ts`.
    pub trait BridgeThreads: Send + Sync {
        fn session_key_of_bridge_thread(&self, thread_id: &str) -> Option<String>;
    }

    /// The mail-wait helpers the rules share: `senderFits`, `senderVerified`,
    /// `flat` and `fenceFor` of `server/mail/waits`.
    pub trait WaitWords: Send + Sync {
        fn sender_fits(&self, criterion: &str, from: &str) -> bool;
        fn sender_verified(&self, auth_results: Option<&str>, trusted_authserv: &str, from: &str) -> bool;
        fn flat(&self, value: &str, max: usize) -> String;
        fn fence_for(&self, lines: &[String]) -> String;
    }

    /// `originOfSent` of the sent-mail ledger: the session that sent one of these ids.
    pub trait SentMail: Send + Sync {
        fn origin_of_sent(&self, db: &Connection, ids: &[String]) -> Option<String>;
    }

    /// What the rules do to the rest of the server.
    pub trait RuleEffects: Send + Sync {
        /// `TaskService.create`: the id of the card.
        fn create_card(&self, input: Value) -> BoxFuture<'_, Result<String, String>>;
        fn card_created(&self, task_id: &str, project_id: &str);
        /// The owner's alert; `"quiet"` keeps the action pending.
        fn alert(&self, subject: &str, scope: &str, title: &str, body: &str) -> BoxFuture<'_, String>;
        /// One turn in a chat: `"done"`, `"retry"` or `"gone"`; `None` until there is a route.
        fn wake_chat(&self, id: &str, session_key: &str, text: &str) -> BoxFuture<'_, Result<Option<String>, String>>;
    }

    /// The hooks of the waits track on the receiving round.
    pub trait InboxHooks: Send + Sync {
        /// Runs inside the transaction of the round, on the new rows only.
        fn on_stored(&self, db: &Connection, mailbox: &crate::inbox::mailboxes::Mailbox, fresh: &[crate::inbox::store::StoredMessage]) -> Result<(), String>;
        /// When the first open wait of the mailbox expires (epoch ms).
        fn next_wait_expiry(&self, mailbox: &str) -> Option<i64>;
        fn open_waits(&self, mailbox: &str) -> i64;
    }

    /// `quietSkip` and `createBeat`: the boot's gate and its repeating round.
    pub trait Boot: Send + Sync {
        fn quiet_skip(&self, what: &str) -> bool;
        fn beat(&self, label: &str, every_ms: u64, round: std::sync::Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>);
    }

    /// `gws gmail users messages <method> --params <json>`.
    pub trait Gws: Send + Sync {
        fn call(&self, method: &'static str, params: Value) -> BoxFuture<'_, Result<Value, String>>;
    }

    /// The Pub/Sub side of the Gmail watch.
    pub trait PubsubPull: Send + Sync {
        fn pull(&self) -> BoxFuture<'_, Result<Vec<String>, String>>;
        fn ack<'a>(&'a self, ack_ids: &'a [String]) -> BoxFuture<'a, Result<(), String>>;
    }

    /// `fetch` as the Pub/Sub calls use it: `(status, body)`.
    pub trait HttpPost: Send + Sync {
        fn post(&self, url: String, headers: Vec<(String, String)>, body: String) -> BoxFuture<'_, Result<(u16, String), String>>;
    }

    pub struct ImapRawMessage {
        pub uid: u64,
        /// INTERNALDATE in epoch ms; `None` when the server sent an unreadable one.
        pub internal_date: Option<i64>,
        pub headers: String,
    }

    /// A read-only IMAP session (EXAMINE, BODY.PEEK).
    pub trait ImapSession: Send + Sync {
        /// `(uidValidity, uidNext)`.
        fn open(&self) -> BoxFuture<'_, Result<(String, u64), String>>;
        fn search_from(&self, from_uid: u64) -> BoxFuture<'_, Result<Vec<u64>, String>>;
        fn search_since(&self, since_ms: i64) -> BoxFuture<'_, Result<Vec<u64>, String>>;
        fn fetch<'a>(&'a self, uids: &'a [u64]) -> BoxFuture<'a, Result<Vec<ImapRawMessage>, String>>;
        /// `None`: this session cannot fetch a whole envelope.
        fn fetch_raw(&self, uid: u64) -> BoxFuture<'_, Result<Option<Vec<u8>>, String>>;
    }

    /// The strong check of a certified envelope.
    pub trait PecVerify: Send + Sync {
        fn verify<'a>(&'a self, envelope: &'a [u8], claimed_sender: &'a str) -> BoxFuture<'a, Result<bool, String>>;
    }
}

// ---- inbox end ----



// ---- post ----
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use topics_server_core::rusqlite;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A connection to the database for one synchronous step, allowed to write the
/// tables this crate owns. The statements of one call see the same connection.
pub trait SqlAccess: Send + Sync {
    fn run(&self, step: &mut dyn FnMut(&rusqlite::Connection));
}

impl SqlAccess for Mutex<rusqlite::Connection> {
    fn run(&self, step: &mut dyn FnMut(&rusqlite::Connection)) {
        step(&self.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    }
}

/// [`SqlAccess::run`] with a result. An error when the access never ran the step.
pub fn with_db<T>(db: &dyn SqlAccess, step: impl FnOnce(&rusqlite::Connection) -> T) -> Result<T, rusqlite::Error> {
    let mut step = Some(step);
    let mut out = None;
    db.run(&mut |connection| {
        if let Some(step) = step.take() {
            out = Some(step(connection));
        }
    });
    out.ok_or(rusqlite::Error::InvalidQuery)
}

/// The waits and their mailboxes (`createMailWaits`).
pub trait WaitPorts: Send + Sync {
    fn now_ms(&self) -> i64;
    /// `crypto.randomUUID()`.
    fn new_id(&self) -> String;
    fn mailboxes(&self) -> Vec<crate::post::waits::store::WaitMailbox>;
    /// `quietSkip`.
    fn quiet(&self) -> bool {
        false
    }
    /// A wait was made, matched, expired or withdrawn.
    fn changed(&self, _wait_id: &str) {}
    fn broadcast(&self, _frame: serde_json::Value) {}
    fn is_open(&self, kind: crate::api::WaitOwnerKind, id: &str) -> bool;
    fn wake_card(&self, wait: &crate::post::waits::store::MailWait) -> crate::post::waits::wake::Wake;
    fn wake_chat<'a>(&'a self, wait: &'a crate::post::waits::store::MailWait) -> BoxFuture<'a, crate::post::waits::wake::Wake>;
}

/// The two writes of a card wake: `tasks` belongs to the tasks slice.
pub trait CardWrites: Send + Sync {
    /// `addComment` with author `system`, kind `service`, `once`.
    fn add_wake_comment(&self, task_id: &str, content: &str) -> rusqlite::Result<()>;
    /// `UPDATE tasks SET dispatch_deferred_until = NULL, dispatch_state = 'queued',
    /// dispatch_error = NULL, wait_reason = NULL, wait_streak = 0, wait_since = NULL,
    /// updated_at = at WHERE id = ? AND status = 'todo' AND wait_reason = ?`.
    fn requeue_waiting_card(&self, task_id: &str, wait_reason: &str, at: &str) -> rusqlite::Result<bool>;
}

/// `startMailWaits` on the app's own parts.
pub trait WaitWiringPorts: CardWrites {
    fn now_ms(&self) -> i64;
    fn new_id(&self) -> String;
    /// `currentMailboxes()` (inbox area).
    fn mailboxes(&self) -> Vec<crate::post::waits::store::WaitMailbox>;
    fn quiet(&self) -> bool;
    fn changed(&self, wait_id: &str);
    fn broadcast(&self, frame: serde_json::Value);
    fn chat_open(&self, session_key: &str) -> bool;
    fn on_card_requeued(&self, card: &crate::post::waits::wake::CardRequeued);
    /// `chatWake`, or `Retry` until the boot has a route to send through.
    fn wake_chat<'a>(&'a self, wait: &'a crate::post::waits::store::MailWait) -> BoxFuture<'a, crate::post::waits::wake::Wake>;
}

/// What the chat route answered to a wake.
pub struct ChatReply {
    pub status: u16,
    /// The `code` of a 409 body.
    pub code: Option<serde_json::Value>,
    /// One message per chunk of the stream; closed at its end.
    pub stream: Option<tokio::sync::mpsc::Receiver<()>>,
}

pub trait ChatWakePorts: Send + Sync {
    fn chat_open(&self, session_key: &str) -> bool;
    fn is_busy(&self, session_key: &str) -> bool;
    fn provider_held(&self, _session_key: &str) -> bool {
        false
    }
    /// `POST /api/chat` with `x-idempotency-key: key`.
    fn post_chat<'a>(&'a self, key: String, body: serde_json::Value) -> BoxFuture<'a, Option<ChatReply>>;
    fn log(&self, _message: &str) {}
}

#[derive(Debug, Clone)]
pub struct DeliveryRow {
    pub state: String,
    pub detail: Option<String>,
}

/// The register of "once only" sends (`server/schedule/deliver/registry.ts`),
/// the one writer of `deliveries`. Same conditions and results as there; `settle`
/// and `mark_told` are the two payload updates of the mail ledger.
pub trait DeliveryRegister: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<DeliveryRow>, String>;
    fn payload_of(&self, key: &str) -> Result<Option<String>, String>;
    /// `pending` to `delivering`, once.
    fn start(&self, key: &str) -> Result<bool, String>;
    /// `pending` to `not_delivered`.
    fn drop_pending(&self, key: &str, detail: &str) -> Result<bool, String>;
    /// Only a row still `delivering` moves; `detail` `None` keeps the old one.
    fn finish(&self, key: &str, state: &str, detail: Option<&str>) -> Result<bool, String>;
    /// `unknown` to `delivering` while `attempts < max_attempts`.
    fn resume(&self, key: &str, max_attempts: i64) -> Result<bool, String>;
    /// `unknown` to `delivered`.
    fn settle_found(&self, key: &str, detail: &str) -> Result<bool, String>;
    fn recover_at_boot(&self) -> Result<usize, String>;
    /// `MailLedger.settle`: sets `$.settled` once on an `unknown` row.
    fn settle(&self, key: &str, reason: &str) -> Result<bool, String>;
    /// `MailLedger.markTold`: appends to `$.told`; true the first time.
    fn mark_told(&self, key: &str, what: &str) -> Result<bool, String>;
}

/// `outbound-config.ts`.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct MailAccount {
    pub name: String,
    pub address: String,
    /// `default` or `exchange`.
    pub transport: String,
    pub cli: String,
}

impl MailAccount {
    pub fn is_exchange(&self) -> bool {
        self.transport == "exchange"
    }
}

/// `OutboundConfigError`.
#[derive(Debug, Clone)]
pub struct ConfigError {
    pub variable: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub enum ResolveError {
    Config(ConfigError),
    Other(String),
}

/// `runCli` of `outbound-cli.ts`.
#[derive(Debug, Clone)]
pub struct CliRequest {
    pub file: String,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: Option<String>,
    pub timeout_ms: u64,
    /// `None`: the default cap of `runCli`.
    pub max_output_chars: Option<usize>,
}

#[derive(Default)]
pub struct CliRun {
    /// `None` when killed at the deadline or never started.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// Settles when the last holder of the pipes of a killed child exits.
    pub drained: Option<BoxFuture<'static, ()>>,
}

/// The outside of the mail send: roster, CLI, staging, trace and timers.
pub trait MailSendPorts: Send + Sync {
    /// `quietSkip`: true when this server must not act outside itself.
    fn quiet_skip(&self, what: &str) -> bool;
    /// `pickAccount(readMailConfig(env), requested)`.
    fn pick_account(&self, requested: Option<&str>) -> Result<MailAccount, ConfigError>;
    /// `resolveCliPath(value, variable, { searchDirs })`.
    fn resolve_cli(&self, value: &str, variable: &str) -> Result<String, ResolveError>;
    fn run_cli<'a>(&'a self, request: CliRequest) -> BoxFuture<'a, CliRun>;
    /// `CLI_SEARCH_DIRS`.
    fn search_dirs(&self) -> Vec<String>;
    /// A variable of the server's own environment.
    fn env(&self, name: &str) -> Option<String>;
    fn verify_frozen(&self, frozen: &crate::post::ledger::FrozenAttachments) -> Result<(), String>;
    fn discard_staging(&self, dir: &str);
    /// `CONFIRM_LABEL` of the send gate.
    fn confirm_label(&self) -> String;
    /// Writes a line on the card of the session; false when there is none.
    fn trace(&self, session_key: &str, line: &str) -> bool;
    /// Run `task` with `MailSend::run_task` after `after` settles and `ms` pass.
    fn schedule(&self, task: crate::post::send::MailTask, ms: u64, after: Option<BoxFuture<'static, ()>>);
}

/// `pendingQuestionComment` and `parseQuestionBlock` (`shared/board-questions.ts`).
pub trait QuestionRules: Send + Sync {
    fn pending_question_comment(&self, comments: &[serde_json::Value]) -> Option<serde_json::Value>;
    fn parse_question_block(&self, content: &str) -> Option<(String, Vec<String>)>;
}

/// The board's comment route (`digest::service::board_comment_poster` over [`TasksRoute`]).
pub trait CommentPoster: Send + Sync {
    fn post_card_comment<'a>(&'a self, project_id: String, task_id: String, body: serde_json::Value) -> BoxFuture<'a, Result<crate::post::digest::apply::CardCommentResult, String>>;
}

/// The tasks router, asked in process (`internalRequest`). `Ok(None)`: no route.
pub trait TasksRoute: Send + Sync {
    fn internal_request(&self, method: &str, path: String, headers: &[(&str, &str)], body: String) -> BoxFuture<'_, Result<Option<(u16, serde_json::Value)>, String>>;
}

#[derive(Debug, Clone, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestSchedule {
    pub hours: Vec<u32>,
    pub tz: Option<String>,
    pub max_decisions: i64,
    pub max_lines: i64,
}

/// The part of `DeliverySettings` the digest reads.
#[derive(Debug, Clone, Default)]
pub struct DigestSettings {
    pub has_adapter: bool,
    pub owner: Option<serde_json::Value>,
    pub quiet_hours: Option<serde_json::Value>,
    pub digest: Option<DigestSchedule>,
}

impl DigestSettings {
    /// The digest's zone, else the one of the quiet hours.
    pub fn tz(&self) -> Option<String> {
        self.digest
            .as_ref()
            .and_then(|d| d.tz.clone())
            .or_else(|| self.quiet_hours.as_ref().and_then(|q| q.get("tz")).and_then(|t| t.as_str()).map(str::to_string))
    }
}

/// `SendRequest` of `server/schedule/deliver/send.ts`.
#[derive(Debug, Clone)]
pub struct DigestSendRequest {
    pub key: String,
    pub kind: &'static str,
    pub text: String,
    pub values: serde_json::Value,
}

#[derive(Debug, Clone, Default)]
pub struct Project {
    pub id: String,
    pub slug: String,
    pub name: String,
}

pub trait DigestPorts: Send + Sync {
    fn now_ms(&self) -> i64;
    fn settings(&self) -> DigestSettings;
    /// `needsYouList()` (attention area).
    fn rows(&self) -> Vec<crate::post::digest::items::DigestRow>;
    /// The card with its project label (`digest::wiring::project_label`) and
    /// open question (`digest::service::card_question_of`).
    fn card_of(&self, task_id: &str) -> Option<crate::post::digest::items::CardDetail>;
    fn jobs(&self) -> Vec<crate::post::digest::items::JobSummary>;
    /// `localClock` of the delivery settings.
    fn local_clock(&self, at_ms: i64, tz: Option<&str>) -> crate::post::digest::render::LocalClock;
    /// `dueNow` of `server/digest/schedule.ts`: the slot, when one is due.
    fn due_now(&self, at_ms: i64, tz: Option<&str>, hours: &[u32], quiet_hours: Option<&serde_json::Value>, state: Option<&crate::post::digest::state::DigestState>, items: &[(String, String)]) -> Option<String>;
    /// The delivery adapter behind the register; the state it came to.
    fn send(&self, request: DigestSendRequest) -> BoxFuture<'_, Result<String, String>>;
    fn poster(&self) -> &dyn CommentPoster;
    fn is_primary(&self) -> bool;
}

// ---- post end ----
