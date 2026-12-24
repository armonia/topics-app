//! `run-registry.ts`, `session-pids.ts`, `child-exit.ts` and
//! `race-read-turn-end.ts`: the turns in flight and their processes.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// A version 4 UUID (`crypto.randomUUID`).
pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::fill(&mut b).is_err() {
        b[..8].copy_from_slice(&topics_server_core::js::now_ms().to_le_bytes());
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|v| format!("{v:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// The abortable runs of one provider.
#[derive(Default)]
pub struct RunRegistry {
    /// runId to (sessionKey, abort), in the order they started.
    runs: Mutex<Vec<(String, String, CancellationToken)>>,
}

impl RunRegistry {
    pub fn start(&self, session_key: &str) -> (String, CancellationToken) {
        let run_id = random_uuid();
        let token = CancellationToken::new();
        lock(&self.runs).push((run_id.clone(), session_key.to_string(), token.clone()));
        (run_id, token)
    }

    pub fn finish(&self, run_id: &str) {
        lock(&self.runs).retain(|(id, _, _)| id != run_id);
    }

    /// One run when `run_id` is given, every run of the session otherwise.
    pub fn abort(&self, session_key: &str, run_id: Option<&str>) {
        let run_id = run_id.filter(|id| !id.is_empty());
        lock(&self.runs).retain(|(id, key, token)| {
            let hit = match run_id {
                Some(wanted) => id == wanted,
                None => key == session_key,
            };
            if hit {
                token.cancel();
            }
            !hit
        });
    }

    pub fn abort_all(&self) {
        for (_, _, token) in lock(&self.runs).drain(..) {
            token.cancel();
        }
    }
}

static CLI_PIDS: LazyLock<Mutex<Vec<(String, u32)>>> = LazyLock::new(Default::default);

/// Records the CLI process of a session; no pid or 0 forgets it.
pub fn set_session_cli_pid(session_key: &str, pid: Option<u32>) {
    if session_key.is_empty() {
        return;
    }
    let mut pids = lock(&CLI_PIDS);
    match pid.filter(|p| *p > 0) {
        Some(pid) => match pids.iter_mut().find(|(k, _)| k == session_key) {
            Some(entry) => entry.1 = pid,
            None => pids.push((session_key.to_string(), pid)),
        },
        None => pids.retain(|(k, _)| k != session_key),
    }
}

pub fn session_cli_pid(session_key: &str) -> Option<u32> {
    lock(&CLI_PIDS).iter().find(|(k, _)| k == session_key).map(|(_, p)| *p)
}

pub fn clear_session_cli_pid(session_key: &str) {
    lock(&CLI_PIDS).retain(|(k, _)| k != session_key);
}

pub fn list_session_cli_pids() -> HashMap<String, u32> {
    lock(&CLI_PIDS).iter().cloned().collect()
}

/// Waits for the child to exit, never longer than `cap`.
pub async fn child_exited(child: &mut tokio::process::Child, cap: Duration) {
    let _ = tokio::time::timeout(cap, child.wait()).await;
}

/// A read that ends as "done" (`None`) once the turn has ended and the stream
/// stayed silent: a child can keep stdout open forever.
pub async fn race_read_against_turn_end<T>(read: impl Future<Output = Option<T>>, turn_ended: impl Fn() -> bool, grace: Duration) -> Option<T> {
    let silent_after_end = async {
        loop {
            tokio::time::sleep(grace).await;
            if turn_ended() {
                break;
            }
        }
    };
    tokio::select! {
        biased;
        value = read => value,
        () = silent_after_end => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aborting_a_session_cancels_its_runs_only() {
        let runs = RunRegistry::default();
        let (_, a) = runs.start("one");
        let (other_id, b) = runs.start("two");
        runs.abort("one", None);
        assert!(a.is_cancelled() && !b.is_cancelled());
        runs.abort("one", Some(&other_id));
        assert!(b.is_cancelled());
    }

    #[tokio::test]
    async fn a_silent_read_ends_only_after_the_turn() {
        let silent = std::future::pending::<Option<u8>>();
        assert_eq!(race_read_against_turn_end(silent, || true, Duration::from_millis(1)).await, None);
        let read = async { Some(1) };
        assert_eq!(race_read_against_turn_end(read, || true, Duration::from_secs(9)).await, Some(1));
    }
}
