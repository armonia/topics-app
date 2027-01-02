//! When a tool row left hanging is closed (`lib/orphan-tool-sweep.ts`) and when
//! an orphan terminal may be parked (`lib/orphan-park-policy.ts`).

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};
use topics_server_core::outbound_confirm::expire_google_confirm;

use crate::nodes::jsval::truthy;

pub const ORPHAN_ERROR_RUNNING: &str = "Interrotto: la sessione è terminata prima del risultato";
pub const ORPHAN_ERROR_PERMISSION: &str = "Interrotto: la sessione si è chiusa mentre il permesso era a schermo";

fn close(tc: &mut Map<String, Value>, message: &str, now: i64) -> bool {
    tc.insert("status".into(), "error".into());
    if tc.get("endedAt").is_none_or(Value::is_null) {
        let ended = tc.get("startedAt").filter(|s| s.is_number()).cloned().unwrap_or_else(|| now.into());
        tc.insert("endedAt".into(), ended);
    }
    if !truthy(tc.get("error")) {
        tc.insert("error".into(), message.into());
    }
    true
}

fn is_question_call(tc: &Map<String, Value>) -> bool {
    tc.get("name")
        .and_then(Value::as_str)
        .is_some_and(|n| n == "ask_user_question" || n.ends_with("__ask_user_question"))
}

fn answered_questions(response: Option<&Value>) -> bool {
    response.is_some_and(|r| r["kind"] == "questions" && (r["answers"].is_object() || r["answers"].is_array()))
}

/// Closes the row if it is left hanging and says whether it touched it. A live
/// child keeps everything but permissions, whose rendez-vous died with the
/// process; a question outlives the process that asked it.
pub fn finalize_orphan_tool(tc: &mut Value, child_alive: bool, now: i64) -> bool {
    let Some(tc) = tc.as_object_mut() else { return false };
    let status = tc.get("status").and_then(Value::as_str).unwrap_or("").to_string();
    if status == "awaiting_permission" {
        return close(tc, ORPHAN_ERROR_PERMISSION, now);
    }
    if child_alive {
        return false;
    }
    if expire_google_confirm(tc, now) {
        return true;
    }
    // An answer nobody collected is still the person's answer.
    if status == "running" && is_question_call(tc) && answered_questions(tc.get("userResponse")) {
        tc.insert("status".into(), "success".into());
        tc.insert("answerRelay".into(), "queued".into());
        if tc.get("endedAt").is_none_or(Value::is_null) {
            tc.insert("endedAt".into(), now.into());
        }
        return true;
    }
    if status == "running" || status == "pending" {
        return close(tc, ORPHAN_ERROR_RUNNING, now);
    }
    if status == "waiting_for_input" {
        if tc.get("askerGone") == Some(&Value::Bool(true)) {
            return false;
        }
        tc.insert("askerGone".into(), true.into());
        return true;
    }
    false
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Held {
    pub id: String,
    pub reason: &'static str,
}

#[derive(Debug, Default, Serialize, PartialEq)]
pub struct OrphanParkPlan {
    pub park: Vec<String>,
    pub remember: Vec<String>,
    pub held: Vec<Held>,
    /// Why the whole round did not act.
    pub blocked: Option<String>,
}

/// A session is parked only when it was an orphan in the previous round too.
/// Zero `ui_state` rows read means "did not look", not "nobody shows it".
pub fn plan_orphan_park(orphans_now: &[String], orphans_before: &HashSet<String>, ui_state_rows: i64, enabled: bool) -> OrphanParkPlan {
    let blocked = |reason: &str| OrphanParkPlan { blocked: Some(reason.into()), ..Default::default() };
    if !enabled {
        return blocked("parcheggio disattivato (TOPICS_ORPHAN_PARK=0)");
    }
    if ui_state_rows <= 0 {
        return blocked("nessuna riga di ui_state letta");
    }
    let mut plan = OrphanParkPlan { remember: orphans_now.to_vec(), ..Default::default() };
    for id in orphans_now {
        if orphans_before.contains(id) {
            plan.park.push(id.clone());
        } else {
            plan.held.push(Held { id: id.clone(), reason: "prima-conferma" });
        }
    }
    plan
}

pub fn format_orphan_park_plan(plan: &OrphanParkPlan) -> String {
    if let Some(blocked) = plan.blocked.as_deref().filter(|b| !b.is_empty()) {
        return format!("[orphan-park] nessuna azione: {blocked}");
    }
    let short: Vec<String> = plan.park.iter().map(|id| crate::nodes::jsval::slice16(id, 0, 8)).collect();
    let mut parts = vec![if plan.park.is_empty() {
        "niente da parcheggiare".to_string()
    } else {
        format!("parcheggio {}: {}", plan.park.len(), short.join(", "))
    }];
    if !plan.held.is_empty() {
        parts.push(format!("{} in attesa della seconda conferma", plan.held.len()));
    }
    format!("[orphan-park] {}", parts.join(" · "))
}
