use serde_json::Value;

use super::{to_value, Answer};
use crate::api::{AddCommentArgs, TaskError, TaskService};

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let s = |k: &str| args[k].as_str().unwrap_or_default();
    let o = |k: &str| args[k].as_str();
    Some(match name {
        "addComment" => serde_json::from_value::<AddCommentArgs>(args.clone())
            .map_err(|e| TaskError::new("driver", e.to_string()))
            .and_then(|a| svc.add_comment(&a))
            .and_then(to_value),
        "recheckRecentDeliveries" => svc.recheck_recent_deliveries(s("sinceIso")).and_then(to_value),
        "claimInterruption" => svc.claim_interruption(s("taskId"), s("note"), o("by"), args.get("slot")).and_then(to_value),
        "pendingReopen" => svc.pending_reopen(s("taskId")).and_then(to_value),
        "claimNudge" => svc.claim_nudge(s("taskId"), s("text")).and_then(to_value),
        "markInterrupted" => {
            let ids: Vec<String> = serde_json::from_value(args["taskIds"].clone()).unwrap_or_default();
            svc.mark_interrupted(&ids, s("by")).and_then(to_value)
        }
        "noteStranded" => svc.note_stranded(s("taskId"), s("note")).and_then(to_value),
        _ => return None,
    })
}
