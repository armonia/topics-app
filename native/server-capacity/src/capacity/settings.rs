//! The machine-wide row of `board_settings`, read straight from the database.

use serde::Serialize;
use topics_server_core::rusqlite::types::Value;
use topics_server_core::rusqlite::{Connection, OptionalExtension, Result};

use super::num;
use super::pressure::CapMode;
use crate::ports::{CapacityRules, CHECKS_MEM_FLOOR_DEFAULT_GB};

const GLOBAL_SETTINGS_KEY: &str = "*";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalCap {
    pub auto: bool,
    pub max: f64,
    /// Written only when it is not the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<CapMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_share: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendCaps {
    pub per_task_cents: f64,
    pub per_day_cents: f64,
}

/// `N` columns of the row, all NULL when there is no row.
fn row<const N: usize>(db: &Connection, columns: &str) -> Result<[Value; N]> {
    let sql = format!("SELECT {columns} FROM board_settings WHERE project_id = ?");
    let found = db
        .query_row(&sql, [GLOBAL_SETTINGS_KEY], |r| {
            let mut values = [const { Value::Null }; N];
            for (i, value) in values.iter_mut().enumerate() {
                *value = r.get(i)?;
            }
            Ok(values)
        })
        .optional()?;
    Ok(found.unwrap_or([const { Value::Null }; N]))
}

/// `typeof value === "number"`.
fn numeric(value: &Value) -> Option<f64> {
    match value {
        Value::Integer(n) => Some(*n as f64),
        Value::Real(n) => Some(*n),
        _ => None,
    }
}

/// The cap as it is written. An older database without the two newer columns
/// still answers; one without the table is an error.
pub fn read_global_cap(db: &Connection, rules: &dyn CapacityRules) -> Result<GlobalCap> {
    let [max, auto, mode, share] = match row::<4>(db, "max_agents, max_agents_auto, max_agents_mode, machine_budget_share") {
        Ok(values) => values,
        Err(_) => {
            let [max, auto] = row::<2>(db, "max_agents, max_agents_auto")?;
            [max, auto, Value::Null, Value::Null]
        }
    };
    let max = match &max {
        Value::Null => 3.0,
        Value::Text(text) => num::parse(text),
        other => numeric(other).unwrap_or(f64::NAN),
    };
    let auto = match &auto {
        Value::Null | Value::Blob(_) => true,
        Value::Text(text) => !text.is_empty(),
        other => numeric(other).is_some_and(|n| n != 0.0 && !n.is_nan()),
    };
    Ok(GlobalCap {
        auto,
        max: rules.clamp_global_cap(max.floor()),
        mode: matches!(&mode, Value::Text(text) if text == "resources").then_some(CapMode::Resources),
        budget_share: num::finite(numeric(&share)),
    })
}

/// Zero is no cap, and so is anything unreadable.
pub fn read_spend_caps(db: &Connection) -> SpendCaps {
    let clean = |value: &Value| num::finite(numeric(value)).filter(|n| *n > 0.0).map_or(0.0, f64::trunc);
    match row::<2>(db, "agent_cost_cap_cents, agent_cost_cap_cents_24h") {
        Ok([task, day]) => SpendCaps { per_task_cents: clean(&task), per_day_cents: clean(&day) },
        Err(_) => SpendCaps { per_task_cents: 0.0, per_day_cents: 0.0 },
    }
}

pub fn read_checks_mem_floor_gb(db: &Connection, rules: &dyn CapacityRules) -> f64 {
    match row::<1>(db, "checks_mem_floor_gb") {
        Ok([floor]) => rules.checks_mem_floor_gb(numeric(&floor)),
        Err(_) => CHECKS_MEM_FLOOR_DEFAULT_GB,
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::Rules;
    use super::*;

    fn old_db(insert: &str) -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, max_agents INTEGER, max_agents_auto INTEGER)").unwrap();
        db.execute_batch(insert).unwrap();
        db
    }

    fn cap(auto: bool, max: f64) -> GlobalCap {
        GlobalCap { auto, max, mode: None, budget_share: None }
    }

    #[test]
    fn the_cap_is_read_as_it_is_written() {
        for (insert, expected) in [
            ("", cap(true, 3.0)),
            ("INSERT INTO board_settings VALUES ('*', 5, NULL)", cap(true, 5.0)),
            ("INSERT INTO board_settings VALUES ('*', 6, 0)", cap(false, 6.0)),
            ("INSERT INTO board_settings VALUES ('*', 999, 0)", cap(false, 20.0)),
            ("INSERT INTO board_settings VALUES ('*', -5, 0)", cap(false, 1.0)),
            // Zero is no cap at all, not a cap of one.
            ("INSERT INTO board_settings VALUES ('*', 0, 0)", cap(false, 0.0)),
            ("INSERT INTO board_settings VALUES ('*', 'abc', 'x')", cap(true, 1.0)),
            ("INSERT INTO board_settings VALUES ('other', 9, 0)", cap(true, 3.0)),
        ] {
            assert_eq!(read_global_cap(&old_db(insert), &Rules).unwrap(), expected, "{insert}");
        }
    }

    #[test]
    fn the_mode_and_the_share_come_only_from_readable_values() {
        let db = old_db("ALTER TABLE board_settings ADD COLUMN max_agents_mode TEXT; ALTER TABLE board_settings ADD COLUMN machine_budget_share REAL");
        db.execute_batch("INSERT INTO board_settings VALUES ('*', 4, 0, 'resources', 0.8)").unwrap();
        let read = read_global_cap(&db, &Rules).unwrap();
        assert_eq!((read.mode, read.budget_share), (Some(CapMode::Resources), Some(0.8)));
        db.execute_batch("UPDATE board_settings SET max_agents_mode = 'count', machine_budget_share = 'half'").unwrap();
        assert_eq!(read_global_cap(&db, &Rules).unwrap(), cap(false, 4.0));
    }

    #[test]
    fn no_table_is_an_error_for_the_cap_and_a_default_for_the_rest() {
        let db = Connection::open_in_memory().unwrap();
        assert!(read_global_cap(&db, &Rules).is_err());
        assert_eq!(read_spend_caps(&db), SpendCaps { per_task_cents: 0.0, per_day_cents: 0.0 });
        assert_eq!(read_checks_mem_floor_gb(&db, &Rules), 3.0);
    }

    #[test]
    fn a_spend_cap_is_whole_and_positive() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE board_settings (project_id TEXT, agent_cost_cap_cents, agent_cost_cap_cents_24h); INSERT INTO board_settings VALUES ('*', 12.9, -3)").unwrap();
        assert_eq!(read_spend_caps(&db), SpendCaps { per_task_cents: 12.0, per_day_cents: 0.0 });
    }

    #[test]
    fn the_checks_floor_is_clamped_and_zero_is_off() {
        let db = old_db("ALTER TABLE board_settings ADD COLUMN checks_mem_floor_gb REAL");
        assert_eq!(read_checks_mem_floor_gb(&db, &Rules), 3.0);
        db.execute_batch("INSERT INTO board_settings VALUES ('*', 3, 1, NULL)").unwrap();
        assert_eq!(read_checks_mem_floor_gb(&db, &Rules), 3.0);
        for (written, expected) in [("0", 0.0), ("8", 8.0), ("999", 16.0), ("-4", 0.0)] {
            db.execute_batch(&format!("UPDATE board_settings SET checks_mem_floor_gb = {written}")).unwrap();
            assert_eq!(read_checks_mem_floor_gb(&db, &Rules), expected);
        }
    }
}
