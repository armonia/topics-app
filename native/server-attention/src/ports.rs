//! What this crate needs from parts of the server it does not own. One trait per
//! need, with only the functions used; the director wires them.

// ---- attention ----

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

// ---- inbox end ----



// ---- post ----

// ---- post end ----
