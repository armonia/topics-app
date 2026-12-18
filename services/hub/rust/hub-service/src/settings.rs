//! Budget e priorità dei progetti (`/api/project-settings`): lo stesso file dei budget che leggono hub, hook di sessione
//! e quota-guard, scritto come il vecchio (`saveProjectSetting`): atomico, senza toccare gli altri campi.
use serde_json::{Map, Value, json};
use std::fs;
use std::path::{Path, PathBuf};

pub const PRIORITIES: [&str; 3] = ["alta", "normale", "bassa"];

pub fn budgets_file() -> PathBuf {
    hub_core::conf::Conf::load().budgets_file()
}

fn load(file: &Path) -> Value {
    fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

/// GET: i progetti con i loro budget e priorità.
pub fn read(file: &Path) -> Value {
    json!({ "projects": load(file).get("projects").cloned().unwrap_or_else(|| json!({})) })
}

/// POST {name, budgetPct?, priority?}: `budgetPct: null` toglie il budget, assente lo lascia com'è.
pub fn save(file: &Path, req: &Value) -> Result<Value, String> {
    let name = req.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).ok_or("nome progetto mancante")?;
    let priority = req.get("priority");
    if let Some(p) = priority {
        if !p.as_str().is_some_and(|p| PRIORITIES.contains(&p)) {
            return Err(format!("priorità: {}", PRIORITIES.join(", ")));
        }
    }
    let pct = req.get("budgetPct");
    if let Some(b) = pct {
        let ok = b.is_null() || b.as_f64().or_else(|| b.as_str().and_then(|s| s.parse().ok())).is_some_and(|n| n > 0.0 && n <= 100.0);
        if !ok {
            return Err("budgetPct fra 1 e 100, o null".into());
        }
    }
    let mut doc = load(file);
    let root = doc.as_object_mut().expect("oggetto");
    let projects = root.entry("projects").or_insert_with(|| json!({}));
    if !projects.is_object() {
        *projects = json!({});
    }
    let projects: &mut Map<String, Value> = projects.as_object_mut().expect("oggetto");
    let cur = projects.entry(name.to_string()).or_insert_with(|| json!({ "match": [name] }));
    let cur = cur.as_object_mut().ok_or("voce del progetto illeggibile")?;
    match pct {
        Some(b) if b.is_null() => {
            cur.remove("budgetPct");
        }
        Some(b) => {
            let n = b.as_f64().or_else(|| b.as_str().and_then(|s| s.parse().ok())).unwrap_or(0.0);
            cur.insert("budgetPct".into(), json!(if n.fract() == 0.0 { json!(n as i64) } else { json!(n) }));
        }
        None => {}
    }
    if let Some(p) = priority {
        cur.insert("priority".into(), p.clone());
    }
    let saved = Value::Object(cur.clone());
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = file.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true, "name": name, "saved": saved }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hubsvc-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d.join("budgets.json")
    }

    #[test]
    fn saves_new_project_with_its_name_as_match_and_keeps_other_fields() {
        let f = tmp("a");
        fs::create_dir_all(f.parent().unwrap()).unwrap();
        fs::write(&f, r#"{"muse":{"budgetPct":50},"projects":{"x":{"match":["x"],"budgetPct":5}}}"#).unwrap();
        let r = save(&f, &json!({"name":"nuovo","budgetPct":20,"priority":"alta"})).unwrap();
        assert_eq!(r["saved"], json!({"match":["nuovo"],"budgetPct":20,"priority":"alta"}));
        let doc = load(&f);
        assert_eq!(doc["muse"]["budgetPct"], 50);
        assert_eq!(doc["projects"]["x"]["budgetPct"], 5);
        save(&f, &json!({"name":"nuovo","budgetPct":null})).unwrap();
        assert!(load(&f)["projects"]["nuovo"].get("budgetPct").is_none());
        assert_eq!(read(&f)["projects"]["nuovo"]["priority"], "alta");
    }

    #[test]
    fn rejects_bad_input_like_the_old_one() {
        let f = tmp("b");
        assert!(save(&f, &json!({})).is_err());
        assert!(save(&f, &json!({"name":"p","priority":"urgente"})).is_err());
        assert!(save(&f, &json!({"name":"p","budgetPct":0})).is_err());
        assert!(save(&f, &json!({"name":"p","budgetPct":101})).is_err());
        assert!(!f.exists());
    }
}
