//! The quota history (`history.jsonl`): `quota-readings.ts`, `account-weeks.ts`,
//! `quota-sampler.ts`, `active-quota-account.ts` and the points of
//! `person-usage.ts`.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value};

use super::js::{self, num};
use super::ports::{PlanLogin, PlanUsage};

pub const HOUR_MS: f64 = 3_600_000.0;
const DAY_MS: f64 = 86_400_000.0;
const WEEK_MS: f64 = 7.0 * DAY_MS;

/// One line of the history: `s` = `{"claude|<account>|7d": %}`, `r` = resets
/// in epoch seconds. `t` is NaN on a line that has none.
#[derive(Debug, Clone, Default)]
pub struct QuotaSample {
    pub t: f64,
    pub s: Map<String, Value>,
    pub r: Map<String, Value>,
}

impl QuotaSample {
    /// `None` for a line that is not an object (Bun crashes on a `null` one and
    /// reads nothing out of the others).
    pub fn from_value(v: &Value) -> Option<Self> {
        let v = v.as_object()?;
        let map = |key: &str| v.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
        Some(Self { t: v.get("t").map_or(f64::NAN, js::to_number), s: map("s"), r: map("r") })
    }

    fn value(&self, key: &str) -> Option<f64> {
        self.s.get(key).and_then(Value::as_f64).filter(|v| v.is_finite())
    }
}

pub type QuotaHistory = Vec<QuotaSample>;

/// The samples of a history file; `None` when it is missing or unreadable.
pub fn read_history(file: &Path) -> Option<QuotaHistory> {
    let raw = std::fs::read(file).ok()?;
    let text = String::from_utf8_lossy(&raw);
    Some(text.split('\n').filter(|l| !l.is_empty()).filter_map(js::parse_json).filter_map(|v| QuotaSample::from_value(&v)).collect())
}

/// `TOPICS_USAGE_HISTORY_DIR` (the caller reads it), otherwise
/// `~/.topics/usage-history`.
pub fn usage_history_file(dir_override: Option<&str>, home: &Path) -> PathBuf {
    js::filled(dir_override).map_or_else(|| home.join(".topics").join("usage-history"), PathBuf::from).join("history.jsonl")
}

fn by_time(samples: &[QuotaSample]) -> Vec<&QuotaSample> {
    let mut ordered: Vec<&QuotaSample> = samples.iter().collect();
    ordered.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    ordered
}

/// A drop smaller than this is read noise, not a reset.
pub const QUOTA_RESET_MIN_DROP: f64 = 5.0;

/// A provider can answer 0 once and the real value a moment later (55, 0, 56
/// within a minute): read as a reset it charges the whole week again. A real
/// reset never climbs back to the old value this soon.
pub const QUOTA_FALSE_DROP_MS: f64 = 30.0 * 60_000.0;

/// One rise of an account's week. `resets` counts the weekly resets seen before
/// it on that account.
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaRise {
    pub account: String,
    pub t_ms: f64,
    pub points: f64,
    pub resets: u32,
}

/// Points per whole hour since the epoch, in the order the hours first appear.
#[derive(Debug, Default, Clone)]
pub struct HourPoints {
    hours: Vec<(f64, f64)>,
    index: HashMap<i64, usize>,
}

impl HourPoints {
    fn add(&mut self, hour: f64, points: f64) {
        let at = *self.index.entry(hour as i64).or_insert_with(|| {
            self.hours.push((hour, 0.0));
            self.hours.len() - 1
        });
        self.hours[at].1 += points;
    }

    pub fn get(&self, hour: f64) -> f64 {
        self.index.get(&(hour as i64)).map_or(0.0, |at| self.hours[*at].1)
    }

    pub fn total(&self) -> f64 {
        self.hours.iter().fold(0.0, |sum, (_, p)| sum + p)
    }

    pub fn entries(&self) -> &[(f64, f64)] {
        &self.hours
    }
}

/// Every rise of the 7d % of every Claude account in the window, oldest first,
/// noise and false drops left out.
pub fn quota_rises(samples: &[QuotaSample], since_ms: f64, until_ms: f64) -> Vec<QuotaRise> {
    let mut out = Vec::new();
    let mut previous: HashMap<&str, f64> = HashMap::new();
    let mut resets: HashMap<&str, u32> = HashMap::new();
    let sorted = by_time(samples);
    let climbs_back = |from: usize, key: &str, before: f64| {
        sorted[from + 1..]
            .iter()
            .take_while(|l| (l.t - sorted[from].t) * 1000.0 <= QUOTA_FALSE_DROP_MS)
            .any(|l| l.value(key).is_some_and(|v| v > before - QUOTA_RESET_MIN_DROP))
    };
    for (i, line) in sorted.iter().enumerate() {
        for (key, v) in &line.s {
            let Some(v) = v.as_f64().filter(|v| v.is_finite()) else { continue };
            let Some(account) = key.strip_prefix("claude|").and_then(|k| k.strip_suffix("|7d")) else { continue };
            let t = line.t * 1000.0;
            let p = previous.get(key.as_str()).copied();
            if p.is_some_and(|p| v < p && (p - v < QUOTA_RESET_MIN_DROP || climbs_back(i, key, p))) {
                continue;
            }
            if let Some(p) = p {
                if v < p {
                    *resets.entry(key).or_insert(0) += 1;
                }
                let rise = if v >= p { v - p } else { v };
                if t >= since_ms && t <= until_ms && rise > 0.0 {
                    out.push(QuotaRise { account: account.to_string(), t_ms: t, points: rise, resets: resets.get(key.as_str()).copied().unwrap_or(0) });
                }
            }
            previous.insert(key, v);
        }
    }
    out
}

/// Points per hour: the rises of every Claude account together.
pub fn points_per_hour(samples: &[QuotaSample], since_ms: f64, until_ms: f64) -> HourPoints {
    let mut out = HourPoints::default();
    for r in quota_rises(samples, since_ms, until_ms) {
        out.add((r.t_ms / HOUR_MS).floor(), r.points);
    }
    out
}

/// What [`split_points`] needs of a call.
pub trait Weighed {
    fn ts(&self) -> f64;
    fn weight(&self) -> f64;
    fn set_points(&mut self, points: f64);
}

/// Splits each hour's points across that hour's calls, by weight.
pub fn split_points<T: Weighed>(calls: &mut [T], points: &HourPoints) {
    // NaN timestamps share one hour, as in a JavaScript `Map`.
    let hour = |ts: f64| if ts.is_nan() { i64::MIN } else { (ts / HOUR_MS).floor() as i64 };
    let mut weight: HashMap<i64, f64> = HashMap::new();
    for c in calls.iter() {
        *weight.entry(hour(c.ts())).or_insert(0.0) += c.weight();
    }
    for c in calls.iter_mut() {
        let total = weight.get(&hour(c.ts())).copied().unwrap_or(0.0);
        let p = if total > 0.0 { points.get((c.ts() / HOUR_MS).floor()) * c.weight() / total } else { 0.0 };
        c.set_points(p);
    }
}

// ── quota-readings ──

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowReading {
    pub pct: f64,
    pub t: f64,
    pub resets_at_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaReading {
    pub provider: String,
    pub account: String,
    pub week: Option<WindowReading>,
    pub five_h: Option<WindowReading>,
}

impl QuotaReading {
    pub fn to_value(&self) -> Value {
        let window = |w: Option<WindowReading>| {
            w.map_or(Value::Null, |w| {
                let mut o = js::object([("pct", num(w.pct)), ("t", num(w.t))]);
                if let Some(r) = w.resets_at_ms {
                    o.insert("resetsAtMs".into(), num(r));
                }
                Value::Object(o)
            })
        };
        Value::Object(js::object([
            ("provider", self.provider.as_str().into()),
            ("account", self.account.as_str().into()),
            ("week", window(self.week)),
            ("fiveH", window(self.five_h)),
        ]))
    }
}

const FIVE_HOUR_MS: f64 = 5.0 * 3_600_000.0;
const FIVE_HOUR_RESET_MIN_DROP: f64 = 5.0;

/// The last sample of every `provider|account|7d|5h` key.
pub fn latest_readings(samples: &[QuotaSample]) -> Vec<QuotaReading> {
    let mut rows: Vec<QuotaReading> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();
    for line in by_time(samples) {
        for (key, v) in &line.s {
            let mut parts = key.split('|');
            let (provider, account, window) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next());
            let Some(v) = v.as_f64().filter(|v| v.is_finite()) else { continue };
            let week = match window {
                Some("7d") => true,
                Some("5h") => false,
                _ => continue,
            };
            if provider.is_empty() || account.is_empty() {
                continue;
            }
            let at = *index.entry((provider.to_string(), account.to_string())).or_insert_with(|| {
                rows.push(QuotaReading { provider: provider.into(), account: account.into(), week: None, five_h: None });
                rows.len() - 1
            });
            let row = &mut rows[at];
            let recorded = line.r.get(key).and_then(Value::as_f64).filter(|r| r.is_finite()).map(|r| r * 1000.0);
            if week {
                row.week = Some(WindowReading { pct: v, t: line.t, resets_at_ms: recorded });
                continue;
            }
            let at_ms = line.t * 1000.0;
            let same_window = row.five_h.and_then(|p| {
                p.resets_at_ms.filter(|r| *r > at_ms && v >= p.pct - FIVE_HOUR_RESET_MIN_DROP)
            });
            let resets = recorded.or(same_window).unwrap_or(at_ms + FIVE_HOUR_MS);
            row.five_h = Some(WindowReading { pct: v, t: line.t, resets_at_ms: Some(resets) });
        }
    }
    rows
}

pub const FIVE_HOUR_READING_MAX_AGE_MS: f64 = 15.0 * 60_000.0;
const FIVE_HOUR_SPENT_AT: f64 = 99.0;
pub const CLAUDE_READING_MAX_AGE_MS: f64 = 24.0 * 3_600_000.0;
const READINGS_TTL_MS: f64 = 60_000.0;

type Readings = Option<Arc<Vec<QuotaReading>>>;

/// Readings of history files, parsed again only when the file changed.
#[derive(Default)]
pub struct ReadingsCache {
    by_stat: Mutex<Option<(String, Readings)>>,
    by_age: Mutex<Option<(PathBuf, f64, Readings)>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FiveHour {
    pub utilization: f64,
    pub resets_at_ms: f64,
    pub observed_at_ms: f64,
    pub account: String,
}

impl ReadingsCache {
    fn read(&self, file: &Path) -> Readings {
        let meta = std::fs::metadata(file).ok()?;
        let key = format!("{}|{:?}|{}", file.display(), meta.modified().ok()?, meta.len());
        let mut cached = self.by_stat.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((k, readings)) = cached.as_ref() {
            if *k == key {
                return readings.clone();
            }
        }
        let readings = read_history(file).map(|s| Arc::new(latest_readings(&s)));
        *cached = Some((key, readings.clone()));
        readings
    }

    /// The five-hour window of the account that will take the next request.
    pub fn current_five_hour(&self, now_ms: f64, file: &Path, account: Option<&str>, rotating: bool) -> Option<FiveHour> {
        let readings = self.read(file)?;
        let mut fresh: Vec<FiveHour> = Vec::new();
        let mut taken: Vec<f64> = Vec::new();
        for r in readings.iter() {
            let (true, Some(w)) = (r.provider == "claude", r.five_h) else { continue };
            let observed = w.t * 1000.0;
            if now_ms - observed > FIVE_HOUR_READING_MAX_AGE_MS {
                continue;
            }
            let resets = w.resets_at_ms.unwrap_or(observed + FIVE_HOUR_MS);
            if resets <= now_ms {
                continue;
            }
            fresh.push(FiveHour { utilization: w.pct, resets_at_ms: resets, observed_at_ms: observed, account: r.account.clone() });
            taken.push(w.t);
        }
        let pool: Vec<usize> = (0..fresh.len()).collect();
        let highest = |pool: &[usize]| {
            pool.iter().copied().reduce(|a, b| {
                let (x, y) = (fresh[a].utilization, fresh[b].utilization);
                if y > x || (y == x && taken[b] > taken[a]) { b } else { a }
            })
        };
        let best = if rotating {
            let lowest = pool.iter().copied().filter(|i| fresh[*i].utilization < FIVE_HOUR_SPENT_AT).reduce(|a, b| {
                let (x, y) = (fresh[a].utilization, fresh[b].utilization);
                if y < x || (y == x && taken[b] > taken[a]) { b } else { a }
            });
            lowest.or_else(|| highest(&pool))
        } else {
            let own: Vec<usize> = pool.iter().copied().filter(|i| js::filled(account) == Some(fresh[*i].account.as_str())).collect();
            highest(if own.is_empty() { &pool } else { &own })
        };
        best.map(|i| fresh.swap_remove(i))
    }

    /// The last 7-day reading of one account, tried by label then by name; the
    /// history is parsed at most once a minute. `(seven_day, resets_at_ms)`.
    pub fn claude_reading_of(&self, label: Option<&str>, name: &str, now_ms: f64, file: &Path) -> Option<(f64, Option<f64>)> {
        let readings = {
            let mut cached = self.by_age.lock().unwrap_or_else(|e| e.into_inner());
            match cached.as_ref() {
                Some((f, at, readings)) if f == file && now_ms - at < READINGS_TTL_MS => readings.clone(),
                _ => {
                    let readings = self.read(file);
                    *cached = Some((file.to_path_buf(), now_ms, readings.clone()));
                    readings
                }
            }
        }?;
        for key in [js::filled(label), js::filled(Some(name))].into_iter().flatten() {
            let row = readings.iter().find(|r| r.provider == "claude" && r.account == key);
            let Some(week) = row.and_then(|r| r.week) else { continue };
            if now_ms - week.t * 1000.0 > CLAUDE_READING_MAX_AGE_MS {
                continue;
            }
            return Some((week.pct, week.resets_at_ms));
        }
        None
    }
}

// ── account-weeks ──

/// A 7-day reading older than this is a ghost account.
pub const MAX_READING_AGE_MS: f64 = DAY_MS;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AccountWeek {
    pub used_pct: f64,
    pub resets_at_ms: Option<f64>,
}

fn reset_from_last_drop(samples: &[QuotaSample], key: &str, now_ms: f64) -> Option<f64> {
    let mut previous: Option<f64> = None;
    let mut drop_at = None;
    for line in by_time(samples) {
        let Some(v) = line.value(key) else { continue };
        if previous.is_some_and(|p| p - v >= QUOTA_RESET_MIN_DROP) {
            drop_at = Some(line.t * 1000.0);
        }
        previous = Some(v);
    }
    let mut next = drop_at? + WEEK_MS;
    while next <= now_ms {
        next += WEEK_MS;
    }
    Some(next)
}

/// Claude readings with a week read in the last day.
pub(crate) fn live_weeks(samples: &[QuotaSample], now_ms: f64) -> Vec<(QuotaReading, WindowReading)> {
    latest_readings(samples)
        .into_iter()
        .filter(|r| r.provider == "claude")
        .filter_map(|r| r.week.filter(|w| now_ms - w.t * 1000.0 <= MAX_READING_AGE_MS).map(|w| (r, w)))
        .collect()
}

pub fn accounts_from_history(samples: &[QuotaSample], now_ms: f64) -> Vec<AccountWeek> {
    live_weeks(samples, now_ms)
        .into_iter()
        .map(|(r, week)| AccountWeek {
            used_pct: week.pct,
            resets_at_ms: week
                .resets_at_ms
                .filter(|at| *at > now_ms)
                .or_else(|| reset_from_last_drop(samples, &format!("claude|{}|7d", r.account), now_ms)),
        })
        .collect()
}

// ── quota-sampler ──

pub const QUOTA_SAMPLE_EVERY_MS: f64 = 5.0 * 60_000.0;
const QUOTA_SAMPLE_MIN_GAP_MS: f64 = QUOTA_SAMPLE_EVERY_MS - 30_000.0;
const FOREIGN_WRITER_ALIVE_MS: f64 = 60.0 * 60_000.0;

/// The login's address, lower case, without the key separator.
pub fn account_label(raw: &str) -> Option<String> {
    let v = raw.trim().to_lowercase().replace('|', "");
    (!v.is_empty()).then_some(v)
}

/// Writes the history, one round at a time.
#[derive(Default)]
pub struct QuotaSampler {
    /// Keys this process appended: a series of a login we left is not another writer.
    own_keys: HashSet<String>,
    /// The label of the login read by the last round (`activeQuotaAccount`).
    pub active_account: Option<String>,
}

impl QuotaSampler {
    fn covered(&self, samples: Option<&QuotaHistory>, key: &str, now_ms: f64) -> bool {
        samples.into_iter().flatten().any(|line| {
            let age = now_ms - line.t * 1000.0;
            line.s.keys().filter(|k| k.starts_with("claude|") && k.ends_with("|7d")).any(|k| {
                if k == key {
                    age < QUOTA_SAMPLE_MIN_GAP_MS
                } else {
                    !self.own_keys.contains(k) && age < FOREIGN_WRITER_ALIVE_MS
                }
            })
        })
    }

    /// One round; true when a line was appended. Blocking.
    pub fn round(&mut self, file: &Path, now_ms: f64, login: &dyn PlanLogin) -> bool {
        match self.try_round(file, now_ms, login) {
            Ok(written) => written,
            Err(why) => {
                eprintln!("[quota-sampler] round skipped: {why}");
                false
            }
        }
    }

    fn try_round(&mut self, file: &Path, now_ms: f64, login: &dyn PlanLogin) -> Result<bool, String> {
        let Some(label) = login.login_email()?.as_deref().and_then(account_label) else { return Ok(false) };
        self.active_account = Some(label.clone());
        let key7 = format!("claude|{label}|7d");
        if self.covered(read_history(file).as_ref(), &key7, now_ms) {
            return Ok(false);
        }
        let Some(PlanUsage { five_hour, seven_day: Some(seven_day) }) = login.read_usage()? else { return Ok(false) };
        let key5 = format!("claude|{label}|5h");
        let mut s = Map::new();
        s.insert(key7.clone(), num(seven_day.utilization));
        let mut r = Map::new();
        if let Some(five) = five_hour {
            s.insert(key5.clone(), num(five.utilization));
            if let Some(at) = five.resets_at_ms.filter(|at| *at != 0.0 && !at.is_nan()) {
                r.insert(key5, num((at / 1000.0).floor()));
            }
        }
        if let Some(at) = seven_day.resets_at_ms.filter(|at| *at != 0.0 && !at.is_nan()) {
            r.insert(key7.clone(), num((at / 1000.0).floor()));
        }
        let mut line = js::object([("t", num((now_ms / 1000.0).floor())), ("s", Value::Object(s))]);
        if !r.is_empty() {
            line.insert("r".into(), Value::Object(r));
        }
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let text = format!("{}\n", topics_server_core::js::stringify(&Value::Object(line)));
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(file)
            .and_then(|mut f| f.write_all(text.as_bytes()))
            .map_err(|e| e.to_string())?;
        self.own_keys.insert(key7);
        Ok(true)
    }
}
