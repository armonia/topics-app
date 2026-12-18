//! Porting di src/route.mjs (chi esegue un compito delegato) e di projectFor di src/live.mjs.
//! Il decisore in rete (Groq, Jev) non è qui: lo passa chi chiama come `Classify`; se cade decidono le regole.
use crate::conf::RouteConf;
use crate::js::{self, Obj, get, is_str, num, nullish, or, to_str, truthy};
use crate::pacing::{GateOpts, gate};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::OnceLock;

fn re(cell: &'static OnceLock<Regex>, src: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(src).expect("regex"))
}
// \b, \w e \d di JS sono ASCII: qui (?-u:\b) e classi esplicite
fn personal_data() -> &'static Regex { static C: OnceLock<Regex> = OnceLock::new(); re(&C, r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_-]+\.[A-Za-z0-9_.]+|\+?[0-9][0-9\s]{8,}[0-9]") }
fn home_path() -> &'static Regex { static C: OnceLock<Regex> = OnceLock::new(); re(&C, r"(?:~|/Users/[^/\s]+)/[A-Za-z0-9_.\-/]+") }

/// A task is private unless its project is named as public in the configuration (closed default), or when the text
/// carries personal data (an address, a phone number): then the text never leaves, whatever the project.
pub fn is_private(task: &str, project: &str, conf: &RouteConf) -> bool {
    !conf.is_public(project) || personal_data().is_match(task)
}

pub struct Class {
    pub cls: Value,
    pub tools: Value,
    pub by: Value,
}

pub fn classify_by_rules(task: &str, conf: &RouteConf) -> Class {
    Class {
        cls: Value::from(if conf.taste.is_match(task) { "taste" } else { "mechanical" }),
        tools: Value::Bool(!conf.text_only.is_match(task.trim())),
        by: Value::from("rules"),
    }
}

/// Il decisore: Ok(risposta) o Err(motivo), come classifyChain.
pub type Classify<'a> = &'a dyn Fn(&str) -> Result<Value, String>;

fn merge(mut a: Obj, b: Obj) -> Obj {
    for (k, v) in b {
        a.insert(k, v);
    }
    a
}
fn obj(v: Value) -> Obj {
    v.as_object().cloned().unwrap_or_default()
}

fn comma(v: Option<&Value>) -> String {
    to_str(v).replacen('.', ",", 1)
}

pub fn model_for(g: &Obj, cls: Option<&Value>, rows: &[Obj], project_info: Option<&Value>, tools: bool) -> Obj {
    if !truthy(g.get("go")) {
        return obj(json!({ "model": null, "modelReason": "" }));
    }
    if !is_str(g.get("provider"), "claude") {
        return obj(json!({ "model": g.get("provider").cloned().unwrap_or(Value::Null), "modelReason": "" }));
    }
    if !is_str(cls, "taste") {
        let effort = if tools { "medium" } else { "low" };
        return obj(json!({ "model": "sonnet", "effort": effort, "modelReason": format!("lavoro meccanico su Claude: Sonnet a effort {effort} (Haiku mai da solo)") }));
    }
    let row = rows.iter().find(|r| is_str(r.get("provider"), "claude") && js::strict_eq(r.get("account"), g.get("account")));
    let zero = json!(0);
    let pace = row.and_then(|r| r.get("pace")).filter(|p| !nullish(Some(p))).unwrap_or(&zero);
    let priority = or(get(project_info, "priority"), None).map_or("normale".to_string(), |p| to_str(Some(p)));
    if num(Some(pace)) <= 1.0 {
        return obj(json!({ "model": "opus", "modelReason": format!("gusto con margine: ritmo Claude {} (≤ 1)", comma(Some(pace))) }));
    }
    if priority == "alta" {
        return obj(json!({ "model": "opus", "modelReason": format!("gusto su progetto a priorità alta: Opus anche con ritmo {}", comma(Some(pace))) }));
    }
    // Taste work never drops below Opus: when Claude is braked the gate decides
    // between running and queueing, the model stays Opus.
    obj(json!({ "model": "opus", "modelReason": format!("gusto con Claude frenato: ritmo {} > 1, priorità {priority}; il gusto non scende sotto Opus", comma(Some(pace))) }))
}

fn opts<'a>(now: f64, project: Option<&'a Value>, skip: Vec<String>, overrides: &'a [Value], conf: &'a RouteConf) -> GateOpts<'a> {
    GateOpts { now, reserve: conf.reserves.claude, skip, provider: None, project, overrides, conf }
}

pub fn route_verify(rows: &[Obj], writer: &str, project_info: Option<&Value>, overrides: &[Value], now: f64, conf: &RouteConf) -> Result<Obj, String> {
    let w = writer.to_lowercase();
    let mut parts = w.split(':');
    let wp = parts.next().unwrap_or("").to_string();
    let wm = parts.next();
    let same_claude = wp == "claude" && wm == Some("sonnet");
    let base = obj(json!({ "cls": "verify", "tools": true, "by": "forced", "gateClass": "massivo", "writer": if writer.is_empty() { Value::Null } else { Value::from(writer) } }));
    if !same_claude {
        let g = gate(rows, "massivo", &opts(now, project_info, vec!["free".into(), "muse".into(), "codex".into()], overrides, conf))?;
        if truthy(g.get("go")) {
            return Ok(merge(merge(g, base), obj(json!({ "model": "sonnet", "effort": "high", "modelReason": "verifica su Sonnet 5.5 a high: un modello diverso da chi ha scritto" }))));
        }
    }
    let mut skip: Vec<String> = Vec::new();
    for s in ["free".to_string(), wp, if same_claude { "claude".into() } else { String::new() }] {
        if !s.is_empty() && !skip.contains(&s) {
            skip.push(s);
        }
    }
    let g = gate(rows, "massivo", &opts(now, project_info, skip, overrides, conf))?;
    let m = model_for(&g, Some(&json!("mechanical")), rows, project_info, true);
    Ok(merge(merge(g, m), base))
}

pub struct RouteReq<'a> {
    pub task: &'a str,
    pub project: &'a str,
    pub project_info: Option<&'a Value>,
    pub cls: Option<&'a str>,
    pub writer: &'a str,
    pub overrides: &'a [Value],
    pub conf: &'a RouteConf,
    pub now: f64,
}

pub fn route(rows: &[Obj], q: &RouteReq, classify: Classify) -> Result<Obj, String> {
    let task = q.task;
    if q.cls == Some("verify") {
        return route_verify(rows, q.writer, q.project_info, q.overrides, q.now, q.conf);
    }
    let priv_ = is_private(task, q.project, q.conf);
    let mut c = match q.cls {
        Some(f) if !f.is_empty() => Class { cls: Value::from(f), tools: Value::Bool(true), by: Value::from("forced") },
        _ if priv_ => Class { by: Value::from("rules (dati personali)"), ..classify_by_rules(task, q.conf) },
        _ => match classify(task) {
            Ok(v) => Class { cls: get(Some(&v), "cls").cloned().unwrap_or(Value::Null), tools: get(Some(&v), "tools").cloned().unwrap_or(Value::Null), by: get(Some(&v), "by").cloned().unwrap_or(Value::Null) },
            Err(e) => Class { by: Value::from(format!("rules ({e})")), ..classify_by_rules(task, q.conf) },
        },
    };
    if !truthy(Some(&c.tools)) && q.conf.needs_tools.is_match(task) {
        c = Class { tools: Value::Bool(true), by: Value::from(format!("{}, strumenti dal testo", to_str(Some(&c.by)))), ..c };
    }
    let gate_class = if is_str(Some(&c.cls), "taste") { "gusto" } else { "massivo" };
    // free channels cannot run tools; a private task skips every external provider (the configured list)
    let mut skip: Vec<String> = if truthy(Some(&c.tools)) { vec!["free".to_string()] } else { vec![] };
    if priv_ {
        for p in &q.conf.external {
            if !skip.contains(p) { skip.push(p.clone()); }
        }
    }
    let g = gate(rows, gate_class, &opts(q.now, q.project_info, skip, q.overrides, q.conf))?;
    let m = model_for(&g, Some(&c.cls), rows, q.project_info, truthy(Some(&c.tools)));
    let mut out = merge(g, m);
    out.insert("cls".into(), c.cls);
    out.insert("tools".into(), c.tools);
    out.insert("by".into(), c.by);
    out.insert("gateClass".into(), Value::from(gate_class));
    Ok(out)
}

// ---- projectFor (src/live.mjs) ----
const PRIORITIES: [&str; 3] = ["alta", "normale", "bassa"];

fn encode_path(p: &str, home: &str) -> String {
    let p = match p.strip_prefix('~') {
        Some(rest) if rest.starts_with('/') => format!("{home}{rest}"),
        _ => p.to_string(),
    };
    p.chars().flat_map(|c| {
        let keep = c.is_ascii_alphanumeric();
        std::iter::repeat_n(if keep { c } else { '-' }, if keep { 1 } else { c.len_utf16() })
    }).collect()
}

pub fn project_for(projects: &Value, name: &str, task: &str, priority: Option<&str>, budgets: &Obj, home: &str) -> Value {
    let p = project_of_item(projects, name, task, budgets, home);
    match priority {
        Some(pr) if PRIORITIES.contains(&pr) => {
            let mut o = p.as_object().cloned().unwrap_or_else(|| obj(json!({ "name": name })));
            o.insert("priority".into(), Value::from(pr));
            Value::Object(o)
        }
        _ => p,
    }
}

fn project_of_item(projects: &Value, name: &str, task: &str, budgets: &Obj, home: &str) -> Value {
    let list: &[Value] = projects.as_array().map_or(&[], |v| v);
    let by_name = |n: &str| list.iter().find(|p| is_str(get(Some(p), "name"), n)).cloned();
    let prio_of = |key: &str| -> &'static str {
        let pr = get(budgets.get(key), "priority");
        PRIORITIES.iter().find(|x| is_str(pr, x)).copied().unwrap_or("normale")
    };
    let found = |key: &str| {
        let mut o = by_name(key).and_then(|v| v.as_object().cloned()).unwrap_or_else(|| obj(json!({ "name": key })));
        o.insert("priority".into(), Value::from(prio_of(key)));
        Value::Object(o)
    };
    if truthy(budgets.get(name)) {
        return found(name);
    }
    let hit = |c: &str| -> Option<String> {
        let mut best: Option<(String, usize)> = None;
        for (key, b) in budgets {
            let matches: &[Value] = match or(get(Some(b), "match"), None) { Some(Value::Array(a)) => a, _ => &[] };
            for m in matches {
                if !truthy(Some(m)) { continue; }
                let ms = to_str(Some(m));
                let l = js::len16(&ms);
                if c.contains(&ms) && best.as_ref().is_none_or(|(_, bl)| l > *bl) {
                    best = Some((key.clone(), l));
                }
            }
        }
        best.map(|b| b.0)
    };
    if !name.is_empty() {
        if let Some(k) = hit(name) {
            return found(&k);
        }
    }
    let keys: Vec<String> = home_path().find_iter(task).map(|m| encode_path(m.as_str(), home)).filter(|h| !h.is_empty()).filter_map(|h| hit(&h)).collect();
    if let Some(first) = keys.first() {
        let idx = |k: &str| PRIORITIES.iter().position(|x| *x == prio_of(k)).unwrap_or(usize::MAX);
        let best = keys.iter().skip(1).fold(first.clone(), |a, k| if idx(k) < idx(&a) { k.clone() } else { a });
        return found(&best);
    }
    by_name(name).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: f64 = 86_400_000.0;

    fn rows(now: f64) -> Vec<Obj> {
        let r = json!({ "provider": "claude", "account": "a@example.com", "active": true, "used": 20, "elapsedPct": 50, "pace": 0.4,
            "perDay": 10, "resetsAt": now + 3.5 * DAY, "fiveHour": null, "status": "ok" });
        vec![r.as_object().cloned().unwrap_or_default()]
    }

    fn ask(conf: &RouteConf, project: &str, task: &str, called: &std::cell::Cell<bool>) -> Obj {
        let now = 1_800_000_000_000.0;
        let q = RouteReq { task, project, project_info: None, cls: None, writer: "", overrides: &[], conf, now };
        let decider = |_: &str| { called.set(true); Ok(json!({ "cls": "mechanical", "tools": false, "by": "stub" })) };
        route(&rows(now), &q, &decider).expect("route")
    }

    #[test]
    fn braked_taste_work_never_falls_to_sonnet() {
        let g = obj(json!({ "go": true, "provider": "claude", "account": "a@example.com" }));
        let mut r = rows(1_800_000_000_000.0);
        r[0].insert("pace".to_string(), json!(2.5));
        let m = model_for(&g, Some(&json!("taste")), &r, None, true);
        assert_eq!(m.get("model"), Some(&json!("opus")));
    }

    #[test]
    fn mechanical_work_on_claude_uses_sonnet_for_both_effort_levels() {
        let g = obj(json!({ "go": true, "provider": "claude", "account": "a@example.com" }));
        for (tools, effort) in [(true, "medium"), (false, "low")] {
            let m = model_for(&g, Some(&json!("mechanical")), &[], None, tools);
            assert_eq!(m.get("model"), Some(&json!("sonnet")));
            assert_eq!(m.get("effort"), Some(&json!(effort)));
        }
    }

    #[test]
    fn without_configuration_nothing_goes_to_an_external_provider() {
        let called = std::cell::Cell::new(false);
        // a text-only task that the open ladder would send to the free channels, from a project nobody listed
        for project in ["", "site", "a-project"] {
            let r = ask(&RouteConf::default(), project, "Riassumi questo paragrafo", &called);
            assert_ne!(r.get("provider"), Some(&json!("free")), "project {project:?}");
            assert!(js::to_str(r.get("by")).starts_with("rules"), "the remote decider must not be asked");
        }
        assert!(!called.get(), "the remote decider was asked without configuration");
    }

    #[test]
    fn a_public_project_opens_the_external_route_and_a_private_name_closes_it_again() {
        let open = RouteConf::from_value(&json!({ "publicProjects": ["site"], "privateProjects": ["site-private"], "privateProjectWords": "" }));
        let called = std::cell::Cell::new(false);
        let r = ask(&open, "site", "Riassumi questo paragrafo", &called);
        assert_eq!(r.get("provider"), Some(&json!("free")));
        assert!(called.get());
        called.set(false);
        let r = ask(&open, "site-private", "Riassumi questo paragrafo", &called);
        assert_ne!(r.get("provider"), Some(&json!("free")));
        assert!(!called.get());
        // personal data in the text closes it whatever the project
        let r = ask(&open, "site", "Scrivi a a@example.com il riepilogo", &called);
        assert_ne!(r.get("provider"), Some(&json!("free")));
        assert!(!called.get());
    }
}
