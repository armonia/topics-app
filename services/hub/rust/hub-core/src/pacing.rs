//! Porting di src/pacing.mjs (buildPace, carryLastReading, gate e i suoi freni). Stesse regole, stesse parole.
use crate::conf::{Reserves, RouteConf};
use crate::js::{self, Obj, get, n, num, nullish, or, round, strict_eq, to_str, truthy};
use serde_json::{Value, json};

const WEEK: f64 = 7.0 * 86_400_000.0;
const FAST: f64 = 1.3;
const FIVE_HOUR_FULL: f64 = 95.0;
const DAY: f64 = 86_400_000.0;
const READ_OPTIONAL: [&str; 2] = ["codex", "muse"];
const CARRY_MS: f64 = 2.0 * 3_600_000.0;
pub const MARGIN_HYSTERESIS: f64 = 1.25;

/// Same order as loginOf in src/pacing.mjs: an unpaid invoice (the hub's `billing` record) wins over the login state.
fn login_of(a: Option<&Value>) -> &'static str {
    if truthy(get(a, "billing")) {
        return "pagamento";
    }
    let s = get(a, "status");
    if js::is_str(s, "error") { "scaduto" } else if js::is_str(s, "off") { "spento" } else { "ok" }
}

fn account_name(a: Option<&Value>) -> Value {
    let v = or(or(or(get(a, "label"), get(a, "email")), get(a, "id")), None);
    v.cloned().unwrap_or_else(|| Value::from("?"))
}

fn arr(v: Option<&Value>) -> &[Value] {
    match v {
        Some(Value::Array(a)) => a,
        _ => &[],
    }
}

fn unknown_row(provider: Value, account: Value, login: Value) -> Obj {
    let v = json!({ "provider": provider, "account": account, "active": true, "login": login, "unknown": true, "used": null, "elapsedPct": null, "pace": null, "perDay": null, "resetsAt": null, "last24h": null, "history": [], "fiveHour": null, "status": "ignota" });
    v.as_object().cloned().unwrap()
}

fn find_quota<'a>(a: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    arr(or(get(a, "quotas"), None)).iter().find(|q| js::is_str(get(Some(q), "key"), key))
}

/// `x ?? y ?? 0` e poi Number().
fn pct(q: Option<&Value>) -> f64 {
    let a = get(q, "usedPct");
    let v = if !nullish(a) { a } else if !nullish(get(q, "pct")) { get(q, "pct") } else { return 0.0 };
    num(v)
}

pub fn build_pace(overview: &Value, now: f64) -> Vec<Obj> {
    let mut rows = Vec::new();
    for p in arr(or(get(Some(overview), "providers"), None)) {
        let p = Some(p);
        let accounts = arr(or(get(p, "accounts"), None));
        let pid = get(p, "id").cloned().unwrap_or(Value::Null);
        if accounts.is_empty() && truthy(get(p, "error")) && READ_OPTIONAL.iter().any(|x| js::is_str(Some(&pid), x)) {
            rows.push(unknown_row(pid.clone(), pid.clone(), Value::Null));
            continue;
        }
        for a in accounts {
            let a = Some(a);
            // Same rule as buildPace in src/pacing.mjs: an account that cannot take work is not capacity.
            if login_of(a) != "ok" {
                continue;
            }
            let week = find_quota(a, "7d");
            let resets = get(week, "resetsAt");
            if week.is_none() || !truthy(resets) || num(resets) * 1000.0 <= now {
                if truthy(get(a, "active")) {
                    rows.push(unknown_row(pid.clone(), account_name(a), Value::from(login_of(a))));
                }
                continue;
            }
            let five = find_quota(a, "5h");
            let used = pct(week);
            let reset_ms = num(resets) * 1000.0;
            let left_ms = js::max(reset_ms - now, 0.0);
            let elapsed = js::min(js::max(1.0 - left_ms / WEEK, 0.0), 1.0);
            let pace = if elapsed >= 0.05 { Some(used / (elapsed * 100.0)) } else { None };
            let days_left = left_ms / 86_400_000.0;
            let history = or(get(week, "history"), None).cloned().unwrap_or_else(|| json!([]));
            let observed = get(week, "observedAt");
            let status = if used >= 100.0 { "esaurito" } else if pace.is_some_and(|p| p > FAST) { "veloce" } else { "ok" };
            let mut r = Obj::new();
            r.insert("provider".into(), pid.clone());
            r.insert("account".into(), account_name(a));
            r.insert("active".into(), Value::Bool(truthy(get(a, "active"))));
            r.insert("login".into(), Value::from(login_of(a)));
            r.insert("used".into(), n(used));
            r.insert("elapsedPct".into(), n(round(elapsed * 100.0)));
            r.insert("pace".into(), pace.map_or(Value::Null, |p| n(round(p * 100.0) / 100.0)));
            r.insert("perDay".into(), n(round(((100.0 - used) / js::max(days_left, 1.0 / 24.0)) * 10.0) / 10.0));
            r.insert("resetsAt".into(), n(reset_ms));
            r.insert("last24h".into(), used_last_24h(get(week, "history"), used, now).map_or(Value::Null, n));
            r.insert("history".into(), history);
            r.insert("fiveHour".into(), match five {
                Some(f) => json!({ "used": n(pct(Some(f))), "resetsAt": n(num(get(Some(f), "resetsAt")) * 1000.0) }),
                None => Value::Null,
            });
            r.insert("status".into(), Value::from(status));
            r.insert("readAt".into(), n(now));
            r.insert("quotaStale".into(), Value::Bool(js::is_str(get(week, "status"), "stale")));
            r.insert("quotaAt".into(), match observed {
                Some(Value::Number(x)) => n(x.as_f64().unwrap_or(f64::NAN) * 1000.0),
                _ => Value::Null,
            });
            r.insert("note".into(), or(get(a, "note"), None).cloned().unwrap_or(Value::Null));
            rows.push(r);
        }
    }
    rows
}

fn finite_num(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(x)) => x.as_f64().filter(|f| f.is_finite()),
        _ => None,
    }
}

/// Consumo delle ultime 24h dallo storico ({t in secondi, v = % settimanale}).
pub fn used_last_24h(history: Option<&Value>, used: f64, now: f64) -> Option<f64> {
    let mut h: Vec<(f64, f64)> = arr(or(history, None)).iter()
        .filter_map(|x| Some((finite_num(get(Some(x), "t"))?, finite_num(get(Some(x), "v"))?)))
        .collect();
    js::sort_by(&mut h, |a, b| a.0 - b.0);
    let first = *h.first()?;
    let before = h.iter().filter(|x| x.0 * 1000.0 <= now - DAY).next_back();
    let base = before.map_or(first.1, |b| b.1);
    Some(round(js::max(used - if base > used { 0.0 } else { base }, 0.0) * 10.0) / 10.0)
}

pub fn day_ok_at(history: Option<&Value>, used: f64, per_day: f64, now: f64) -> f64 {
    let all = arr(or(history, None));
    let mut h: Vec<&Value> = all.iter().filter(|x| num(get(Some(x), "t")) * 1000.0 > now - DAY).collect();
    js::sort_by(&mut h, |a, b| num(get(Some(a), "t")) - num(get(Some(b), "t")));
    for s in h {
        let st = num(get(Some(s), "t"));
        let mut prev: Vec<&Value> = all.iter().filter(|x| num(get(Some(x), "t")) < st).collect();
        js::sort_by(&mut prev, |a, b| num(get(Some(b), "t")) - num(get(Some(a), "t")));
        let at = st * 1000.0 + DAY;
        let pv = prev.first().map(|p| num(get(Some(p), "v")));
        let base = match pv { Some(v) if v <= used => v, _ => 0.0 };
        if used - base <= per_day {
            return at;
        }
    }
    now + 6.0 * 3_600_000.0
}

pub fn carry_last_reading(rows: Vec<Obj>, last: &[Value], now: f64) -> Vec<Obj> {
    let mut out = rows;
    let mut ids: Vec<Option<&Value>> = Vec::new();
    for r in last {
        let id = get(Some(r), "provider");
        if !ids.iter().any(|x| strict_eq(*x, id)) {
            ids.push(id);
        }
    }
    for id in ids {
        if out.iter().any(|r| strict_eq(r.get("provider"), id) && !truthy(r.get("unknown"))) {
            continue;
        }
        let prev: Vec<&Value> = last.iter().filter(|r| {
            let r = Some(*r);
            strict_eq(get(r, "provider"), id) && !truthy(get(r, "unknown")) && truthy(get(r, "readAt"))
                && now - num(get(r, "readAt")) <= CARRY_MS
                && !(truthy(get(r, "resetsAt")) && num(get(r, "resetsAt")) <= now)
        }).collect();
        if prev.is_empty() {
            continue;
        }
        out.retain(|r| !strict_eq(r.get("provider"), id));
        for r in prev {
            let mut o = r.as_object().cloned().unwrap_or_default();
            o.insert("stale".into(), Value::Bool(true));
            out.push(o);
        }
    }
    out
}

pub fn pace_ok_at(r: &Obj, limit: f64) -> f64 {
    num(r.get("resetsAt")) - WEEK + (num(r.get("used")) / 100.0 / limit) * WEEK
}

pub struct GateOpts<'a> {
    pub now: f64,
    pub reserve: f64,
    pub skip: Vec<String>,
    pub provider: Option<String>,
    pub project: Option<&'a Value>,
    pub overrides: &'a [Value],
    /// Provider order per class and the reserves: from the instance configuration.
    pub conf: &'a RouteConf,
}

#[derive(Clone)]
struct Wait {
    pacing: bool,
    kind: String,
    why: String,
    until: Option<Value>,
    target: Option<Value>,
    provider: String,
    account: Value,
}

struct Block {
    pacing: bool,
    kind: &'static str,
    why: String,
    until: Option<Value>,
    target: Option<Value>,
}

fn obj(v: Value) -> Obj {
    v.as_object().cloned().unwrap_or_default()
}

fn by_margin(mut accounts: Vec<&Obj>) -> Vec<&Obj> {
    let score = |r: &Obj| {
        let pd = r.get("perDay");
        (if nullish(pd) { -1.0 } else { num(pd) }) * if truthy(r.get("active")) { MARGIN_HYSTERESIS } else { 1.0 }
    };
    let reset = |r: &Obj| if nullish(r.get("resetsAt")) { f64::INFINITY } else { num(r.get("resetsAt")) };
    js::sort_by(&mut accounts, |x, y| js::or_cmp(score(y) - score(x), reset(x) - reset(y)));
    accounts
}

fn s1(x: f64) -> String {
    js::fmt_num(x).replacen('.', ",", 1)
}

fn blocker(r: &Obj, cls: &str, now: f64, reserve: f64, rs: &Reserves, priority: &str) -> Option<Block> {
    let used = num(r.get("used"));
    let resets = num(r.get("resetsAt"));
    let fh = r.get("fiveHour");
    let b = |kind, why: String, until: Option<&Value>, target: Option<f64>| Some(Block { pacing: false, kind, why, until: until.cloned(), target: target.map(n) });
    if used >= 100.0 {
        return b("esaurito", "esaurito".into(), r.get("resetsAt"), None);
    }
    if truthy(fh) && num(get(fh, "used")) >= FIVE_HOUR_FULL && num(get(fh, "resetsAt")) > now {
        return b("5h", format!("finestra 5h al {}%", to_str(get(fh, "used"))), get(fh, "resetsAt"), None);
    }
    if cls == "interattivo" {
        return None;
    }
    let provider = r.get("provider");
    if js::is_str(provider, "claude") && 100.0 - used <= reserve {
        return b("riserva", format!("restano {}%, riserva {}% per l'uso interattivo", js::fmt_num(100.0 - used), js::fmt_num(reserve)), r.get("resetsAt"), Some(reserve));
    }
    if js::is_str(provider, "muse") && 100.0 - used <= rs.muse && resets - now >= DAY {
        return b("riserva", format!("restano {}%, riserva {}% per i lavori automatici", js::fmt_num(100.0 - used), js::fmt_num(rs.muse)), r.get("resetsAt"), Some(rs.muse));
    }
    if js::is_str(provider, "codex") && truthy(fh) && 100.0 - num(get(fh, "used")) <= rs.codex_five_hour && num(get(fh, "resetsAt")) > now {
        return b("riserva", format!("finestra 5h al {}%, riserva {}% per le immagini", to_str(get(fh, "used")), js::fmt_num(rs.codex_five_hour)), get(fh, "resetsAt"), Some(rs.codex_five_hour));
    }
    if js::is_str(provider, "codex") && 100.0 - used <= rs.codex_week && resets - now >= DAY {
        return b("riserva", format!("restano {}%, riserva {}% per le immagini", js::fmt_num(100.0 - used), js::fmt_num(rs.codex_week)), r.get("resetsAt"), Some(rs.codex_week));
    }
    if priority == "alta" {
        return None;
    }
    let last_day = resets - now < DAY;
    let limit = match (cls, priority) {
        ("batch", "normale") => Some(1.0),
        ("batch", "bassa") => Some(0.8),
        ("massivo", "normale") => Some(FAST),
        ("massivo", "bassa") => Some(1.0),
        _ => None,
    };
    let pace = r.get("pace");
    if let Some(limit) = limit {
        // `r.pace !== null`: undefined passa, poi NaN > limit è falso
        if !last_day && !matches!(pace, Some(Value::Null)) && num(pace) > limit {
            let why = format!("consuma {} volte il previsto per la settimana (limite {}, priorità {}){}",
                to_str(pace).replacen('.', ",", 1), s1(limit), priority, if cls == "batch" { ", il differibile aspetta" } else { "" });
            return Some(Block { pacing: true, kind: "ritmo", why, until: Some(n(pace_ok_at(r, limit))), target: Some(n(round(used / limit))) });
        }
    }
    let stops = cls == "massivo" || cls == "batch" || (cls == "gusto" && priority == "bassa");
    let l24 = r.get("last24h");
    let per_day = r.get("perDay");
    if stops && !last_day && !nullish(l24) && num(l24) > num(per_day) {
        let why = format!("ultime 24h {}% oltre la quota giornaliera {}%", to_str(l24), to_str(per_day));
        return Some(Block { pacing: true, kind: "giorno", why, until: Some(n(day_ok_at(r.get("history"), used, num(per_day), now))), target: per_day.cloned() });
    }
    None
}

fn reason_for(r: &Obj, now: f64) -> String {
    if truthy(r.get("unknown")) {
        return "quota non letta: si usa, il limite lo fa rispettare il provider".into();
    }
    let last_day = num(r.get("resetsAt")) - now < DAY;
    let pace = r.get("pace");
    format!("{}% usato, {}%/giorno fino al reset{}{}", to_str(r.get("used")), to_str(r.get("perDay")),
        if matches!(pace, Some(Value::Null)) { String::new() } else { format!(", ritmo {}", to_str(pace)) },
        if last_day { ", ultimo giorno: usa-o-perdi" } else { "" })
}

fn over_active(o: &Value, now: f64) -> bool {
    num(get(Some(o), "until")) > now
}

pub fn gate(rows: &[Obj], cls: &str, o: &GateOpts) -> Result<Obj, String> {
    let now = o.now;
    let project = o.project;
    if truthy(project) && cls != "interattivo" && !nullish(get(project, "budgetPct"))
        && num(Some(or(get(project, "claude"), None).unwrap_or(&json!(0)))) >= num(get(project, "budgetPct"))
    {
        let mut claude: Vec<&Obj> = rows.iter().filter(|r| js::is_str(r.get("provider"), "claude")).collect();
        js::sort_by(&mut claude, |x, y| num(x.get("resetsAt")) - num(y.get("resetsAt")));
        let wait = claude.first().map_or(Value::Null, |c| c.get("resetsAt").cloned().unwrap_or(Value::Null));
        return Ok(obj(json!({ "go": false, "provider": null, "account": null,
            "reason": format!("{}: {}% della settimana Claude, budget {}%", to_str(get(project, "name")), to_str(get(project, "claude")), to_str(get(project, "budgetPct"))),
            "waitUntil": wait })));
    }
    if cls == "massivo" || cls == "batch" {
        if let Some(h) = o.overrides.iter().find(|x| truthy(get(Some(x), "hold")) && over_active(x, now)) {
            return Ok(obj(json!({ "go": false, "provider": null, "account": null,
                "reason": format!("lavori in background fermi a mano ({})", to_str(get(Some(h), "reason"))),
                "waitUntil": get(Some(h), "until").cloned().unwrap_or(Value::Null), "hold": true })));
        }
    }
    let Some(base) = o.conf.class_order(cls) else {
        return Err(format!("classe sconosciuta: {cls} (interattivo, gusto, massivo, batch)"));
    };
    let order: Vec<String> = match &o.provider {
        Some(p) if !p.is_empty() => vec![p.clone()],
        _ => base,
    };
    let priority = match or(get(project, "priority"), None) { Some(p) => to_str(Some(p)), None => "normale".into() };
    let mut waits: Vec<Wait> = Vec::new();
    for provider in order.into_iter().filter(|p| !o.skip.contains(p)) {
        if provider == "free" {
            return Ok(obj(json!({ "go": true, "provider": "free", "account": null, "reason": "canali gratis, nessuna quota" })));
        }
        if provider == "claude" && cls != "interattivo" {
            if let Some(soft) = waits.iter().find(|w| w.pacing) {
                return Ok(obj(json!({ "go": true, "provider": soft.provider, "account": soft.account,
                    "reason": format!("sopra ritmo ma senza freno, Claude resta per ultimo: {}", soft.why), "pacedOnly": true })));
            }
        }
        if let Some(sp) = o.overrides.iter().find(|x| truthy(get(Some(x), "exhausted")) && js::is_str(get(Some(x), "provider"), &provider) && over_active(x, now)) {
            waits.push(Wait { pacing: false, kind: "esaurito".into(), why: format!("429 dal provider ({})", to_str(get(Some(sp), "reason"))),
                until: get(Some(sp), "until").cloned(), target: None, provider: provider.clone(), account: Value::from("*") });
            continue;
        }
        // Come in pacing.mjs: un account Claude con la lettura ferma (quotaStale) si salta, perché la sua % è vecchia; se restano
        // solo quelli si usano lo stesso (un guasto di lettura non ferma tutto).
        let all = by_margin(rows.iter().filter(|r| js::is_str(r.get("provider"), &provider)).collect());
        let fresh: Vec<&Obj> = if provider == "claude" { all.iter().copied().filter(|r| !truthy(r.get("quotaStale"))).collect() } else { all.clone() };
        let skipped = !fresh.is_empty() && fresh.len() != all.len();
        if skipped {
            for r in all.iter().filter(|r| truthy(r.get("quotaStale"))) {
                waits.push(Wait { pacing: false, kind: "vecchia".into(), why: "lettura della quota ferma: non si manda lavoro a una percentuale vecchia".into(),
                    until: None, target: None, provider: provider.clone(), account: r.get("account").cloned().unwrap_or(Value::Null) });
            }
        }
        let accounts = if fresh.is_empty() { all } else { fresh };
        for r in accounts {
            let account = r.get("account").cloned().unwrap_or(Value::Null);
            let Some(why) = blocker(r, cls, now, o.reserve, &o.conf.reserves, &priority) else {
                return Ok(obj(json!({ "go": true, "provider": provider, "account": account, "reason": reason_for(r, now) })));
            };
            if why.pacing {
                let ov = o.overrides.iter().find(|x| {
                    let x = Some(*x);
                    !truthy(get(x, "hold")) && !truthy(get(x, "exhausted")) && js::is_str(get(x, "provider"), &provider) && num(get(x, "until")) > now
                        && (!truthy(get(x, "class")) || js::is_str(get(x, "class"), cls))
                });
                if let Some(ov) = ov {
                    return Ok(obj(json!({ "go": true, "provider": provider, "account": account,
                        "reason": format!("{}; freno tolto da override ({})", reason_for(r, now), why.why), "override": ov })));
                }
            }
            waits.push(Wait { pacing: why.pacing, kind: why.kind.into(), why: why.why, until: why.until, target: why.target, provider: provider.clone(), account });
        }
    }
    let mut timed: Vec<&Wait> = waits.iter().filter(|w| truthy(w.until.as_ref())).collect();
    js::sort_by(&mut timed, |x, y| num(x.until.as_ref()) - num(y.until.as_ref()));
    if let Some(soft) = waits.iter().find(|w| w.pacing) {
        return Ok(obj(json!({ "go": true, "provider": soft.provider, "account": soft.account,
            "reason": format!("sopra ritmo ma senza freno: {}", soft.why), "pacedOnly": true })));
    }
    let reason = waits.iter().map(|w| format!("{}/{}: {}", w.provider, to_str(Some(&w.account)), w.why)).collect::<Vec<_>>().join("; ");
    let list: Vec<Value> = waits.iter().map(|w| {
        let mut m = Obj::new();
        m.insert("provider".into(), Value::from(w.provider.clone()));
        m.insert("account".into(), w.account.clone());
        m.insert("kind".into(), Value::from(w.kind.clone()));
        m.insert("why".into(), Value::from(w.why.clone()));
        if let Some(u) = &w.until { m.insert("until".into(), u.clone()); }
        if let Some(t) = w.target.as_ref().filter(|t| !t.is_null()) { m.insert("target".into(), t.clone()); }
        Value::Object(m)
    }).collect();
    Ok(obj(json!({ "go": false, "provider": null, "account": null,
        "reason": if reason.is_empty() { "nessun abbonamento per questa classe".to_string() } else { reason },
        "waitUntil": timed.first().and_then(|w| w.until.clone()).unwrap_or(Value::Null),
        "waits": list })))
}

/// Stato di ogni abbonamento per il lavoro rimandabile: la fonte unica del «frenato» in tray (/api/gates).
pub fn provider_states(rows: &[Obj], now: f64, overrides: &[Value], conf: &RouteConf) -> Obj {
    let mut ids: Vec<String> = Vec::new();
    for r in rows {
        let id = to_str(r.get("provider"));
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let no_hold: Vec<Value> = overrides.iter().filter(|o| !truthy(get(Some(o), "hold"))).cloned().collect();
    let mut out = Obj::new();
    for id in ids {
        let mine: Vec<Obj> = rows.iter().filter(|r| js::is_str(r.get("provider"), &id)).cloned().collect();
        if mine.iter().all(|r| num(r.get("used")) >= 100.0) {
            let first = mine.iter().map(|r| num(r.get("resetsAt"))).fold(f64::INFINITY, f64::min);
            out.insert(id, json!({ "state": "esaurito", "reason": "quota settimanale finita", "waitUntil": n(first) }));
            continue;
        }
        let g = gate(rows, "batch", &GateOpts { now, reserve: conf.reserves.claude, skip: vec![], provider: Some(id.clone()), project: None, overrides: &no_hold, conf }).unwrap_or_default();
        let v = if truthy(g.get("go")) {
            let mut m = obj(json!({ "state": "libero", "reason": g.get("reason").cloned().unwrap_or(Value::Null), "waitUntil": null }));
            if let Some(o) = g.get("override") { m.insert("override".into(), o.clone()); }
            m
        } else {
            let mut m = obj(json!({ "state": "frenato", "reason": g.get("reason").cloned().unwrap_or(Value::Null), "waitUntil": g.get("waitUntil").cloned().unwrap_or(Value::Null) }));
            if let Some(w) = g.get("waits") { m.insert("accounts".into(), w.clone()); }
            m
        };
        out.insert(id, Value::Object(v));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_says_billing_failed_when_the_account_has_a_billing_record() {
        let billing = json!({"status": "error", "billing": {"status": "past_due", "invoiceUrl": "https://claude.ai/settings/billing/o?action=pay_overdue_invoice", "since": 1, "checkedAt": 2}});
        assert_eq!(login_of(Some(&billing)), "pagamento", "billing is checked before status");
        assert_eq!(login_of(Some(&json!({"billing": null, "status": "error"}))), "scaduto");
        assert_eq!(login_of(Some(&json!({"billing": null, "status": "off"}))), "spento");
        assert_eq!(login_of(Some(&json!({"status": "ok"}))), "ok");
        assert_eq!(login_of(None), "ok");
    }

    #[test]
    fn paced_codex_is_chosen_before_claude_in_background() {
        let now = 1_800_000_000_000.0;
        let rows = vec![
            json!({"provider":"codex","account":"codex","used":7,"pace":2.4,"perDay":13,"resetsAt":now + 160.0 * 3_600_000.0}).as_object().unwrap().clone(),
            json!({"provider":"claude","account":"claude3","used":90,"pace":0.44,"perDay":300,"resetsAt":now + 4.0 * 3_600_000.0}).as_object().unwrap().clone(),
        ];
        let conf = RouteConf::default();
        let result = gate(&rows, "massivo", &GateOpts { now, reserve: conf.reserves.claude, skip: vec!["free".into(), "muse".into()], provider: None, project: None, overrides: &[], conf: &conf }).unwrap();
        assert_eq!(result.get("provider"), Some(&json!("codex")));
        assert_eq!(result.get("pacedOnly"), Some(&json!(true)));
    }
}
