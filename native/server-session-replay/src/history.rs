//! What spec-flow shows: the numbers of every time the bounds were written, in
//! the file its page of measures reads (`measuresFile` of `spec-flow.config.json`).

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::arms::Outcome;

/// The table of this program among those of the file.
const TABLE: &str = "session-replay";

/// `YYYY-MM-DD` in UTC, from the days since 1970 (Howard Hinnant's `civil_from_days`).
fn date(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (day, month) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    format!("{:04}-{month:02}-{day:02}", yoe + era * 400 + i64::from(month <= 2))
}

pub fn today() -> String {
    date(SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() / 86_400) as i64)
}

fn values(outcome: &Outcome) -> Value {
    json!({
        "first": outcome.first_total(),
        "input": outcome.input,
        "uncached": outcome.uncached,
        "cache": (outcome.hit_pct() * 10.0).round() / 10.0,
        "start": outcome.start_ms.round(),
        "step": outcome.between_ms.round(),
    })
}

/// Adds a run to the table; `None` is an arm this machine could not measure.
pub fn add_run(measures: &mut Value, at: &str, note: &str, arms: &[(&str, Option<&Outcome>)]) -> Result<(), String> {
    let tables = measures["tables"].as_array_mut().ok_or("no tables in the measures file")?;
    let table = tables.iter_mut().find(|t| t["key"] == TABLE).ok_or_else(|| format!("no table {TABLE} in the measures file"))?;
    let run = json!({ "at": at, "note": note, "values": arms.iter().map(|(name, outcome)| (name.to_string(), outcome.map_or(Value::Null, values))).collect::<serde_json::Map<_, _>>() });
    table["runs"].as_array_mut().ok_or("no runs in the table")?.push(run);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_become_dates() {
        assert_eq!([0, 59, 11_016, 20_818, 20_819].map(date), ["1970-01-01", "1970-03-01", "2000-02-29", "2026-12-31", "2027-01-01"]);
    }

    #[test]
    fn a_run_is_added_after_the_others_and_an_arm_not_measured_is_null() {
        let mut measures = json!({ "tables": [{ "key": "other", "runs": [] }, { "key": TABLE, "runs": [{ "at": "before" }] }] });
        let outcome = Outcome { first: [1, 2, 3], input: 100, uncached: 25, ..Outcome::default() };
        add_run(&mut measures, "2026-12-31", "why", &[("chat", Some(&outcome)), ("card", None)]).unwrap();
        let run = &measures["tables"][1]["runs"][1];
        assert_eq!((&run["values"]["chat"]["first"], &run["values"]["chat"]["cache"]), (&json!(6), &json!(75.0)));
        assert!(run["values"]["card"].is_null() && run["note"] == "why");
        assert!(add_run(&mut json!({ "tables": [] }), "", "", &[]).is_err());
    }
}
