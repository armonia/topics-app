//! What this crate needs from parts of the server owned by other cards. The
//! director wires these; tests use [`crate::fake::FakePorts`].
//!
//! One trait per area of the crate, so that each lists only what that area
//! calls. [`Ports`] is all of them together.

/// Clock and ids, injected as Bun's `ServiceOpts` injects them.
pub trait Clock: Sync {
    /// `new Date().toISOString()`.
    fn now(&self) -> String {
        topics_server_core::js::iso_time(topics_server_core::js::now_ms())
    }
    /// `crypto.randomUUID()`.
    fn uuid(&self) -> String;
}

// ---------------------------------------------------------------------------
// Reading cards (service/query.rs).
// ---------------------------------------------------------------------------
pub trait QueryPorts: Clock {
}

// ---------------------------------------------------------------------------
// Comments (service/comments.rs).
// ---------------------------------------------------------------------------
pub trait CommentPorts: Clock {
}

// ---------------------------------------------------------------------------
// Creating and editing cards (service/write.rs).
// ---------------------------------------------------------------------------
pub trait WritePorts: Clock {
}

// ---------------------------------------------------------------------------
// Status changes (service/status.rs).
// ---------------------------------------------------------------------------
pub trait StatusPorts: Clock {
}

// ---------------------------------------------------------------------------
// Sessions and worktrees of a card (service/worktree.rs).
// ---------------------------------------------------------------------------
pub trait WorktreePorts: Clock {
}

// ---------------------------------------------------------------------------
// Everything outside the board service (side/).
// ---------------------------------------------------------------------------
pub trait SidePorts: Clock {
}

// ---------------------------------------------------------------------------
// All of them.
// ---------------------------------------------------------------------------
pub trait Ports: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + SidePorts {}

impl<T: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + SidePorts> Ports for T {}
