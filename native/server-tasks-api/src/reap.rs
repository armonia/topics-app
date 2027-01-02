//! `tasks-reap.ts`: what closing a card does to its worktree and its remote
//! drafts, the delivery capture and the url probe.

use serde_json::{json, Value};

use crate::call::{field, str_of, strings, truthy, Call, Detached};
use crate::ports::{PortError, Ports};

/// `reapAfterLand`: the worktree goes only when the land can be shown to have worked.
/// Public: the land module (another crate) calls it.
pub fn reap_after_land(ports: &dyn Ports, task_id: &str, outcome: &str) -> Result<(), PortError> {
    let has = |door: &str| -> Result<bool, PortError> { Ok(truthy(&ports.host_has(json!(door))?)) };
    if !has("deleteTaskWorktree")? {
        return Ok(());
    }
    let dirt = if has("taskWorktreeDirtProbe")? {
        ports.task_worktree_dirt_probe(json!(task_id), Value::Null).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let branch = if has("taskBranchStatus")? {
        ports.task_branch_status(json!(task_id)).unwrap_or_else(|_| json!("unmerged"))
    } else {
        Value::Null
    };
    // No branch worktree to reason about (in-place task): nothing to reap.
    if dirt.is_null() && branch.is_null() {
        return Ok(());
    }
    let mut input = json!({
        "outcome": outcome,
        "branchAfter": if branch.is_null() { json!("gone") } else { branch },
        "dirtAfter": if dirt.is_null() { json!([]) } else { dirt["paths"].clone() },
    });
    if !dirt.is_null() {
        input["dirtReadable"] = dirt["ok"].clone();
    }
    input["mergedPrNote"] = ports.task_merged_pr_note(json!(task_id)).unwrap_or(Value::Null);
    let post = ports.decide_post_land_reap(input)?;
    let action = field(&post, "action");
    // `free-checkout` is not executed here: the person is looking at this card.
    if action == "keep" || action == "free-checkout" {
        let note = if action == "free-checkout" {
            " Il GC libererà la cartella (conservando il branch) quando il task sarà chiuso." // allow-italian: thread line
        } else {
            ""
        };
        ports.svc_add_comment(json!({
            "taskId": task_id, "author": "system",
            "content": format!("⚠️ Worktree NON ripulito: {}. Il branch del task è stato conservato. Recupera il lavoro o cancellalo a mano.{note}", field(&post, "reason")), // allow-italian: thread line
        }))?;
        return Ok(());
    }
    let removed = ports.delete_task_worktree(json!(task_id));
    if let Err(refused) = &removed {
        ports.svc_add_comment(json!({
            "taskId": task_id, "author": "system",
            "content": format!("⚠️ Worktree NON ripulito: {}. La cartella e il branch sono rimasti.", refused.message), // allow-italian: thread line
        }))?;
    }
    if truthy(&removed.unwrap_or(json!(false))) {
        ports.svc_add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": "Worktree e branch del task ripuliti." }))?; // allow-italian
    }
    Ok(())
}

/// Branches an OTHER open card still carries, with the ids of those cards. An
/// unreadable database keeps every branch (`None`).
fn open_cards_using(ports: &dyn Ports, task_id: &str, branches: &[String]) -> Option<Vec<(String, Vec<String>)>> {
    let id = task_id.to_string();
    let rows = ports.db().read_blocking(move |db| {
        let mut read = db.prepare(
            "SELECT id, delivery_branch, prior_branch, base_branch, past_delivery_branches FROM tasks \
             WHERE id != ? AND COALESCE(archived, 0) = 0 AND status IN ('todo', 'in_progress', 'review')",
        )?;
        let rows = read.query_map([id], |row| {
            let text = |i: usize| row.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
            Ok((row.get::<_, String>(0)?, [text(1)?, text(2)?, text(3)?], text(4)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()
    });
    let rows = match rows {
        Ok(rows) => rows,
        Err(error) => {
            eprintln!("[land] open-card branch check failed for {task_id}; keeping every branch: {error}");
            return None;
        }
    };
    let mut used: Vec<(String, Vec<String>)> = Vec::new();
    for (card, named, past) in rows {
        let own: Vec<&str> = named.iter().map(String::as_str).chain(past.split_whitespace()).map(crate::patch::js_trim).filter(|b| !b.is_empty()).collect();
        for branch in branches.iter().filter(|b| own.contains(&b.as_str())) {
            match used.iter_mut().find(|(b, _)| b == branch) {
                Some((_, cards)) => cards.push(card.clone()),
                None => used.push((branch.clone(), vec![card.clone()])),
            }
        }
    }
    Some(used)
}

/// The card asked for its branches to stay on origin (LAND-36). Deleting them cannot
/// be undone, so an unreadable database keeps them.
fn keeps_remote_branch(ports: &dyn Ports, task_id: &str) -> bool {
    let id = task_id.to_string();
    let asked = ports.db().read_blocking(move |db| {
        db.query_row("SELECT COUNT(*) FROM tasks WHERE id = ? AND keep_remote_branch = 1", [id], |row| row.get::<_, i64>(0))
    });
    asked.map(|n| n > 0).unwrap_or_else(|error| {
        eprintln!("[land] keep-branch request unreadable for {task_id}, the branches stay: {error}");
        true
    })
}

/// What `sweepRemoteDelivery` may be told beyond the card itself.
#[derive(Default)]
pub struct Sweep {
    pub cwd: Option<String>,
    pub landed: Option<String>,
    pub extra: Vec<Value>,
}

/// `sweepRemoteDelivery`: the draft pull requests and origin branches of every
/// branch the card delivered on. Public: the land module calls it too.
pub fn sweep_remote_delivery(ports: &dyn Ports, project_id: &str, task_id: &str, reason: &str, over: Sweep) -> Result<(), PortError> {
    let got = ports.svc_get(json!(task_id), json!(project_id))?;
    let landed = crate::patch::js_trim(over.landed.as_deref().unwrap_or("")).to_string();
    let tried: Vec<Value> = ports
        .attempts_list(json!(task_id))
        .ok()
        .and_then(|a| a.as_array().map(|a| a.iter().map(|x| x["branch"].clone()).collect()))
        .unwrap_or_default();
    let mut branches: Vec<String> = Vec::new();
    let named = [json!(landed), got["task"]["deliveryBranch"].clone()];
    for raw in named.iter().chain(&over.extra).chain(&tried) {
        let branch = crate::patch::js_trim(raw.as_str().unwrap_or(""));
        if !branch.is_empty() && !branches.iter().any(|b| b == branch) {
            branches.push(branch.to_string());
        }
    }
    if branches.is_empty() {
        return Ok(());
    }
    // A branch an open card still starts from is not the archived card's to delete.
    let Some(in_use) = open_cards_using(ports, task_id, &branches) else { return Ok(()) };
    for (branch, cards) in &in_use {
        eprintln!("[land] remote cleanup for {task_id} keeps {branch}: {} still use it", cards.join(", "));
    }
    branches.retain(|b| !in_use.iter().any(|(used, _)| used == b));
    if branches.is_empty() {
        return Ok(());
    }
    let cwd = match over.cwd.filter(|c| !c.is_empty()) {
        Some(cwd) => cwd,
        None => {
            let mut found = None;
            for dir in ports.list_project_dirs().map(|v| strings(&v)).unwrap_or_default() {
                if ports.project_id_for_path(json!(dir))?.as_str() == Some(project_id) {
                    found = Some(dir);
                    break;
                }
            }
            match found {
                Some(dir) => dir,
                None => return Ok(()),
            }
        }
    };
    let keep_branch = keeps_remote_branch(ports, task_id);
    let mut did: Vec<String> = Vec::new();
    for branch in branches {
        let done = match ports.close_delivery(json!({ "cwd": cwd, "branch": branch, "reason": reason, "closePr": branch != landed, "keepBranch": keep_branch })) {
            Ok(done) if !done.is_null() => done,
            Ok(_) => continue,
            Err(error) => {
                eprintln!("[land] remote cleanup threw for {task_id} on {branch}: {error}");
                continue;
            }
        };
        let problems = strings(&done["problems"]);
        if !problems.is_empty() {
            eprintln!("[land] remote cleanup for {task_id} on {branch}: {}", problems.join("; "));
        }
        let mut half = Vec::new();
        if truthy(&done["pr"]) {
            half.push(format!("chiusa la bozza #{}", topics_server_core::js::stringify(&done["pr"]["number"]))); // allow-italian
        }
        if truthy(&done["branchDeleted"]) {
            half.push(format!("cancellato il ramo `{branch}` su origin")); // allow-italian
        }
        // Said only next to a close that happened: it names which branch that pull request came from.
        if keep_branch && truthy(&done["pr"]) {
            half.push(format!("il ramo `{branch}` resta su origin")); // allow-italian
        }
        if !half.is_empty() {
            did.push(half.join(" e ")); // allow-italian
        }
    }
    // The receipt says only what happened.
    if did.is_empty() {
        return Ok(());
    }
    let receipt = || -> Result<(), PortError> {
        ports.svc_add_comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": format!("Pulizia su GitHub: {}.", did.join("; ")) }))?; // allow-italian
        let fresh = ports.svc_get(json!(task_id), json!(project_id))?;
        if !fresh["task"].is_null() {
            ports.broadcast(crate::call::event("task:updated", project_id, fresh["task"].clone()))?;
        }
        Ok(())
    };
    if let Err(error) = receipt() {
        eprintln!("[land] remote cleanup receipt not written for {task_id}: {error}");
    }
    Ok(())
}

/// `reapAttemptWorkspace`: a losing attempt's worktree, then its chat. Best effort.
pub fn reap_attempt_workspace(ports: &dyn Ports, attempt: &Value) {
    if let Some(worktree) = str_of(attempt, "worktreeId").filter(|w| !w.is_empty()) {
        if let Err(error) = ports.worktree_delete(json!(worktree)) {
            eprintln!("[attempts] reap worktree {worktree}: {error}");
        }
    }
    let Some(topic_id) = str_of(attempt, "topicId").filter(|t| !t.is_empty()) else { return };
    let archive = || -> Result<(), PortError> {
        let topic = ports.topic_by_id(json!(topic_id))?;
        if !topic.is_object() || truthy(&topic["archived"]) {
            return Ok(());
        }
        ports.archive_topic_fully(topic["id"].clone())?;
        Ok(())
    };
    if let Err(error) = archive() {
        eprintln!("[attempts] archive topic {topic_id}: {error}");
    }
}

/// `triggerUrlProbe`: probes the card's output url after the reply.
pub(crate) fn trigger_url_probe(call: &mut Call, task_id: &str, output_url: &Value, project_id: &str) {
    let Some(url) = output_url.as_str().filter(|u| !u.is_empty()).map(String::from) else { return };
    let (task_id, project_id) = (task_id.to_string(), project_id.to_string());
    call.later(move |d: &Detached| {
        let probe = || -> Result<(), PortError> {
            let result = d.ports.probe_url(json!(url))?;
            let updated = d.ports.svc_set_url_probe_status(json!({ "taskId": task_id, "status": result["status"], "checkedAt": result["checkedAt"] }))?;
            if !project_id.is_empty() {
                d.ports.broadcast(crate::call::event("task:updated", &project_id, updated))?;
            }
            Ok(())
        };
        if let Err(error) = probe() {
            eprintln!("[url-probe] background probe failed {task_id}: {error}");
        }
    });
}
