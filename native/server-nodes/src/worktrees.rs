//! `server/routes/nodes-worktrees.ts`, the policy shape of
//! `services/worktree-policy.ts` and the summary of `services/worktree-summary.ts`:
//! this machine's worktrees as its primary sees them.

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::ports::SettingError;
use crate::serve::{now_ms, Call, Nodes, Routed};
use crate::{coded, json_answer, scope};

/// How long a cleanup pass is waited for before the route answers `started`.
const GC_ANSWER_WAIT: Duration = Duration::from_secs(5);
/// How long a measure stays current.
const SUMMARY_TTL_MS: i64 = 10 * 60_000;

/// Wire name and setting of each policy field.
const FIELDS: [(&str, &str); 6] = [
    ("root", "worktreeRoot"),
    ("maxPerProject", "worktreeMaxPerProject"),
    ("diskFloorGb", "worktreeDiskFloorGb"),
    ("gcForeign", "gcForeign"),
    ("abandonDays", "worktreeAbandonDays"),
    ("cargoTargetMode", "cargoTargetMode"),
];

/// The last measure, served without waiting; a stale one is taken again in the
/// background, one at a time.
#[derive(Default)]
pub struct SummaryCache(Mutex<Measure>);

#[derive(Default)]
struct Measure {
    /// Summary, folders, when.
    last: Option<(Value, Value, i64)>,
    running: bool,
    /// Bumped by `invalidate`: an older measure must not land over the new state.
    generation: u64,
}

impl SummaryCache {
    fn lock(&self) -> MutexGuard<'_, Measure> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn invalidate(&self) {
        let mut measure = self.lock();
        measure.generation += 1;
        measure.last = None;
    }
}

/// `summarizePlan`.
fn summarize(plan: &Value, root: &str, free_gb: Option<f64>, at_ms: i64) -> Value {
    let none = Vec::new();
    let entries = plan["entries"].as_array().unwrap_or(&none);
    let of = |cls: &str| entries.iter().filter(|e| e["cls"] == cls).count();
    let weighed: Vec<f64> = entries.iter().filter(|e| e["cls"] != "foreign").filter_map(|e| e["bytes"].as_f64()).collect();
    json!({
        "root": root,
        "count": of("tracked") + of("orphan"),
        "bytes": (!weighed.is_empty()).then(|| weighed.iter().sum::<f64>() as i64),
        "rootFreeGb": free_gb.map(|gb| number((gb * 10.0).round() / 10.0)),
        "foreign": plan["foreignCount"],
        "ghosts": of("ghost"),
        "orphans": of("orphan"),
        "scanMs": plan["scanMs"],
        "at": topics_server_core::js::iso_time(at_ms),
    })
}

/// A JavaScript number: a whole one prints without a point.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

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
    /// The last measure and its folders, never waiting.
    fn summary(self: &Arc<Self>) -> (Value, Value) {
        let mut measure = self.summary.lock();
        let stale = measure.last.as_ref().is_none_or(|(.., at)| now_ms() - at >= SUMMARY_TTL_MS);
        if stale && !measure.running {
            measure.running = true;
            let (nodes, generation) = (self.clone(), measure.generation);
            std::thread::spawn(move || nodes.measure(generation));
        }
        match &measure.last {
            Some((summary, entries, _)) => (summary.clone(), entries.clone()),
            None => (Value::Null, Value::Null),
        }
    }

    fn measure(&self, generation: u64) {
        let taken = self.host.worktree_plan(true).and_then(|plan| {
            let Some(plan) = plan else { return Ok(None) };
            let (root, free) = self.host.worktree_root()?;
            let at = now_ms();
            Ok(Some((summarize(&plan, &root, free, at), plan["entries"].clone(), at)))
        });
        let mut measure = self.summary.lock();
        measure.running = false;
        match taken {
            Ok(Some(taken)) if measure.generation == generation => measure.last = Some(taken),
            Ok(_) => {}
            Err(missing) => eprintln!("[worktree-summary] the measure failed: not wired: {}", missing.0),
        }
    }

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
                self.host.worktrees_ready()?;
                let (summary, entries) = self.summary();
                let mut out = json!({ "worktreeStandard": 1, "summary": summary });
                if call.query_value("list").as_deref() == Some("1") {
                    // The folders come from the same measure, asked twice as in Bun.
                    out["entries"] = entries;
                }
                Ok(json_answer(200, out))
            }
            "/api/nodes/worktrees/gc" => {
                if method != "POST" {
                    return not_allowed();
                }
                self.host.worktrees_ready()?;
                if call.query_value("dryRun").as_deref() == Some("1") {
                    return Ok(match self.host.worktree_plan(false)? {
                        Some(plan) => json_answer(200, json!({ "dryRun": true, "plan": plan })),
                        None => coded(500, "the preview could not be built", "internal"),
                    });
                }
                let (done, waited) = mpsc::channel();
                let nodes = self.clone();
                std::thread::spawn(move || {
                    let result = nodes.host.worktree_gc();
                    nodes.summary.invalidate();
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
                if dry_run {
                    settings.extend(patch);
                    return Ok(json_answer(200, json!({ "ok": true, "dryRun": true, "before": before, "after": current_policy(&settings) })));
                }
                self.host.apply_settings(patch)?;
                self.summary.invalidate();
                Ok(json_answer(200, json!({ "ok": true, "before": before, "after": current_policy(&self.host.settings()?) })))
            }
        }
    }
}
