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
    /// `sendPushToAll`, without waiting for it.
    fn send_push(&self, payload: serde_json::Value) -> Result<(), String>;
    /// `SubjectDescription`: `{name, silenced, projectId, question, isAsk, parkState}`.
    fn describe(&self, subject: &str) -> Option<serde_json::Value>;
    /// `buildAnnouncement` of `push-triggers`: `{push: {title, body, url?, …}, record}`.
    fn build_announcement(&self, fact: &serde_json::Value) -> Option<serde_json::Value>;
    /// `isChatServerTask`: a chat's server is never in its task map.
    fn is_server_task(&self, _subject: &str, _task_id: &str) -> bool {
        false
    }
    fn is_subagent(&self, _subject: &str) -> bool {
        false
    }
    /// Writes down that a person engaged with this sub-agent (`subagents`).
    fn engage_subagent(&self, _subject: &str) {}
    fn subagent_engaged(&self, _subject: &str) -> bool {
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
    /// `quietSkip` of `server/lib/quiet-mode.ts`.
    fn quiet_skip(&self, what: &str) -> bool;
    /// `instanceEntryPath(VAPID_KEYS, …)`.
    fn vapid_keys_path(&self) -> std::path::PathBuf;
    /// Where older releases kept the keys (`server/vapid-keys.json` or the data folder).
    fn legacy_vapid_keys_path(&self) -> Option<std::path::PathBuf>;
    /// `VAPID_SUBJECT`.
    fn vapid_subject(&self) -> Option<String>;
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

/// `runGit` (`server/lib/run-git.ts`) and `runBounded` (`server/lib/bounded-spawn.ts`).
pub trait PrePushRunner: Send + Sync {
    /// `identity`: the commit identity of the repo goes in the environment.
    fn git(&self, cwd: &std::path::Path, args: &[&str], timeout: std::time::Duration, identity: bool) -> GitOutput;
    fn hook(&self, cwd: &std::path::Path, argv: &[String], stdin: &str, timeout: std::time::Duration) -> HookOutput;
}

/// `server/services/branch-status.ts` and `task-diff-range.ts`.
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

    /// `AdapterCall` of `server/schedule/deliver/adapter.ts`.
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
        fn on_stored(&self, db: &Connection, mailbox: &Value, fresh: &[Value]) -> Result<(), String>;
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

// ---- post end ----
