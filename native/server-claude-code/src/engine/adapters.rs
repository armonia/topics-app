//! Where the engine answers the ports of the sibling areas.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Map, Value};
use topics_server_core::Db;

use crate::api::Error;
use crate::ports::engine::{EngineBroker, EngineHost};
use crate::ports::provider::McpFiles;
use crate::ports::turn::{BackgroundTaskEntry, ForkFrom, PartialToolEvent, StartHost, StreamEvents, StreamLineKind, Transcripts};
use crate::provider::{events, history_replay};
use crate::turn::persistent_process::SessionIo;
use crate::turn::session;

/// `claude/events.ts` as the trackers ask for it.
pub struct Decoder;

impl StreamEvents for Decoder {
    fn read_background_tasks(&self, event: &Value) -> Option<Vec<BackgroundTaskEntry>> {
        let entry = |t: events::BackgroundTaskEntry| BackgroundTaskEntry {
            id: t.id,
            kind: t.kind,
            description: t.description,
            ambient: t.ambient == Some(true),
        };
        events::read_background_tasks(event).map(|tasks| tasks.into_iter().map(entry).collect())
    }

    fn read_parent_tool_use_id(&self, event: &Value) -> Option<String> {
        events::read_parent_tool_use_id(event).map(str::to_owned)
    }

    fn decode_partial_stream_event(&self, event: &Value) -> Option<PartialToolEvent> {
        use events::PartialToolEvent as From;
        Some(match events::decode_partial_stream_event(event)? {
            From::ToolStart { index, id, name } => PartialToolEvent::ToolStart { index: index as i64, id, name },
            From::InputDelta { index, chunk } => PartialToolEvent::InputDelta { index: index as i64, chunk },
            From::BlockStop { index } => PartialToolEvent::BlockStop { index: index as i64 },
            From::ThinkingStart { index } => PartialToolEvent::ThinkingStart { index: index as i64 },
            From::TextDelta { index, text } => PartialToolEvent::TextDelta { index: index as i64, text },
        })
    }

    fn parse_tool_input_buffer(&self, buf: &str) -> Option<Map<String, Value>> {
        events::parse_tool_input_buffer(buf)
    }
}

pub fn line_kind(kind: events::StreamLineKind) -> StreamLineKind {
    use events::StreamLineKind as From;
    match kind {
        From::Compaction => StreamLineKind::Compaction,
        From::Noise => StreamLineKind::Noise,
        From::RateLimit => StreamLineKind::RateLimit,
        From::Partial => StreamLineKind::Partial,
        From::Result => StreamLineKind::Result,
        From::Content => StreamLineKind::Content,
        From::Unknown => StreamLineKind::Unknown,
    }
}

/// What planning a session start asks, from the ports and the provider area.
pub struct Starter {
    pub host: Arc<dyn EngineHost>,
    pub transcripts: Arc<dyn Transcripts + Send + Sync>,
    pub db: Option<Db>,
}

impl Transcripts for Starter {
    fn claude_transcript_path(&self, cwd: &str, session_id: &str) -> PathBuf {
        self.transcripts.claude_transcript_path(cwd, session_id)
    }
    fn find_claude_transcript(&self, cwd: &str, session_id: &str) -> Option<PathBuf> {
        self.transcripts.find_claude_transcript(cwd, session_id)
    }
}

impl StartHost for Starter {
    fn restore_swept_transcript(&self, workspace: &str, session_id: &str, who: &str) {
        self.host.restore_swept_transcript(workspace, session_id, who);
    }
    fn fork_start(&self, session_key: &str, claude_session_id: &str, exists: bool) -> Option<ForkFrom> {
        self.host.fork_start(session_key, claude_session_id, exists)
    }
    fn has_prior_messages(&self, session_key: &str) -> Result<bool, String> {
        history_replay::has_prior_messages_in_db(self.db.as_ref(), session_key).map_err(|e| e.to_string())
    }
}

/// The MCP config files of the one-shot, which are the turn area's.
pub struct SessionMcpFiles;

impl McpFiles for SessionMcpFiles {
    fn config_dir(&self) -> PathBuf {
        session::mcp_config_dir()
    }
    fn path_for_session(&self, session_key: &str) -> PathBuf {
        session::mcp_config_path_for_session(session_key)
    }
    fn cleanup_for_session(&self, session_key: &str) {
        session::cleanup_mcp_config_for_session(session_key);
    }
}

/// `brokerIO`: stdin, signal and kill of a child in the daemon.
pub struct DaemonIo {
    pub broker: Arc<dyn EngineBroker>,
    pub session_key: String,
}

impl DaemonIo {
    fn warn(&self, what: Result<(), Error>) {
        if let Err(err) = what {
            eprintln!("[ClaudeCode] {err}");
        }
    }
}

impl SessionIo for DaemonIo {
    fn write_stdin(&self, data: &str, mark: Option<&str>) {
        self.warn(self.broker.send_write(&self.session_key, data, mark));
    }
    fn signal(&self, signal: &str) {
        self.warn(self.broker.send_signal(&self.session_key, signal));
    }
    fn kill(&self) {
        self.broker.send_kill(&self.session_key);
    }
}
