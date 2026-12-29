//! Which server the app starts, and the one way back to Bun.
//!
//! A build with the Rust server carries the Bun server too. If the Rust one ends
//! or says nothing within a limit, the shell closes it, waits until it is gone
//! and starts Bun, once, and remembers that for this version of the app.

use std::future::Future;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Program {
    Bun,
    Rust,
}

impl Program {
    /// Its name among the sidecars of the bundle.
    pub(crate) fn sidecar(self) -> &'static str {
        match self {
            Program::Bun => "topics-server",
            Program::Rust => "topics-server-rust",
        }
    }
}

/// A server the shell started.
pub(crate) trait Running {
    fn has_exited(&mut self) -> bool;
    /// Asks the system to end it: `has_exited` says when it has.
    fn kill(&mut self);
}

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    /// The first answer of the Rust server. It copies the database once and runs
    /// the migrations before it listens, so this is generous.
    pub(crate) rust: Duration,
    pub(crate) bun: Duration,
    pub(crate) end: Duration,
    pub(crate) pause: Duration,
}

pub(crate) const LIMITS: Limits = Limits {
    rust: Duration::from_secs(90),
    bun: Duration::from_secs(20),
    end: Duration::from_secs(30),
    pause: Duration::from_millis(300),
};

/// The file that remembers the way back, beside the data of the server.
pub(crate) const MARKER: &str = "server-fallback";

/// The server to start first: what the build carries, unless this version of the
/// app already gave up on it. A new version tries again.
fn first_choice(built: Program, marker: &Path, version: &str) -> Program {
    let gave_up = std::fs::read_to_string(marker).is_ok_and(|said| said.trim() == version);
    if gave_up {
        Program::Bun
    } else {
        built
    }
}

async fn answered<P, F>(server: &mut (dyn Running + Send), probe: &P, limit: Duration, pause: Duration) -> bool
where
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    let deadline = Instant::now() + limit;
    while !server.has_exited() {
        if probe().await {
            return true;
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(pause).await;
    }
    false
}

async fn ended(server: &mut (dyn Running + Send), limit: Duration, pause: Duration) -> bool {
    let deadline = Instant::now() + limit;
    while !server.has_exited() {
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(pause).await;
    }
    true
}

/// Starts the server and waits for its first answer: the program that gave it.
pub(crate) async fn start<S, P, F>(built: Program, marker: &Path, version: &str, limits: Limits, mut launch: S, probe: P) -> Option<Program>
where
    S: FnMut(Program) -> Option<Box<dyn Running + Send>>,
    P: Fn() -> F,
    F: Future<Output = bool>,
{
    if first_choice(built, marker, version) == Program::Rust {
        let mut server = launch(Program::Rust);
        if let Some(server) = server.as_deref_mut() {
            if answered(server, &probe, limits.rust, limits.pause).await {
                return Some(Program::Rust);
            }
        }
        eprintln!("[sidecar] the Rust server did not start: going back to Bun");
        if let Err(error) = std::fs::write(marker, version) {
            eprintln!("[sidecar] could not remember it ({}): {error}", marker.display());
        }
        if let Some(server) = server.as_deref_mut() {
            server.kill();
            // Two servers on one database is what must never happen.
            if !ended(server, limits.end, limits.pause).await {
                eprintln!("[sidecar] the Rust server is still running: Bun waits for the next launch");
                return None;
            }
        }
    }
    let mut server = launch(Program::Bun)?;
    answered(server.as_mut(), &probe, limits.bun, limits.pause).await.then_some(Program::Bun)
}

#[cfg(test)]
mod tests;
