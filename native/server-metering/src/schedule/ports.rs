//! What the schedule area needs from other parts of the server.

use std::collections::BTreeMap;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

/// The clock, the user's zone and new ids. Production: the system clock and
/// `deviceTimeZone()` of `server/lib/device-time-zone.ts`, re-read on every call.
pub trait ScheduleHost: Send + Sync {
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    /// The IANA zone the user is in right now.
    fn device_zone(&self) -> String;
    /// `crypto.randomUUID()`.
    fn new_id(&self) -> String {
        crate::schedule::time::uuid()
    }
    /// The app setting `scheduledDelivery` as stored.
    fn delivery_setting(&self) -> Option<String> {
        None
    }
    /// `quietSkip(what)`: this process was started with the quiet switch on.
    fn quiet(&self, _what: &str) -> bool {
        false
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

/// The board (tasks card). Both calls run on the connection of the run's own
/// transaction: the card and its run are born together.
pub trait Board: Send + Sync {
    /// `TaskService.create` plus one `task_labels` row per label (source `human`).
    fn create_scheduled_card(&self, db: &Connection, card: &NewCard) -> Result<String, String>;
    /// `projectIdForPath` of `shared/board-base.ts`.
    fn project_id_for_path(&self, path: &str) -> String;
}

#[derive(Debug, Clone)]
pub struct NewCard {
    pub project_id: String,
    pub text: String,
    pub status: String,
    pub description: Option<String>,
    pub model: Option<String>,
    pub agent_id: Option<String>,
    pub created_by: &'static str,
    pub labels: Vec<String>,
    pub label_created_at: String,
}

/// The chat (chat card): the routes and the live registry.
pub trait ChatRuntime: Send + Sync {
    /// `POST /api/chat` in process, with the sender the server declares for it.
    fn post(&self, body: &Value, sender: &Value) -> Result<ChatReply, String>;
    /// The abort route with `internalAbortRequest(sessionKey, "wall-clock")`.
    fn abort(&self, session_key: &str);
    /// A turn is streaming or held open for this chat right now.
    fn turn_live(&self, session_key: &str) -> bool;
    /// The machine ceiling on turns: false leaves the job for a later sweep, its
    /// place in line kept.
    fn take_place(&self, _session_key: &str) -> bool {
        true
    }
    /// A new chat without an initial message; returns its session key.
    fn create_chat(&self, name: &str, project_id: Option<&str>, agent_id: Option<&str>) -> Result<String, String>;
    /// May the chat do more on its own than the judgement its job starts under?
    fn too_loose(&self, _db: &Connection, _job_id: &str, _session_key: &str) -> bool {
        false
    }
    /// Holds the new chat of a job to that judgement (`agentChatPin`).
    fn pin_chat(&self, _db: &Connection, _job_id: &str, _session_key: &str) -> Result<(), String> {
        Ok(())
    }
    fn archive_chat(&self, session_key: &str);
    /// `sessionHasOpenQuestion` of `server/lib/ripresa-boot.ts`.
    fn has_open_question(&self, db: &Connection, session_key: &str) -> bool;
    /// `resendChainOf(...).attempts` of `server/lib/resend-count.ts`.
    fn resend_attempts(&self, db: &Connection, session_key: &str, message_id: &str) -> Option<i64>;
    /// `decodeCol` of `shared/message-blob.ts`.
    fn decode_column(&self, column: &topics_server_core::rusqlite::types::Value) -> Option<String>;
    /// `dispatchBrakes()` filtered to this provider hold key: the window that holds it.
    fn brake_window(&self, provider_key: &str) -> Option<String>;
    /// `FINESTRA_RIPRESA_MS` and `MAX_RESUME_ATTEMPTS`.
    fn resume_limits(&self) -> (i64, i64);
}

pub struct ChatReply {
    pub status: u16,
    /// The `code` of a JSON error body.
    pub code: Option<String>,
    /// The body of a streamed answer, to be read to its end.
    pub stream: Option<Box<dyn TurnStream>>,
}

/// The stream of a turn: it has to be read or the turn never closes.
pub trait TurnStream: Send {
    /// Waits at most `wait_ms`. `true`: the stream is over.
    fn read(&mut self, wait_ms: u64) -> bool;
}

/// The registry of processes and the kernel (processes card).
pub trait ProcessRegistry: Send + Sync {
    /// `startJobCommandProcess`.
    fn start(&self, spec: &CommandSpec) -> Result<String, String>;
    /// `stopJobCommand`: the whole group.
    fn stop(&self, process_id: &str);
    /// `listCommandProcessGroups`.
    fn groups(&self) -> Vec<ProcessGroup>;
    /// `processGroupAlive`; `Err` when the probe did not answer.
    fn group_alive(&self, pgid: i64) -> Result<bool, ()>;
    /// `readProcessGroupIdentity`.
    fn identity(&self, pid: i64) -> Result<Option<GroupIdentity>, ()>;
    /// `readExitCode(exitPathOf(id))`.
    fn exit_code(&self, process_id: &str) -> Option<i64>;
    /// The wrapper's own time limit left its mark.
    fn timed_out(&self, process_id: &str) -> bool;
    /// The last `max_bytes` of the stdout and stderr logs.
    fn tails(&self, process_id: &str, max_bytes: usize) -> (String, String);
}

#[derive(Debug, Clone)]
pub struct CommandSpec {
    pub job_id: String,
    pub run_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub stdin: Option<String>,
    pub env: BTreeMap<String, String>,
    pub timeout_sec: f64,
}

#[derive(Debug, Clone)]
pub struct ProcessGroup {
    pub process_id: String,
    pub owner_key: String,
    pub pgid: i64,
    pub leader_pid: i64,
    pub leader_start_time: String,
}

#[derive(Debug, Clone)]
pub struct GroupIdentity {
    pub pid: i64,
    pub pgid: i64,
    pub start_time: String,
}

/// The bell (attention card).
pub trait Bell: Send + Sync {
    /// `recordSubjectNotice`.
    fn notice(&self, db: &Connection, subject: &str, title: &str, body: &str, dedupe_key: &str);
    /// `jobSubject(id)` of `shared/attention.ts`.
    fn job_subject(&self, job_id: &str) -> String;
}

/// `jarvis-channels cron <args>`.
pub trait CronCli: Send + Sync {
    fn call(&self, args: &[&str]) -> Result<String, CronCliError>;
}

#[derive(Debug, Clone)]
pub struct CronCliError {
    pub status: u16,
    pub message: String,
}

/// Who is asking a route (auth card) and what the providers know.
pub trait ScheduleRouteHost: Send + Sync {
    /// `isPersonForOwnSetting(req, db)`: the person, for what gives the agents nothing.
    fn verified_person(&self) -> bool;
    /// `isPersonByInterface(req, db)`: a click of the person and nothing more, key
    /// registered or not; never a request with an agent credential.
    fn person_by_interface(&self) -> bool {
        false
    }
    /// From the app and not the person yet (`isPersonByInterface`): refused, so
    /// the app signs and sends it again.
    fn needs_key(&self) -> bool {
        false
    }
    /// `resolveRequestSigner(req, db).author`; `None` when the transport cannot tell.
    fn author(&self) -> Option<String> {
        None
    }
    /// `personOnlyBody(what)` of `server/lib/person-signature.ts`.
    fn person_only_body(&self, what: &str) -> Value;
    /// `carriesPersonSignature(req)`: the request came signed, valid or not.
    fn carries_signature(&self) -> bool {
        false
    }
    /// The judgement of what this request would start, made before it is served
    /// (PERMPOL-08); `None` when nothing was judged.
    fn start_verdict(&self) -> Option<crate::schedule::jobs::StartVerdict> {
        None
    }
    /// Every model id the providers list; empty means nothing can be checked.
    fn known_models(&self) -> Vec<String> {
        Vec::new()
    }
}

// Declared next to their callers; listed here so every seam is in one place.
pub use crate::schedule::agent::Store as AgentStore;
pub use crate::schedule::jobs::JobsHooks;
pub use crate::schedule::power::WakeHost;
