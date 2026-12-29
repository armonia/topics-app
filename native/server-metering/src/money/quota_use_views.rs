//! The four views, the week and the pace of `server/usage/quota-use.ts`, read
//! from the days already counted.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use topics_server_shared::server::device_time_zone::start_of_day_ms;

use super::history::{QuotaRise, HOUR_MS};
use super::js::{self, filled, num};
use super::quota_use_days::DayBook;

const PACE_MIN_HOURS: usize = 12;
const PACE_MAX_AGE_MS: f64 = 60.0 * 60_000.0;
const TOP_PARTS: usize = 3;
const TOP_CHATS: usize = 5;
const DAY_MS: f64 = 24.0 * HOUR_MS;

pub(super) fn hour_of(ms: f64) -> i64 {
    (ms / HOUR_MS).floor() as i64
}

fn milli(x: f64) -> f64 {
    js::round(x * 1000.0) / 1000.0
}

/// Values remembered in the order their keys first appear (a JS `Map`).
pub(super) struct Ordered<T> {
    at: HashMap<String, usize>,
    pub(super) items: Vec<T>,
}

impl<T> Default for Ordered<T> {
    fn default() -> Self {
        Self { at: HashMap::new(), items: Vec::new() }
    }
}

impl<T> Ordered<T> {
    pub(super) fn entry(&mut self, key: String, make: impl FnOnce() -> T) -> &mut T {
        let at = *self.at.entry(key).or_insert_with(|| {
            self.items.push(make());
            self.items.len() - 1
        });
        &mut self.items[at]
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum RowKind {
    Item,
    Unnamed,
    Unseen,
}

impl RowKind {
    fn wire(self) -> &'static str {
        match self {
            RowKind::Item => "item",
            RowKind::Unnamed => "none",
            RowKind::Unseen => "unseen",
        }
    }
    fn of(named: bool) -> Self {
        if named {
            RowKind::Item
        } else {
            RowKind::Unnamed
        }
    }
}

struct Tally {
    key: Option<String>,
    kind: &'static str,
    name: String,
    points: f64,
}

struct Group {
    kind: RowKind,
    key: Option<String>,
    name: String,
    points: f64,
    calls: Option<f64>,
    last_at_ms: Option<f64>,
    parts: Ordered<Tally>,
    chats: Ordered<(String, f64)>,
}

impl Group {
    fn put(&mut self, id: &str, kind: &'static str, key: Option<&str>, name: &str, points: f64) {
        let t = self.parts.entry(id.to_string(), || Tally { key: key.map(str::to_string), kind, name: name.to_string(), points: 0.0 });
        t.points += points;
    }

    fn seen_at(&mut self, ms: f64) {
        self.last_at_ms = Some(self.last_at_ms.unwrap_or(0.0).max(ms));
    }
}

/// Points downwards, then the key as JS compares strings.
fn by_points(a: (f64, Option<&str>), b: (f64, Option<&str>)) -> Ordering {
    b.0.partial_cmp(&a.0)
        .unwrap_or(Ordering::Equal)
        .then_with(|| a.1.unwrap_or("").encode_utf16().cmp(b.1.unwrap_or("").encode_utf16()))
}

/// `wholeShares`: whole numbers that add up to the rounded total.
fn whole_shares(values: &[f64], total: f64) -> Vec<f64> {
    let mut out: Vec<f64> = values.iter().map(|v| v.floor()).collect();
    let mut order: Vec<usize> = (0..values.len()).collect();
    let rest = |i: usize| values[i] - values[i].floor();
    order.sort_by(|a, b| rest(*b).partial_cmp(&rest(*a)).unwrap_or(Ordering::Equal).then(a.cmp(b)));
    let mut missing = js::round(total) - out.iter().fold(0.0, |s, v| s + v);
    let mut k = 0;
    while missing > 0.0 && !order.is_empty() {
        out[order[k]] += 1.0;
        k = (k + 1) % order.len();
        missing -= 1.0;
    }
    out
}

/// The heaviest parts and one `rest`, adding up to the row.
fn parts_of(list: &[Tally], share: f64) -> Vec<Value> {
    let kept = if list.len() <= TOP_PARTS + 1 { list.len() } else { TOP_PARTS };
    let mut all: Vec<(&str, Option<&str>, &str, f64, usize)> =
        list[..kept].iter().map(|p| (p.kind, p.key.as_deref(), p.name.as_str(), p.points, 1)).collect();
    if kept < list.len() {
        all.push(("rest", None, "", list[kept..].iter().fold(0.0, |s, p| s + p.points), list.len() - kept));
    }
    let shares = whole_shares(&all.iter().map(|p| p.3 * 1000.0).collect::<Vec<_>>(), share);
    all.iter()
        .zip(shares)
        .map(|((kind, key, name, _, count), s)| json!({"kind": kind, "key": key, "name": name, "points": num(s / 1000.0), "count": count}))
        .collect()
}

/// `order`: the fixed order of the part kinds; empty sorts by weight.
fn rows(view: Ordered<Group>, total: f64, titles: &HashMap<String, String>, order: &[&str]) -> Vec<Value> {
    let mut groups = view.items;
    // Named rows by weight, then what has no name, then what nobody saw.
    groups.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| by_points((a.points, a.key.as_deref()), (b.points, b.key.as_deref()))));
    let shares = whole_shares(&groups.iter().map(|g| g.points * 1000.0).collect::<Vec<_>>(), total * 1000.0);
    groups
        .into_iter()
        .zip(shares)
        .filter(|(_, share)| *share != 0.0)
        .map(|(g, share)| {
            let mut parts = g.parts.items;
            if order.is_empty() {
                parts.sort_by(|a, b| by_points((a.points, a.key.as_deref()), (b.points, b.key.as_deref())));
            } else {
                parts.sort_by_key(|p| order.iter().position(|k| *k == p.kind));
            }
            let mut chats = g.chats.items;
            chats.sort_by(|a, b| by_points((a.1, Some(&a.0)), (b.1, Some(&b.0))));
            let chats: Vec<Value> = chats
                .iter()
                .take(TOP_CHATS)
                .map(|(id, points)| json!({"topicId": id, "title": titles.get(id).map_or("", String::as_str), "points": num(milli(*points))}))
                .collect();
            json!({
                "kind": g.kind.wire(), "key": g.key, "name": g.name, "points": num(share / 1000.0), "parts": parts_of(&parts, share),
                "lastAtMs": g.last_at_ms.map(num), "calls": g.calls.map(num), "chats": chats,
            })
        })
        .collect()
}

pub(super) struct Names {
    pub(super) people: HashMap<String, String>,
    pub(super) chats: HashMap<String, String>,
}

fn group<'a>(view: &'a mut Ordered<Group>, kind: RowKind, key: Option<&str>, name: &str, calls: Option<f64>) -> &'a mut Group {
    let id = format!("{}\u{0}{}", kind.wire(), key.unwrap_or(""));
    view.entry(id, || Group {
        kind,
        key: key.map(str::to_string),
        name: name.to_string(),
        points: 0.0,
        calls,
        last_at_ms: None,
        parts: Ordered::default(),
        chats: Ordered::default(),
    })
}

/// `days`, `sinceMs`, `total` and `views` of one window.
pub(super) fn read_window(days: usize, since_ms: i64, until_ms: i64, books: &[&DayBook], rises: &[QuotaRise], names: &Names) -> Value {
    let [mut projects, mut accounts, mut models, mut people]: [Ordered<Group>; 4] = Default::default();
    let last_resets: HashMap<&str, u32> = rises.iter().map(|r| (r.account.as_str(), r.resets)).collect();
    let mut total = 0.0;
    for r in rises {
        if hour_of(r.t_ms) < hour_of(since_ms as f64) || hour_of(r.t_ms) >= hour_of(until_ms as f64) {
            continue;
        }
        total += r.points;
        let g = group(&mut accounts, RowKind::Item, Some(&r.account), &r.account, None);
        g.points += r.points;
        g.seen_at(r.t_ms);
        let kind = if last_resets.get(r.account.as_str()) == Some(&r.resets) { "current" } else { "before" };
        g.put(kind, kind, None, "", r.points);
    }
    for book in books {
        for c in &book.cells {
            let add = |g: &mut Group| {
                g.points += c.points;
                g.calls = Some(g.calls.unwrap_or(0.0) + c.calls);
                g.seen_at(c.last_at_ms);
            };
            let project_id = filled(c.project.as_deref());
            let project = group(&mut projects, RowKind::of(project_id.is_some()), c.project.as_deref(), &c.project_name, Some(0.0));
            add(project);
            let by = if c.hand { "hand" } else { "auto" };
            project.put(by, by, None, "", c.points);
            if let (Some(chat), Some(_)) = (filled(c.chat.as_deref()), project_id) {
                project.chats.entry(chat.to_string(), || (chat.to_string(), 0.0)).1 += c.points;
            }
            let model_name = c.model.as_deref();
            let model = group(&mut models, RowKind::of(filled(model_name).is_some()), model_name, model_name.unwrap_or(""), Some(0.0));
            add(model);
            let of_project = if project_id.is_some() { "project" } else { "none" };
            model.put(c.project.as_deref().unwrap_or(""), of_project, c.project.as_deref(), &c.project_name, c.points);
            let person_id = filled(c.person.as_deref());
            let person_name = person_id.map_or("", |p| names.people.get(p).map_or(p, String::as_str));
            let person = group(&mut people, RowKind::of(person_id.is_some()), c.person.as_deref(), person_name, Some(0.0));
            add(person);
            let request = c.request.as_deref().unwrap_or(&c.request_text);
            let of_request = if request.is_empty() { "none" } else { "request" };
            person.put(request, of_request, c.request.as_deref(), &c.request_text, c.points);
        }
        if book.unseen <= 0.0 {
            continue;
        }
        for view in [&mut projects, &mut models, &mut people] {
            let g = group(view, RowKind::Unseen, None, "", None);
            g.points += book.unseen;
            g.seen_at(book.unseen_last_ms.unwrap_or(0.0));
        }
    }
    json!({
        "days": days, "sinceMs": since_ms, "total": num(milli(total)),
        "views": {
            "project": rows(projects, total, &names.chats, &["auto", "hand"]),
            "account": rows(accounts, total, &names.chats, &["current", "before"]),
            "model": rows(models, total, &names.chats, &[]),
            "person": rows(people, total, &names.chats, &[]),
        },
    })
}

/// The last seven days, each against the same day of the four weeks before.
pub(super) fn week_of(now: i64, zone: &str, rises: &[QuotaRise], reads: &[f64]) -> Result<Vec<Value>, String> {
    let between = |from: f64, to: f64| rises.iter().fold(0.0, |s, r| if r.t_ms >= from && r.t_ms < to { s + r.points } else { s });
    let start = |back: i64| start_of_day_ms(now, back, zone).map(|ms| ms as f64);
    (0..7)
        .map(|i| {
            let back = 6 - i;
            let day_ms = start(back)?;
            let end = if back == 0 { now as f64 + 1.0 } else { start(back - 1)? };
            let mut past = Vec::new();
            for week in 1..=4 {
                let from = start(back + 7 * week)?;
                let to = if back == 0 { from + (now as f64 - day_ms) } else { start(back - 1 + 7 * week)? };
                // A day nobody read, or cut by the first reading, says nothing about what is usual.
                if reads.first().is_none_or(|first| *first > from) || !reads.iter().any(|t| *t >= from && *t < from + DAY_MS) {
                    continue;
                }
                past.push(between(from, to));
            }
            let mean = (!past.is_empty()).then(|| past.iter().fold(0.0, |s, v| s + v) / past.len() as f64);
            Ok(json!({"dayMs": num(day_ms), "used": num(milli(between(day_ms, end))), "usual": mean.map(|m| num(milli(m))), "weeks": past.len()}))
        })
        .collect()
}

pub(super) fn pace_of(now: f64, rises: &[QuotaRise], reads: &[f64]) -> Value {
    let from = now - DAY_MS;
    let points = rises.iter().fold(0.0, |s, r| if r.t_ms > from { s + r.points } else { s });
    let hours_read = reads.iter().filter(|t| **t > from && **t <= now).map(|t| hour_of(*t)).collect::<HashSet<_>>().len();
    let last = reads.last().copied();
    json!({
        "pointsPerHour": num(milli(points / 24.0)), "hoursRead": hours_read, "lastReadMs": last.map(num),
        "reliable": hours_read >= PACE_MIN_HOURS && last.is_some_and(|l| now - l <= PACE_MAX_AGE_MS),
    })
}
