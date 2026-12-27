//! `server/services/card-dedupe.ts`: a repeated request joins the card that is
//! already there.

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::CardWrites;
use crate::api::*;
use crate::pure::agent_card_contract::{automation_card_reason, AUTOMATION_CARD_REFUSAL};
use crate::pure::js_text;

const REPEATED_DESCRIPTION_MAX_CHARS: usize = 1500;
pub const AUTOMATION_WARNING_PREFIX: &str = "Born without a declared reason.";
const RECURRENCE_NOTE_PREFIX: &str = "Ricomparso";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepeatedRequest {
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub idempotency_key: Option<String>,
    pub by: String,
    pub roots_only: bool,
    pub blocked_by_task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DedupeVerdict {
    Absorbed { task: Box<Task> },
    Similar { twins: Vec<Value> },
    None,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomationCardRequest {
    pub project_id: String,
    pub text: String,
    pub description: Option<String>,
    pub idempotency_key: Option<String>,
    pub roots_only: bool,
    pub blocked_by_task_id: Option<String>,
    pub created_by: String,
    pub fingerprint: Option<String>,
    pub blocks: Option<String>,
    pub source: Option<String>,
    pub kind: Option<String>,
    pub allow_duplicate: bool,
    pub enforce: Option<bool>,
    /// Only an identical title or cause is a repeat: titles that differ in a
    /// machine name are not.
    pub no_near_title: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AutomationVerdict {
    Proceed {
        #[serde(skip_serializing_if = "Option::is_none")]
        warning: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        fingerprint: Option<String>,
    },
    Merged { task: Box<Task> },
    Refused { error: String, code: String, status: u16 },
}

/// `TOPICS_AUTOMATION_GATE` and `TOPICS_RECURRENCE_WINDOW_DAYS`.
#[derive(Debug, Clone, Default)]
pub struct GateEnv {
    pub gate: String,
    pub window_days: String,
}

impl GateEnv {
    pub fn from_env() -> Self {
        let read = |name: &str| std::env::var(name).unwrap_or_default();
        Self { gate: read("TOPICS_AUTOMATION_GATE"), window_days: read("TOPICS_RECURRENCE_WINDOW_DAYS") }
    }

    fn mode(&self) -> String {
        js_text::trim(&self.gate).to_lowercase()
    }

    pub fn gate_off(&self) -> bool {
        self.mode() == "off"
    }

    pub fn gate_enforced(&self) -> bool {
        !matches!(self.mode().as_str(), "warn" | "off")
    }

    pub fn recurrence_window_days(&self) -> f64 {
        let raw = js_text::trim(&self.window_days);
        raw.parse::<f64>().ok().filter(|n| n.is_finite() && *n >= 0.0).unwrap_or(7.0)
    }
}

pub fn repeated_request_note(text: &str, description: Option<&str>, by: &str) -> String {
    let description = js_text::trim(description.unwrap_or(""));
    let body = if js_text::len(description) > REPEATED_DESCRIPTION_MAX_CHARS {
        format!("{}…", js_text::head(description, REPEATED_DESCRIPTION_MAX_CHARS))
    } else {
        description.to_string()
    };
    let mut lines = vec![format!("Richiesta ripetuta da {by}: nessuna card nuova, il testo è qui."), format!("Titolo: {}", js_text::trim(text))];
    if !body.is_empty() {
        lines.push(format!("Descrizione: {body}"));
    }
    lines.join("\n")
}

fn note(task_id: &str, project_id: &str, content: String) -> AddCommentArgs {
    AddCommentArgs {
        task_id: task_id.into(),
        author: "system".into(),
        kind: Some("service".into()),
        project_id: Some(project_id.into()),
        content,
        ..Default::default()
    }
}

fn agent_update(task_id: &str, by: &str, project_id: &str, patch: UpdateTaskPatch) -> UpdateArgs {
    UpdateArgs { task_id: task_id.into(), actor: Actor::Agent, by: by.into(), project_id: Some(project_id.into()), patch, ..Default::default() }
}

fn some_text(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

fn duplicate(near: &Value) -> bool {
    near["duplicate"].as_bool() == Some(true)
}

pub fn absorb_repeated_request(svc: &dyn CardWrites, req: &RepeatedRequest, allow_duplicate: bool) -> Result<DedupeVerdict> {
    if allow_duplicate {
        return Ok(DedupeVerdict::None);
    }
    let text = js_text::trim(&req.text);
    let key = some_text(&req.idempotency_key);
    if text.is_empty() && key.is_none() {
        return Ok(DedupeVerdict::None);
    }
    if let Some(twin) = svc.find_open_twin(&req.project_id, Some(text), req.idempotency_key.as_deref(), None, req.roots_only)? {
        let mut args = note(&twin.id, &req.project_id, repeated_request_note(text, req.description.as_deref(), &req.by));
        args.once = Some(true);
        svc.add_comment(&args)?;
        let mut patched = twin;
        if let Some(blocker) = some_text(&req.blocked_by_task_id).filter(|b| Some(*b) != patched.blocked_by_task_id.as_deref()) {
            let patch = UpdateTaskPatch { blocked_by_task_id: Some(Some(blocker.into())), ..Default::default() };
            patched = svc.update(&agent_update(&patched.id, &req.by, &req.project_id, patch))?;
        }
        return Ok(DedupeVerdict::Absorbed { task: Box::new(patched) });
    }
    if text.is_empty() {
        return Ok(DedupeVerdict::None);
    }
    let twins: Vec<Value> = svc
        .find_duplicates(&req.project_id, text, 3, req.roots_only)?
        .into_iter()
        .filter(duplicate)
        .map(|n| {
            // `Number(score.toFixed(3))`.
            let score: f64 = format!("{:.3}", n["score"].as_f64().unwrap_or(0.0)).parse().unwrap_or(0.0);
            json!({ "id": n["task"]["id"], "text": n["task"]["text"], "score": score })
        })
        .collect();
    Ok(if twins.is_empty() { DedupeVerdict::None } else { DedupeVerdict::Similar { twins } })
}

/// `mainCiCauseKey`: one key for every report of the same red main.
pub fn main_ci_cause_key(text: &str, project_id: &str) -> Option<String> {
    let t = text.to_lowercase();
    let has = |pattern: &str| Regex::new(pattern).is_ok_and(|re| re.is_match(&t));
    let red = has(r"(?-u:\b)main(?-u:\b)")
        && has(r"(?-u:\b)(ci|gates?|bundle|check|checks|build|test|tests|e2e)(?-u:\b)")
        && has(r"(fall|rott|ross|(?-u:\b)red(?-u:\b)|fail|broken)");
    red.then(|| format!("main-ci:{project_id}"))
}

pub fn is_automation_creator(created_by: Option<&str>) -> bool {
    created_by.is_some_and(|c| !c.is_empty() && c != "human")
}

/// Says on the blocked card why the blocker was opened, and wires it.
pub fn note_and_wire_blocker(svc: &dyn CardWrites, blocked_id: &str, blocker_id: &str, project_id: &str, by: &str) -> Result<Option<Task>> {
    let mut args = note(blocked_id, project_id, format!("Card {blocker_id} was opened because it blocks this one."));
    args.quiet = Some(true);
    svc.add_comment(&args)?;
    let blocked = svc.get(blocked_id, Some(project_id))?.map(|d| d.task);
    let Some(blocked) = blocked.filter(|b| some_text(&b.blocked_by_task_id).is_none() && b.id != blocker_id) else { return Ok(None) };
    let patch = UpdateTaskPatch { blocked_by_task_id: Some(Some(blocker_id.into())), ..Default::default() };
    svc.update(&agent_update(&blocked.id, by, project_id, patch)).map(Some)
}

/// The digit runs of a title, as `match(/\d+/g)` joined by commas.
fn digits_of(value: &str) -> String {
    value.split(|c: char| !c.is_ascii_digit()).filter(|run| !run.is_empty()).collect::<Vec<_>>().join(",")
}

pub fn gate_automation_card(svc: &dyn CardWrites, req: &AutomationCardRequest, now_ms: i64, env: &GateEnv) -> Result<AutomationVerdict> {
    let proceed = AutomationVerdict::Proceed { warning: None, fingerprint: None };
    if !is_automation_creator(Some(&req.created_by)) || env.gate_off() {
        return Ok(proceed);
    }
    let text = js_text::trim(&req.text);
    let declared = js_text::trim(req.fingerprint.as_deref().unwrap_or(""));
    let fingerprint = if declared.is_empty() { main_ci_cause_key(text, &req.project_id).unwrap_or_default() } else { declared.to_string() };
    if !req.allow_duplicate && (!text.is_empty() || !fingerprint.is_empty()) {
        let mut twin = svc.find_open_twin(&req.project_id, Some(text), req.idempotency_key.as_deref(), Some(&fingerprint), req.roots_only)?;
        if twin.is_none() && !req.no_near_title && text.split(js_text::is_space).filter(|w| !w.is_empty()).count() >= 5 {
            for near in svc.find_duplicates(&req.project_id, text, 3, req.roots_only)? {
                if !duplicate(&near) || digits_of(near["task"]["text"].as_str().unwrap_or("")) != digits_of(text) {
                    continue;
                }
                // A card that cannot be read is not a twin.
                let card = svc.get(near["task"]["id"].as_str().unwrap_or(""), Some(&req.project_id)).ok().flatten().map(|d| d.task);
                if let Some(card) = card.filter(|c| c.status != "done") {
                    twin = Some(card);
                    break;
                }
            }
        }
        if let Some(twin) = twin {
            let mut args = note(&twin.id, &req.project_id, repeated_request_note(text, req.description.as_deref(), &req.created_by));
            args.quiet = Some(true);
            svc.add_comment(&args)?;
            return Ok(AutomationVerdict::Merged { task: Box::new(twin) });
        }
    }

    let window_days = env.recurrence_window_days();
    if !fingerprint.is_empty() && window_days > 0.0 {
        let since = now_ms.saturating_sub((window_days * 86_400_000.0) as i64);
        if let Some(closed) = svc.find_closed_twin(&req.project_id, &fingerprint, since, req.roots_only)? {
            return reopen_recurring(svc, &closed, req, text).map(|t| AutomationVerdict::Merged { task: Box::new(t) });
        }
    }

    // A healthcheck with its own fingerprint is a defect it watches.
    let monitored = req.created_by.starts_with("cron:") && !declared.is_empty();
    let enforce = req.enforce.unwrap_or_else(|| env.gate_enforced());
    let mut warning: Option<String> = None;
    if !monitored && automation_card_reason(req.blocks.as_deref(), req.source.as_deref(), req.kind.as_deref()).is_none() {
        if enforce {
            return Ok(AutomationVerdict::Refused { error: AUTOMATION_CARD_REFUSAL.into(), code: "no_reason".into(), status: 409 });
        }
        warning = Some(format!(
            "{AUTOMATION_WARNING_PREFIX} {AUTOMATION_CARD_REFUSAL} It was accepted for now; the creation will be refused once the callers send these fields."
        ));
    }
    let blocks = js_text::trim(req.blocks.as_deref().unwrap_or(""));
    if !blocks.is_empty() && svc.get(blocks, Some(&req.project_id)).ok().flatten().is_none() {
        let error = format!("`blocks` names card {blocks}, which is not on this board.");
        if enforce {
            return Ok(AutomationVerdict::Refused { error, code: "unknown_blocks".into(), status: 409 });
        }
        warning = Some(match warning {
            Some(before) => format!("{before} {error}"),
            None => error,
        });
    }
    let derived = (declared.is_empty() && !fingerprint.is_empty()).then_some(fingerprint);
    Ok(AutomationVerdict::Proceed { warning, fingerprint: derived })
}

pub(super) fn reopen_recurring(svc: &dyn CardWrites, closed: &Task, req: &AutomationCardRequest, text: &str) -> Result<Task> {
    let previous = svc.get(&closed.id, Some(&req.project_id))?.map(|d| d.comments).unwrap_or_default();
    let times = previous.iter().filter(|c| c.content.starts_with(RECURRENCE_NOTE_PREFIX)).count() + 2;
    let patch = UpdateTaskPatch { status: Some("todo".into()), ..Default::default() };
    let reopened = svc.update(&agent_update(&closed.id, &req.created_by, &req.project_id, patch))?;
    let described = js_text::trim(req.description.as_deref().unwrap_or(""));
    let reason = if described.is_empty() { text } else { described };
    svc.add_comment(&note(
        &closed.id,
        &req.project_id,
        format!("{RECURRENCE_NOTE_PREFIX} ({times}° volta): {}", js_text::head(reason, REPEATED_DESCRIPTION_MAX_CHARS)),
    ))?;
    Ok(reopened)
}
