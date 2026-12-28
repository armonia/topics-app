//! What a running server keeps for this crate: the ports it was wired with and
//! the state Bun held in module variables.

use std::sync::{Mutex, MutexGuard, PoisonError};

use topics_server_core::rusqlite::Connection;

use crate::context::inline_sent::InlineSent;
use crate::context::snapshots::Snapshots;
use crate::ports::{ContextPorts, ThreadPorts};
use crate::thread::{EndStreamOpts, StreamRegistry, Thread};

/// One per server. A turn assembles with [`PromptService::context_ports`], reads
/// and writes messages through [`PromptService::thread`] and registers itself in
/// [`PromptService::streams`].
pub struct PromptService {
    context: Box<dyn ContextPorts + Send + Sync>,
    thread: Box<dyn ThreadPorts + Send + Sync>,
    pub snapshots: Snapshots,
    pub inline_sent: InlineSent,
    streams: Mutex<StreamRegistry>,
}

impl PromptService {
    pub fn new(context: Box<dyn ContextPorts + Send + Sync>, thread: Box<dyn ThreadPorts + Send + Sync>) -> Self {
        Self { context, thread, snapshots: Snapshots::new(), inline_sent: InlineSent::new(), streams: Mutex::default() }
    }

    pub fn context_ports(&self) -> &dyn ContextPorts {
        &*self.context
    }

    pub fn thread_ports(&self) -> &dyn ThreadPorts {
        &*self.thread
    }

    pub fn thread<'a>(&'a self, db: &'a Connection) -> Thread<'a> {
        Thread::new(db, &*self.thread)
    }

    /// The registry of the running streams.
    pub fn streams(&self) -> MutexGuard<'_, StreamRegistry> {
        self.streams.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends the stream of a session, then announces the end with the registry
    /// free. Returns the tool calls it interrupted.
    pub fn end_stream(&self, thread: &Thread<'_>, session_key: &str, opts: &EndStreamOpts) -> Vec<serde_json::Value> {
        let ended = self.streams().end_stream(thread, session_key, opts);
        ended.announce(self.thread_ports(), session_key)
    }
}
