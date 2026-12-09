//! Porting di src/attesa.mjs: registro append-only di «Ti aspetta» (apri / chiudi, chiave, rimando con until).
use crate::js::{self, Obj, get, n, nullish, or, to_str, truthy};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::sync::OnceLock;

pub const TIPI: [&str; 4] = ["decisione", "spesa", "pubblico", "vista"];

fn rows(file: &Path) -> Vec<Value> {
    let Ok(txt) = std::fs::read_to_string(file) else { return vec![] };
    txt.split('\n').filter(|l| !l.trim().is_empty()).filter_map(|l| js::parse_json(l).ok()).collect()
}

/// untilMs: None = null/undefined, Some(NaN) = data illeggibile.
pub fn until_ms(u: Option<&Value>) -> Option<f64> {
    match u {
        None | Some(Value::Null) => None,
        Some(Value::Number(x)) => Some(x.as_f64().unwrap_or(f64::NAN)),
        Some(v) => Some(js::date_parse(&to_str(Some(v)))),
    }
}

// chiave di una Map JS: undefined resta distinto da ogni valore JSON
fn map_key(v: Option<&Value>) -> String {
    v.map_or_else(|| "undefined".into(), |x| x.to_string())
}

struct Closure {
    until: Option<f64>,
}

fn closures(all: &[Value]) -> HashMap<String, Closure> {
    let mut m = HashMap::new();
    for r in all {
        if !js::is_str(get(Some(r), "kind"), "chiudi") {
            continue;
        }
        m.insert(map_key(get(Some(r), "ref")), Closure { until: until_ms(get(Some(r), "until")) });
    }
    m
}

fn holds(c: Option<&Closure>, now: f64) -> bool {
    c.is_some_and(|c| c.until.is_none_or(|u| u > now))
}

/// byUrgency: prima chi scade, poi chi aspetta da più tempo.
pub fn by_urgency(a: &Value, b: &Value) -> f64 {
    let due = |x: &Value| { let d = get(Some(x), "due"); if nullish(d) { f64::INFINITY } else { js::num(d) } };
    js::or_cmp(due(a) - due(b), js::num(get(Some(a), "at")) - js::num(get(Some(b), "at")))
}

pub fn read_attesa(file: &Path, now: f64) -> Vec<Value> {
    let all = rows(file);
    let closed = closures(&all);
    let mut out: Vec<Value> = all.iter()
        .filter(|r| js::is_str(get(Some(r), "kind"), "apri") && !holds(closed.get(&map_key(get(Some(r), "id"))), now))
        .map(|r| {
            let r = Some(r);
            let mut o = Obj::new();
            let mut put = |k: &str, v: Option<&Value>| { if let Some(v) = v { o.insert(k.into(), v.clone()); } };
            put("id", get(r, "id"));
            put("tipo", get(r, "tipo"));
            put("title", get(r, "title"));
            put("why", Some(or(get(r, "why"), None).unwrap_or(&json!(""))));
            put("link", Some(or(get(r, "link"), None).unwrap_or(&Value::Null)));
            put("from", Some(or(get(r, "from"), None).unwrap_or(&json!(""))));
            put("at", get(r, "at"));
            if !nullish(get(r, "due")) { put("due", get(r, "due")); }
            if truthy(get(r, "key")) { put("key", get(r, "key")); }
            Value::Object(o)
        })
        .collect();
    js::sort_by(&mut out, by_urgency);
    out
}

pub fn validate(b: &Value) -> Option<String> {
    let g = |k| get(Some(b), k);
    if js::is_str(g("kind"), "chiudi") {
        if !truthy(g("ref")) {
            return Some("manca ref della voce da chiudere".into());
        }
        return if until_ms(g("until")).is_some_and(f64::is_nan) { Some("until non è una data".into()) } else { None };
    }
    if !TIPI.iter().any(|t| js::is_str(g("tipo"), t)) {
        return Some(format!("tipo: {}", TIPI.join(", ")));
    }
    if !truthy(g("title")) || !matches!(g("title"), Some(Value::String(_))) {
        return Some("manca title".into());
    }
    if !nullish(g("due")) && until_ms(g("due")).is_some_and(f64::is_nan) {
        return Some("due non è una data".into());
    }
    static LINK: OnceLock<Regex> = OnceLock::new();
    let link = LINK.get_or_init(|| Regex::new(r"^(https?://|#|claude://)").unwrap());
    if truthy(g("link")) && !link.is_match(&to_str(g("link"))) {
        return Some("link: http(s), #pagina o claude://".into());
    }
    None
}

const WHY_MAX: usize = 1500;

fn same_title(title: Option<&Value>, from: &str) -> String {
    format!("{from}|{}", js::slice16(&to_str(title), 200).trim().to_lowercase())
}

fn random_id() -> String {
    let mut b = [0u8; 4];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut b);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn write_attesa(b: &Value, file: &Path, now: f64) -> std::io::Result<Value> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let g = |k| get(Some(b), k);
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file)?;
    if js::is_str(g("kind"), "chiudi") {
        let mut row = Obj::new();
        row.insert("kind".into(), json!("chiudi"));
        if let Some(r) = g("ref") { row.insert("ref".into(), r.clone()); }
        row.insert("by".into(), or(g("by"), None).cloned().unwrap_or(json!("hub")));
        row.insert("note".into(), or(g("note"), None).cloned().unwrap_or(json!("")));
        row.insert("at".into(), n(now));
        if !nullish(g("until")) { row.insert("until".into(), g("until").cloned().unwrap()); }
        let row = Value::Object(row);
        writeln!(f, "{}", js::stringify(&row))?;
        return Ok(row);
    }
    let from = js::slice16(&to_str(Some(or(g("from"), None).unwrap_or(&json!("")))), 80);
    let key = if truthy(g("key")) { Some(js::slice16(&to_str(g("key")), 80)) } else { None };
    let why = js::slice16(&to_str(Some(or(g("why"), None).unwrap_or(&json!("")))), WHY_MAX);
    let prev: Vec<Value> = read_attesa(file, now).into_iter().filter(|r| {
        let rk = get(Some(r), "key");
        (key.as_deref().is_some_and(|k| js::is_str(rk, k)))
            || (same_title(get(Some(r), "title"), &to_str(get(Some(r), "from"))) == same_title(g("title"), &from)
                // stesso titolo ma chiave e perché diversi: richieste diverse (stessa regola di src/attesa.mjs)
                && !(key.is_some() && truthy(rk) && !key.as_deref().is_some_and(|k| js::is_str(rk, k)) && to_str(get(Some(r), "why")) != why))
    }).collect();
    let mut lines: Vec<String> = prev.iter().map(|r| {
        let mut c = Obj::new();
        c.insert("kind".into(), json!("chiudi"));
        if let Some(id) = get(Some(r), "id") { c.insert("ref".into(), id.clone()); }
        c.insert("by".into(), json!("sostituita"));
        c.insert("note".into(), json!("stessa voce riscritta"));
        c.insert("at".into(), n(now));
        js::stringify(&Value::Object(c))
    }).collect();
    let since = prev.iter().fold(now, |m, r| js::min(m, js::num(get(Some(r), "at"))));
    let mut row = Obj::new();
    row.insert("kind".into(), json!("apri"));
    row.insert("id".into(), json!(random_id()));
    if let Some(t) = g("tipo") { row.insert("tipo".into(), t.clone()); }
    row.insert("title".into(), json!(js::slice16(&to_str(g("title")), 200)));
    row.insert("why".into(), json!(why));
    row.insert("link".into(), or(g("link"), None).cloned().unwrap_or(Value::Null));
    row.insert("from".into(), json!(from));
    row.insert("at".into(), n(since));
    if !nullish(g("due")) { row.insert("due".into(), n(until_ms(g("due")).unwrap_or(f64::NAN))); }
    if let Some(k) = key { row.insert("key".into(), json!(k)); }
    let row = Value::Object(row);
    lines.push(js::stringify(&row));
    writeln!(f, "{}", lines.join("\n"))?;
    Ok(row)
}
