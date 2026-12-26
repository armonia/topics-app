//! How many sessions the cloud account takes at once: a measurement raises the
//! seats, a quota refusal lowers them until the window restarts.

use std::sync::{Arc, LazyLock, Mutex};

use async_trait::async_trait;
use regex::Regex;
use serde::Serialize;

use super::api::{CloudError, CloudSource, CreateSession};
use super::flight::Flight;
use super::{js, lock, BoxFuture, Clock};

/// What the measurement needs from the sessions API.
#[async_trait]
pub trait SlotProbe: Send + Sync {
    async fn environment(&self) -> Result<String, CloudError>;
    async fn open(&self, input: &CreateSession) -> Result<String, CloudError>;
    async fn close(&self, sid: &str) -> Result<(), CloudError>;
}

/// Seats never offered above this, however many probe sessions the account accepted.
pub const CLOUD_SLOTS_CEILING: usize = 32;

#[derive(Clone, Debug, PartialEq)]
pub struct SlotMeasure {
    pub accepted: usize,
    pub refusal: Option<CloudError>,
}

/// Opens tiny Haiku sessions one by one up to `max`, stops at the first refusal,
/// then closes every one it opened.
pub async fn measure_cloud_slots(api: Arc<dyn SlotProbe>, repo: &str, max: usize, stamp: &Clock) -> Result<SlotMeasure, CloudError> {
    let environment_id = api.environment().await?;
    let mut open = Vec::new();
    let mut refusal = None;
    while open.len() < max && refusal.is_none() {
        let probe = CreateSession {
            title: format!("slot probe {}", open.len() + 1),
            prompt: "Reply with the single word ok. Use no tools.".into(),
            source: CloudSource { repo: repo.to_owned(), revision: "main".into() },
            extra_sources: Vec::new(),
            delivery_branch: format!("slot-probe/{}-{}", stamp(), open.len()),
            model: "claude-haiku-4-5".into(),
            effort: None,
            environment_id: environment_id.clone(),
        };
        match api.open(&probe).await {
            Ok(sid) => open.push(sid),
            Err(e) => refusal = Some(e),
        }
    }
    let accepted = open.len();
    let mut closing = tokio::task::JoinSet::new();
    for sid in open {
        let api = api.clone();
        closing.spawn(async move { api.close(&sid).await });
    }
    while closing.join_next().await.is_some() {}
    Ok(SlotMeasure { accepted, refusal })
}

/// The words of a usage or quota answer: the account is out of allowance, not broken.
pub fn is_quota_text(text: &str) -> bool {
    static QUOTA: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)usage limit|quota|rate.?limit|too many requests|limit reached").ok());
    QUOTA.as_ref().is_some_and(|re| re.is_match(text))
}

pub fn is_quota_refusal(err: &CloudError) -> bool {
    err.status() == Some(429) || is_quota_text(err.message())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSlotsSnapshot {
    /// Seats offered now; null until the first measurement.
    pub slots: Option<usize>,
    /// The last measured number, whatever the quota hold says.
    pub measured: Option<usize>,
    /// Why the number last changed, in words a person reads.
    pub reason: Option<String>,
    pub changed_at: Option<i64>,
    /// When a quota hold ends; null when none is active.
    pub hold_until: Option<i64>,
}

/// One measurement: `Ok(None)` = not possible now, `Err` = it failed; both change nothing.
pub type Measure = Arc<dyn Fn() -> BoxFuture<Result<Option<SlotMeasure>, CloudError>> + Send + Sync>;

#[derive(Default)]
struct State {
    measured: Option<usize>,
    /// `None` = never.
    measured_at: Option<i64>,
    reason: Option<String>,
    changed_at: Option<i64>,
    hold_until: i64,
    strikes: u32,
}

/// Clones share the same seats.
#[derive(Clone)]
pub struct CloudSlots {
    now: Clock,
    measure: Measure,
    every_ms: i64,
    base_hold_ms: i64,
    state: Arc<Mutex<State>>,
    measuring: Flight,
}

impl CloudSlots {
    /// `every_ms` (default 6 h) is the pace of the measurements; `hold_ms`
    /// (default 30 min) the first quota hold, doubled at each refusal up to ten times.
    pub fn new(now: Clock, measure: Measure, every_ms: Option<i64>, hold_ms: Option<i64>) -> Self {
        Self {
            now,
            measure,
            every_ms: every_ms.unwrap_or(6 * 3_600_000),
            base_hold_ms: hold_ms.unwrap_or(30 * 60_000),
            state: Arc::default(),
            measuring: Flight::default(),
        }
    }

    pub fn slots(&self) -> Option<usize> {
        self.snapshot().slots
    }

    pub fn snapshot(&self) -> CloudSlotsSnapshot {
        let s = lock(&self.state);
        let held = s.hold_until > (self.now)();
        CloudSlotsSnapshot {
            slots: s.measured.map(|n| if held { 0 } else { n }),
            measured: s.measured,
            reason: s.reason.clone(),
            changed_at: s.changed_at,
            hold_until: held.then_some(s.hold_until),
        }
    }

    pub fn quota_refused(&self, why: &str) {
        self.hold(&mut lock(&self.state), why);
    }

    fn hold(&self, s: &mut State, why: &str) {
        let now = (self.now)();
        let ceiling = self.base_hold_ms.saturating_mul(10);
        let ms = 2_i64.checked_pow(s.strikes).map_or(ceiling, |times| self.base_hold_ms.saturating_mul(times)).min(ceiling);
        s.strikes = s.strikes.saturating_add(1);
        s.hold_until = now.saturating_add(ms);
        s.reason = Some(format!("limite di uso raggiunto, posti a 0 per {} min: {}", js::minutes(ms), js::head(why, 120)));
        s.changed_at = Some(now);
        // The window may have restarted by then: measure again as soon as the hold ends.
        s.measured_at = s.measured_at.map(|at| at.min(s.hold_until.saturating_sub(self.every_ms)));
    }

    /// Measures when due (start-up, then every `every_ms`, and once a hold has
    /// ended), one at a time; resolves when the measurement is over.
    pub async fn measure_if_due(&self) {
        self.measuring.launch(|| {
            let now = (self.now)();
            let s = lock(&self.state);
            if s.hold_until > now || s.measured_at.is_some_and(|at| now - at < self.every_ms) {
                return None;
            }
            drop(s);
            let me = self.clone();
            Some(async move {
                // A failed probe changes nothing: the next beat tries again.
                if let Ok(Some(r)) = (me.measure)().await {
                    me.measured(r);
                }
            })
        });
        self.measuring.settled().await;
    }

    fn measured(&self, r: SlotMeasure) {
        let mut s = lock(&self.state);
        let now = (self.now)();
        s.measured_at = Some(now);
        let before = s.measured.replace(r.accepted);
        match r.refusal {
            Some(e) if is_quota_refusal(&e) => self.hold(&mut s, e.message()),
            refusal => {
                s.strikes = 0;
                if before != Some(r.accepted) {
                    s.reason = Some(match refusal {
                        Some(e) => format!("misurati {} posti, poi rifiuto: {}", r.accepted, js::head(e.message(), 120)),
                        None => format!("misurati {} posti, nessun rifiuto", r.accepted),
                    });
                    s.changed_at = Some(now);
                }
            }
        }
    }
}
