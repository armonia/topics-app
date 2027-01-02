//! `goalsView` of `shared/plan.ts`: the plan as the board's goal cards read it:
//! areas, milestones and their cards, nothing else. A card that is done, or in a
//! milestone no longer open, keeps only its id and status.

use serde_json::{json, Value};

const TITLE_MAX: usize = 200;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `text.slice(0, n)`: a pair cut in half is dropped, which JSON could not carry.
fn head(text: &str, n: usize) -> String {
    let mut used = 0;
    text.chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= n
        })
        .collect()
}

fn with_children(mut out: Value, card: &Value, of: fn(&Value) -> Value) -> Value {
    if let Some(children) = card.get("children") {
        out["children"] = list(children).iter().map(of).collect();
    }
    out
}

fn stub(card: &Value) -> Value {
    with_children(json!({ "id": card["id"], "status": card["status"], "signals": [] }), card, stub)
}

fn slim(card: &Value) -> Value {
    if card["status"] == "done" {
        return stub(card);
    }
    let mut out = json!({
        "id": card["id"], "text": head(card["text"].as_str().unwrap_or(""), TITLE_MAX), "status": card["status"],
        "projectId": card["projectId"], "signals": card["signals"],
    });
    if let Some(survivor) = card.get("duplicateOf").filter(|d| d.as_str().is_some_and(|d| !d.is_empty())) {
        out["duplicateOf"] = survivor.clone();
    }
    with_children(out, card, slim)
}

fn milestone(m: &Value) -> Value {
    let card = if m["status"] == "open" { slim } else { stub };
    let tasks: Vec<Value> = list(&m["tasks"]).iter().map(card).collect();
    json!({ "id": m["id"], "areaId": m["areaId"], "title": m["title"], "status": m["status"], "targetDate": m["targetDate"], "progress": m["progress"], "tasks": tasks })
}

pub fn goals_view(mut tree: Value) -> Value {
    let projects = list(&tree["projects"])
        .iter()
        .map(|p| {
            let areas: Vec<Value> = list(&p["areas"])
                .iter()
                .map(|a| {
                    let milestones: Vec<Value> = list(&a["milestones"]).iter().map(milestone).collect();
                    json!({ "id": a["id"], "projectId": a["projectId"], "name": a["name"], "position": a["position"], "milestones": milestones })
                })
                .collect();
            // The open cards of no goal: the panel offers them to a group.
            let unplaced: Vec<Value> = list(&p["unplaced"]["tasks"]).iter().filter(|c| c["status"] != "done").map(slim).collect();
            json!({ "projectId": p["projectId"], "name": p["name"], "unplaced": { "tasks": unplaced }, "areas": areas })
        })
        .collect();
    tree["projects"] = projects;
    tree
}
