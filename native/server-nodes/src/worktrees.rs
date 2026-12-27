//! `server/routes/nodes-worktrees.ts` and the policy shape of
//! `services/worktree-policy.ts`: this machine's worktrees as its primary sees them.

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::ports::SettingError;
use crate::serve::{Call, Nodes, Routed};
use crate::{coded, json_answer, scope};

/// How long a cleanup pass is waited for before the route answers `started`.
const GC_ANSWER_WAIT: Duration = Duration::from_secs(5);

/// Wire name and setting of each policy field.
const FIELDS: [(&str, &str); 7] = [
    ("root", "worktreeRoot"),
    ("maxPerProject", "worktreeMaxPerProject"),
    ("diskFloorGb", "worktreeDiskFloorGb"),
    ("gcForeign", "gcForeign"),
    ("gcMode", "worktreeGcMode"),
    ("abandonDays", "worktreeAbandonDays"),
    ("cargoTargetMode", "cargoTargetMode"),
];

/// `parsePolicyShape`: the fields given, and whether it is a preview.
fn parse_policy(body: Option<&Value>) -> Result<(Map<String, Value>, bool), Vec<SettingError>> {
    let error = |field: &str, message: String| SettingError { field: field.into(), message, code: None };
    let Some(body) = body.and_then(Value::as_object) else { return Err(vec![error("", "body must be a JSON object".into())]) };
    let keys = FIELDS.map(|(wire, _)| wire).join(", ");
    let (mut errors, mut policy, mut dry_run) = (Vec::new(), Map::new(), false);
    for (key, value) in body {
        if key == "dryRun" {
            match value.as_bool() {
                Some(flag) => dry_run = flag,
                None => errors.push(error(key, "expected a boolean".into())),
            }
        } else if !FIELDS.iter().any(|(wire, _)| wire == key) {
            errors.push(error(key, format!("unknown field; expected one of: {keys}")));
        } else if !(value.is_null() || value.is_string() || value.is_number()) {
            errors.push(error(key, "expected a string, a number or null".into()));
        } else {
            policy.insert(key.clone(), value.clone());
        }
    }
    if errors.is_empty() && policy.is_empty() {
        errors.push(error("", format!("no policy field; expected one of: {keys}")));
    }
    if errors.is_empty() {
        Ok((policy, dry_run))
    } else {
        Err(errors)
    }
}

/// How much the cleanup may remove: list, saved, remove. Nothing written is
/// `saved`, Bun's default, and `list` in the environment wins.
fn gc_reach(settings: &Map<String, Value>, env: Option<&str>) -> u8 {
    let clean = |raw: &str| raw.trim().to_lowercase();
    let from_env = env.map(clean).unwrap_or_default();
    if from_env == "list" {
        return 0;
    }
    match settings.get("worktreeGcMode").and_then(Value::as_str).map_or(from_env, clean).as_str() {
        "" | "saved" => 1,
        "remove" => 2,
        _ => 0,
    }
}

/// `worktreeGcModeLoosens`: does the change let the cleanup remove more folders?
/// Compared without the environment too.
fn gc_mode_loosens(before: &Map<String, Value>, patch: &Map<String, Value>) -> bool {
    if !patch.contains_key("worktreeGcMode") {
        return false;
    }
    let mut after = before.clone();
    after.extend(patch.clone());
    let env = std::env::var("TOPICS_WORKTREE_GC_MODE").ok();
    [env.as_deref(), None].iter().any(|env| gc_reach(&after, *env) > gc_reach(before, *env))
}

/// `currentPolicy`: the values the settings hold, by wire name.
fn current_policy(settings: &Map<String, Value>) -> Value {
    let fields = FIELDS.iter().map(|(wire, setting)| {
        let value = settings.get(*setting).filter(|v| v.is_string() || v.is_number()).cloned().unwrap_or(Value::Null);
        (wire.to_string(), value)
    });
    Value::Object(fields.collect())
}

/// Error fields renamed back to the wire names the caller sent.
fn errors_json(errors: Vec<SettingError>) -> Value {
    let errors = errors.into_iter().map(|e| {
        let field = FIELDS.iter().find(|(_, setting)| *setting == e.field).map_or(e.field.as_str(), |(wire, _)| *wire);
        let mut out = json!({ "field": field, "message": e.message });
        if let Some(code) = e.code.filter(|c| !c.is_empty()) {
            out["code"] = json!(code);
        }
        out
    });
    Value::Array(errors.collect())
}

fn invalid_policy(errors: Vec<SettingError>) -> Value {
    json!({ "error": "invalid worktree policy", "code": "invalid_input", "errors": errors_json(errors) })
}

impl Nodes {
    pub(crate) fn worktrees(self: &Arc<Self>, call: &Call) -> Routed {
        // A delegated credential first: it is scoped to one run, not to this disk.
        if call.delegated_id().is_some() {
            return Ok(coded(403, "a delegated credential cannot reach this machine's worktrees", "delegated_scope"));
        }
        if let Some(identity) = &call.identity {
            if !identity.owner {
                return Ok(coded(403, "not available to a guest", "guest_forbidden"));
            }
            if let Some(device) = call.device().map(str::to_string) {
                let foreign = self.read(move |db| Ok(scope::is_node_device(db, &device) && !scope::may_drive_node_runs(db, &device)?))?;
                if foreign {
                    return Ok(coded(403, "only the primary holding this node's channel steers its worktrees", "node_scope"));
                }
            }
        }
        if let Some(stale) = self.guard_primary(call)? {
            return Ok(stale);
        }
        let method = call.method.as_str();
        let not_allowed = || Ok(json_answer(405, json!({ "error": "method not allowed" })));
        match call.pathname.as_str() {
            "/api/nodes/worktrees" => {
                if method != "GET" {
                    return not_allowed();
                }
                let summary = self.host.worktree_summary()?;
                let mut out = json!({ "worktreeStandard": 1, "summary": summary });
                if call.query_value("list").as_deref() == Some("1") {
                    out["entries"] = self.host.worktree_entries()?;
                }
                Ok(json_answer(200, out))
            }
            "/api/nodes/worktrees/gc" => {
                if method != "POST" {
                    return not_allowed();
                }
                if call.query_value("dryRun").as_deref() == Some("1") {
                    return Ok(match self.host.worktree_plan()? {
                        Some(plan) => json_answer(200, json!({ "dryRun": true, "plan": plan })),
                        None => coded(500, "the preview could not be built", "internal"),
                    });
                }
                let (done, waited) = mpsc::channel();
                let nodes = self.clone();
                std::thread::spawn(move || {
                    let result = nodes.host.worktree_gc();
                    nodes.host.forget_worktree_summary();
                    // A failure after the answer has nobody left to hear it.
                    match &result {
                        Ok(Err(error)) => eprintln!("[worktree-gc] pass asked by the primary failed: {error}"),
                        Err(missing) => eprintln!("[worktree-gc] pass asked by the primary failed: not wired: {}", missing.0),
                        Ok(Ok(_)) => {}
                    }
                    let _ = done.send(result);
                });
                Ok(match waited.recv_timeout(GC_ANSWER_WAIT) {
                    Ok(result) => match result? {
                        Ok(result) => json_answer(200, json!({ "ok": true, "result": result })),
                        Err(_) => crate::error_response(500, "Internal Server Error"),
                    },
                    Err(RecvTimeoutError::Timeout) => json_answer(202, json!({ "ok": true, "started": true, "result": null })),
                    Err(RecvTimeoutError::Disconnected) => crate::error_response(500, "Internal Server Error"),
                })
            }
            _ => {
                if method != "PUT" {
                    return not_allowed();
                }
                let (policy, dry_run) = match parse_policy(call.json().as_ref()) {
                    Ok(shape) => shape,
                    Err(errors) => return Ok(json_answer(400, invalid_policy(errors))),
                };
                let body: Map<String, Value> = FIELDS.iter().filter_map(|(wire, setting)| Some((setting.to_string(), policy.get(*wire)?.clone()))).collect();
                let (patch, errors) = self.host.validate_settings(body)?;
                if !errors.is_empty() {
                    return Ok(json_answer(400, invalid_policy(errors)));
                }
                let mut settings = self.host.settings()?;
                let before = current_policy(&settings);
                let loosens = gc_mode_loosens(&settings, &patch);
                if dry_run {
                    settings.extend(patch);
                    return Ok(json_answer(200, json!({ "ok": true, "dryRun": true, "before": before, "after": current_policy(&settings), "gcModeLoosens": loosens })));
                }
                // The primary asked the person before sending it; anybody else on this machine is an agent until signed.
                let from_primary = match call.device().map(str::to_string) {
                    Some(device) => self.read(move |db| Ok(scope::is_node_device(db, &device)))?,
                    None => false,
                };
                if loosens && !from_primary && !self.host.is_verified_person(call)? {
                    return Ok(json_answer(403, self.host.person_only_body("letting the cleanup remove worktrees")?));
                }
                self.host.apply_settings(patch)?;
                self.host.forget_worktree_summary();
                Ok(json_answer(200, json!({ "ok": true, "before": before, "after": current_policy(&self.host.settings()?) })))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_loosens_the_cleanup_is_the_mode_in_force_not_the_word_remove() {
        let mode = |v: Value| Map::from_iter([("worktreeGcMode".to_string(), v)]);
        assert!(gc_mode_loosens(&mode("list".into()), &mode("saved".into())));
        // Clearing a person's `list` falls back to the default, which removes.
        assert!(gc_mode_loosens(&mode("list".into()), &mode(Value::Null)));
        assert!(gc_mode_loosens(&Map::new(), &mode("remove".into())));
        assert!(!gc_mode_loosens(&Map::new(), &mode("saved".into())));
        assert!(!gc_mode_loosens(&mode("remove".into()), &mode("list".into())));
        assert!(!gc_mode_loosens(&mode("list".into()), &Map::new()));
    }
}
