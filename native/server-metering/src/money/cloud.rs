//! The Claude cloud: its spending pace (`cloud-pace.ts`), the quota verdict
//! (`cloud-quota.ts`) and its weekly-limit sentence (`cloud-weekly-limit.ts`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{Datelike, TimeZone, Timelike, Utc};
use serde_json::{Map, Value};

use super::cloud_memory::{CloudPaceMemory, EndedSession};
use super::history::{accounts_from_history, live_weeks, points_per_hour, read_history, QuotaSample, HOUR_MS};
use super::js::{self, num, number, opt_num};
use super::ports::{CloudAccountRow, DeviceClock, ACCOUNT_QUOTA_THRESHOLD};

pub const PACE_WINDOW_HOURS: f64 = 3.0;
const PACE_SLACK: f64 = 0.25;
pub const STALE_READING_HOURS: f64 = 2.0;
pub const PACE_BYPASS_PRIORITY: f64 = 3.0;
pub const YOUNG_SESSION_MS: f64 = 30.0 * 60_000.0;
const WEEK_HOURS: f64 = 168.0;
/// Weekly points an hour one session is priced at before any was ever measured:
/// within the observed 0.35-0.74.
pub const PRUDENT_SESSION_COST: f64 = 0.5;
/// A measure outside these bounds says more about who else spends the account
/// (or about sessions that ended inside the window) than about one session.
const SESSION_COST_BOUNDS: (f64, f64) = (0.25, 3.0);
/// The plan the pool's points are counted in: one percent of a 20x week.
const REFERENCE_PLAN_MULTIPLE: f64 = 20.0;

/// What one percent of an account's week is worth in the pool, from its
/// profile's `rateLimitTier` (`..._5x` = 0.25). A tier that names no multiple
/// is unknown and weighs 1.
pub fn plan_weight(tier: Option<&str>) -> f64 {
    let multiple = tier
        .and_then(|t| t.strip_suffix(['x', 'X']))
        .and_then(|head| {
            let digits = head.len() - head.trim_end_matches(|c: char| c.is_ascii_digit()).len();
            let (before, multiple) = head.split_at(head.len() - digits);
            before.ends_with('_').then(|| multiple.parse::<f64>().ok()).flatten()
        })
        .unwrap_or(0.0);
    if multiple > 0.0 { multiple / REFERENCE_PLAN_MULTIPLE } else { 1.0 }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Burn {
    pub points: f64,
    pub from_ms: f64,
    pub hours: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AccountPace {
    pub account: String,
    pub used_pct: f64,
    pub burn: Option<Burn>,
    pub rate_per_hour: f64,
    pub allowed_per_hour: f64,
    pub resets_at_ms: Option<f64>,
    pub over: bool,
    pub reopens_at_ms: Option<f64>,
}

impl AccountPace {
    pub fn to_value(&self) -> Value {
        let burn = self.burn.map_or(Value::Null, |b| {
            Value::Object(js::object([("points", num(b.points)), ("fromMs", num(b.from_ms)), ("hours", num(b.hours))]))
        });
        Value::Object(js::object([
            ("account", self.account.as_str().into()),
            ("usedPct", num(self.used_pct)),
            ("burn", burn),
            ("ratePerHour", num(self.rate_per_hour)),
            ("allowedPerHour", num(self.allowed_per_hour)),
            ("resetsAtMs", opt_num(self.resets_at_ms)),
            ("over", self.over.into()),
            ("reopensAtMs", opt_num(self.reopens_at_ms)),
        ]))
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct CloudPace {
    pub accounts: Vec<AccountPace>,
    pub open: Vec<AccountPace>,
    pub lead: Option<AccountPace>,
    pub over: bool,
}

impl CloudPace {
    pub fn to_value(&self) -> Value {
        let list = |l: &[AccountPace]| Value::Array(l.iter().map(AccountPace::to_value).collect());
        Value::Object(js::object([
            ("accounts", list(&self.accounts)),
            ("open", list(&self.open)),
            ("lead", self.lead.as_ref().map_or(Value::Null, AccountPace::to_value)),
            ("over", self.over.into()),
        ]))
    }
}

fn window_burn(samples: &[QuotaSample], key: &str, now_ms: f64) -> Option<Burn> {
    let from = now_ms / 1000.0 - PACE_WINDOW_HOURS * 3600.0;
    let mut series: Vec<(f64, f64)> = samples
        .iter()
        .filter(|s| s.t >= from)
        .filter_map(|s| s.s.get(key).and_then(Value::as_f64).filter(|v| v.is_finite()).map(|v| (s.t, v)))
        .collect();
    if series.len() < 2 {
        return None;
    }
    series.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let (first, last) = (series[0], series[series.len() - 1]);
    let hours = (last.0 - first.0) / 3600.0;
    if hours < 0.5 || last.1 < first.1 {
        return None;
    }
    Some(Burn { points: last.1 - first.1, from_ms: first.0 * 1000.0, hours })
}

/// One account of the pool, as the pace counts it.
#[derive(Debug, Clone)]
struct PoolAccount {
    account: String,
    used_pct: f64,
    resets_at_ms: Option<f64>,
    /// Its plan's size ([`plan_weight`]).
    weight: f64,
    /// It may take a session now; otherwise its quota still counts as supply to come.
    can_spend: bool,
}

#[derive(Debug, Clone, Copy)]
struct WeekLeft {
    left: f64,
    /// What a renewal brings back.
    full: f64,
    ends_at: f64,
}

/// Indices of `week`, the one that expires first ahead (ties keep their order).
fn by_expiry(week: &[WeekLeft]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..week.len()).collect();
    order.sort_by(|a, b| week[*a].ends_at.total_cmp(&week[*b].ends_at));
    order
}

/// Burns `rate` points an hour from now to the last first renewal, always from
/// the quota that expires first; each renewal brings a fresh week. Returns what
/// was drawn from each account before it renews, or `None` when the total runs
/// out on the way.
fn drain(week: &[WeekLeft], rate: f64) -> Option<Vec<f64>> {
    let mut buckets = week.to_vec();
    let mut renewed = vec![false; week.len()];
    let mut drawn = vec![0.0; week.len()];
    let mut t = 0.0;
    for next in by_expiry(week) {
        let mut need = rate * (buckets[next].ends_at - t);
        for b in by_expiry(&buckets) {
            let take = need.min(buckets[b].left);
            buckets[b].left -= take;
            need -= take;
            if !renewed[b] {
                drawn[b] += take;
            }
        }
        if need > 1e-9 {
            return None;
        }
        t = buckets[next].ends_at;
        buckets[next] = WeekLeft { left: buckets[next].full, full: buckets[next].full, ends_at: t + WEEK_HOURS };
        renewed[next] = true;
    }
    Some(drawn)
}

/// The shares by account, in the pool's order: sums over them must not depend
/// on a hash map's order.
#[derive(Debug, Default)]
struct Shares(Vec<(String, f64)>);

impl Shares {
    fn set(&mut self, account: &str, share: f64) {
        match self.0.iter_mut().find(|(a, _)| a == account) {
            Some(entry) => entry.1 = share,
            None => self.0.push((account.to_string(), share)),
        }
    }

    fn get(&self, account: &str) -> Option<f64> {
        self.0.iter().find(|(a, _)| a == account).map(|(_, v)| *v)
    }

    fn total(&self) -> f64 {
        self.0.iter().fold(0.0, |sum, (_, v)| sum + v)
    }
}

/// What each account may burn now, in points an hour. The total is the highest
/// steady rate `drain` sustains, handed out to who expires first; on top of it,
/// what would be lost at an account's renewal is free to use before it.
fn pool_shares(pool: &[PoolAccount], now_ms: f64) -> Shares {
    let week: Vec<WeekLeft> = pool
        .iter()
        .map(|a| WeekLeft {
            left: (100.0 - a.used_pct).max(0.0) * a.weight,
            full: 100.0 * a.weight,
            ends_at: a.resets_at_ms.filter(|r| *r > now_ms).map_or(WEEK_HOURS, |r| ((r - now_ms) / HOUR_MS).max(1.0)),
        })
        .collect();
    let mut rate = 0.0;
    let mut too_much = week.iter().fold(1.0, |sum, w| sum + w.full);
    for _ in 0..50 {
        let mid = (rate + too_much) / 2.0;
        if drain(&week, mid).is_some() {
            rate = mid;
        } else {
            too_much = mid;
        }
    }
    let drawn = drain(&week, rate).unwrap_or_else(|| vec![0.0; week.len()]);
    let caps: Vec<f64> = week.iter().map(|w| w.left / w.ends_at).collect();
    let mut shares = Shares::default();
    for (a, cap) in pool.iter().zip(&caps) {
        shares.set(&a.account, *cap);
    }
    // The part of the rate no quota of today covers: it rests on a renewal to come.
    let mut unbacked = (rate - caps.iter().fold(0.0, |sum, c| sum + c)).max(0.0);
    let mut budget = rate;
    for i in by_expiry(&week).into_iter().filter(|i| pool[*i].can_spend) {
        let base = budget.min(caps[i]);
        budget -= base;
        let wasted = (week[i].left - drawn[i]).max(0.0);
        shares.set(&pool[i].account, caps[i].min(base + wasted / week[i].ends_at) + unbacked);
        unbacked = 0.0;
    }
    shares
}

/// One account's burn against its share.
fn judge_pace(account: &str, used_pct: f64, burn: Option<Burn>, resets_at_ms: Option<f64>, allowed: f64, now_ms: f64) -> AccountPace {
    let rate = burn.map_or(0.0, |b| b.points / b.hours);
    let over = rate > allowed + PACE_SLACK;
    // With no further burn the average since the window's first reading falls to
    // the allowed one; past the window it is zero.
    let reopens = burn.filter(|_| over).map(|b| {
        (now_ms + PACE_WINDOW_HOURS * HOUR_MS).min(b.from_ms + b.points / (allowed + PACE_SLACK) * HOUR_MS)
    });
    AccountPace {
        account: account.to_string(),
        used_pct,
        burn,
        rate_per_hour: js::round1(rate),
        allowed_per_hour: js::round1(allowed),
        resets_at_ms,
        over,
        reopens_at_ms: reopens,
    }
}

pub fn cloud_pace(samples: &[QuotaSample], now_ms: f64) -> CloudPace {
    cloud_pace_with_tiers(samples, now_ms, &|_| None)
}

/// [`cloud_pace`] with each account's plan, in whose own percent it is judged.
pub fn cloud_pace_with_tiers(samples: &[QuotaSample], now_ms: f64, tier_of: &dyn Fn(&str) -> Option<String>) -> CloudPace {
    let weeks = accounts_from_history(samples, now_ms);
    // Same filter as `accounts_from_history`: rows and weeks line up by index.
    let readings = live_weeks(samples, now_ms);
    let fresh = |account: &str| {
        readings.iter().any(|(r, w)| r.account == account && w.t >= now_ms / 1000.0 - STALE_READING_HOURS * 3600.0)
    };
    let pool: Vec<PoolAccount> = readings
        .iter()
        .zip(&weeks)
        .map(|((r, _), w)| PoolAccount {
            account: r.account.clone(),
            used_pct: w.used_pct,
            resets_at_ms: w.resets_at_ms,
            weight: plan_weight(tier_of(&r.account).as_deref()),
            can_spend: fresh(&r.account) && w.used_pct < 100.0,
        })
        .collect();
    let shares = pool_shares(&pool, now_ms);
    let rows: Vec<AccountPace> = readings
        .iter()
        .zip(&weeks)
        .zip(&pool)
        .map(|(((r, _), week), account)| {
            let burn = window_burn(samples, &format!("claude|{}|7d", r.account), now_ms);
            judge_pace(&r.account, week.used_pct, burn, week.resets_at_ms, shares.get(&r.account).unwrap_or(0.0) / account.weight, now_ms)
        })
        .collect();
    let open: Vec<AccountPace> = rows.iter().filter(|r| r.used_pct < 100.0 && fresh(&r.account)).cloned().collect();
    let lead = open
        .iter()
        .reduce(|best, r| if r.used_pct < best.used_pct { r } else { best })
        .cloned();
    let over = lead.as_ref().is_some_and(|l| l.over);
    CloudPace { accounts: rows, open, lead, over }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Block {
    pub why: String,
    pub until_ms: Option<f64>,
    pub repo: bool,
    pub unpaid: bool,
    pub unlinked: bool,
}

/// One account of the rotation, as the choice sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct CloudSeat {
    pub name: String,
    pub account: String,
    /// The plan tier its profile names; `None` = unknown.
    pub tier: Option<String>,
    pub blocked: Option<Block>,
    pub live: f64,
    pub young: f64,
    /// Sessions of it that ended lately: their burn is the cloud's, not the Mac's.
    pub ended: Vec<EndedSession>,
    pub seven_day: Option<f64>,
    pub week_resets_at_ms: Option<f64>,
}

impl CloudSeat {
    pub fn to_value(&self) -> Value {
        let blocked = self.blocked.as_ref().map_or(Value::Null, |b| {
            let mut o = js::object([("why", b.why.as_str().into()), ("untilMs", opt_num(b.until_ms))]);
            if b.repo {
                o.insert("repo".into(), true.into());
            }
            if b.unpaid {
                o.insert("unpaid".into(), true.into());
            }
            if b.unlinked {
                o.insert("unlinked".into(), true.into());
            }
            Value::Object(o)
        });
        let mut out = js::object([
            ("name", self.name.as_str().into()),
            ("account", self.account.as_str().into()),
            ("tier", self.tier.as_deref().map_or(Value::Null, Value::from)),
            ("blocked", blocked),
            ("live", num(self.live)),
            ("young", num(self.young)),
        ]);
        if !self.ended.is_empty() {
            let ended = self.ended.iter().map(|e| Value::Object(js::object([("startedAt", num(e.started_at)), ("endedAt", num(e.ended_at))]))).collect::<Vec<_>>();
            out.insert("ended".into(), ended.into());
        }
        out.insert("sevenDay".into(), opt_num(self.seven_day));
        out.insert("weekResetsAtMs".into(), opt_num(self.week_resets_at_ms));
        Value::Object(out)
    }
}

/// `load_of` gives `(live, young)`; `refused_until` says until when an account
/// does not reach the repository being decided.
pub fn cloud_seats(
    rows: &[CloudAccountRow],
    load_of: impl Fn(&str) -> (f64, f64),
    refused_until: impl Fn(&str) -> Option<f64>,
) -> Vec<CloudSeat> {
    rows.iter()
        .map(|r| {
            let blocked = match r.state.as_str() {
                "ok" => refused_until(&r.account).map(|until| Block {
                    why: "l'app GitHub non raggiunge il repository".into(),
                    until_ms: Some(until),
                    repo: true,
                    unpaid: false,
                    unlinked: false,
                }),
                "billing" => Some(Block { why: "abbonamento non pagato o disdetto".into(), until_ms: None, repo: false, unpaid: true, unlinked: false }),
                state => {
                    let why = if state == "github" {
                        "GitHub non collegato"
                    } else if state == "refused" {
                        "avvio rifiutato"
                    } else if r.five_hour.unwrap_or(0.0) >= ACCOUNT_QUOTA_THRESHOLD {
                        "quota di 5 ore esaurita"
                    } else if r.seven_day.unwrap_or(0.0) >= ACCOUNT_QUOTA_THRESHOLD {
                        "quota settimanale esaurita"
                    } else {
                        "limite di uso raggiunto"
                    };
                    Some(Block { why: why.into(), until_ms: r.until, repo: false, unpaid: false, unlinked: state == "github" })
                }
            };
            let (live, young) = load_of(&r.account);
            CloudSeat {
                name: r.account.clone(),
                account: r.label.clone().unwrap_or_else(|| r.account.clone()),
                tier: r.tier.clone(),
                blocked,
                live,
                young,
                ended: Vec::new(),
                seven_day: r.seven_day,
                week_resets_at_ms: r.week_resets_at_ms,
            }
        })
        .collect()
}

/// The open rows, judged again over the rotation's accounts, with what their own
/// tokens just read: the history rarely carries the renewals, and one deduced
/// from a past drop can be days off. `shares` also covers the accounts the
/// history never sampled.
fn rows_with_read_resets(pace: Option<&CloudPace>, seats: &[CloudSeat], now_ms: f64) -> (HashMap<String, AccountPace>, Shares, Vec<PoolAccount>) {
    let history: HashMap<&str, &AccountPace> = pace.into_iter().flat_map(|p| &p.accounts).map(|a| (a.account.as_str(), a)).collect();
    // An account that cannot open a session at all (unpaid, not linked) is no
    // supply and renews nothing for the cloud.
    let pool: Vec<PoolAccount> = seats
        .iter()
        .filter(|s| !s.blocked.as_ref().is_some_and(|b| b.unpaid || b.unlinked))
        .filter_map(|s| {
            let past = history.get(s.account.as_str());
            if past.is_none() && s.seven_day.is_none() {
                return None;
            }
            let used_pct = past.map_or(0.0, |p| p.used_pct).max(s.seven_day.unwrap_or(0.0));
            let resets_at_ms = s.week_resets_at_ms.filter(|at| *at > now_ms).or_else(|| past.and_then(|p| p.resets_at_ms));
            let weight = plan_weight(s.tier.as_deref());
            Some(PoolAccount { account: s.account.clone(), used_pct, resets_at_ms, weight, can_spend: s.blocked.is_none() && used_pct < 100.0 })
        })
        .collect();
    let shares = pool_shares(&pool, now_ms);
    let in_pool: HashMap<&str, &PoolAccount> = pool.iter().map(|a| (a.account.as_str(), a)).collect();
    let rows = pace
        .into_iter()
        .flat_map(|p| &p.open)
        .filter_map(|a| {
            let now = in_pool.get(a.account.as_str())?;
            let share = shares.get(&a.account).unwrap_or(0.0) / now.weight;
            Some((a.account.clone(), judge_pace(&a.account, a.used_pct, a.burn, now.resets_at_ms, share, now_ms)))
        })
        .collect();
    (rows, shares, pool)
}

/// The sessions the cloud accepts now, as the pace of all the accounts sets them.
#[derive(Debug, Clone, PartialEq)]
pub struct CloudSessionLimit {
    pub sessions: f64,
    /// Sessions alive now, launches in flight included.
    pub live: f64,
    /// Why that number, in words a person reads.
    pub reason: String,
}

impl CloudSessionLimit {
    pub fn to_value(&self) -> Value {
        Value::Object(js::object([
            ("sessions", num(self.sessions)),
            ("live", num(self.live)),
            ("reason", self.reason.as_str().into()),
        ]))
    }
}

/// An account's burn in pool points an hour, not rounded: a session's third of a
/// point would lose a tenth.
fn pool_burn(rows: &HashMap<String, AccountPace>, s: &CloudSeat) -> f64 {
    rows.get(&s.account).and_then(|r| r.burn).map_or(0.0, |b| b.points / b.hours * plan_weight(s.tier.as_deref()))
}

/// Sessions of an account over its burn window: the old live ones whole, the
/// ended ones for the part they ran.
fn sessions_in_burn(rows: &HashMap<String, AccountPace>, s: &CloudSeat) -> (f64, f64) {
    let ended = rows.get(&s.account).and_then(|r| r.burn).map_or(0.0, |burn| {
        let to = burn.from_ms + burn.hours * HOUR_MS;
        let ran = s.ended.iter().fold(0.0, |sum, e| sum + (e.ended_at.min(to) - e.started_at.max(burn.from_ms)).max(0.0));
        ran / (burn.hours * HOUR_MS)
    });
    (s.live - s.young, ended)
}

/// What one cloud session burns in an hour, in pool points: the cheapest account
/// observed, and whether it was measured now. An account the Mac and people also
/// spend shows their burn too, so its average overprices a session. With no
/// session old enough to measure it, the last measure stands; `None` = never.
fn session_cost(rows: &HashMap<String, AccountPace>, seats: &[CloudSeat], memory: &CloudPaceMemory) -> Option<(f64, bool)> {
    let observed = seats
        .iter()
        .filter_map(|s| {
            let rate = pool_burn(rows, s);
            let (old, ended) = sessions_in_burn(rows, s);
            (old > 0.0 && rate > 0.0).then(|| rate / (old + ended))
        })
        .reduce(f64::min);
    let Some(observed) = observed else { return memory.session_cost().map(|kept| (kept, false)) };
    let cost = observed.clamp(SESSION_COST_BOUNDS.0, SESSION_COST_BOUNDS.1);
    memory.remember_session_cost(cost);
    Some((cost, true))
}

/// The sessions the accounts' pace holds together: what they may all burn (a
/// full 5-hour window included, its sessions are still alive), less what the Mac
/// and people burn, over what one session burns. When the burn now running would
/// leave quota unused, the old sessions plus what the unused pace pays for, if
/// that is more. At least one while there is something to spend: the per-account
/// pace stops it in time.
fn session_limit(rows: &HashMap<String, AccountPace>, pool: &[PoolAccount], seats: &[CloudSeat], now_ms: f64, memory: &CloudPaceMemory) -> Option<CloudSessionLimit> {
    if !pool.iter().any(|a| a.can_spend) {
        return None;
    }
    let all: Vec<PoolAccount> = pool.iter().map(|a| PoolAccount { can_spend: true, ..a.clone() }).collect();
    let total = pool_shares(&all, now_ms).total();
    let known = session_cost(rows, seats, memory);
    let cost = known.map_or(PRUDENT_SESSION_COST, |(cost, _)| cost);
    let pooled: Vec<&CloudSeat> = seats.iter().filter(|s| pool.iter().any(|a| a.account == s.account)).collect();
    let (mut others, mut running, mut old) = (0.0, 0.0, 0.0);
    // A burn nobody sampled is not an unused one.
    let sampled = |s: &CloudSeat| rows.get(&s.account).is_some_and(|r| r.burn.is_some());
    let mut blind = !pooled.iter().any(|s| sampled(s));
    for s in &pooled {
        let (alive, ended) = sessions_in_burn(rows, s);
        old += alive;
        blind = blind || (alive > 0.0 && !sampled(s));
        others += (pool_burn(rows, s) - (alive + ended) * cost).max(0.0);
        running += (pool_burn(rows, s) - ended * cost).max(0.0);
    }
    let fit = |points: f64| (points / cost + 1e-6).floor();
    let held = if total > 0.0 { fit(total - others).max(1.0) } else { 0.0 };
    let unused = if blind || running >= total { 0.0 } else { old + fit(total - running) };
    let sessions = if total > 0.0 { held.max(unused) } else { 0.0 };
    let spent = js::round1(others);
    let elsewhere = if spent > 0.0 { format!(", {} li spendono già il Mac e le persone", number(spent)) } else { String::new() }; // allow-italian: text a person reads
    let source = match known {
        None => "valore prudente", // allow-italian: text a person reads
        Some((_, true)) => "misurati", // allow-italian: text a person reads
        Some((_, false)) => "ultimo misurato", // allow-italian: text a person reads
    };
    let raised = if sessions > held { format!(", alzato per usare la quota che al ritmo di ora ({} punti all'ora) andrebbe persa", number(js::round1(running))) } else { String::new() }; // allow-italian: text a person reads
    let reason = format!(
        "il ritmo regge {} sessioni: {} punti all'ora su tutti gli account{elsewhere}, {} a sessione ({source}){raised}", // allow-italian: text a person reads
        number(sessions),
        number(js::round1(total)),
        number((cost * 100.0 + 0.5).floor() / 100.0),
    );
    let live = seats.iter().fold(0.0, |sum, s| sum + s.live);
    Some(CloudSessionLimit { sessions, live, reason })
}

/// The cloud row's seats and their reason, once the pace has had its say over
/// the measured ones.
pub fn paced_slots(measured: Option<i64>, measured_reason: Option<String>, limit: Option<&CloudSessionLimit>) -> (Option<i64>, Option<String>) {
    match limit {
        Some(limit) if measured.is_none_or(|m| m as f64 >= limit.sessions) => (Some(limit.sessions as i64), Some(limit.reason.clone())),
        _ => (measured, measured_reason),
    }
}

/// Whether the accounts' pace takes no further session.
fn is_full(limit: Option<&CloudSessionLimit>) -> bool {
    limit.is_some_and(|l| l.live >= l.sessions)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub account: String,
    pub why: String,
    pub reopens_at_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct CloudChoice {
    pub open: Vec<String>,
    pub over: Vec<String>,
    pub held: Vec<Held>,
    /// How many sessions the accounts together hold now; `None` when no
    /// account's quota is known.
    pub limit: Option<CloudSessionLimit>,
}

impl CloudChoice {
    pub fn to_value(&self) -> Value {
        let held = self
            .held
            .iter()
            .map(|h| {
                Value::Object(js::object([
                    ("account", h.account.as_str().into()),
                    ("why", h.why.as_str().into()),
                    ("reopensAtMs", opt_num(h.reopens_at_ms)),
                ]))
            })
            .collect::<Vec<_>>();
        Value::Object(js::object([
            ("open", self.open.clone().into()),
            ("over", self.over.clone().into()),
            ("held", held.into()),
            ("limit", self.limit.as_ref().map_or(Value::Null, CloudSessionLimit::to_value)),
        ]))
    }
}

struct Candidate<'a> {
    seat: &'a CloudSeat,
    known: u8,
    share: f64,
    room: f64,
    why: Option<String>,
    reopens_at_ms: Option<f64>,
}

/// Most known first, then the bigger share of the pool's pace, then the room.
fn ranks_before(a: &Candidate<'_>, b: &Candidate<'_>) -> bool {
    if a.known != b.known {
        a.known > b.known
    } else if (b.share - a.share).abs() > 1e-6 {
        a.share > b.share
    } else {
        a.room > b.room
    }
}

/// Who takes the next session. Room is the account's share of the pool's pace
/// (so who expires first goes first), over the sessions already alive on it plus
/// one; then weekly points left per hour to its own renewal, then the
/// rotation's order.
pub fn choose_cloud_seats(pace: Option<&CloudPace>, seats: &[CloudSeat], now_ms: f64, memory: &CloudPaceMemory) -> CloudChoice {
    let (rows, shares, pool) = rows_with_read_resets(pace, seats, now_ms);
    // The cheapest observed, so the projection holds only what clearly will not fit.
    let cost = session_cost(&rows, seats, memory).map(|(cost, _)| cost);
    let mut usable: Vec<Candidate<'_>> = seats
        .iter()
        .filter(|s| s.blocked.is_none())
        .map(|seat| {
            let row = rows.get(&seat.account);
            let known = if row.is_some() { 2 } else { u8::from(seat.seven_day.is_some()) };
            let used = row.map_or(0.0, |r| r.used_pct).max(seat.seven_day.unwrap_or(0.0));
            let reset = seat.week_resets_at_ms.or_else(|| row.and_then(|r| r.resets_at_ms));
            let hours = reset.filter(|r| *r > now_ms).map_or(WEEK_HOURS, |r| ((r - now_ms) / HOUR_MS).max(1.0));
            let weight = plan_weight(seat.tier.as_deref());
            let room = if known > 0 { (100.0 - used).max(0.0) * weight / hours / (1.0 + seat.live) } else { 0.0 };
            let share = if known > 0 { shares.get(&seat.account).unwrap_or(0.0) / (1.0 + seat.live) } else { 0.0 };
            let mut why = None;
            let mut reopens = None;
            if let Some(row) = row {
                if row.over {
                    why = Some(format!(
                        "sopra il ritmo (brucia {} punti all'ora, ne può spendere {})",
                        number(row.rate_per_hour),
                        number(row.allowed_per_hour)
                    ));
                    reopens = row.reopens_at_ms;
                } else if let Some(cost) = cost {
                    if seat.young > 0.0
                        && row.rate_per_hour + (seat.young + 1.0) * cost / weight > row.allowed_per_hour + PACE_SLACK
                    {
                        why = Some(format!("al limite del ritmo con {} sessioni appena partite", number(seat.young)));
                        reopens = Some(now_ms + YOUNG_SESSION_MS);
                    }
                }
            }
            Candidate { seat, known, share, room, why, reopens_at_ms: reopens }
        })
        .collect();
    // By hand: the tolerance on the share makes no total order, which `sort_by` may refuse.
    for i in 1..usable.len() {
        let at = (0..i).find(|j| ranks_before(&usable[i], &usable[*j])).unwrap_or(i);
        usable[at..=i].rotate_right(1);
    }
    let names = |shut: bool| usable.iter().filter(|u| u.why.is_some() == shut).map(|u| u.seat.name.clone()).collect();
    let mut held: Vec<Held> = usable
        .iter()
        .filter_map(|u| u.why.as_ref().map(|why| Held { account: u.seat.account.clone(), why: why.clone(), reopens_at_ms: u.reopens_at_ms }))
        .collect();
    held.extend(seats.iter().filter_map(|s| {
        s.blocked.as_ref().map(|b| Held {
            account: s.account.clone(),
            why: b.why.clone(),
            reopens_at_ms: if b.unpaid { None } else { b.until_ms.or(s.week_resets_at_ms) },
        })
    }));
    CloudChoice { open: names(false), over: names(true), held, limit: session_limit(&rows, &pool, seats, now_ms, memory) }
}

/// The accounts a launch may try, best first.
pub fn cloud_launch_accounts(pace: Option<&CloudPace>, seats: &[CloudSeat], priority: Option<f64>, is_client: bool, now_ms: f64, memory: &CloudPaceMemory) -> Vec<String> {
    let mut c = choose_cloud_seats(pace, seats, now_ms, memory);
    if is_client || pace_bypass(priority) {
        c.open.append(&mut c.over);
    } else if is_full(c.limit.as_ref()) {
        return Vec::new();
    }
    c.open
}

/// `toLocaleString("it-IT", {weekday:"short", hour, minute})`.
fn clock_label(ms: f64, zone: &str) -> String {
    const DAYS: [&str; 7] = ["lun", "mar", "mer", "gio", "ven", "sab", "dom"];
    let zone: chrono_tz::Tz = zone.parse().unwrap_or(chrono_tz::UTC);
    let Some(utc) = Utc.timestamp_millis_opt(ms as i64).single() else { return String::new() };
    let t = utc.with_timezone(&zone);
    format!("{} {:02}:{:02}", DAYS[t.weekday().num_days_from_monday() as usize], t.hour(), t.minute())
}

/// Why the cloud takes no normal card now, or `None` when some account may.
pub fn cloud_hold_reason(pace: Option<&CloudPace>, seats: &[CloudSeat], now_ms: f64, clock: &dyn DeviceClock, memory: &CloudPaceMemory) -> Option<String> {
    if seats.is_empty() {
        return pace.filter(|p| p.over).map(pace_wait_reason);
    }
    let usable: Vec<&CloudSeat> = seats.iter().filter(|s| !s.blocked.as_ref().is_some_and(|b| b.unpaid)).collect();
    if !usable.is_empty() && usable.iter().all(|s| s.blocked.as_ref().is_some_and(|b| b.repo)) {
        return None;
    }
    let c = choose_cloud_seats(pace, seats, now_ms, memory);
    if !c.open.is_empty() {
        return c.limit.as_ref().filter(|l| is_full(Some(l))).map(|l| format!("Il cloud aspetta: {} sessioni vive, {}.", number(l.live), l.reason)); // allow-italian: text a person reads
    }
    let next = c
        .held
        .iter()
        .filter_map(|h| h.reopens_at_ms.filter(|at| *at > now_ms))
        .reduce(f64::min)
        .map(|at| format!(" Il primo si riapre entro {}.", clock_label(at, &clock.device_time_zone())))
        .unwrap_or_default();
    let why: Vec<String> = c.held.iter().map(|h| format!("{}: {}", h.account, h.why)).collect();
    Some(format!("Il cloud aspetta, nessun account può partire adesso. {}.{next}", why.join("; ")))
}

pub fn pace_bypass(priority: Option<f64>) -> bool {
    priority.unwrap_or(2.0) >= PACE_BYPASS_PRIORITY
}

/// The line a card carries while the one login's account is over pace.
pub fn pace_wait_reason(p: &CloudPace) -> String {
    let Some(l) = &p.lead else { return String::new() };
    format!(
        "Il cloud è sopra il ritmo: {} brucia {} punti all'ora, ne può spendere {} per arrivare al rinnovo. La card aspetta.",
        l.account,
        number(l.rate_per_hour),
        number(l.allowed_per_hour)
    )
}

pub fn read_cloud_pace(now_ms: f64, file: &Path, tier_of: &dyn Fn(&str) -> Option<String>) -> Option<CloudPace> {
    read_history(file).map(|samples| cloud_pace_with_tiers(&samples, now_ms, tier_of))
}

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

/// Rises of the quota between two instants (shared with the points per person).
pub fn quota_points(samples: &[QuotaSample], since_ms: f64, until_ms: f64) -> Map<String, Value> {
    points_per_hour(samples, since_ms, until_ms).entries().iter().map(|(h, p)| (number(*h), num(*p))).collect()
}

pub use super::cloud_quota::*;

#[cfg(test)]
#[path = "cloud_tests.rs"]
mod tests;
