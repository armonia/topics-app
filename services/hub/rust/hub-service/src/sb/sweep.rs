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
            // A payment block is probed in the last sweep before it lapses: an invoice still unpaid renews it before
            // the account becomes selectable again, so no request is sent to an organization that cannot answer.
            let recheck_billing = st.block_kind.as_deref() == Some("billing") && st.retry_after - now <= UNBLOCK_SWEEP_INTERVAL.as_millis() as f64;
            if st.retry_after != 0.0 && st.retry_after > now && !recheck_plan && !recheck_billing {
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
        let woke = Arc::new(tokio::sync::Notify::new());
        let (sb, wake) = (self.clone(), woke.clone());
        tasks.push(tokio::spawn(async move {
            loop {
                sb.refresh_sweep().await;
                tokio::select! {
                    _ = wake.notified() => {}
                    _ = tokio::time::sleep(REFRESH_CHECK_INTERVAL) => {}
                }
            }
        }));
        let sb = self.clone();
        tasks.push(tokio::spawn(async move {
            let (mut mono, mut wall) = (std::time::Instant::now(), now_ms());
            let beat = super::stallwatch::watch(sb.cfg.state.join("stall-samples"));
            loop {
                tokio::time::sleep(HEARTBEAT).await;
                beat.tick();
                let (ran, passed) = (mono.elapsed(), Duration::from_secs_f64((now_ms() - wall).max(0.0) / 1000.0));
                (mono, wall) = (std::time::Instant::now(), now_ms());
                let (stalled, slept) = lost_time(ran, passed);
                if let Some(d) = stalled {
                    sb.log("stall", &format!("The serving thread stood still (drift {}s), nobody was answered", d.as_secs()));
                }
                if let Some(d) = slept {
                    sb.log("refresh-wake", &format!("System wake detected (slept {}s), refreshing all tokens...", d.as_secs()));
                    sb.lock().refresh_failures.retain(|_, e| e.get("retriable").and_then(|r| r.as_bool()).unwrap_or(true));
                    woke.notify_one();
                }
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

const HEARTBEAT: Duration = Duration::from_secs(1);

/// What a late heartbeat means: (the thread stood still, the machine slept). `ran` is the monotonic clock, which stops
/// while a Mac sleeps; `passed` is the wall clock, which does not. One read as the other hid freezes as wakes.
fn lost_time(ran: Duration, passed: Duration) -> (Option<Duration>, Option<Duration>) {
    let late = ran.saturating_sub(HEARTBEAT);
    let asleep = passed.saturating_sub(ran);
    ((late > Duration::from_secs(5)).then_some(late), (asleep > Duration::from_secs(30)).then_some(asleep))
}

#[cfg(test)]
mod tests {
    use super::super::Config;
    use super::*;

    #[test]
    fn a_freeze_is_not_a_wake() {
        let s = Duration::from_secs;
        assert_eq!(lost_time(s(1), s(1)), (None, None));
        assert_eq!(lost_time(s(71), s(71)), (Some(s(70)), None));
        assert_eq!(lost_time(s(1), s(3601)), (None, Some(s(3600))));
    }

    /// A payment block is probed in the sweep before it lapses, not earlier: an unpaid invoice renews it in time.
    #[tokio::test]
    async fn billing_block_is_probed_just_before_it_lapses() {
        let d = std::env::temp_dir().join(format!("sb-sweep-billing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("accounts")).unwrap();
        let mut cfg = Config::bench(&d);
        // nothing listens here: the spawned probe fails, the test only reads whether it was started
        cfg.upstream = "http://127.0.0.1:1".into();
        let sb = Sb::open(cfg);
        let c = serde_json::json!({"claudeAiOauth": {"accessToken": "tok-bill", "refreshToken": "rt", "expiresAt": 9_999_999_999_999f64}});
        std::fs::write(d.join("accounts/auto-6.json"), c.to_string()).unwrap();
        sb.invalidate_accounts();
        let fp = fingerprint("tok-bill");
        let block = |left_ms: f64| {
            let mut g = sb.lock();
            g.sm.mark_limited("tok-bill", "auto-6", 0.0, Some("billing"), now_ms() - 600_000.0);
            g.sm.map.get_mut("tok-bill").unwrap().retry_after = now_ms() + left_ms;
            g.probe_inflight.clear();
        };
        block(20.0 * 60_000.0);
        sb.unblock_sweep();
        assert!(!sb.lock().probe_inflight.contains(&fp), "20 min left: not yet");
        block(60_000.0);
        sb.unblock_sweep();
        assert!(sb.lock().probe_inflight.contains(&fp), "last sweep before it lapses: probed");
        let _ = std::fs::remove_dir_all(&d);
    }
}
