//! Concurrency gates of the proxy. `balance` mode (createBalanceLimiter + pickLeastLoaded of lib.mjs): a slot per
//! account, capped, wait for a freed slot up to `balanceWaitMs`, then overflow rather than drop. The serialization
//! queue (withSerializationQueue of dashboard.mjs): with `serializeRequests` on and outside balance mode, one request
//! at a time, `serializeDelayMs` between them, 120 s in the queue at most.
use super::acct::{Account, StateManager, is_selectable};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, oneshot};

pub const QUEUE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Default)]
pub struct Balance {
    inflight: Mutex<HashMap<String, u32>>,
    cooldown: Mutex<HashMap<String, f64>>,
    waiting: Mutex<u32>,
    freed: Notify,
}

pub struct Slot {
    pub account: Account,
    pub overflow: bool,
}

impl Balance {
    pub fn get(&self, name: &str) -> u32 {
        self.inflight.lock().map(|m| m.get(name).copied().unwrap_or(0)).unwrap_or(0)
    }

    pub fn total(&self) -> u32 {
        self.inflight.lock().map(|m| m.values().sum()).unwrap_or(0)
    }

    pub fn waiting(&self) -> u32 {
        self.waiting.lock().map(|w| *w).unwrap_or(0)
    }

    pub fn acquire_now(&self, name: &str) {
        if let Ok(mut m) = self.inflight.lock() {
            *m.entry(name.to_string()).or_insert(0) += 1;
        }
    }

    /// Underflow-guarded and double-release safe; wakes the longest waiter.
    pub fn release(&self, name: &str) {
        if let Ok(mut m) = self.inflight.lock() {
            match m.get(name).copied() {
                Some(n) if n > 1 => {
                    m.insert(name.to_string(), n - 1);
                }
                _ => {
                    m.remove(name);
                }
            }
        }
        self.freed.notify_one();
    }

    /// Transient-429 backoff that does not touch the global `limited` state.
    pub fn cool_down(&self, name: &str, seconds: f64, now: f64) {
        if let Ok(mut c) = self.cooldown.lock() {
            c.insert(name.to_string(), now + seconds * 1000.0);
        }
    }

    pub fn cooling(&self, name: &str, now: f64) -> bool {
        self.cooldown.lock().map(|c| c.get(name).is_some_and(|u| *u > now)).unwrap_or(false)
    }

    fn cooled_tokens(&self, accounts: &[Account], now: f64) -> HashSet<String> {
        let Ok(mut c) = self.cooldown.lock() else { return HashSet::new() };
        c.retain(|_, u| *u > now);
        accounts.iter().filter(|a| c.contains_key(&a.name)).map(|a| a.token.clone()).collect()
    }

    /// pickLeastLoaded: fewest in flight, then lowest 5h utilization.
    pub fn pick_least_loaded(&self, accounts: &[Account], sm: &StateManager, exclude: &HashSet<String>, now: f64) -> Option<(Account, u32)> {
        let m = self.inflight.lock().ok()?;
        let mut c: Vec<(&Account, u32, f64)> = accounts
            .iter()
            .filter(|a| is_selectable(a, sm, exclude, now))
            .map(|a| (a, m.get(&a.name).copied().unwrap_or(0), sm.get(&a.token).map(|s| s.utilization5h).unwrap_or(0.0)))
            .collect();
        c.sort_by(|x, y| x.1.cmp(&y.1).then(x.2.partial_cmp(&y.2).unwrap_or(std::cmp::Ordering::Equal)));
        c.first().map(|x| (x.0.clone(), x.1))
    }

    /// acquireBalanceSlot. `pick` re-reads live state on every turn; None only when no account is available at all.
    pub async fn acquire(&self, accounts: &[Account], sm: &(dyn Fn() -> (StateManagerSnapshot, f64) + Sync), exclude: &HashSet<String>, cap: u32, wait_ms: f64) -> Option<Slot> {
        let excl = |now: f64| {
            let mut e = exclude.clone();
            e.extend(self.cooled_tokens(accounts, now));
            e
        };
        if accounts.len() <= 1 {
            let (snap, now) = sm();
            let e = excl(now);
            let only = accounts.iter().find(|a| !e.contains(&a.token) && super::acct::is_available(&a.token, a.expires_at, &snap.0, now))?;
            self.acquire_now(&only.name);
            return Some(Slot { account: only.clone(), overflow: false });
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms.max(0.0) as u64);
        loop {
            let (snap, now) = sm();
            let (best, n) = self.pick_least_loaded(accounts, &snap.0, &excl(now), now)?;
            if n < cap {
                self.acquire_now(&best.name);
                return Some(Slot { account: best, overflow: false });
            }
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                self.acquire_now(&best.name);
                return Some(Slot { account: best, overflow: true });
            }
            if let Ok(mut w) = self.waiting.lock() {
                *w += 1;
            }
            let _ = tokio::time::timeout(left.min(Duration::from_secs(1)), self.freed.notified()).await;
            if let Ok(mut w) = self.waiting.lock() {
                *w = w.saturating_sub(1);
            }
        }
    }
}

/// A copy of the account state for the picker, so the lock of the service is not held across an await.
pub struct StateManagerSnapshot(pub StateManager);

/// The global serialization gate.
#[derive(Default)]
pub struct Serial {
    inner: Arc<Mutex<SerialInner>>,
}

#[derive(Default)]
struct SerialInner {
    inflight: u32,
    queue: VecDeque<oneshot::Sender<()>>,
}

/// Held for the life of a request; dropping it lets the next one in after `delay`.
pub struct SerialTicket {
    gate: Arc<Mutex<SerialInner>>,
    delay: Duration,
}

impl Serial {
    pub fn stats(&self) -> (u32, usize) {
        self.inner.lock().map(|g| (g.inflight, g.queue.len())).unwrap_or((0, 0))
    }

    /// `enabled` false (setting off, balance mode, or a retry) runs at once but is still counted.
    pub async fn enter(&self, enabled: bool, delay: Duration) -> Result<SerialTicket, ()> {
        let rx = {
            let mut g = self.inner.lock().map_err(|_| ())?;
            if !enabled || g.inflight == 0 {
                g.inflight += 1;
                return Ok(SerialTicket { gate: self.inner.clone(), delay });
            }
            let (tx, rx) = oneshot::channel();
            g.queue.push_back(tx);
            rx
        };
        match tokio::time::timeout(QUEUE_TIMEOUT, rx).await {
            Ok(Ok(())) => Ok(SerialTicket { gate: self.inner.clone(), delay }),
            _ => Err(()),
        }
    }

    /// drainSerializationQueue: the setting went off, everyone queued goes now.
    pub fn drain(&self) {
        if let Ok(mut g) = self.inner.lock() {
            while let Some(tx) = g.queue.pop_front() {
                g.inflight += 1;
                if tx.send(()).is_err() {
                    g.inflight -= 1;
                }
            }
        }
    }

}

fn dispatch_next(inner: &Mutex<SerialInner>) {
    {
        let Ok(mut g) = inner.lock() else { return };
        while let Some(tx) = g.queue.pop_front() {
            g.inflight += 1;
            if tx.send(()).is_ok() {
                return;
            }
            g.inflight -= 1; // that waiter timed out
        }
    }
}

impl Drop for SerialTicket {
    fn drop(&mut self) {
        if let Ok(mut g) = self.gate.lock() {
            g.inflight = g.inflight.saturating_sub(1);
            if g.queue.is_empty() {
                return;
            }
        }
        if self.delay.is_zero() {
            dispatch_next(&self.gate);
            return;
        }
        let gate = self.gate.clone();
        let delay = self.delay;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            dispatch_next(&gate);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn acct(name: &str) -> Account {
        Account { name: name.into(), label: String::new(), token: format!("tok-{name}"), creds: json!({}), expires_at: 0.0, priority: 0.0, disabled: false, cap5: None, cap7: None, cap_override: (None, None), cap_softened: false }
    }

    #[tokio::test]
    async fn balance_spreads_then_overflows() {
        let b = Balance::default();
        let accs = vec![acct("a"), acct("b")];
        let snap = || (StateManagerSnapshot(StateManager::default()), 1.0);
        let s1 = b.acquire(&accs, &snap, &HashSet::new(), 1, 0.0).await.unwrap();
        let s2 = b.acquire(&accs, &snap, &HashSet::new(), 1, 0.0).await.unwrap();
        assert_ne!(s1.account.name, s2.account.name);
        assert!(!s2.overflow);
        let s3 = b.acquire(&accs, &snap, &HashSet::new(), 1, 50.0).await.unwrap();
        assert!(s3.overflow);
        assert_eq!(b.total(), 3);
        b.release("a");
        b.release("a");
        b.release("a");
        assert_eq!(b.get("a"), 0);
    }

    #[tokio::test]
    async fn balance_waits_for_a_freed_slot() {
        let b = std::sync::Arc::new(Balance::default());
        let accs = vec![acct("a"), acct("b")];
        b.acquire_now("a");
        b.acquire_now("b");
        let b2 = b.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            b2.release("b");
        });
        let snap = || (StateManagerSnapshot(StateManager::default()), 1.0);
        let s = b.acquire(&accs, &snap, &HashSet::new(), 1, 5000.0).await.unwrap();
        assert_eq!(s.account.name, "b");
        assert!(!s.overflow);
    }

    #[tokio::test]
    async fn serial_runs_one_at_a_time() {
        let s: &'static Serial = Box::leak(Box::default());
        let t1 = s.enter(true, Duration::ZERO).await.unwrap();
        let h = tokio::spawn(async move {
            let _t = s.enter(true, Duration::ZERO).await.unwrap();
            1
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(s.stats(), (1, 1));
        drop(t1);
        assert_eq!(h.await.unwrap(), 1);
        assert_eq!(s.stats(), (0, 0));
        let _a = s.enter(false, Duration::ZERO).await.unwrap();
        let _b = s.enter(false, Duration::ZERO).await.unwrap();
        assert_eq!(s.stats(), (2, 0));
    }
}

/// Freno verso Anthropic quando la rete non arriva (errore di connessione o timeout).
/// Senza freno ogni richiesta ritentava dopo 500 ms e i client dopo 1 s: con tanti agenti è una raffica di SYN verso un
/// solo indirizzo, e l'IDS del router di casa la blocca come «DoS Attack» (09/12/2026, 20:30). Dopo un errore il hub
/// aspetta 1, 2, 4, 8... fino a 30 s (±25%) e in quella finestra risponde subito 503 senza aprire connessioni; alla
/// riapertura passa una sola richiesta di prova, le altre aspettano ancora `PROBE_GAP_MS`.
#[derive(Default)]
pub struct Upstream {
    state: Mutex<(u32, f64)>, // (errori di fila, epoch ms fino a cui non si esce)
}

pub const PROBE_GAP_MS: f64 = 2_000.0;
const MAX_BACKOFF_MS: f64 = 30_000.0;

impl Upstream {
    /// None = si può uscire; Some(ms) = freno chiuso, ritentare fra ms.
    pub fn admit(&self, now: f64) -> Option<f64> {
        let mut g = self.state.lock().ok()?;
        let (streak, until) = *g;
        if now < until {
            return Some(until - now);
        }
        if streak > 0 {
            // riapertura: questa richiesta fa da prova, le altre restano ferme fino al suo esito o a PROBE_GAP_MS
            g.1 = now + PROBE_GAP_MS;
        }
        None
    }

    /// Errore di rete: allunga l'attesa. Ritorna (errori di fila, ms di attesa).
    pub fn failed(&self, now: f64) -> (u32, f64) {
        let Ok(mut g) = self.state.lock() else { return (0, 0.0) };
        g.0 = g.0.saturating_add(1);
        let base = (1_000.0 * 2f64.powi(g.0.min(16) as i32 - 1)).min(MAX_BACKOFF_MS);
        let wait = base * jitter(now);
        g.1 = now + wait;
        (g.0, wait)
    }

    /// Risposta arrivata (qualunque stato HTTP): la rete c'è, freno aperto. Ritorna gli errori di fila che c'erano.
    pub fn ok(&self) -> u32 {
        let Ok(mut g) = self.state.lock() else { return 0 };
        let had = g.0;
        *g = (0, 0.0);
        had
    }

    pub fn streak(&self) -> u32 {
        self.state.lock().map(|g| g.0).unwrap_or(0)
    }
}

/// Fattore fra 0,75 e 1,25 dai nanosecondi dell'orologio: basta a non far ripartire tutti insieme.
fn jitter(now: f64) -> f64 {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(now as u32);
    0.75 + (n % 1000) as f64 / 2000.0
}

#[cfg(test)]
mod upstream_tests {
    use super::*;

    #[test]
    fn backoff_grows_caps_and_reopens_with_one_probe() {
        let u = Upstream::default();
        assert_eq!(u.admit(0.0), None);
        let (s1, w1) = u.failed(0.0);
        assert_eq!(s1, 1);
        assert!((750.0..=1250.0).contains(&w1));
        assert!(u.admit(100.0).is_some(), "chiuso subito dopo l'errore");
        let mut w = 0.0;
        for _ in 0..10 {
            w = u.failed(0.0).1;
        }
        assert!(w <= MAX_BACKOFF_MS * 1.25 && w >= MAX_BACKOFF_MS * 0.75);
        // dopo l'attesa passa una sola prova
        assert_eq!(u.admit(40_000.0), None);
        assert!(u.admit(40_001.0).is_some(), "la seconda aspetta l'esito della prova");
        assert_eq!(u.ok(), 11);
        assert_eq!(u.admit(40_002.0), None);
        assert_eq!(u.streak(), 0);
    }
}
