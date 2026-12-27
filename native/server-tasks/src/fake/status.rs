use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::ports::{BounceCap, StatusPorts, ZoneRed};

use super::FakePorts;

impl StatusPorts for FakePorts {
    fn asks_sight_ok(&self, ask: &str) -> bool {
        self.answer("sightAsk").as_str().is_some_and(|word| ask.contains(word))
    }

    fn zone_check(&self, _db: &Connection, _task_id: &str) -> Option<ZoneRed> {
        let zone = self.answer("zoneRed");
        Some(ZoneRed {
            reason: zone["reason"].as_str()?.into(),
            files: serde_json::from_value(zone["files"].clone()).unwrap_or_default(),
        })
    }

    fn open_review_thread(&self, _db: &Connection, card: &Value) {
        self.record(json!(["openReviewThread", card]));
    }

    fn cap_review_bounce(&self, _db: &Connection, task_id: &str, _row: &Value, status: &str, _description: &str, actor: &str, by: &str, _reason: Option<&str>) -> Option<BounceCap> {
        let verdict = self.answer("bounce");
        if verdict.is_null() {
            return None;
        }
        self.record(json!(["capReviewBounce", task_id, status, actor, by]));
        Some(BounceCap {
            description: verdict["description"].as_str().map(Into::into),
            refused: verdict["refused"].as_bool().unwrap_or(false),
            note: verdict["note"].as_str().map(Into::into),
        })
    }

    fn unanswered_feedback(&self, _db: &Connection, _task_id: &str, _summary: &str) -> Option<(usize, String)> {
        let n = self.answer("feedback").as_u64()?;
        Some((n as usize, format!("- {n} open")))
    }

    fn report_closes_itself(&self, _db: &Connection, _task_id: &str, has_real_question: bool, summary: Option<&str>) -> bool {
        self.answer("reportCloses").as_bool().unwrap_or(false) && !has_real_question && summary.is_some()
    }

    fn mail_wait_hold_sql(&self, _db: &Connection) -> String {
        match self.answer("mailHold").as_bool() {
            Some(true) => "AND tasks.wait_reason IS NOT 'mail-wait:open'".into(),
            _ => String::new(),
        }
    }

    fn is_node_child_run(&self, claude_task_id: Option<&str>, _base_branch: Option<&str>, _dispatch_weight: Option<&str>) -> bool {
        claude_task_id.is_some_and(|k| Some(k) == self.answer("nodeChild").as_str())
    }

    fn live_agent_count(&self, _db: &Connection, _project_id: Option<&str>) -> i64 {
        self.answer("liveAgents").as_i64().unwrap_or(0)
    }

    fn read_global_cap(&self, db: &Connection) -> Value {
        // What the row says, so the test sees the writes.
        let read = db.query_row(
            "SELECT max_agents, max_agents_auto FROM board_settings WHERE project_id = '*'",
            [],
            |r| Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, Option<i64>>(1)?)),
        );
        let (max, auto) = read.unwrap_or((None, None));
        json!({ "max": max, "auto": auto })
    }

    fn read_spend_caps(&self, db: &Connection) -> (i64, i64) {
        db.query_row(
            "SELECT agent_cost_cap_cents, agent_cost_cap_cents_24h FROM board_settings WHERE project_id = '*'",
            [],
            |r| Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0), r.get::<_, Option<i64>>(1)?.unwrap_or(0))),
        )
        .unwrap_or((0, 0))
    }

    fn read_checks_mem_floor_gb(&self, db: &Connection) -> f64 {
        db.query_row("SELECT checks_mem_floor_gb FROM board_settings WHERE project_id = '*'", [], |r| r.get::<_, Option<f64>>(0))
            .ok()
            .flatten()
            .unwrap_or(3.0)
    }

    fn clamp_checks_mem_floor(&self, gb: f64) -> f64 {
        if gb.is_finite() {
            gb.clamp(0.0, 16.0).round()
        } else {
            3.0
        }
    }

    fn budget_share(&self, value: Option<f64>) -> f64 {
        value.filter(|v| v.is_finite()).map_or(0.6, |v| v.clamp(0.1, 0.95))
    }

    fn mark_task_notifications_seen(&self, _db: &Connection, task_id: &str) {
        self.record(json!(["notificationsSeen", task_id]));
    }

    fn branch_ahead(&self, _task_id: &str, _project_id: Option<&str>, _topic_id: &str) -> Option<String> {
        self.answer("branch").as_str().map(Into::into)
    }
}
