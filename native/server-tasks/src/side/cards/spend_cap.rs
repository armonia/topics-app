//! `server/services/card-spend-cap.ts`: a card that has used up its launches or
//! its money waits for a person.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_core::review_place::CARD_CAP_NOTE_PREFIX;

use super::{text, CardService};
use topics_server_core::usage_words;
use crate::api::{Actor, AddCommentArgs, Result, Task, UpdateArgs, UpdateTaskPatch};
use crate::ports::CardPorts;

pub const DEFAULT_CARD_ATTEMPT_CAP: i64 = 8;

/// `Number(raw)` of a setting.
fn number(raw: &str) -> f64 {
    let s = text::trim(raw);
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = s.strip_prefix(prefix).or_else(|| s.strip_prefix(&prefix.to_uppercase())) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    let unsigned = s.strip_prefix(['+', '-']).unwrap_or(s);
    if unsigned.starts_with(|c: char| c.is_alphabetic()) && unsigned != "Infinity" {
        return f64::NAN;
    }
    s.parse().unwrap_or(f64::NAN)
}

fn setting<'a>(env: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    env.get(name).map(String::as_str).filter(|raw| !text::trim(raw).is_empty())
}

/// `env` is the process environment.
pub fn card_attempt_cap(env: &HashMap<String, String>) -> i64 {
    let n = setting(env, "TOPICS_CARD_ATTEMPT_CAP").map(number);
    n.filter(|n| n.is_finite() && *n >= 0.0).map_or(DEFAULT_CARD_ATTEMPT_CAP, |n| n.floor() as i64)
}

pub fn card_cost_cap_cents(env: &HashMap<String, String>) -> Option<f64> {
    let n = setting(env, "TOPICS_CARD_COST_CAP_USD").map(number)?;
    (n.is_finite() && n > 0.0).then(|| text::round(n * 100.0))
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardCapInput {
    pub attempts: i64,
    pub cost_cents: f64,
    pub prior_stops: i64,
    pub last_cause: Option<String>,
    pub attempt_cap: i64,
    pub cost_cap_cents: Option<f64>,
    /// The card's tokens and the measured rate: the words come in quota, or in tokens without a rate.
    pub tokens: Option<f64>,
    pub points_per_usd: Option<f64>,
}

pub fn card_cap_question(i: &CardCapInput) -> Option<String> {
    let budgets = i.prior_stops.saturating_add(1);
    let over_attempts = i.attempt_cap > 0 && i.attempts >= i.attempt_cap.saturating_mul(budgets);
    let over_cost = i.cost_cap_cents.is_some_and(|cap| i.cost_cents >= cap * budgets as f64);
    if !over_attempts && !over_cost {
        return None;
    }
    let cause = i.last_cause.as_deref().unwrap_or_default().split('\n').map(text::trim).find(|l| !l.is_empty()).map(|l| text::head(l, 160));
    let cause = cause.unwrap_or_else(|| "non scritta".into()); // allow-italian: user-facing board comment
    let (spent, cap) = usage_words::spend_words(i.cost_cents, i.cost_cap_cents.unwrap_or(0.0), i.tokens, i.points_per_usd);
    let spent = spent.map(|s| format!("{s} consumati, ")).unwrap_or_default(); // allow-italian: user-facing board comment
    let mut grant = Vec::new();
    if i.attempt_cap > 0 {
        grant.push(format!("{} tentativi", i.attempt_cap)); // allow-italian: user-facing board comment
    }
    if i.cost_cap_cents.is_some() {
        grant.push(cap.unwrap_or_else(|| "un altro tetto di consumo".into())); // allow-italian: user-facing board comment
    }
    Some(format!(
        "{CARD_CAP_NOTE_PREFIX} {} tentativi, {spent}ultima causa: {cause}. Non riparte da sola: rimettila in Todo per altri {}, oppure chiudila.", // allow-italian: user-facing board comment
        i.attempts,
        grant.join(" o ")
    ))
}

fn stop(svc: &dyn CardService, ports: &dyn CardPorts, t: &Task, attempt_cap: i64, cost_cap: Option<f64>) -> Result<bool> {
    let rows = ports.attempts_of(&t.id).map_err(|e| crate::api::TaskError::new("internal", e))?;
    let attempts = rows.len() as i64;
    let cost = t.agent_cost_cents;
    if (attempt_cap == 0 || attempts < attempt_cap) && cost_cap.is_none_or(|cap| cost < cap) {
        return Ok(false);
    }
    let comments = svc.get(&t.id, Some(&t.project_id))?.map(|(_, c)| c).unwrap_or_default();
    let prior_stops = comments.iter().filter(|c| c.author == "system" && c.content.starts_with(CARD_CAP_NOTE_PREFIX)).count() as i64;
    let said = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let last = rows.last();
    let last_cause = t.dispatch_error.clone().filter(|s| !s.is_empty()).or_else(|| last.and_then(|l| said(&l["error"]).or_else(|| said(&l["summary"]))));
    let tokens = Some(t.agent_tokens as f64);
    let input = CardCapInput { attempts, cost_cents: cost, prior_stops, attempt_cap, cost_cap_cents: cost_cap, last_cause, tokens, points_per_usd: ports.points_per_usd() };
    let Some(question) = card_cap_question(&input) else { return Ok(false) };
    svc.add_comment(&AddCommentArgs { task_id: t.id.clone(), author: "system".into(), kind: Some("service".into()), content: question.clone(), ..Default::default() })?;
    let asked = svc.update(&UpdateArgs {
        task_id: t.id.clone(),
        actor: Actor::Human,
        by: "system".into(),
        project_id: Some(t.project_id.clone()),
        patch: UpdateTaskPatch { status: Some("review".into()), human_ask: Some(Some(question)), human_ask_class: Some(Some("decision".into())), ..Default::default() },
        status_reason: Some("tetto della card raggiunto".into()), // allow-italian: user-facing status reason
        ..Default::default()
    })?;
    ports.broadcast(json!({ "type": "task:updated", "projectId": t.project_id, "task": asked }));
    Ok(true)
}

/// The ids of `ready` cards sent to review instead of being launched again.
/// `has_attempts` is false on a host with no attempts table.
pub fn stop_cards_over_cap(svc: &dyn CardService, ports: &dyn CardPorts, ready: &[Task], env: &HashMap<String, String>, has_attempts: bool) -> Vec<String> {
    let (attempt_cap, cost_cap) = (card_attempt_cap(env), card_cost_cap_cents(env));
    if !has_attempts || (attempt_cap == 0 && cost_cap.is_none()) {
        return Vec::new();
    }
    let mut stopped = Vec::new();
    for t in ready {
        match stop(svc, ports, t, attempt_cap, cost_cap) {
            Ok(true) => stopped.push(t.id.clone()),
            Ok(false) => {}
            Err(error) => eprintln!("card ceiling not applied to {}: {error}", t.id),
        }
    }
    stopped
}
