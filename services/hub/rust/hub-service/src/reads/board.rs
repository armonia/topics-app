//! Hub reads answered natively (traccia R3): `/api/alerts`, `/api/forecast` and `/api/automations/summary`.
//! Each one reads the same inputs as the Node module it replaces (the last report and the automations model copies
//! the job of the rounds keeps, the budgets file, the overview of the quotas) and gives the same JSON. When an input is
//! missing or does not read the way the Node code reads it, `None` comes back and the caller falls through to the
//! bridge, which is what answered before: this module never invents an answer.
use super::{alerts, automations, forecast};
use hub_core::conf::Conf;
use hub_core::js;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::SystemTime;

fn now_ms_f() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

pub struct Reads {
    conf: Conf,
    /// The model copy is 1 MB: its summary is recomputed only when the file changes (modified time, length) or ages out.
    summary: Mutex<Option<((SystemTime, u64), Option<(f64, Value)>)>>,
}

impl Reads {
    pub fn new(conf: Conf) -> Reads {
        Reads { conf, summary: Mutex::new(None) }
    }

    /// Where the job of the rounds leaves the copies (report, automations model): the instance configuration says.
    fn copies_dir(&self) -> PathBuf {
        self.conf.copies_dir()
    }

    pub fn alerts(&self) -> Option<Value> {
        let report = js::parse_json(&std::fs::read_to_string(self.copies_dir().join("report.json")).ok()?).ok()?;
        let rules = alerts::rules(&self.conf)?;
        let firing = alerts::evaluate(&report, &rules, now_ms_f())?;
        Some(serde_json::json!({ "rules": rules, "firing": firing }))
    }

    pub fn automations_summary(&self) -> Option<Value> {
        let file = self.copies_dir().join("automations-model.json");
        let meta = std::fs::metadata(&file).ok()?;
        let stamp = (meta.modified().ok()?, meta.len());
        let mut cached = self.summary.lock().unwrap_or_else(|e| e.into_inner());
        if cached.as_ref().is_none_or(|(s, _)| *s != stamp) {
            *cached = Some((stamp, automations::build(&std::fs::read_to_string(&file).ok()?)));
        }
        // the age of the copy is checked on every read, whatever is cached
        cached.as_ref().and_then(|(_, b)| b.as_ref()).filter(|(at, _)| now_ms_f() - at < automations::MAX_AGE_MS).map(|(_, v)| v.clone())
    }

    /// `/api/forecast` over the quotas of the overview.
    pub fn forecast(overview: &Value) -> Value {
        let now = now_ms_f();
        forecast::reply(&hub_core::pacing::build_pace(overview, now), now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_come_from_the_copies_and_fall_through_when_they_are_missing() {
        let home = std::env::temp_dir().join(format!("reads-mod-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let conf = Conf::under(&home);
        let copies = conf.copies_dir();
        std::fs::create_dir_all(&copies).unwrap();
        let reads = Reads::new(conf);
        // no copies yet: nothing is answered here
        assert!(reads.alerts().is_none() && reads.automations_summary().is_none());
        std::fs::write(
            copies.join("report.json"),
            r#"{"at":1000,"account":{"weekPct":80,"weekResetsAt":5000},"projects":[{"name":"Alfa","weekPct":9}],"muse":{"quota":null}}"#,
        )
        .unwrap();
        std::fs::create_dir_all(home.join(".config/claude-usage-hub")).unwrap();
        std::fs::write(home.join(".config/claude-usage-hub/budgets.json"), r#"{"projects":{"Alfa":{"match":["alfa"],"budgetPct":5}}}"#).unwrap();
        let v = reads.alerts().unwrap();
        assert_eq!(v["rules"][0]["project"], "Alfa");
        assert_eq!(v["firing"][0]["id"], "project:Alfa");
        assert_eq!(v["firing"][0]["week"], 5000);
        let model = format!(r#"{{"at":{},"model":{{"verdict":{{"ok":3}},"reminders":[],"tasks":[],"footer":{{"sources":[]}},"checkedAt":1}}}}"#, now_ms_f());
        std::fs::write(copies.join("automations-model.json"), &model).unwrap();
        assert_eq!(reads.automations_summary().unwrap()["ok"], 3);
        // the same file but made twenty minutes ago: the Node reader would rebuild the model, so this does not answer
        std::fs::write(copies.join("automations-model.json"), format!(r#"{{"at":{},"model":{{"verdict":{{"ok":3}},"footer":{{"sources":[]}}}}}}"#, now_ms_f() - 20.0 * 60_000.0)).unwrap();
        assert!(reads.automations_summary().is_none());
        let _ = std::fs::remove_dir_all(&home);
    }
}
