//! The Claude cloud: its spending pace (`cloud-pace.ts`), the quota verdict
//! (`cloud-quota.ts`) and its weekly-limit sentence (`cloud-weekly-limit.ts`).

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use chrono::{Datelike, TimeZone, Timelike, Utc};
use regex::Regex;
use serde_json::{Map, Value};

use super::history::{accounts_from_history, live_weeks, points_per_hour, read_history, QuotaSample, HOUR_MS};
use super::js::{self, num, number, opt_num};
use super::ports::{CloudAccountRow, DeviceClock, ACCOUNT_QUOTA_THRESHOLD};

pub const PACE_WINDOW_HOURS: f64 = 3.0;
const PACE_SLACK: f64 = 0.25;
pub const STALE_READING_HOURS: f64 = 2.0;
pub const PACE_BYPASS_PRIORITY: f64 = 3.0;
pub const YOUNG_SESSION_MS: f64 = 30.0 * 60_000.0;
const WEEK_HOURS: f64 = 168.0;
/// Weekly points an hour one session is priced at while nothing measures it: on the dear side.
pub const PRUDENT_SESSION_COST: f64 = 1.0;
/// A measure outside these bounds says more about who else spends the account
/// (or about sessions that ended inside the window) than about one session.
const SESSION_COST_BOUNDS: (f64, f64) = (0.25, 3.0);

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
    /// It may take a session now; otherwise its quota still counts as supply to come.
    can_spend: bool,
}

#[derive(Debug, Clone, Copy)]
struct WeekLeft {
    left: f64,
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
        buckets[next] = WeekLeft { left: 100.0, ends_at: t + WEEK_HOURS };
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
            left: (100.0 - a.used_pct).max(0.0),
            ends_at: a.resets_at_ms.filter(|r| *r > now_ms).map_or(WEEK_HOURS, |r| ((r - now_ms) / HOUR_MS).max(1.0)),
        })
        .collect();
    let mut rate = 0.0;
    let mut too_much = 100.0 * pool.len() as f64 + 1.0;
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
            can_spend: fresh(&r.account) && w.used_pct < 100.0,
        })
        .collect();
    let shares = pool_shares(&pool, now_ms);
    let rows: Vec<AccountPace> = readings
        .iter()
        .zip(&weeks)
        .map(|((r, _), week)| {
            let burn = window_burn(samples, &format!("claude|{}|7d", r.account), now_ms);
            judge_pace(&r.account, week.used_pct, burn, week.resets_at_ms, shares.get(&r.account).unwrap_or(0.0), now_ms)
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
    pub blocked: Option<Block>,
    pub live: f64,
    pub young: f64,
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
        Value::Object(js::object([
            ("name", self.name.as_str().into()),
            ("account", self.account.as_str().into()),
            ("blocked", blocked),
            ("live", num(self.live)),
            ("young", num(self.young)),
            ("sevenDay", opt_num(self.seven_day)),
            ("weekResetsAtMs", opt_num(self.week_resets_at_ms)),
        ]))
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
                blocked,
                live,
                young,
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
            Some(PoolAccount { account: s.account.clone(), used_pct, resets_at_ms, can_spend: s.blocked.is_none() && used_pct < 100.0 })
        })
        .collect();
    let shares = pool_shares(&pool, now_ms);
    let in_pool: HashMap<&str, &PoolAccount> = pool.iter().map(|a| (a.account.as_str(), a)).collect();
    let rows = pace
        .into_iter()
        .flat_map(|p| &p.open)
        .filter_map(|a| {
            let now = in_pool.get(a.account.as_str())?;
            let share = shares.get(&a.account).unwrap_or(0.0);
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

/// The sessions the accounts' pace holds together: what they may all burn (a
/// full 5-hour window included, its sessions are still alive), over what one
/// session burns. At least one while there is something to spend: the
/// per-account pace stops it in time.
fn session_limit(rows: &HashMap<String, AccountPace>, pool: &[PoolAccount], seats: &[CloudSeat], now_ms: f64) -> Option<CloudSessionLimit> {
    if !pool.iter().any(|a| a.can_spend) {
        return None;
    }
    let all: Vec<PoolAccount> = pool.iter().map(|a| PoolAccount { can_spend: true, ..a.clone() }).collect();
    let total = pool_shares(&all, now_ms).total();
    let (mut burnt, mut burners) = (0.0, 0.0);
    for s in seats {
        let rate = rows.get(&s.account).map_or(0.0, |r| r.rate_per_hour);
        let old = s.live - s.young;
        if old > 0.0 && rate > 0.0 {
            burnt += rate;
            burners += old;
        }
    }
    let cost = if burners > 0.0 {
        (burnt / burners).clamp(SESSION_COST_BOUNDS.0, SESSION_COST_BOUNDS.1)
    } else {
        PRUDENT_SESSION_COST
    };
    let sessions = if total > 0.0 { (total / cost + 1e-6).floor().max(1.0) } else { 0.0 };
    let reason = format!(
        "il ritmo regge {} sessioni: {} punti all'ora su tutti gli account, {} a sessione ({})", // allow-italian: text a person reads
        number(sessions),
        number(js::round1(total)),
        number(js::round1(cost)),
        if burners > 0.0 { "misurati" } else { "valore prudente" },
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
pub fn choose_cloud_seats(pace: Option<&CloudPace>, seats: &[CloudSeat], now_ms: f64) -> CloudChoice {
    let (rows, shares, pool) = rows_with_read_resets(pace, seats, now_ms);
    let cost = seats
        .iter()
        .filter_map(|s| {
            let rate = rows.get(&s.account).map_or(0.0, |r| r.rate_per_hour);
            let old = s.live - s.young;
            (old > 0.0 && rate > 0.0).then(|| rate / old)
        })
        .reduce(f64::min);
    let mut usable: Vec<Candidate<'_>> = seats
        .iter()
        .filter(|s| s.blocked.is_none())
        .map(|seat| {
            let row = rows.get(&seat.account);
            let known = if row.is_some() { 2 } else { u8::from(seat.seven_day.is_some()) };
            let used = row.map_or(0.0, |r| r.used_pct).max(seat.seven_day.unwrap_or(0.0));
            let reset = seat.week_resets_at_ms.or_else(|| row.and_then(|r| r.resets_at_ms));
            let hours = reset.filter(|r| *r > now_ms).map_or(WEEK_HOURS, |r| ((r - now_ms) / HOUR_MS).max(1.0));
            let room = if known > 0 { (100.0 - used).max(0.0) / hours / (1.0 + seat.live) } else { 0.0 };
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
                        && row.rate_per_hour + (seat.young + 1.0) * cost > row.allowed_per_hour + PACE_SLACK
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
    CloudChoice { open: names(false), over: names(true), held, limit: session_limit(&rows, &pool, seats, now_ms) }
}

/// The accounts a launch may try, best first.
pub fn cloud_launch_accounts(pace: Option<&CloudPace>, seats: &[CloudSeat], priority: Option<f64>, is_client: bool, now_ms: f64) -> Vec<String> {
    let mut c = choose_cloud_seats(pace, seats, now_ms);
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
pub fn cloud_hold_reason(pace: Option<&CloudPace>, seats: &[CloudSeat], now_ms: f64, clock: &dyn DeviceClock) -> Option<String> {
    if seats.is_empty() {
        return pace.filter(|p| p.over).map(pace_wait_reason);
    }
    let usable: Vec<&CloudSeat> = seats.iter().filter(|s| !s.blocked.as_ref().is_some_and(|b| b.unpaid)).collect();
    if !usable.is_empty() && usable.iter().all(|s| s.blocked.as_ref().is_some_and(|b| b.repo)) {
        return None;
    }
    let c = choose_cloud_seats(pace, seats, now_ms);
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

pub fn read_cloud_pace(now_ms: f64, file: &Path) -> Option<CloudPace> {
    read_history(file).map(|samples| cloud_pace(&samples, now_ms))
}

type SeatsNow = Box<dyn Fn(Option<&str>) -> Vec<CloudSeat> + Send>;

/// The brake with its short caches: the pace for a minute, the seats for two seconds.
pub struct CloudPaceBrake {
    file: PathBuf,
    cached: Option<(f64, Option<CloudPace>)>,
    seats_now: SeatsNow,
    seats: HashMap<Option<String>, (f64, Vec<CloudSeat>)>,
}

impl CloudPaceBrake {
    pub fn new(file: PathBuf) -> Self {
        Self { file, cached: None, seats_now: Box::new(|_| Vec::new()), seats: HashMap::new() }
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
                let pace = read_cloud_pace(now_ms, &self.file);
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
        choose_cloud_seats(pace.as_ref(), &seats, now_ms).limit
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
        cloud_hold_reason(pace.as_ref(), seats, now_ms, clock)
    }
}

/// Rises of the quota between two instants (shared with the points per person).
pub fn quota_points(samples: &[QuotaSample], since_ms: f64, until_ms: f64) -> Map<String, Value> {
    points_per_hour(samples, since_ms, until_ms).entries().iter().map(|(h, p)| (number(*h), num(*p))).collect()
}

// ── cloud-quota ──

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudQuota {
    Ok,
    Over,
    Unknown,
}

impl CloudQuota {
    pub fn as_str(self) -> &'static str {
        match self {
            CloudQuota::Ok => "ok",
            CloudQuota::Over => "over",
            CloudQuota::Unknown => "unknown",
        }
    }
}

pub const CLOUD_QUOTA_REFRESH_MS: f64 = 60_000.0;
pub const CLOUD_QUOTA_MAX_AGE_MS: f64 = 5.0 * 60_000.0;

/// The verdict's JSON (`{ok:true}` or `{ok:false}`); anything else is unknown.
pub fn parse_cloud_quota(stdout: &str) -> CloudQuota {
    match js::parse_json(stdout).as_ref().map(|v| &v["ok"]) {
        Some(Value::Bool(true)) => CloudQuota::Ok,
        Some(Value::Bool(false)) => CloudQuota::Over,
        _ => CloudQuota::Unknown,
    }
}

/// Runs `<bin> --cloud-quota` for at most 15 seconds; `None` when it failed.
fn run_placement(bin: &Path) -> Option<String> {
    let mut child = std::process::Command::new(bin)
        .arg("--cloud-quota")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut pipe = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        // `execFile` keeps at most 1 MB of output.
        pipe.by_ref().take(1 << 20).read_to_end(&mut out).map(|_| out)
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() < Duration::from_secs(15) => std::thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    let out = reader.join().ok()?.ok()?;
    status.success().then(|| String::from_utf8_lossy(&out).into_owned())
}

#[derive(Default)]
struct QuotaState {
    last: Option<(f64, CloudQuota)>,
    asked_at: Option<f64>,
    pending: bool,
}

/// Answers from the cache at once and refreshes it on a thread of its own.
pub struct CloudQuotaReader {
    bin: PathBuf,
    state: Arc<Mutex<QuotaState>>,
}

impl CloudQuotaReader {
    pub fn new(bin: PathBuf) -> Self {
        Self { bin, state: Arc::default() }
    }

    /// `TOPICS_PLACEMENT_BIN` (the caller reads it), otherwise the hub's tool.
    pub fn default_bin(overridden: Option<&str>, home: &Path) -> PathBuf {
        overridden.map_or_else(
            || [".claude", "jarvis", "tools", "usage-hub", "bin", "placement"].iter().fold(home.to_path_buf(), |p, s| p.join(s)),
            PathBuf::from,
        )
    }

    pub fn read(&self) -> CloudQuota {
        let now = js::now_ms();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.pending && state.asked_at.is_none_or(|at| now - at >= CLOUD_QUOTA_REFRESH_MS) {
            state.pending = true;
            state.asked_at = Some(now);
            let (bin, shared) = (self.bin.clone(), self.state.clone());
            std::thread::spawn(move || {
                let value = run_placement(&bin).map_or(CloudQuota::Unknown, |out| parse_cloud_quota(&out));
                let mut state = shared.lock().unwrap_or_else(|e| e.into_inner());
                state.pending = false;
                state.last = Some((js::now_ms(), value));
            });
        }
        match state.last {
            Some((at, value)) if now - at <= CLOUD_QUOTA_MAX_AGE_MS => value,
            _ => CloudQuota::Unknown,
        }
    }
}

// ── cloud-weekly-limit ──

/// The key of this wall in the provider-hold memo.
pub const CLOUD_HOLD_KEY: &str = "claude-cloud";
pub const CLOUD_WEEKLY_LIMIT_FALLBACK_MS: f64 = 60.0 * 60_000.0;

static MARKER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)you.ve hit your (?:weekly|monthly spend) limit").ok());
static RESETS_AT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)resets\s+([A-Za-z]+)\s+([0-9]{1,2})(?:st|nd|rd|th)?(?:,?\s+([0-9]{4}))?(?:,?\s+(?:at\s+)?([0-9]{1,2})(?::([0-9]{2}))?\s*([ap]m))?\s*(?:\(([^)]*)\))?",
    )
    .ok()
});

/// `(until_ms, reason)` when the message is the weekly-limit wall.
pub fn parse_cloud_weekly_limit(message: &str, now_ms: f64) -> Option<(f64, &'static str)> {
    if !MARKER.as_ref()?.is_match(message) {
        return None;
    }
    let reason = "Claude cloud weekly limit reached";
    let fallback = Some((now_ms + CLOUD_WEEKLY_LIMIT_FALLBACK_MS, reason));
    let Some(m) = RESETS_AT.as_ref()?.captures(message) else { return fallback };
    let name: String = m[1].chars().take(3).collect::<String>().to_ascii_lowercase();
    let month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].iter().position(|n| *n == name);
    let zone = m.get(7).map(|z| z.as_str()).filter(|z| !z.is_empty());
    let Some(month) = month else { return fallback };
    if zone.is_some_and(|z| !z.trim().eq_ignore_ascii_case("utc")) {
        return fallback;
    }
    let number_at = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<i64>().ok());
    let day = number_at(2).unwrap_or(0);
    let hour = number_at(4).map_or(0, |h| h % 12 + if m.get(6).is_some_and(|g| g.as_str().eq_ignore_ascii_case("pm")) { 12 } else { 0 });
    let minute = number_at(5).unwrap_or(0);
    let at = |year: i64| js::utc_ms(year, month as u32, day, hour, minute);
    let this_year = Utc.timestamp_millis_opt(now_ms as i64).single().map_or(1970, |t| i64::from(t.year()));
    let year = number_at(3);
    let mut until = at(year.unwrap_or(this_year));
    if year.is_none() && until.is_some_and(|u| u <= now_ms) {
        until = at(this_year + 1);
    }
    match until {
        Some(until) if until > now_ms => Some((until, reason)),
        _ => fallback,
    }
}

#[cfg(test)]
#[path = "cloud_tests.rs"]
mod tests;
