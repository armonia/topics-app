//! golden-diff --old live|PORTA --new PORTA [--golden DIR] [--only a,b] [--skip x,y] [--map 3335=P,3336=Q]
//! Confronta stato, chiavi, tipi e campi stabili. `--old live` usa le fotografie in DIR/live (risposte vere di
//! un'istanza: stanno nella cartella dati, `USAGE_HUB_GOLDEN` o `paths.golden` della config, mai nel codice); `--old PORTA`
//! interroga un servizio vivo in sola lettura. Un 501 del nuovo è un endpoint «mancante». Exit 1 se c'è una differenza.
//! Una fotografia può avere `request: {method, body}` (POST). I campi stabili stanno in DIR/stable.json:
//! { "<endpoint>": ["a.b", ...] }, valori che devono restare uguali.
//! `--only`/`--skip` filter photos by file-name prefix; `--map` sends each photo to the port that stands in for the
//! port it was taken on (R4: the proxy and the account API listen on two ports of the same service).
use hub_service::{arg, http, pick, shape_from_file, shape_of};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;

thread_local! {
    static ONLY: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    static SKIP: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

fn list(args: &[String], name: &str) -> Vec<String> {
    arg(args, name).map(|v| v.split(',').filter(|x| !x.is_empty()).map(String::from).collect()).unwrap_or_default()
}

struct Photo {
    endpoint: String,
    method: String,
    path: String,
    body: Option<String>,
    status: u16,
    value: Value,
    shape: BTreeMap<String, String>,
}

fn load(dir: &PathBuf) -> Vec<Photo> {
    let mut files: Vec<_> = std::fs::read_dir(dir.join("live")).expect("cartella live").filter_map(|e| e.ok()).map(|e| e.path()).collect();
    files.sort();
    let mut out = Vec::new();
    for f in files {
        let name = f.file_name().unwrap().to_string_lossy().into_owned();
        if !name.ends_with(".json") || name.ends_with(".shape.json") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&std::fs::read_to_string(&f).unwrap_or_default()) else { continue };
        let endpoint = v["endpoint"].as_str().unwrap_or("").to_string();
        let stem = name.trim_end_matches(".json");
        if !ONLY.with(|o| o.borrow().is_empty() || o.borrow().iter().any(|p| stem.starts_with(p.as_str()))) || SKIP.with(|s| s.borrow().iter().any(|p| stem.starts_with(p.as_str()))) {
            continue;
        }
        let path = endpoint.split_once('/').map(|(_, p)| format!("/{p}")).unwrap_or_default();
        let sf = f.with_extension("").with_extension("shape.json");
        let shape = std::fs::read_to_string(sf).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|s| shape_from_file(&s)).unwrap_or_else(|| {
            let mut m = BTreeMap::new();
            shape_of(&v["body"], "$", &mut m);
            m
        });
        let req = &v["request"];
        out.push(Photo {
            endpoint,
            method: req["method"].as_str().unwrap_or("GET").to_string(),
            path,
            body: req.get("body").map(|b| b.to_string()),
            status: v["status"].as_u64().unwrap_or(0) as u16,
            value: v["body"].clone(),
            shape,
        });
    }
    out
}

/// Tipi del nuovo contenuti in quelli del vecchio («null|string» accetta «string»); percorsi in meno = chiavi mancanti.
fn diff_shape(old: &BTreeMap<String, String>, new: &BTreeMap<String, String>) -> Vec<String> {
    let mut d = Vec::new();
    for (p, t) in old {
        match new.get(p) {
            None => d.push(format!("chiave mancante {p}")),
            Some(n) if !n.split('|').all(|x| t.split('|').any(|y| y == x)) => d.push(format!("tipo {p}: {t} -> {n}")),
            _ => {}
        }
    }
    d
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(old), Some(new)) = (arg(&args, "--old"), arg(&args, "--new").and_then(|p| p.parse::<u16>().ok())) else {
        eprintln!("uso: golden-diff --old live|PORTA --new PORTA [--golden DIR]");
        std::process::exit(2);
    };
    let dir = arg(&args, "--golden").map(PathBuf::from).unwrap_or_else(|| hub_core::conf::Conf::load().golden_dir());
    ONLY.with(|o| *o.borrow_mut() = list(&args, "--only"));
    SKIP.with(|o| *o.borrow_mut() = list(&args, "--skip"));
    let map: Vec<(u16, u16)> = list(&args, "--map").iter().filter_map(|kv| kv.split_once('=')).filter_map(|(a, b)| Some((a.parse().ok()?, b.parse().ok()?))).collect();
    let port_for = |endpoint: &str| -> u16 {
        let orig: u16 = endpoint.split('/').next().and_then(|h| h.rsplit(':').next()).and_then(|p| p.parse().ok()).unwrap_or(0);
        map.iter().find(|(a, _)| *a == orig).map(|(_, b)| *b).unwrap_or(new)
    };
    let stable: Value = std::fs::read_to_string(dir.join("stable.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let photos = load(&dir);
    let (mut missing, mut diffs, mut ok) = (Vec::new(), Vec::new(), 0);
    for ph in &photos {
        let (o_status, o_shape, o_val) = if old == "live" {
            (ph.status, ph.shape.clone(), ph.value.clone())
        } else {
            let port: u16 = old.parse().expect("--old live|PORTA");
            match http(port, &ph.method, &ph.path, ph.body.as_deref(), 120) {
                Ok(r) => {
                    let v: Value = serde_json::from_str(&r.body).unwrap_or(Value::Null);
                    let mut m = BTreeMap::new();
                    shape_of(&v, "$", &mut m);
                    (r.status, m, v)
                }
                Err(e) => {
                    diffs.push(format!("{}: vecchio non risponde ({e})", ph.endpoint));
                    continue;
                }
            }
        };
        let r = match http(port_for(&ph.endpoint), &ph.method, &ph.path, ph.body.as_deref(), 30) {
            Ok(r) => r,
            Err(e) => {
                diffs.push(format!("{}: nuovo non risponde ({e})", ph.endpoint));
                continue;
            }
        };
        if r.status == 501 {
            missing.push(ph.endpoint.clone());
            continue;
        }
        let nv: Value = serde_json::from_str(&r.body).unwrap_or(Value::Null);
        let mut ns = BTreeMap::new();
        shape_of(&nv, "$", &mut ns);
        let mut d = Vec::new();
        if r.status != o_status {
            d.push(format!("stato {o_status} -> {}", r.status));
        }
        d.extend(diff_shape(&o_shape, &ns));
        for key in stable[&ph.endpoint].as_array().into_iter().flatten().filter_map(|k| k.as_str()) {
            if pick(&o_val, key) != pick(&nv, key) {
                d.push(format!("campo stabile {key} cambiato"));
            }
        }
        if d.is_empty() { ok += 1 } else { diffs.extend(d.into_iter().map(|x| format!("{}: {x}", ph.endpoint))) }
    }
    println!("fotografie {}, uguali {ok}, mancanti {}, diverse {}", photos.len(), missing.len(), diffs.len());
    for m in &missing {
        println!("MANCA  {m}");
    }
    for d in &diffs {
        println!("DIVERSO  {d}");
    }
    std::process::exit(if missing.is_empty() && diffs.is_empty() { 0 } else { 1 });
}
