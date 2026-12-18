//! Pezzi condivisi dal servizio e dagli strumenti di confronto: client HTTP minimo, forma dei JSON, porte vive.
pub mod bridge;
pub mod handover;
pub mod hub;
pub mod macsample;
pub mod procclose;
pub mod reads;
pub mod sb;
pub mod settings;
pub mod shed;
pub mod shed_live;
pub mod supervise;

use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// Le porte dei servizi vivi: il binario le prende solo con `--live` (il servizio sotto launchd).
pub const LIVE_PORTS: [u16; 3] = [3336, 3335, 3360];

pub struct Reply {
    pub status: u16,
    pub body: String,
}

/// GET/POST in HTTP/1.0: il server chiude la connessione e non manda mai chunked.
pub fn http(port: u16, method: &str, path: &str, body: Option<&str>, timeout_s: u64) -> Result<Reply, String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("porta {port}: {e}"))?;
    let t = Some(Duration::from_secs(timeout_s));
    s.set_read_timeout(t).ok();
    s.set_write_timeout(t).ok();
    let b = body.unwrap_or("");
    let ct = if body.is_some() { format!("content-type: application/json\r\ncontent-length: {}\r\n", b.len()) } else { String::new() };
    write!(s, "{method} {path} HTTP/1.0\r\nhost: 127.0.0.1\r\n{ct}\r\n{b}").map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").ok_or("risposta senza intestazioni")?;
    let status = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("stato illeggibile")?;
    Ok(Reply { status, body: body.to_string() })
}

/// Una mappa (id -> voce) ha più di MAP_KEYS chiavi: i suoi valori stanno tutti sotto `{}`, come in capture.mjs.
const MAP_KEYS: usize = 30;

/// Tipi per percorso (`$.a.b`, `[]` per gli elementi): regge ai valori che cambiano.
pub fn shape_of(v: &Value, p: &str, out: &mut BTreeMap<String, String>) {
    let t = match v {
        Value::Null => "null",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        Value::String(_) => "string",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
    };
    let e = out.entry(p.to_string()).or_default();
    let mut set: Vec<&str> = e.split('|').filter(|x| !x.is_empty()).collect();
    if !set.contains(&t) {
        set.push(t);
    }
    set.sort();
    *e = set.join("|");
    match v {
        Value::Array(a) => a.iter().for_each(|x| shape_of(x, &format!("{p}[]"), out)),
        Value::Object(o) => {
            for (k, x) in o {
                let q = if o.len() > MAP_KEYS { format!("{p}{{}}") } else { format!("{p}.{k}") };
                shape_of(x, &q, out);
            }
        }
        _ => {}
    }
}

pub fn shape_from_file(v: &Value) -> BTreeMap<String, String> {
    v.as_object().map(|o| o.iter().map(|(k, x)| (k.clone(), x.as_str().unwrap_or("").to_string())).collect()).unwrap_or_default()
}

/// Valore al puntatore `$.a.b[]`-lite: solo chiavi di oggetto separate da punto.
pub fn pick<'a>(v: &'a Value, dotted: &str) -> Option<&'a Value> {
    dotted.split('.').filter(|k| !k.is_empty() && *k != "$").try_fold(v, |cur, k| cur.get(k))
}

pub fn rss_mb(pid: u32) -> Option<f64> {
    let o = std::process::Command::new("ps").args(["-o", "rss=", "-p", &pid.to_string()]).output().ok()?;
    String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok().map(|kb| kb / 1024.0)
}

pub fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shape_marks_maps_and_unions() {
        let mut m = BTreeMap::new();
        shape_of(&json!({"a":[1,"x"],"b":null}), "$", &mut m);
        assert_eq!(m["$.a[]"], "number|string");
        assert_eq!(m["$.b"], "null");
        let big: serde_json::Map<String, Value> = (0..31).map(|i| (format!("k{i}"), json!(1))).collect();
        let mut m = BTreeMap::new();
        shape_of(&Value::Object(big), "$", &mut m);
        assert_eq!(m["${}"], "number");
    }

    #[test]
    fn pick_follows_dotted_path() {
        assert_eq!(pick(&json!({"a":{"b":2}}), "a.b"), Some(&json!(2)));
        assert_eq!(pick(&json!({"a":1}), "a.b"), None);
    }
}
