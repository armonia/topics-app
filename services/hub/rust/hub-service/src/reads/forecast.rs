//! `/api/forecast`: per provider, how long the quota lasts at today's pace (port of src/forecast.mjs). The rows come
//! from `hub_core::pacing::build_pace` over the overview, the same input the Node module reads.
use super::clock::wall;
use hub_core::js::{self, Obj, n};
use serde_json::{Map, Value, json};

const DAY: f64 = 86_400_000.0;
const STEP: f64 = 600_000.0;
const WEEK: f64 = 7.0 * DAY;

/// The part of a pace row the forecast reads.
struct Row {
    provider: String,
    account: String,
    unknown: bool,
    used: f64,
    resets_at: f64,
    last24h: f64,
    history: Vec<(f64, f64)>,
    five: Option<(f64, f64)>,
}

fn finite(v: Option<&Value>) -> Option<f64> {
    v.and_then(|x| x.as_f64()).filter(|x| x.is_finite())
}

fn row_of(o: &Obj) -> Row {
    let history = o
        .get("history")
        .and_then(|h| h.as_array())
        .map(|a| a.iter().filter_map(|x| Some((finite(x.get("t"))?, finite(x.get("v"))?))).collect::<Vec<_>>())
        .unwrap_or_default();
    let five = o.get("fiveHour").filter(|f| f.is_object()).map(|f| (js::num(f.get("used")), js::num(f.get("resetsAt"))));
    Row {
        provider: js::to_str(o.get("provider")),
        account: js::to_str(o.get("account")),
        unknown: js::truthy(o.get("unknown")),
        used: js::num(o.get("used")),
        resets_at: js::num(o.get("resetsAt")),
        last24h: if js::truthy(o.get("last24h")) { js::num(o.get("last24h")) } else { 0.0 },
        history,
        five,
    }
}

/// Consumption of an account in [since, now] from its samples ({t in s, v = weekly %}); a drop is a reset.
fn consumed_since(history: &[(f64, f64)], used: f64, since: f64, now: f64) -> f64 {
    let mut h = history.to_vec();
    h.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut pts: Vec<(f64, f64)> = h.iter().map(|(t, v)| (t * 1000.0, *v)).collect();
    pts.push((now, used));
    let mut sum = 0.0;
    for i in 1..pts.len() {
        if pts[i].0 <= since {
            continue;
        }
        sum += if pts[i].1 >= pts[i - 1].1 { pts[i].1 - pts[i - 1].1 } else { pts[i].1 };
    }
    sum
}

/// Pace of the pool in % of one account per day over `days` (cut to the history there is); None under half a day.
fn pool_rate(rows: &[&Row], days: f64, now: f64) -> Option<f64> {
    let first = rows.iter().flat_map(|r| r.history.iter().map(|x| x.0 * 1000.0)).fold(now, f64::min);
    let span = js::min(days * DAY, js::max(now - first, 0.0));
    if span < DAY / 2.0 {
        return None;
    }
    Some(rows.iter().map(|r| consumed_since(&r.history, r.used, now - span, now)).sum::<f64>() / (span / DAY))
}

struct Sim {
    runs_out_at: Option<f64>,
    gap_until: Option<f64>,
    ends: Map<String, Value>,
}

struct Acc<'a> {
    account: &'a str,
    left: f64,
    reset: f64,
    first: f64,
    end: Option<f64>,
}

fn ends_of(accs: &[Acc]) -> Map<String, Value> {
    let mut m = Map::new();
    for a in accs {
        m.insert(a.account.to_string(), a.end.map_or(Value::Null, n));
    }
    m
}

/// Steps of ten minutes, always from the account that resets first; resets refill. A gap is a stretch with no quota.
fn simulate(rows: &[&Row], rate: f64, now: f64, horizon: f64) -> Sim {
    let mut accs: Vec<Acc> = rows
        .iter()
        .map(|r| Acc { account: &r.account, left: js::max(100.0 - r.used, 0.0), reset: r.resets_at, first: r.resets_at, end: None })
        .collect();
    if rate.is_nan() || rate <= 0.0 {
        return Sim { runs_out_at: None, gap_until: None, ends: ends_of(&accs) };
    }
    let (mut runs_out, mut refill): (Option<f64>, Option<f64>) = (None, None);
    let mut t = now;
    while t < horizon {
        for a in accs.iter_mut() {
            if t >= a.reset {
                refill = Some(a.reset);
                a.left = 100.0;
                a.reset += WEEK;
            }
        }
        // the account that resets first among those with quota (stable on ties)
        let mut av: Option<usize> = None;
        for (i, a) in accs.iter().enumerate() {
            if a.left > 0.0 && av.is_none_or(|j| a.reset < accs[j].reset) {
                av = Some(i);
            }
        }
        let Some(i) = av else {
            if runs_out.is_none() {
                runs_out = Some(t);
            }
            t += STEP;
            continue;
        };
        if let Some(r) = runs_out {
            return Sim { runs_out_at: Some(r), gap_until: Some(js::max(refill.unwrap_or(t), r)), ends: ends_of(&accs) };
        }
        accs[i].left -= rate * STEP / DAY;
        if accs[i].left <= 0.0 && accs[i].end.is_none() && t + STEP <= accs[i].first {
            accs[i].end = Some(t + STEP);
        }
        t += STEP;
    }
    Sim { runs_out_at: runs_out, gap_until: runs_out.map(|_| horizon), ends: ends_of(&accs) }
}

fn level_of(s: &Sim) -> i64 {
    match (s.runs_out_at, s.gap_until) {
        (None, _) => 0,
        (Some(a), Some(b)) if b - a < DAY => 1,
        _ => 2,
    }
}

/// «oggi alle 09:44», «domani alle…», «mer alle…», «mer 11/11».
pub fn when(ms: f64, now: f64) -> String {
    let (d, nw) = (wall(ms), wall(now));
    if d.same_day(&nw) {
        return format!("oggi alle {}", d.hm());
    }
    if d.same_day(&wall(now + DAY)) {
        return format!("domani alle {}", d.hm());
    }
    if ms - now < 6.0 * DAY { format!("{} alle {}", d.weekday_short(), d.hm()) } else { format!("{} {}", d.weekday_short(), d.dm()) }
}

pub fn span(ms: f64) -> String {
    let h = js::round(ms / 3_600_000.0);
    if h < 24.0 {
        return format!("{} {}", js::fmt_num(h), if h == 1.0 { "ora" } else { "ore" });
    }
    let (days, rest) = ((h / 24.0).floor(), h % 24.0);
    format!("{} g {}", js::fmt_num(days), if rest != 0.0 { format!("{} h", js::fmt_num(rest)) } else { String::new() }).trim().to_string()
}

fn name_of(id: &str) -> String {
    match id {
        "claude" => "Claude".into(),
        "codex" => "Codex".into(),
        "muse" => "Muse".into(),
        other => other.to_string(),
    }
}

/// One entry per provider: state, ready texts (tray and dashboard read them alike) and the exception for the bar.
pub fn forecast(rows: &[Obj], now: f64) -> Vec<Value> {
    let rows: Vec<Row> = rows.iter().map(row_of).collect();
    let mut ids: Vec<&str> = Vec::new();
    for r in &rows {
        if !ids.contains(&r.provider.as_str()) {
            ids.push(&r.provider);
        }
    }
    let mut out = Vec::new();
    for id in ids {
        let known: Vec<&Row> = rows.iter().filter(|r| r.provider == id && !r.unknown).collect();
        let name = name_of(id);
        if known.is_empty() {
            out.push(json!({ "id": id, "status": "ignota", "right": "quota non letta", "sub": format!("{name} non manda la quota adesso: il lavoro ci va lo stesso"), "exception": null }));
            continue;
        }
        let horizon = known.iter().map(|r| r.resets_at).fold(f64::NEG_INFINITY, js::max);
        let r24 = pool_rate(&known, 1.0, now).unwrap_or_else(|| known.iter().map(|r| r.last24h).sum());
        let r3 = pool_rate(&known, 3.0, now).unwrap_or(r24);
        let s24 = simulate(&known, r24, now, horizon);
        let level = level_of(&s24);
        let count = known.len() as f64;
        let left = known.iter().map(|r| js::max(100.0 - r.used, 0.0)).sum::<f64>() / count;
        let even_left = known.iter().map(|r| js::max(0.0, js::min(100.0, ((r.resets_at - now) / WEEK) * 100.0))).sum::<f64>() / count;
        let accounts = if known.len() > 1 { format!("{} account · ", known.len()) } else { String::new() };
        let rate_text = js::fmt_num(js::round(r24));
        let (right, sub) = match (s24.runs_out_at, s24.gap_until) {
            (Some(out_at), Some(gap)) => (
                format!("{}{}", if out_at - now < DAY { "finisce " } else { "fino a " }, when(out_at, now)),
                format!("{accounts}al ritmo di oggi ({rate_text}% al giorno), poi {} senza, fino a {}", span(gap - out_at), when(gap, now)),
            ),
            _ => ("arriva al reset".to_string(), format!("{accounts}al ritmo di oggi ({rate_text}% al giorno) regge fino al reset, {}", when(horizon, now))),
        };
        // Exception for the bar: only what touches you within 12 hours. The 5-hour window counts when it is full on
        // every account that still has weekly quota.
        let mut exception: Option<(f64, String)> = None;
        let usable: Vec<&&Row> = known.iter().filter(|r| r.used < 100.0).collect();
        let five_full = !usable.is_empty() && usable.iter().all(|r| r.five.is_some_and(|(u, reset)| u >= 95.0 && reset > now));
        if five_full {
            let at = usable.iter().map(|r| r.five.map_or(f64::NAN, |f| f.1)).fold(f64::INFINITY, js::min);
            exception = Some((at, format!("{name} 5 ore piena fino alle {}", wall(at).hm())));
        }
        if let Some(out_at) = s24.runs_out_at
            && out_at - now < 12.0 * 3_600_000.0
            && level > 0
            && exception.as_ref().is_none_or(|e| out_at < e.0)
        {
            exception = Some((out_at, format!("{name} finisce alle {}", wall(out_at).hm())));
        }
        let status = ["ok", "stretto", "corto"][level as usize];
        out.push(json!({
            "id": id, "status": status, "level": level,
            "left": n(js::round(left)), "evenLeft": n(js::round(even_left)),
            "rate24": n(js::round(r24 * 10.0) / 10.0), "rate3": n(js::round(r3 * 10.0) / 10.0),
            "runsOutAt": s24.runs_out_at.map_or(Value::Null, n), "gapUntil": s24.gap_until.map_or(Value::Null, n), "horizon": n(horizon),
            "right": right, "sub": sub,
            "exception": exception.map_or(Value::Null, |(at, t)| json!({ "at": n(at), "text": t })),
            "ends": Value::Object(s24.ends),
        }));
    }
    out
}

/// The sentence at the top of the menu: the nearest thing that touches you, then a reassurance.
pub fn headline(fc: &[Value], now: f64) -> Value {
    let level = |f: &Value| f.get("level").and_then(|l| l.as_i64());
    let id = |f: &Value| f.get("id").and_then(|i| i.as_str()).unwrap_or("").to_string();
    let mut bad: Vec<&Value> = fc.iter().filter(|f| level(f).is_some_and(|l| l > 0)).collect();
    bad.sort_by(|a, b| js::num(a.get("runsOutAt")).total_cmp(&js::num(b.get("runsOutAt"))));
    let ok: Vec<String> = fc.iter().filter(|f| level(f) == Some(0)).map(|f| name_of(&id(f))).collect();
    if bad.is_empty() {
        let sub = if ok.is_empty() { String::new() } else { format!("{} arrivano al reset al ritmo di oggi", ok.join(", ")) };
        return json!({ "title": "Ti basta tutto fino al reset", "sub": sub });
    }
    let first = bad[0];
    let at = js::num(first.get("runsOutAt"));
    let name = name_of(&id(first));
    let title = if at - now < DAY { format!("{name} finisce {}", when(at, now)) } else { format!("{name} regge fino a {}", when(at, now)) };
    let mut rest: Vec<String> = bad.iter().skip(1).map(|f| format!("{} fino a {}", name_of(&id(f)), when(js::num(f.get("runsOutAt")), now))).collect();
    if !ok.is_empty() {
        rest.push(format!("{} ok", ok.join(", ")));
    }
    rest.push("le tue sessioni non si fermano".into());
    json!({ "title": title, "sub": rest.join(" · ") })
}

/// The whole reply of `/api/forecast`.
pub fn reply(rows: &[Obj], now: f64) -> Value {
    let fc = forecast(rows, now);
    json!({ "at": n(now), "headline": headline(&fc, now), "providers": fc })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-11-05T10:00:00Z (Thursday)
    const NOW: f64 = 1_793_872_800_000.0;

    fn row(provider: &str, account: &str, used: f64, resets_in_days: f64, history: Value) -> Obj {
        json!({ "provider": provider, "account": account, "used": used, "resetsAt": NOW + resets_in_days * DAY, "last24h": 0, "history": history, "fiveHour": null })
            .as_object()
            .cloned()
            .unwrap()
    }

    /// Hourly samples over the last two days that climb `per_day` points a day.
    fn samples(per_day: f64, start: f64) -> Value {
        let from = NOW - 2.0 * DAY;
        let mut v = Vec::new();
        let mut t = from;
        while t <= NOW {
            v.push(json!({ "t": (t / 1000.0).floor(), "v": start + (t - from) / DAY * per_day }));
            t += 3_600_000.0;
        }
        Value::Array(v)
    }

    #[test]
    fn calm_pool_reaches_the_reset() {
        let rows = vec![row("claude", "a", 31.0, 6.0, samples(10.0, 11.0))];
        let fc = forecast(&rows, NOW);
        assert_eq!(fc.len(), 1);
        let f = &fc[0];
        assert_eq!((f["status"].as_str(), f["level"].as_i64(), f["right"].as_str()), (Some("ok"), Some(0), Some("arriva al reset")));
        assert_eq!(f["rate24"], json!(10));
        assert!(f["sub"].as_str().unwrap().starts_with("al ritmo di oggi (10% al giorno) regge fino al reset, "));
        assert!(f["runsOutAt"].is_null() && f["gapUntil"].is_null());
        assert!(f["ends"]["a"].is_null());
    }

    #[test]
    fn fast_pool_runs_dry_and_a_gap_follows() {
        // 60% used, 40 points a day, 5 days to the reset: it ends within two days and stays dry until the reset
        let rows = vec![row("muse", "m", 60.0, 5.0, samples(40.0, -20.0))];
        let fc = forecast(&rows, NOW);
        let f = &fc[0];
        assert_eq!((f["status"].as_str(), f["level"].as_i64()), (Some("corto"), Some(2)));
        let out = f["runsOutAt"].as_f64().unwrap();
        assert!(out > NOW && out - NOW < 2.0 * DAY, "{out}");
        assert_eq!(f["gapUntil"].as_f64().unwrap(), NOW + 5.0 * DAY);
        assert!(f["right"].as_str().unwrap().starts_with("fino a "));
        assert!(f["sub"].as_str().unwrap().contains(" senza, fino a "));
        let h = headline(&fc, NOW);
        assert!(h["title"].as_str().unwrap().starts_with("Muse regge fino a "), "{h}");
        assert!(h["sub"].as_str().unwrap().ends_with("le tue sessioni non si fermano"));
    }

    #[test]
    fn unknown_provider_and_two_accounts() {
        let unknown = json!({ "provider": "codex", "account": "codex", "unknown": true, "used": null, "resetsAt": null, "history": [] }).as_object().cloned().unwrap();
        let rows = vec![unknown, row("claude", "a", 10.0, 6.0, json!([])), row("claude", "b", 20.0, 3.0, json!([]))];
        let fc = forecast(&rows, NOW);
        assert_eq!(fc[0], json!({ "id": "codex", "status": "ignota", "right": "quota non letta", "sub": "Codex non manda la quota adesso: il lavoro ci va lo stesso", "exception": null }));
        // no history: the pace is the sum of the 24 h readings, here zero, so it reaches the reset
        assert_eq!(fc[1]["level"], json!(0));
        assert!(fc[1]["sub"].as_str().unwrap().starts_with("2 account · "));
        assert_eq!(fc[1]["left"], json!(85));
        let h = headline(&fc, NOW);
        assert_eq!(h["title"], json!("Ti basta tutto fino al reset"));
        assert_eq!(h["sub"], json!("Claude arrivano al reset al ritmo di oggi"));
    }

    #[test]
    fn five_hour_window_full_is_the_exception() {
        let mut r = row("claude", "a", 40.0, 6.0, json!([]));
        r.insert("fiveHour".into(), json!({ "used": 97, "resetsAt": NOW + 3_600_000.0 }));
        let fc = forecast(&[r], NOW);
        let e = &fc[0]["exception"];
        assert_eq!(e["at"].as_f64().unwrap(), NOW + 3_600_000.0);
        // l'ora segue il fuso del dispositivo: il valore atteso si legge dallo stesso orologio, la forma del testo è fissa
        assert_eq!(e["text"], json!(format!("Claude 5 ore piena fino alle {}", wall(NOW + 3_600_000.0).hm())));
    }

    #[test]
    fn texts_for_dates_and_spans() {
        // l'ora segue il fuso del dispositivo: il valore atteso si legge dallo stesso orologio, la forma del testo è fissa
        let hm = |ms: f64| wall(ms).hm();
        // un'ora dopo NOW può cadere nel giorno dopo, se il dispositivo è a +13: «oggi» o «domani», mai altro
        let soon = when(NOW + 3_600_000.0, NOW);
        assert!(soon == format!("oggi alle {}", hm(NOW + 3_600_000.0)) || soon == format!("domani alle {}", hm(NOW + 3_600_000.0)), "{soon}");
        assert_eq!(when(NOW + DAY, NOW), format!("domani alle {}", hm(NOW + DAY)));
        assert_eq!(when(NOW + 3.0 * DAY, NOW), format!("{} alle {}", wall(NOW + 3.0 * DAY).weekday_short(), hm(NOW + 3.0 * DAY)));
        assert_eq!(when(NOW + 7.0 * DAY, NOW), format!("gio {}", wall(NOW + 7.0 * DAY).dm()));
        assert_eq!(
            (span(3_600_000.0).as_str(), span(5.0 * 3_600_000.0).as_str(), span(50.0 * 3_600_000.0).as_str(), span(48.0 * 3_600_000.0).as_str()),
            ("1 ora", "5 ore", "2 g 2 h", "2 g")
        );
    }
}
