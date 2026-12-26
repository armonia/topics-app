//! The board and delegated settings of a run, and its deadline
//! (`task-dispatcher-delegated.ts`).

use std::future::Future;
use std::time::Duration;

use serde_json::{json, Value};

use crate::ports_helpers::DelegatedHost;

fn effort_rank(effort: Option<&Value>) -> Option<u8> {
    ["low", "medium", "high", "xhigh", "max", "ultra"].iter().position(|e| effort.and_then(Value::as_str) == Some(*e)).map(|i| i as u8)
}

/// The most restrictive of the board and delegated execution settings.
/// `policy` carries `maxDurationMinutes`, `model` and `effort`.
pub fn effective_delegated_settings(settings: &Value, policy: &Value) -> Value {
    let mut out = settings.as_object().cloned().unwrap_or_default();
    let effort = match (effort_rank(out.get("effort")), effort_rank(policy.get("effort"))) {
        (Some(board), Some(capability)) if board <= capability => out.get("effort").cloned(),
        _ => policy.get("effort").cloned(),
    };
    // `Math.min`: a side that is not a number makes the result NaN, written as null.
    let timeout = match (out.get("timeoutMin"), policy.get("maxDurationMinutes")) {
        (Some(a), Some(b)) => match (a.as_f64(), b.as_f64()) {
            (Some(x), Some(y)) => if x <= y { a.clone() } else { b.clone() },
            _ => Value::Null,
        },
        _ => Value::Null,
    };
    out.insert("timeoutMin".into(), timeout);
    for (key, value) in [("model", policy.get("model").cloned()), ("effort", effort)] {
        match value {
            Some(value) => {
                out.insert(key.into(), value);
            }
            None => {
                out.shift_remove(key);
            }
        }
    }
    Value::Object(out)
}

pub const DELEGATED_HOLD_RECHECK_MS: i64 = 5_000;

/// What `resolvePolicy()` answered: `undefined`, `null` or a policy.
pub enum DelegatedPolicy {
    NotDelegated,
    Invalid,
    Granted,
}

fn wait(ms: i64) -> tokio::time::Sleep {
    tokio::time::sleep(Duration::from_millis(u64::try_from(ms).unwrap_or(0)))
}

/// Fires only on working time: the time a person is being asked moves the deadline forward.
async fn deadline(host: &dyn DelegatedHost, session_key: &str, mut deadline_at: i64) -> Value {
    let mut held_since: Option<i64> = None;
    let mut delay = (deadline_at - host.clock()).min(DELEGATED_HOLD_RECHECK_MS);
    loop {
        wait(delay).await;
        let now = host.clock();
        if host.is_human_hold(session_key) {
            held_since.get_or_insert(now);
            delay = DELEGATED_HOLD_RECHECK_MS;
            continue;
        }
        if let Some(since) = held_since.take() {
            deadline_at += now - since;
        }
        let remaining = deadline_at - now;
        if remaining <= 0 {
            break;
        }
        delay = remaining.min(DELEGATED_HOLD_RECHECK_MS);
    }
    // Spawned: the abort goes on even when the run settles first.
    let _ = tokio::spawn(host.abort_turn(session_key.to_owned(), "wall-clock")).await;
    json!({ "end": "cancelled", "cause": "wall-clock", "detail": "delegated maximum duration reached" })
}

/// Revalidate authority at the execution seam and enforce the persisted deadline.
/// `run` must not have started any work before it is polled.
pub async fn run_with_delegated_deadline<F>(
    host: &dyn DelegatedHost,
    policy: DelegatedPolicy,
    persisted_deadline_at: Option<i64>,
    session_key: &str,
    run: F,
) -> Result<Option<Value>, String>
where
    F: Future<Output = Result<Option<Value>, String>>,
{
    match policy {
        DelegatedPolicy::NotDelegated => return run.await,
        DelegatedPolicy::Invalid => return Err("delegated_authority_invalid".into()),
        DelegatedPolicy::Granted => {}
    }
    if !host.can_abort_turn() {
        return Err("delegated_duration_unenforceable".into());
    }
    let Some(deadline_at) = persisted_deadline_at else { return Err("delegated_deadline_missing".into()) };
    if deadline_at - host.clock() <= 0 {
        return Err("delegated_duration_expired".into());
    }
    tokio::select! {
        biased;
        out = run => out,
        out = deadline(host, session_key, deadline_at) => Ok(Some(out)),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::ports_helpers::BoxFut;

    /// A person holds the session until `held_until`; the clock follows tokio's.
    struct Fake {
        start: tokio::time::Instant,
        held_until: AtomicI64,
        aborts: Arc<AtomicUsize>,
        can_abort: bool,
    }

    impl Fake {
        fn new(held_until: i64) -> Self {
            Fake { start: tokio::time::Instant::now(), held_until: AtomicI64::new(held_until), aborts: Arc::default(), can_abort: true }
        }
    }

    impl DelegatedHost for Fake {
        fn clock(&self) -> i64 {
            self.start.elapsed().as_millis() as i64
        }
        fn is_human_hold(&self, _: &str) -> bool {
            self.clock() < self.held_until.load(Ordering::SeqCst)
        }
        fn can_abort_turn(&self) -> bool {
            self.can_abort
        }
        fn abort_turn(&self, _: String, _: &'static str) -> BoxFut<'static, ()> {
            let aborts = self.aborts.clone();
            Box::pin(async move {
                aborts.fetch_add(1, Ordering::SeqCst);
            })
        }
    }

    async fn never() -> Result<Option<Value>, String> {
        std::future::pending().await
    }

    #[tokio::test(start_paused = true)]
    async fn the_time_of_a_person_does_not_count() {
        let host = Fake::new(60_000);
        let out = run_with_delegated_deadline(&host, DelegatedPolicy::Granted, Some(30_000), "s", never()).await;
        assert_eq!(out.ok().flatten().map(|v| v["cause"].clone()), Some(json!("wall-clock")));
        // 30 s of work, plus the wait seen from the first check (5 s) to the one at 60 s.
        assert_eq!(host.clock(), 85_000);
        assert_eq!(host.aborts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_run_that_ends_first_wins_and_nothing_is_aborted() {
        let host = Fake::new(0);
        let run = async {
            wait(1_000).await;
            Ok(Some(json!({ "end": "end_turn" })))
        };
        let out = run_with_delegated_deadline(&host, DelegatedPolicy::Granted, Some(30_000), "s", run).await;
        assert_eq!(out, Ok(Some(json!({ "end": "end_turn" }))));
        assert_eq!(host.aborts.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn the_refusals_are_those_of_bun() {
        let mut host = Fake::new(0);
        let go = |h: &Fake, p, d| {
            let (p, d): (DelegatedPolicy, Option<i64>) = (p, d);
            let start = h.start;
            let can_abort = h.can_abort;
            async move {
                let h = Fake { start, held_until: AtomicI64::new(0), aborts: Arc::default(), can_abort };
                run_with_delegated_deadline(&h, p, d, "s", async { Ok(None) }).await
            }
        };
        assert_eq!(go(&host, DelegatedPolicy::NotDelegated, None).await, Ok(None));
        assert_eq!(go(&host, DelegatedPolicy::Invalid, None).await, Err("delegated_authority_invalid".into()));
        assert_eq!(go(&host, DelegatedPolicy::Granted, None).await, Err("delegated_deadline_missing".into()));
        assert_eq!(go(&host, DelegatedPolicy::Granted, Some(-1)).await, Err("delegated_duration_expired".into()));
        host.can_abort = false;
        assert_eq!(go(&host, DelegatedPolicy::Granted, Some(9)).await, Err("delegated_duration_unenforceable".into()));
    }
}
