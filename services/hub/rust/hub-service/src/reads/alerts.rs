//! `/api/alerts`: the threshold rules that fire on the last report (port of `evaluateRules` in src/alerts.mjs and of the
//! rules `loadConfig` builds from the budgets file). Anything this port does not know how to read the same way returns
//! `None`, and the read goes to the bridge, so a strange file never gives a different answer from the Node one.
use super::clock::{pct_text, wall};
use hub_core::js::{self, n};
use serde_json::{Map, Value, json};
use hub_core::conf::Conf;
use std::path::{Path, PathBuf};

const WEEK: f64 = 7.0 * 86_400_000.0;

fn env_path(var: &str) -> Option<PathBuf> {
    std::env::var(var).ok().filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// `Number(x)` for the budget values: null is 0, a numeric string its value, the rest NaN.
fn number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Number(x)) => x.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) }
        }
        Some(Value::Bool(b)) => f64::from(*b as u8),
        Some(_) => f64::NAN,
    }
}

fn read_json(file: &Path) -> Option<Value> {
    js::parse_json(&std::fs::read_to_string(file).ok()?).ok()
}

/// `{label}: {value}% della settimana, budget {threshold}%[: hint]`
fn budget_message(b: &Value) -> String {
    let label = if js::truthy(b.get("label")) { js::to_str(b.get("label")) } else { "{subject}".to_string() };
    let hint = if js::truthy(b.get("hint")) { format!(": {}", js::to_str(b.get("hint"))) } else { String::new() };
    format!("{label}: {{value}}% della settimana, budget {{threshold}}%{hint}")
}

/// The rules of the instance: the config file's own, then one per project with a budget, then the one for Muse.
/// `None` when a file exists but does not read like the Node loader would read it.
pub fn rules(conf: &Conf) -> Option<Vec<Value>> {
    let candidates = [env_path("USAGE_HUB_CONFIG"), Some(conf.hub_dir.join("config.json")), Some(conf.user_config_file())];
    let mut rules: Vec<Value> = Vec::new();
    if let Some(file) = candidates.into_iter().flatten().find(|f| f.exists()) {
        let cfg = read_json(&file)?;
        if let Some(r) = cfg.get("alerts").filter(|a| js::truthy(Some(a))).and_then(|a| a.get("rules")).filter(|r| js::truthy(Some(r))) {
            rules = r.as_array()?.clone();
        }
    }
    let doc = read_json(&conf.budgets_file());
    if let Some(projects) = doc.as_ref().and_then(|d| d.get("projects")).filter(|p| js::truthy(Some(p))) {
        for (name, b) in projects.as_object()? {
            if !b.is_object() {
                return None;
            }
            rules.retain(|r| !(js::is_str(r.get("scope"), "project") && js::is_str(r.get("project"), name)));
            let mut rule = Map::new();
            rule.insert("scope".into(), json!("project"));
            rule.insert("project".into(), json!(name));
            if let Some(t) = b.get("budgetPct") {
                rule.insert("threshold".into(), t.clone());
            }
            rule.insert("message".into(), json!(budget_message(b).replacen("{subject}", name, 1)));
            rules.push(Value::Object(rule));
        }
    }
    if let Some(m) = doc.as_ref().and_then(|d| d.get("muse")).filter(|m| js::truthy(Some(m))) {
        let pct = number(m.get("budgetPct"));
        if pct.is_finite() {
            let label = if js::truthy(m.get("label")) { js::to_str(m.get("label")) } else { "Muse".to_string() };
            rules.retain(|r| !js::is_str(r.get("scope"), "muse"));
            rules.push(json!({ "scope": "muse", "threshold": n(pct), "message": format!("{label}: {{value}}% della settimana, budget {{threshold}}%") }));
        }
    }
    Some(rules)
}

fn num_of(v: Option<&Value>) -> Option<Option<f64>> {
    match v {
        None | Some(Value::Null) => Some(None),
        Some(Value::Number(x)) => Some(x.as_f64()),
        _ => None,
    }
}

/// The pace alert of Muse: used more than 1.3 times the expected share of the week, plus five points.
fn muse_pace(report: &Value, now: f64) -> Option<Option<Value>> {
    let quota = report.get("muse").and_then(|m| m.get("quota")).filter(|q| js::truthy(Some(q)));
    let (Some(Some(used)), Some(Some(reset_at))) = (num_of(quota.and_then(|q| q.get("weekPct"))).map(|x| x.filter(|v| v.is_finite())), num_of(quota.and_then(|q| q.get("weekResetsAt"))).map(|x| x.filter(|v| v.is_finite()))) else {
        // either value missing or not a number: no alert, unless the value is of a type this port does not read
        let ok = |k: &str| quota.is_none_or(|q| num_of(q.get(k)).is_some());
        return if ok("weekPct") && ok("weekResetsAt") { Some(None) } else { None };
    };
    let expected = (now - (reset_at - WEEK)) / WEEK * 100.0;
    let threshold = expected * 1.3 + 5.0;
    if used <= threshold {
        return Some(None);
    }
    let mut projects: Vec<(Value, f64)> = Vec::new();
    for p in report["muse"].get("projects").and_then(|p| p.as_array()).map(|a| a.as_slice()).unwrap_or(&[]) {
        let share = if js::truthy(p.get("share")) { js::num(p.get("share")) } else { 0.0 };
        projects.push((p.get("name").cloned().unwrap_or(Value::Null), share));
    }
    js::sort_by(&mut projects, |a, b| b.1 - a.1);
    projects.truncate(3);
    let text = if projects.is_empty() {
        "nessun dato".to_string()
    } else {
        projects.iter().map(|(name, share)| format!("{} {}%", if name.is_null() { "undefined".to_string() } else { js::to_str(Some(name)) }, pct_text(share * 100.0))).collect::<Vec<_>>().join(", ")
    };
    let shown = js::round(expected * 10.0) / 10.0;
    let message = format!("Ritmo Muse: usato {}%, atteso {}%; reset {}. Progetti principali: {}.", pct_text(used), pct_text(shown), wall(reset_at).short_stamp(), text);
    Some(Some(json!({
        "id": "muse:pace", "subject": "Muse pace", "source": "ritmo-muse", "kind": "ritmo",
        "value": n(used), "expectedPct": n(shown), "threshold": n(threshold), "week": n(reset_at), "resetAt": n(reset_at),
        "projects": projects.iter().map(|(name, share)| json!({ "name": name, "share": n(*share) })).collect::<Vec<_>>(),
        "message": message,
    })))
}

/// The events that fire on `report`. `now` stands in for `Date.now()` when the report has no valid `at`.
pub fn evaluate(report: &Value, rules: &[Value], now: f64) -> Option<Vec<Value>> {
    let account = report.get("account").filter(|a| a.is_object())?;
    let projects = report.get("projects")?.as_array()?;
    let mut events = Vec::new();
    for r in rules {
        if !r.is_object() {
            return None;
        }
        let scope = r.get("scope");
        let mut week = account.get("weekResetsAt").cloned();
        let (value, subject): (Option<f64>, String);
        if js::is_str(scope, "project") {
            let name = r.get("project");
            value = match projects.iter().find(|p| js::strict_eq(p.get("name"), name)) {
                Some(p) => num_of(p.get("weekPct"))?,
                None => Some(0.0),
            };
            subject = js::to_str(name);
        } else if js::is_str(scope, "muse") {
            let quota = report.get("muse").and_then(|m| m.get("quota")).filter(|q| js::truthy(Some(q)));
            value = match quota {
                Some(q) => num_of(q.get("weekPct"))?,
                None => None,
            };
            subject = "muse 7d".into();
            if let (Some(_), Some(q)) = (value, quota) {
                if js::truthy(q.get("weekResetsAt")) {
                    week = q.get("weekResetsAt").cloned();
                }
            }
        } else if js::is_str(r.get("metric"), "5h") {
            value = num_of(account.get("fiveHourPct"))?;
            subject = "account 5h".into();
        } else {
            value = num_of(account.get("weekPct"))?;
            subject = "account 7d".into();
        }
        let threshold = match r.get("threshold") {
            Some(Value::Number(t)) => t.as_f64().filter(|t| t.is_finite()),
            _ => None,
        };
        let (Some(value), Some(threshold)) = (value, threshold) else { continue };
        if value <= threshold {
            continue;
        }
        let project = js::to_str(r.get("project"));
        let id = if js::truthy(r.get("id")) {
            r.get("id").cloned().unwrap_or(Value::Null)
        } else {
            let tail = if js::truthy(r.get("project")) { project } else if js::truthy(r.get("metric")) { js::to_str(r.get("metric")) } else { "7d".to_string() };
            json!(format!("{}:{}", js::to_str(scope), tail))
        };
        let template = match r.get("message") {
            Some(m) if js::truthy(Some(m)) => m.as_str()?.to_string(),
            _ => "{subject} at {value}% (threshold {threshold}%)".to_string(),
        };
        let message = template.replacen("{subject}", &subject, 1).replacen("{value}", &js::fmt_num(value), 1).replacen("{threshold}", &js::fmt_num(threshold), 1);
        let mut e = Map::new();
        e.insert("id".into(), id);
        e.insert("subject".into(), json!(subject));
        e.insert("source".into(), json!(if js::is_str(scope, "project") { "soglia-progetto" } else { "soglia-account" }));
        e.insert("kind".into(), json!("soglia"));
        e.insert("value".into(), n(value));
        e.insert("threshold".into(), n(threshold));
        if let Some(w) = week.filter(|w| !w.is_null()) {
            e.insert("week".into(), w);
        }
        e.insert("message".into(), json!(message));
        events.push(Value::Object(e));
    }
    let at = report.get("at").and_then(|a| a.as_f64()).filter(|a| a.is_finite()).unwrap_or(now);
    events.extend(muse_pace(report, at)?);
    // The per-subscription pace alerts read `report.pace`, which no report carries today: if one does, the Node code answers.
    if report.get("pace").and_then(|p| p.as_array()).is_some_and(|p| !p.is_empty()) {
        return None;
    }
    Some(events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> Value {
        json!({
            "at": 1_793_872_800_000_i64,
            "account": { "weekPct": 68, "weekResetsAt": 1_794_480_000_000_i64, "fiveHourPct": null, "fiveHourResetsAt": null },
            "projects": [{ "name": "Alfa", "weekPct": 12.5 }, { "name": "Beta", "weekPct": 2 }],
            "muse": { "quota": { "weekPct": 95, "weekResetsAt": 1_794_100_000_000_i64 }, "projects": [{ "name": "Alfa", "share": 0.2 }, { "name": "Beta", "share": 0.65 }, { "name": "Gamma", "share": 0.15 }, { "name": "Delta", "share": 0.01 }] },
        })
    }

    #[test]
    fn project_and_account_rules_fire_over_their_threshold() {
        let rules = vec![
            json!({ "scope": "project", "project": "Alfa", "threshold": 10, "message": "{subject}: {value}% su {threshold}%" }),
            json!({ "scope": "project", "project": "Beta", "threshold": 10, "message": "no" }),
            json!({ "scope": "project", "project": "Mai", "threshold": 0, "message": "no" }),
            json!({ "metric": "5h", "threshold": 1, "message": "no" }),
            json!({ "threshold": 50, "id": "acc", "message": "{subject} {value}" }),
            json!({ "scope": "project", "project": "Alfa", "threshold": "10" }),
        ];
        let ev = evaluate(&report(), &rules, 0.0).unwrap();
        let first = &ev[0];
        assert_eq!(first["id"], json!("project:Alfa"));
        assert_eq!((first["subject"].as_str(), first["source"].as_str(), first["kind"].as_str()), (Some("Alfa"), Some("soglia-progetto"), Some("soglia")));
        assert_eq!(first["message"], json!("Alfa: 12.5% su 10%"));
        assert_eq!(first["week"], json!(1_794_480_000_000_i64));
        assert_eq!(ev[1]["id"], json!("acc"));
        assert_eq!(ev[1]["message"], json!("account 7d 68"));
        assert_eq!(ev[1]["source"], json!("soglia-account"));
        // a threshold that is not a finite number never fires, as in the Node loop; Muse pace comes last
        assert_eq!(ev.iter().filter(|e| e["id"] == json!("project:Alfa")).count(), 1);
        assert_eq!(ev.last().unwrap()["id"], json!("muse:pace"));
    }

    #[test]
    fn muse_pace_alert_has_the_three_biggest_projects_and_the_reset_date() {
        let e = muse_pace(&report(), 1_793_872_800_000.0).unwrap().unwrap();
        assert_eq!(e["subject"], json!("Muse pace"));
        assert_eq!(e["resetAt"], json!(1_794_100_000_000_i64));
        assert_eq!(e["projects"], json!([{ "name": "Beta", "share": 0.65 }, { "name": "Alfa", "share": 0.2 }, { "name": "Gamma", "share": 0.15 }]));
        let m = e["message"].as_str().unwrap();
        assert!(m.starts_with("Ritmo Muse: usato 95%, atteso "), "{m}");
        assert!(m.ends_with("Progetti principali: Beta 65%, Alfa 20%, Gamma 15%."), "{m}");
        assert!(m.contains(&format!("; reset {}.", wall(1_794_100_000_000.0).short_stamp())), "{m}");
        // under the threshold, or with no quota, nothing fires
        let mut calm = report();
        calm["muse"]["quota"]["weekPct"] = json!(1);
        assert_eq!(muse_pace(&calm, 1_793_872_800_000.0), Some(None));
        calm["muse"] = json!({});
        assert_eq!(muse_pace(&calm, 1_793_872_800_000.0), Some(None));
    }

    #[test]
    fn muse_rule_follows_the_quota_and_a_report_that_is_not_readable_goes_to_the_bridge() {
        let rules = vec![json!({ "scope": "muse", "threshold": 50, "message": "{subject} {value}/{threshold}" })];
        let ev = evaluate(&report(), &rules, 0.0).unwrap();
        assert_eq!(ev[0]["message"], json!("muse 7d 95/50"));
        assert_eq!(ev[0]["week"], json!(1_794_100_000_000_i64));
        assert!(evaluate(&json!({ "projects": [] }), &rules, 0.0).is_none());
        let mut with_pace = report();
        with_pace["pace"] = json!([{ "provider": "x" }]);
        assert!(evaluate(&with_pace, &[], 0.0).is_none());
    }

    #[test]
    fn rules_come_from_the_budgets_file_and_the_config() {
        let dir = std::env::temp_dir().join(format!("reads-alerts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".config/claude-usage-hub")).unwrap();
        std::fs::create_dir_all(dir.join("hub")).unwrap();
        std::fs::write(
            dir.join(".config/claude-usage-hub/budgets.json"),
            r#"{"projects":{"Alfa":{"match":["alfa"],"budgetPct":3,"hint":"piano"},"Beta":{"label":"Beta!","match":["b"]}},"muse":{"label":"Muse","budgetPct":80}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("hub/config.json"), r#"{"alerts":{"rules":[{"scope":"project","project":"Alfa","threshold":1,"message":"old"},{"metric":"5h","threshold":90,"message":"m"}]}}"#).unwrap();
        let r = rules(&Conf::under(&dir)).unwrap();
        assert_eq!(r.len(), 4);
        assert_eq!(r[0]["metric"], json!("5h"));
        assert_eq!(r[1], json!({ "scope": "project", "project": "Alfa", "threshold": 3, "message": "Alfa: {value}% della settimana, budget {threshold}%: piano" }));
        assert_eq!(r[2], json!({ "scope": "project", "project": "Beta", "message": "Beta!: {value}% della settimana, budget {threshold}%" }));
        assert_eq!(r[3], json!({ "scope": "muse", "threshold": 80, "message": "Muse: {value}% della settimana, budget {threshold}%" }));
        // a config that does not parse is the Node loader's error: not answered here
        std::fs::write(dir.join("hub/config.json"), "{rotto").unwrap();
        assert!(rules(&Conf::under(&dir)).is_none());
        // no files at all: no rules, and the endpoint still answers
        let empty = std::env::temp_dir().join(format!("reads-alerts-empty-{}", std::process::id()));
        assert_eq!(rules(&Conf::under(&empty)).unwrap(), Vec::<Value>::new());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
