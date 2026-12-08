//! `/api/mac/trust`: who is suspicious and why. The round itself (signatures, listening ports, CPU) is `hub-tick.mjs trust`,
//! launched every two minutes by the service; its result sits in `trust-state.json`. This only reads that copy and
//! shapes the report the way `trust.report()` of the Node module does.
use serde_json::{Value, json};

const NOTE: &str = "grave = eseguibile sospetto (posizione, firma, cancellato) ed esposto in rete o a CPU alta da 10 min; attenzione = un segnale solo. Firmati Apple o con Developer ID non scattano mai per rete o CPU.";

fn rank(level: &str) -> u8 {
    match level {
        "grave" => 0,
        "attenzione" => 1,
        _ => 2,
    }
}

/// `None` = no round has run yet (the file is missing or empty): the caller lets the Node module scan once.
pub fn report(state: &Value, all: bool) -> Option<Value> {
    let last = state.get("last")?;
    let at = last.get("at")?;
    if at.as_f64().unwrap_or(0.0) == 0.0 {
        return None;
    }
    let all_items = last.get("items").and_then(|i| i.as_array()).cloned().unwrap_or_default();
    let level = |i: &Value| i.get("level").and_then(|l| l.as_str()).unwrap_or("").to_string();
    let mut items: Vec<Value> = all_items.iter().filter(|i| all || level(i) != "ok").cloned().collect();
    // stable sort like Array.prototype.sort: first the serious ones, then the most CPU
    let cpu = |i: &Value| i.get("cpu").and_then(|c| c.as_f64()).unwrap_or(0.0);
    items.sort_by(|a, b| rank(&level(a)).cmp(&rank(&level(b))).then(cpu(b).partial_cmp(&cpu(a)).unwrap_or(std::cmp::Ordering::Equal)));
    let count = |l: &str| all_items.iter().filter(|i| level(i) == l).count();
    Some(json!({ "at": at, "counts": { "grave": count("grave"), "attenzione": count("attenzione"), "ok": count("ok") }, "items": items, "note": NOTE }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(pid: u32, level: &str, cpu: f64) -> Value {
        json!({ "pid": pid, "level": level, "cpu": cpu })
    }

    #[test]
    fn serious_first_then_cpu_and_ok_only_on_request() {
        let st = json!({ "signs": {}, "last": { "at": 5, "items": [item(1, "ok", 0.0), item(2, "attenzione", 3.0), item(3, "grave", 1.0), item(4, "attenzione", 9.0)] } });
        let r = report(&st, false).unwrap();
        assert_eq!(r["at"], 5);
        assert_eq!(r["counts"], json!({ "grave": 1, "attenzione": 2, "ok": 1 }));
        let pids: Vec<u64> = r["items"].as_array().unwrap().iter().map(|i| i["pid"].as_u64().unwrap()).collect();
        assert_eq!(pids, vec![3, 4, 2]);
        assert_eq!(report(&st, true).unwrap()["items"].as_array().unwrap().len(), 4);
        assert!(r["note"].as_str().unwrap().starts_with("grave = eseguibile sospetto"));
    }

    #[test]
    fn no_round_yet_is_not_an_answer() {
        assert!(report(&json!({}), false).is_none());
        assert!(report(&json!({ "last": { "at": 0, "items": [] } }), false).is_none());
    }
}
