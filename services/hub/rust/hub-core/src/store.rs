//! Porting dei registri che l'hub scrive: override/stop/esaurito, coda dei lavori e feedback sulle automazioni.
//! Stesse regole, stessi messaggi e stesso ordine delle chiavi di src/overrides.mjs, src/queue.mjs e
//! src/automations/feedback.mjs: i file restano leggibili dal JS finché i due convivono.
use crate::js::{self, Obj, get, n, num, truthy};
use serde_json::{Value, json};
use std::path::Path;

fn load_list(file: &Path) -> Vec<Value> {
    std::fs::read_to_string(file).ok().and_then(|t| js::parse_json(&t).ok()).and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

fn atomic_write(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, file)
}

// ---- override ----

pub fn load_overrides(file: &Path) -> Vec<Value> {
    load_list(file)
}

pub fn active(list: &[Value], now: f64) -> Vec<Value> {
    list.iter().filter(|o| num(get(Some(o), "until")) > now).cloned().collect()
}

fn save_overrides(list: &[Value], file: &Path) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(&Value::Array(list.to_vec())).unwrap_or_else(|_| "[]".into());
    atomic_write(file, &format!("{text}\n"))
}

fn flag(o: &Value, k: &str) -> bool {
    truthy(get(Some(o), k))
}

fn text(v: Option<&Value>) -> Option<String> {
    v.filter(|x| truthy(Some(x))).map(|x| js::to_str(Some(x)))
}

/// POST /api/override: un solo override per provider (la classe qui è sempre nulla), il nuovo sostituisce il vecchio.
pub fn add_override(b: &Value, now: f64, file: &Path) -> Result<Value, String> {
    let provider = text(get(Some(b), "provider"));
    let by = text(get(Some(b), "by")).unwrap_or_else(|| "tray".into());
    let reason = text(get(Some(b), "reason")).unwrap_or_else(|| "sbloccato dal menu".into());
    let hours = Some(js::num(get(Some(b), "hours"))).filter(|h| *h != 0.0 && !h.is_nan()).unwrap_or(2.0);
    let Some(provider) = provider else { return Err("allow: servono provider, --by e --reason".into()) };
    let o = json!({ "provider": provider, "class": null, "by": by, "reason": reason, "since": n(now), "until": n(now + hours * 3_600_000.0) });
    let mut list: Vec<Value> = active(&load_overrides(file), now).into_iter().filter(|x| flag(x, "exhausted") || !(js::is_str(get(Some(x), "provider"), &provider) && get(Some(x), "class").is_some_and(|c| c.is_null()))).collect();
    list.push(o.clone());
    save_overrides(&list, file).map_err(|e| e.to_string())?;
    Ok(o)
}

/// POST /api/hold: niente lavori nuovi in background fino a `until`.
pub fn add_hold(b: &Value, now: f64, file: &Path) -> Result<Value, String> {
    let by = text(get(Some(b), "by")).unwrap_or_else(|| "tray".into());
    let reason = text(get(Some(b), "reason")).unwrap_or_else(|| "Mac sotto sforzo".into());
    let hours = Some(js::num(get(Some(b), "hours"))).filter(|h| *h != 0.0 && !h.is_nan()).unwrap_or(1.0);
    let o = json!({ "provider": "*", "hold": true, "class": null, "by": by, "reason": reason, "since": n(now), "until": n(now + hours * 3_600_000.0) });
    let mut list: Vec<Value> = active(&load_overrides(file), now).into_iter().filter(|x| !flag(x, "hold")).collect();
    list.push(o.clone());
    save_overrides(&list, file).map_err(|e| e.to_string())?;
    Ok(o)
}

pub fn revoke_hold(now: f64, file: &Path) -> std::io::Result<usize> {
    let list = active(&load_overrides(file), now);
    let kept: Vec<Value> = list.iter().filter(|o| !flag(o, "hold")).cloned().collect();
    save_overrides(&kept, file)?;
    Ok(list.len() - kept.len())
}

pub fn revoke_override(provider: Option<&str>, now: f64, file: &Path) -> std::io::Result<usize> {
    let list = active(&load_overrides(file), now);
    let kept: Vec<Value> = list.iter().filter(|o| !js::is_str(get(Some(o), "provider"), provider.unwrap_or("\u{0}null")) || flag(o, "hold") || flag(o, "exhausted")).cloned().collect();
    save_overrides(&kept, file)?;
    Ok(list.len() - kept.len())
}

/// POST /api/exhausted: il provider ha risposto 429 «quota esaurita» fino a `until` (numero o data).
pub fn add_exhausted(b: &Value, now: f64, file: &Path) -> Result<Value, String> {
    let until = match get(Some(b), "until") {
        Some(Value::Number(x)) => x.as_f64().unwrap_or(f64::NAN),
        other => js::date_parse(&js::to_str(other)),
    };
    let provider = text(get(Some(b), "provider"));
    let by = text(get(Some(b), "by")).unwrap_or_else(|| "museagent".into());
    let reason = text(get(Some(b), "reason")).unwrap_or_else(|| "429 quota esaurita".into());
    let Some(provider) = provider.filter(|_| until > now) else { return Err("exhausted: servono provider, until futuro, by e reason".into()) };
    let o = json!({ "provider": provider, "exhausted": true, "class": null, "by": by, "reason": reason, "since": n(now), "until": n(until.min(now + 8.0 * 86_400_000.0)) });
    let mut list: Vec<Value> = active(&load_overrides(file), now).into_iter().filter(|x| !(flag(x, "exhausted") && js::is_str(get(Some(x), "provider"), &provider))).collect();
    list.push(o.clone());
    save_overrides(&list, file).map_err(|e| e.to_string())?;
    Ok(o)
}

// ---- coda ----

const RANK: [&str; 3] = ["alta", "normale", "bassa"];

pub fn load_queue(file: &Path) -> Vec<Value> {
    std::fs::read_to_string(file).ok().and_then(|t| js::parse_json(&t).ok()).and_then(|v| v.get("items").and_then(|i| i.as_array().cloned())).unwrap_or_default()
}

fn save_queue(items: &[Value], file: &Path) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(&json!({ "items": items })).unwrap_or_default();
    // JSON.stringify(x, null, 1): un solo spazio di rientro
    let text = text.lines().map(|l| { let sp = l.len() - l.trim_start().len(); format!("{}{}", " ".repeat(sp / 2), l.trim_start()) }).collect::<Vec<_>>().join("\n");
    atomic_write(file, &text)
}

fn norm_task(t: &str) -> String {
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut b);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Il repo di una card («card:<progetto>-<6 caratteri>/<id>»), se esiste fra i progetti; la board trasversale non ne ha.
fn card_project(reference: Option<&str>, project: &str, projects_dir: &Path) -> String {
    let Some(r) = reference else { return project.to_string() };
    let re = regex::Regex::new(r"^card:([\w.-]+?)(?:-[a-z0-9]{6})?/").unwrap();
    let Some(name) = re.captures(r).map(|c| c[1].to_string()) else { return project.to_string() };
    if name == "attilio" || !projects_dir.join(&name).join(".git").exists() {
        return project.to_string();
    }
    name
}

pub struct EnqueueEnv<'a> {
    pub now: f64,
    pub home: &'a str,
    pub projects_dir: &'a Path,
}

pub fn enqueue(b: &Value, file: &Path, env: &EnqueueEnv) -> Result<Value, String> {
    let g = |k: &str| get(Some(b), k);
    let task = match g("task") { Some(Value::String(s)) if !s.is_empty() => s.clone(), _ => return Err("task mancante".into()) };
    if let Some(barra) = g("barra").filter(|v| !v.is_null()) {
        if !matches!(barra, Value::String(s) if !s.trim().is_empty()) {
            return Err("barra: serve un comando (stringa non vuota)".into());
        }
    }
    let priority = text(g("priority"));
    if let Some(p) = &priority {
        if !RANK.contains(&p.as_str()) {
            return Err("priorità: alta, normale, bassa".into());
        }
    }
    let items = load_queue(file);
    let requester = g("requester").filter(|v| truthy(Some(v)));
    if let Some(key) = requester.and_then(|r| get(Some(r), "sessionKey")).filter(|k| truthy(Some(k))) {
        let twin = items.iter().find(|i| {
            let st = get(Some(i), "status");
            (js::is_str(st, "queued") || js::is_str(st, "running"))
                && js::strict_eq(get(get(Some(i), "requester"), "sessionKey"), Some(key))
                && norm_task(&js::to_str(get(Some(i), "task"))) == norm_task(&task)
        });
        if let Some(t) = twin {
            let mut o = t.as_object().cloned().unwrap_or_default();
            o.insert("dedup".into(), Value::Bool(true));
            return Ok(Value::Object(o));
        }
    }
    let reference = text(g("ref"));
    let project = card_project(reference.as_deref(), &text(g("project")).unwrap_or_default(), env.projects_dir);
    let mut item = Obj::new();
    item.insert("id".into(), Value::from(random_hex(3)));
    item.insert("task".into(), Value::from(task));
    item.insert("dir".into(), Value::from(text(g("dir")).unwrap_or_else(|| env.home.to_string())));
    item.insert("project".into(), Value::from(project));
    item.insert("cls".into(), text(g("cls")).map_or(Value::Null, Value::from));
    item.insert("priority".into(), priority.map_or(Value::Null, Value::from));
    item.insert("status".into(), Value::from("queued"));
    item.insert("createdAt".into(), n(env.now));
    item.insert("waitUntil".into(), g("waitUntil").filter(|v| truthy(Some(v))).cloned().unwrap_or(Value::Null));
    if let Some(r) = reference { item.insert("ref".into(), Value::from(r)); }
    if let Some(w) = text(g("writer")) { item.insert("writer".into(), Value::from(w)); }
    if truthy(g("night")) { item.insert("night".into(), Value::Bool(true)); }
    if truthy(g("background")) { item.insert("background".into(), Value::Bool(true)); }
    if let Some(Value::String(s)) = g("barra").filter(|v| truthy(Some(v))) { item.insert("barra".into(), Value::from(s.trim())); }
    if let Some(r) = requester { item.insert("requester".into(), r.clone()); }
    let item = Value::Object(item);
    let mut all = items;
    all.push(item.clone());
    save_queue(&all, file).map_err(|e| e.to_string())?;
    Ok(item)
}

pub fn cancel(id: Option<&str>, file: &Path) -> bool {
    let items = load_queue(file);
    let keep: Vec<Value> = items.iter().filter(|i| !(Some(js::to_str(get(Some(i), "id"))).as_deref() == id && js::is_str(get(Some(i), "status"), "queued"))).cloned().collect();
    if keep.len() == items.len() {
        return false;
    }
    save_queue(&keep, file).is_ok()
}

/// La riga del diario che scrive la coda quando accoda («in coda <id> (<progetto>): <testo>»).
pub fn queue_diary_line(item: &Value) -> String {
    let project = text(get(Some(item), "project")).unwrap_or_else(|| "-".into());
    format!("in coda {} ({}): {}", js::to_str(get(Some(item), "id")), project, js::slice16(&js::to_str(get(Some(item), "task")), 60))
}

// ---- feedback ----

const KINDS: [&str; 8] = ["vote", "note", "complaint", "mute", "migration", "fix", "resolve", "undo"];
const VOTES: [&str; 3] = ["ok", "cambia", "indietro"];

/// Il problema della riga in italiano, o None se va bene.
pub fn validate_feedback(row: &Value) -> Option<String> {
    if !row.is_object() {
        return Some("riga vuota".into());
    }
    let g = |k: &str| get(Some(row), k);
    let kind = js::to_str(g("kind"));
    if !KINDS.contains(&kind.as_str()) {
        return Some(format!("kind sconosciuto: {}", if g("kind").is_none() { "undefined".into() } else { kind }));
    }
    if kind == "resolve" || kind == "undo" {
        if !truthy(g("ref")) {
            return Some(format!("manca ref per {kind}"));
        }
        if kind == "resolve" && crate::attesa::until_ms(g("until")).is_some_and(f64::is_nan) {
            return Some("until non è una data".into());
        }
        return None;
    }
    if kind == "migration" {
        return if !truthy(g("from")) || !truthy(g("to")) { Some("mancano from o to per migration".into()) } else { None };
    }
    if !truthy(g("key")) {
        return Some(format!("manca key per {kind}"));
    }
    match kind.as_str() {
        "vote" => {
            if !VOTES.iter().any(|v| js::is_str(g("v"), v)) {
                return Some(format!("voto non valido: {}", if g("v").is_none() { "undefined".into() } else { js::to_str(g("v")) }));
            }
            if js::is_str(g("v"), "cambia") && !truthy(g("note")) {
                return Some("manca note per il voto cambia".into());
            }
            None
        }
        "note" | "complaint" => if truthy(g("note")) { None } else { Some(format!("manca note per {kind}")) },
        "mute" => {
            if !truthy(g("why")) { return Some("manca why per mute".into()); }
            if g("until").is_none() { return Some("manca until per mute (null = per sempre)".into()); }
            if g("until").is_some_and(|u| !u.is_null()) && js::date_parse(&js::to_str(g("until"))).is_nan() { return Some("until non è una data".into()); }
            None
        }
        "fix" => if truthy(g("why")) { None } else { Some("manca why per fix".into()) },
        _ => None,
    }
}

/// Aggiunge la riga al file del mese (ora locale), come append() del JS. `by` è l'operatore dichiarato nella config.
pub fn append_feedback(b: &Value, dir: &Path, now: f64, by: &str) -> Result<Value, String> {
    let mut full = b.as_object().cloned().unwrap_or_default();
    // le chiavi nuove vanno in coda alle esistenti, come lo spread di JS
    if !truthy(full.get("id")) {
        let t = format_radix36(now as u64);
        full.insert("id".into(), Value::from(format!("{t}-{}", random_hex(3))));
    }
    if !truthy(full.get("at")) {
        full.insert("at".into(), Value::from(iso(now)));
    }
    if !truthy(full.get("by")) { full.insert("by".into(), Value::from(by)); }
    if !truthy(full.get("src")) { full.insert("src".into(), Value::from("hub")); }
    if js::is_str(full.get("kind"), "mute") && !full.contains_key("until") { full.insert("until".into(), Value::Null); }
    let row = Value::Object(full);
    if let Some(e) = validate_feedback(&row) {
        return Err(e);
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let at = js::date_parse(&js::to_str(get(Some(&row), "at")));
    let secs = (at / 1000.0).floor() as i64;
    let dt = chrono::DateTime::from_timestamp(secs, 0).unwrap_or_default().with_timezone(&chrono::Local);
    let file = dir.join(format!("{}.jsonl", dt.format("%Y-%m")));
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| e.to_string())?;
    writeln!(f, "{}", js::stringify(&row)).map_err(|e| e.to_string())?;
    Ok(row)
}

fn format_radix36(mut v: u64) -> String {
    if v == 0 { return "0".into(); }
    let mut out = Vec::new();
    while v > 0 { out.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(v % 36) as usize]); v /= 36; }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

fn iso(now: f64) -> String {
    chrono::DateTime::from_timestamp_millis(now as i64).unwrap_or_default().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}
