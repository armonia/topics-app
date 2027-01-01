//! The daemon an update left behind: the server of before started it, ours found
//! it on the socket and adopted it with its sessions. It is kept while it runs
//! one, then closed, and ours takes the socket. Left alone it would never leave:
//! it only retires with no client, and we are one.

use std::time::{Duration, Instant};

use super::connection::Conn;
use super::AiBridgeClient;
use crate::bridge::platform;

#[derive(Debug, Clone, Copy)]
pub struct RetireTiming {
    /// Between two looks.
    pub every: Duration,
    /// How long it must have had no live session: a CLI that just ended may be
    /// followed by the next one of the same chat.
    pub empty_for: Duration,
    /// How long it may take to end once asked.
    pub end: Duration,
}

impl Default for RetireTiming {
    /// Gone within two minutes of its last session.
    fn default() -> Self {
        Self { every: Duration::from_secs(15), empty_for: Duration::from_secs(45), end: Duration::from_secs(10) }
    }
}

/// What one look found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Retirement {
    /// Nothing is connected, or the daemon has not named itself yet.
    Unknown,
    /// The daemon on the socket is ours.
    Ours,
    /// An earlier one, with a session alive or not empty for long enough.
    Waiting,
    /// An earlier one, closed by this look.
    Retired,
}

impl AiBridgeClient {
    /// Looks once at the daemon, and closes it if it is an earlier one with no
    /// live session for long enough.
    pub async fn retire_inherited_daemon(&self, timing: RetireTiming) -> Retirement {
        let pid = {
            let state = self.state();
            match (&state.conn, state.inherited, state.daemon_pid) {
                (None, ..) | (Some(_), None, None) => return Retirement::Unknown,
                (Some(_), None, Some(_)) => return Retirement::Ours,
                (Some(_), Some(pid), _) => pid,
            }
        };
        // A spawn that starts, or is still unanswered, while the list is on its way
        // is not in it, and its `spawned` may be read before we look again.
        let (spawns_before, pending_before) = {
            let state = self.state();
            (state.token_seq, !state.spawns_in_flight.is_empty())
        };
        // One attempt: a daemon slow to answer is not an empty one.
        let Ok(sessions) = self.peek_sessions().await else { return Retirement::Waiting };
        let conn: Conn = {
            let mut state = self.state();
            if state.inherited != Some(pid) {
                return Retirement::Waiting;
            }
            // A spawn or a request on its way is a session about to be.
            let spawned_meanwhile = pending_before || state.token_seq != spawns_before;
            if sessions.iter().any(|s| s.alive) || spawned_meanwhile || !state.spawns_in_flight.is_empty() || !state.waiters.is_empty() {
                state.empty_since = None;
                return Retirement::Waiting;
            }
            let since = *state.empty_since.get_or_insert_with(Instant::now);
            if since.elapsed() < timing.empty_for || state.connecting {
                return Retirement::Waiting;
            }
            let Some(conn) = state.conn.take() else { return Retirement::Unknown };
            // Whoever asks from here on waits for the new daemon, so nothing
            // reaches the one that is leaving.
            state.connecting = true;
            state.reconnect_owed = true;
            state.inherited = None;
            state.daemon_pid = None;
            conn
        };
        conn.destroy();
        eprintln!("[AI Bridge] daemon {pid} of an earlier version has no session left: closing it");
        // A task of its own: a caller that goes away must not leave
        // `connecting` set for ever.
        let client = self.clone();
        let _ = tokio::spawn(async move {
            end(pid, timing.end).await;
            if let Err(e) = client.connect_or_spawn().await {
                eprintln!("{}", e.message());
            }
            client.connected();
        })
        .await;
        Retirement::Retired
    }

    /// Takes the daemon already on the socket, and starts none. Nobody may ask
    /// for a chat after an update, and an adopted daemon left with no server
    /// ends with its sessions 90 s after the old one.
    async fn adopt_running_daemon(&self) {
        {
            let mut state = self.state();
            if state.disposed || state.connecting || state.conn.is_some() || std::env::var("TOPICS_AI_BRIDGE").is_ok_and(|v| v == "0") {
                return;
            }
            state.connecting = true;
        }
        self.try_connect().await;
        self.connected();
    }

    /// Looks until the daemon on the socket is ours.
    pub async fn retire_inherited_daemons(&self, timing: RetireTiming) {
        self.adopt_running_daemon().await;
        loop {
            tokio::time::sleep(timing.every).await;
            if self.retire_inherited_daemon(timing).await == Retirement::Ours {
                return;
            }
        }
    }
}

/// Asks the process to end, and insists when it does not.
async fn end(pid: i64, within: Duration) {
    let Ok(pid) = u32::try_from(pid) else { return };
    platform::signal_pid(pid, platform::SIGTERM);
    let deadline = Instant::now() + within;
    while platform::pid_alive(i64::from(pid)) {
        if Instant::now() >= deadline {
            platform::signal_pid(pid, platform::SIGKILL);
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
