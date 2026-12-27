//! The brake of the cloud lane over the pace of its accounts (`cloud.rs`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use super::cloud::{choose_cloud_seats, cloud_hold_reason, pace_bypass, read_cloud_pace, CloudPace, CloudSeat, CloudSessionLimit};
use super::cloud_memory::CloudPaceMemory;
use super::ports::DeviceClock;

type SeatsNow = Box<dyn Fn(Option<&str>) -> Vec<CloudSeat> + Send>;

/// The brake with its short caches: the pace for a minute, the seats for two seconds.
pub struct CloudPaceBrake {
    file: PathBuf,
    cached: Option<(f64, Option<CloudPace>)>,
    seats_now: SeatsNow,
    seats: HashMap<Option<String>, (f64, Vec<CloudSeat>)>,
    memory: Arc<CloudPaceMemory>,
}

impl CloudPaceBrake {
    pub fn new(file: PathBuf) -> Self {
        Self { file, cached: None, seats_now: Box::new(|_| Vec::new()), seats: HashMap::new(), memory: Arc::default() }
    }

    pub fn set_memory(&mut self, memory: Arc<CloudPaceMemory>) {
        self.memory = memory;
    }

    pub fn memory(&self) -> &CloudPaceMemory {
        &self.memory
    }

    pub fn set_seats(&mut self, seats: impl Fn(Option<&str>) -> Vec<CloudSeat> + Send + 'static) {
        self.seats_now = Box::new(seats);
        self.reset();
    }

    pub fn reset(&mut self) {
        self.cached = None;
        self.seats.clear();
    }

    pub fn current(&mut self, now_ms: f64) -> Option<CloudPace> {
        match &self.cached {
            Some((at, pace)) if now_ms - at < 60_000.0 => pace.clone(),
            _ => {
                let tiers: HashMap<String, Option<String>> = (self.seats_now)(None).into_iter().map(|s| (s.account, s.tier)).collect();
                let pace = read_cloud_pace(now_ms, &self.file, &|account| tiers.get(account).cloned().flatten());
                self.cached = Some((now_ms, pace.clone()));
                pace
            }
        }
    }

    /// The session limit of the accounts as they stand, for the cloud row;
    /// `None` without a rotation.
    pub fn session_limit(&mut self, now_ms: f64) -> Option<CloudSessionLimit> {
        let seats = (self.seats_now)(None);
        if seats.is_empty() {
            return None;
        }
        let pace = self.current(now_ms);
        choose_cloud_seats(pace.as_ref(), &seats, now_ms, &self.memory).limit
    }

    /// The reason a card of this priority waits on the cloud, or `None`.
    pub fn hold_reason(&mut self, priority: Option<f64>, now_ms: f64, is_client: bool, slug: Option<&str>, clock: &dyn DeviceClock) -> Option<String> {
        if is_client || pace_bypass(priority) {
            return None;
        }
        let key = slug.map(str::to_string);
        let stale = self.seats.get(&key).is_none_or(|(at, _)| now_ms - at >= 2_000.0);
        if stale {
            let seats = (self.seats_now)(slug);
            self.seats.insert(key.clone(), (now_ms, seats));
        }
        let pace = self.current(now_ms);
        let seats = self.seats.get(&key).map(|(_, s)| s.as_slice()).unwrap_or_default();
        cloud_hold_reason(pace.as_ref(), seats, now_ms, clock, &self.memory)
    }
}
