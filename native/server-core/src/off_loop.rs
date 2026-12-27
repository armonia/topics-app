//! Blocking work reached from an async thread. The server has two of them: one
//! that waits for the disk, for git or for a reader of the database stops half of
//! what the server is doing.

use tokio::runtime::{Handle, RuntimeFlavor};

/// Runs `work` here, after handing the other tasks of this async thread to another
/// one. Off the async threads it only runs it.
pub fn off_the_loop<T>(work: impl FnOnce() -> T) -> T {
    // The one-thread runtime of a test has nobody to hand them to, and refuses.
    match Handle::try_current() {
        Ok(runtime) if runtime.runtime_flavor() == RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}
