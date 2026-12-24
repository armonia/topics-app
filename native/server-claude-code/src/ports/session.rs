//! Ports of the `session` area: what the tracker asks of code owned by others
//! (attention store, hook order, transcript tail/fork/import, the host server).
//! No implementation may call back into the tracker: calls are made while its
//! lock is held. Exceptions: [`Transcripts::read_tail_window`] is called without
//! it, and the observer of [`Attention::observe_tasks_emptied`] only queues.
//! `sync_import_offset_to_end` takes no tracker lock but must not be called from
//! an [`ImportSink`].

use crate::api::{Error, SessionState, Value};

/// `attention/store.ts` and `attention/tracker-sync.ts`.
pub trait Attention: Send + Sync {
    fn counting_tasks(&self, subject: &str) -> u64;
    fn observe_tasks_emptied(&self, observer: Box<dyn Fn(&str) + Send + Sync>);
    /// `processEnded(subject, { cause: 'crash' })`.
    fn process_ended_crash(&self, subject: &str) -> Result<(), Error>;
    /// `applyTaskChanges(subject, [{ op: 'remove-kind', kind: 'monitor' }])`.
    fn remove_monitor_tasks(&self, subject: &str) -> bool;
    fn hook_tasks(&self, subject: &str, payload: &Value, at: i64);
    #[allow(clippy::too_many_arguments)]
    fn sync_attention(&self, subject: &str, prev: &SessionState, next: &SessionState, event: Option<&str>, terminal: bool, at: i64);
    fn transcript_turn_started(&self, subject: &str, prev: &SessionState);
    /// `createTranscriptEnds()`.
    fn transcript_ends(&self) -> Box<dyn TranscriptEnds>;
}

pub trait TranscriptEnds: Send {
    fn read(&mut self, subject: &str, line: &str, at: i64, late: bool);
    fn expire(&mut self, subject: &str, state: &SessionState, now: i64);
    fn emptied(&mut self, subject: &str, at: i64);
    fn woke(&mut self, subject: &str);
    fn drained(&mut self, subject: &str, now: i64) -> bool;
    fn parked(&mut self, subject: &str);
}

/// `HookOrderVerdict` of `lib/hook-order.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    InOrder,
    Stale,
    FinishedCall,
}

/// `lib/hook-order.ts`.
pub trait HookOrdering: Send + Sync {
    fn event_time(&self, fired_at: Option<&Value>, arrived_at: i64) -> i64;
    fn dedup_key(&self, claude_session_id: &str, event: &str, tool_use_id: Option<&Value>) -> String;
    fn order(&self) -> Box<dyn HookOrder>;
}

pub trait HookOrder: Send {
    fn admit(&mut self, claude_session_id: &str, event: &str, tool_use_id: Option<&Value>, at: i64) -> Verdict;
    fn opened(&mut self, claude_session_id: &str, at: i64) -> bool;
}

/// `TailWindow` of `lib/jsonl-tail-window.ts`.
#[derive(Debug, Clone, Default)]
pub struct TailWindow {
    pub lines: Vec<String>,
    pub consumed_bytes: u64,
    pub held_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct ForkFound {
    pub session_id: String,
    pub path: String,
    pub offset: u64,
    pub matched: u64,
}

#[derive(Debug, Clone, Default)]
pub struct ForkResult {
    pub found: Option<ForkFound>,
    /// Candidates discarded, with their mtime in ms.
    pub rejected: Vec<(String, f64)>,
}

#[derive(Debug, Clone)]
pub struct ToolResolution {
    pub tool_use_id: String,
    pub result: String,
    pub is_error: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Delta {
    /// `StoredMessage` objects, keys as in Bun.
    pub messages: Vec<Value>,
    pub resolutions: Vec<ToolResolution>,
}

/// `jsonl-tail-window.ts`, `transcript-fork.ts`, `claude-transcript-import.ts`,
/// `claude-transcript-path.ts`.
pub trait Transcripts: Send + Sync {
    /// `readTailWindow` (with its own warning for a skipped line).
    fn read_tail_window(&self, path: &str, from: u64, size: u64) -> Result<TailWindow, Error>;
    fn note_big_tail_read(&self, path: &str, held_bytes: u64);
    fn find_fork_continuation(
        &self,
        current_path: &str,
        consumed_bytes: u64,
        is_path_taken: &dyn Fn(&str) -> bool,
        skip: &dyn Fn(&str, f64) -> bool,
    ) -> Result<ForkResult, Error>;
    fn parse_transcript_delta(&self, text: &str, parent_id: Option<&str>) -> Delta;
    fn claude_project_dir_name(&self, cwd: &str) -> String;
}

/// `ImportSink` of the tracker, wired by `boot/tracker.ts`.
pub trait ImportSink: Send + Sync {
    fn last_message_id(&self, session_key: &str) -> Result<Option<String>, Error>;
    fn append_messages(&self, session_key: &str, messages: &[Value]) -> Result<(), Error>;
    fn resolve_tool_result(&self, session_key: &str, resolution: &ToolResolution) -> Result<(), Error>;
    fn topic_id_for_session_key(&self, session_key: &str) -> Result<Option<String>, Error>;
    fn announce_thread_changed(&self, _session_key: &str) -> Result<(), Error> {
        Ok(())
    }
}

/// The options `boot/tracker.ts` injects.
pub trait Host: Send + Sync {
    /// `None`: no subject.
    fn attention_subject(&self, session_key: Option<&str>, claude_session_id: &str) -> Option<String>;
    fn pty_idle_ms(&self, _claude_session_id: &str) -> Option<i64> {
        None
    }
    fn is_session_locally_driven(&self, _session_key: &str) -> bool {
        false
    }
}
