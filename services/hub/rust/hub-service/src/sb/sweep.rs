//! Background work of switchboard that runs without traffic: the refresh sweep (tokens near expiry, at start and
//! every 5 minutes, with the wake-from-sleep check), the unblock sweep (a limited account is probed every 2 minutes
//! so a lifted limit is seen) and the periodic persist of session usage (every 2 minutes).
use super::acct::{fingerprint, now_ms};
use super::{PendingSession, Sb};
use std::sync::Arc;
use std::time::Duration;

const REFRESH_BUFFER_MS: f64 = 60.0 * 60_000.0;
const REFRESH_CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
const REFRESH_FAILURE_TTL: f64 = 2.0 * 3_600_000.0;
const UNBLOCK_SWEEP_INTERVAL: Duration = Duration::from_secs(2 * 60);
const TOKEN_AUTO_PERSIST_INTERVAL: Duration = Duration::from_secs(2 * 60);

impl Sb {
    async fn refresh_sweep(&self) {
        for a in self.accounts() {
            if !(a.expires_at != 0.0 && a.expires_at - now_ms() <= REFRESH_BUFFER_MS) {
                continue;
            }
            let prior = self.lock().refresh_failures.get(&a.name).cloned();
            if let Some(p) = prior {
                let retriable = p.get("retriable").and_then(|r| r.as_bool()).unwrap_or(true);
                let ts = p.get("ts").and_then(|t| t.as_f64()).unwrap_or(0.0);
                if !retriable && now_ms() - ts < REFRESH_FAILURE_TTL {
                    continue;
                }
            }
            self.log("refresh-bg", &format!("{}: token near expiry, refreshing...", a.display()));
            let _ = self.refresh_account(&a.name, false, None).await;
        }
    }

    fn unblock_sweep(self: &Arc<Sb>) {
        let now = now_ms();
        for a in self.accounts().into_iter().filter(|a| !a.disabled) {
            let st = self.lock().sm.get(&a.token).cloned();
            let Some(st) = st.filter(|s| s.limited) else { continue };
            let recheck_plan = st.block_kind.as_deref() == Some("model") && st.retry_after - now >= 3_600_000.0;
            if st.retry_after != 0.0 && st.retry_after > now && !recheck_plan {
                continue;
            }
            self.rate_limits_for(&a.token, &fingerprint(&a.token), &a.name, true);
        }
    }

    fn persist_sessions(&self) {
        let sessions: Vec<(String, PendingSession)> = self.lock().pending.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (id, s) in sessions {
            let now = now_ms();
            let claimed = self.claim(s.started_at, now, &s.cwd);
            if claimed.is_empty() {
                continue;
            }
            self.append_token_usage(claimed.iter().map(|e| super::api::usage_row(e, &s)).collect());
            if let Some(p) = self.lock().pending.get_mut(&id) {
                p.started_at = now;
            }
        }
    }

    pub fn spawn_background(self: &Arc<Sb>) -> Vec<tokio::task::JoinHandle<()>> {
        let mut tasks = Vec::new();
        let sb = self.clone();
        tasks.push(tokio::spawn(async move {
            sb.refresh_sweep().await;
            let mut last = std::time::Instant::now();
            loop {
                tokio::time::sleep(REFRESH_CHECK_INTERVAL).await;
                let drift = last.elapsed().saturating_sub(REFRESH_CHECK_INTERVAL);
                last = std::time::Instant::now();
                if drift > Duration::from_secs(30) {
                    sb.log("refresh-wake", &format!("System wake detected (drift {}s), refreshing all tokens...", drift.as_secs()));
                    sb.lock().refresh_failures.retain(|_, e| e.get("retriable").and_then(|r| r.as_bool()).unwrap_or(true));
                }
                sb.refresh_sweep().await;
            }
        }));
        let sb = self.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                sb.label_sweep().await;
                tokio::select! {
                    _ = sb.label_wake.notified() => {}
                    _ = tokio::time::sleep(super::label::SWEEP_EVERY) => {}
                }
            }
        }));
        let sb = self.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                tokio::time::sleep(UNBLOCK_SWEEP_INTERVAL).await;
                sb.unblock_sweep();
            }
        }));
        let sb = self.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                tokio::time::sleep(TOKEN_AUTO_PERSIST_INTERVAL).await;
                sb.persist_sessions();
                sb.attribute_unclaimed(now_ms()).await;
                if sb.lock().monitor.expire(now_ms()) {
                    sb.save_session_history();
                }
            }
        }));
        tasks
    }
}
