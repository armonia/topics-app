//! The plan tree (`server/services/plan.ts`, read side): Project -> Area ->
//! Milestone -> Card -> Sources. Counts, progress and signals are computed on
//! every read and never stored.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{types::ValueRef, Connection, Params};

use super::js;
use super::ports::{PlanRules, ProjectIds};
use super::projects::{build_project_names, load_registered_projects};

pub const STALE_DAYS: i64 = 7;
const DAY_MS: i64 = 86_400_000;

pub type Row = Map<String, Value>;

/// Rows as SQLite gives them to Bun: column name -> value.
pub fn rows(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<Vec<Row>> {
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().iter().map(|n| n.to_string()).collect();
    let mut out = Vec::new();
    let mut found = statement.query(params)?;
    while let Some(row) = found.next()? {
        let mut map = Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => n.into(),
                ValueRef::Real(n) => js::num(n),
                ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
                ValueRef::Blob(b) => b.to_vec().into(),
            };
            map.insert(name.clone(), value);
        }
        out.push(map);
    }
    Ok(out)
}

use topics_server_core::rusqlite;

fn str_of<'a>(row: &'a Row, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn set(row: &Row, key: &str) -> bool {
    row.get(key).is_some_and(js::truthy)
}

fn get(row: &Row, key: &str) -> Value {
    row.get(key).cloned().unwrap_or(Value::Null)
}

/// A map that iterates in insertion order, as a JS `Map`.
struct Ordered<V> {
    keys: Vec<String>,
    values: HashMap<String, V>,
}

impl<V> Default for Ordered<V> {
    fn default() -> Self {
        Ordered { keys: Vec::new(), values: HashMap::new() }
    }
}

impl<V: Default> Ordered<V> {
    fn entry(&mut self, key: &str) -> &mut V {
        if !self.values.contains_key(key) {
            self.keys.push(key.to_string());
        }
        self.values.entry(key.to_string()).or_default()
    }
    fn get(&self, key: &str) -> Option<&V> {
        self.values.get(key)
    }
}

/// The header state of a group of cards; grouping parents are not work.
pub fn activity_of(all: &[&Value], rules: &dyn PlanRules) -> Value {
    let cards: Vec<&Value> = all.iter().copied().filter(|c| !c.get("grouping").is_some_and(js::truthy)).collect();
    let open: Vec<&Value> = cards.iter().copied().filter(|c| c["status"] != "done").collect();
    let working = open.iter().filter(|c| rules.is_agent_working(c.get("dispatchState").and_then(Value::as_str))).count();
    let review = open.iter().filter(|c| rules.awaits_human(c)).count();
    let stale = |c: &&Value| c["signals"].as_array().is_some_and(|s| s.iter().any(|s| s == "stale"));
    let (state, count) = if working > 0 {
        ("working", working)
    } else if review > 0 {
        ("review", review)
    } else if !open.is_empty() && open.iter().all(stale) {
        ("stale", open.len())
    } else if !open.is_empty() {
        ("todo", open.len())
    } else if !cards.is_empty() {
        ("done", cards.len())
    } else {
        ("empty", 0)
    };
    json!({ "state": state, "count": count })
}

/// {total, done, byStatus}.
pub fn count_cards(cards: &[&Value]) -> Value {
    let mut by_status: Map<String, Value> = Map::new();
    for card in cards {
        let status = js::string(&card["status"]);
        let n = by_status.get(&status).and_then(Value::as_u64).unwrap_or(0);
        by_status.insert(status, (n + 1).into());
    }
    let done = by_status.get("done").cloned().unwrap_or_else(|| 0.into());
    json!({ "total": cards.len(), "done": done, "byStatus": by_status })
}

fn progress_of(all: &[&Value]) -> Value {
    let cards: Vec<&Value> = all.iter().copied().filter(|c| !c.get("grouping").is_some_and(js::truthy)).collect();
    let mut counts = count_cards(&cards);
    let total = counts["total"].as_f64().unwrap_or(0.0);
    let done = counts["done"].as_f64().unwrap_or(0.0);
    counts["ratio"] = js::num(if total == 0.0 { 0.0 } else { done / total });
    counts
}

/// Signals of one card, except duplicate.
pub fn card_signals(task: &Row, owner_of_milestone: bool, now_ms: i64, grouping: bool) -> Vec<String> {
    let mut out = Vec::new();
    let status = str_of(task, "status");
    let open = status != "done";
    if open && status != "review" && (set(task, "delivery_commit") || str_of(task, "landing_state") == "landed") {
        out.push("delivered_but_open".to_string());
    }
    if open && !grouping && !set(task, "assigned_topic_id") && !owner_of_milestone {
        out.push("no_owner".to_string());
    }
    if open && js::date_parse(str_of(task, "updated_at")).is_some_and(|t| now_ms - t > STALE_DAYS * DAY_MS) {
        out.push("stale".to_string());
    }
    out
}

fn implicit_sources(t: &Row) -> Vec<Value> {
    let mut out = Vec::new();
    if set(t, "assigned_topic_id") {
        out.push(json!({ "kind": "topic", "label": "assigned", "topicId": get(t, "assigned_topic_id"), "implicit": true }));
    }
    if set(t, "origin_topic_id") && get(t, "origin_topic_id") != get(t, "assigned_topic_id") {
        out.push(json!({ "kind": "topic", "label": "origin", "topicId": get(t, "origin_topic_id"), "implicit": true }));
    }
    for (column, kind) in [("delivery_branch", "branch"), ("delivery_commit", "commit"), ("checks_state", "check")] {
        if set(t, column) {
            out.push(json!({ "kind": kind, "label": get(t, column), "implicit": true }));
        }
    }
    out
}

#[derive(Default)]
pub struct PlanOptions {
    pub project_id: Option<String>,
    pub include_done: bool,
    pub now_ms: Option<i64>,
    pub known_dirs: Vec<String>,
    pub owner_names: Option<Vec<String>>,
}

fn nest(list: Vec<usize>, cards: &[Value]) -> Vec<Value> {
    let ids: HashSet<&str> = list.iter().filter_map(|i| cards[*i]["id"].as_str()).collect();
    let mut children: HashMap<&str, Vec<Value>> = HashMap::new();
    let mut top = Vec::new();
    for i in list {
        match cards[i].get("parentTaskId").and_then(Value::as_str).filter(|p| ids.contains(p)) {
            Some(mother) => children.entry(mother).or_default().push(cards[i].clone()),
            None => top.push(cards[i].clone()),
        }
    }
    for card in &mut top {
        if let Some(kids) = card["id"].as_str().and_then(|id| children.remove(id)) {
            card["children"] = Value::Array(kids);
        }
    }
    top
}

pub fn build_plan(db: &Connection, options: &PlanOptions, rules: &dyn PlanRules, ids: &dyn ProjectIds) -> rusqlite::Result<Value> {
    let now_ms = options.now_ms.unwrap_or_else(topics_server_core::js::now_ms);
    let include_done = options.include_done;
    let project = options.project_id.as_deref().filter(|p| !p.is_empty());
    let filter: Vec<&str> = project.into_iter().collect();
    let tasks = rows(
        db,
        &format!(
            "SELECT id, project_id, text, status, assigned_topic_id, origin_topic_id, delivery_branch,
            delivery_commit, checks_state, updated_at, created_at, parent_task_id,
            description, stage, human_ask, human_ask_class, review_at, ai_review_reminded_at, ai_review_person_commit, dispatch_state, dispatch_error, dispatch_attempts,
            in_progress_at, delivered_by, delivered_reason, landing_state
       FROM tasks WHERE archived = 0 {}",
            if project.is_some() { "AND project_id = ?" } else { "" }
        ),
        rusqlite::params_from_iter(filter.iter()),
    )?;
    // Threads of open cards only.
    let open_ids: Vec<&str> = tasks.iter().filter(|t| str_of(t, "status") != "done").map(|t| str_of(t, "id")).collect();
    let mut comments_of: HashMap<String, Vec<Value>> = HashMap::new();
    for chunk in open_ids.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let found = rows(
            db,
            &format!("SELECT task_id, content, kind, author, message_id, quiet FROM task_comments\n        WHERE task_id IN ({marks}) ORDER BY created_at, rowid"),
            rusqlite::params_from_iter(chunk.iter()),
        )?;
        for c in found {
            comments_of.entry(str_of(&c, "task_id").to_string()).or_default().push(json!({
                "content": get(&c, "content"), "kind": get(&c, "kind"), "author": get(&c, "author"),
                "messageId": get(&c, "message_id"), "quiet": set(&c, "quiet"),
            }));
        }
    }
    let owner_names = options.owner_names.clone().unwrap_or_else(|| rules.owner_names());
    let mut review_minutes: HashMap<String, f64> = HashMap::new();
    let mut waiting: HashSet<String> = HashSet::new();
    for t in &tasks {
        let project_id = str_of(t, "project_id");
        if str_of(t, "status") == "done" || waiting.contains(project_id) {
            continue;
        }
        let interval = if str_of(t, "status") == "review" {
            *review_minutes.entry(project_id.to_string()).or_insert_with(|| rules.scheduled_review_minutes(project_id))
        } else {
            0.0
        };
        let mut task = t.clone();
        task.insert("reviewAt".into(), get(t, "review_at"));
        task.insert("lastPassAt".into(), get(t, "ai_review_reminded_at"));
        task.insert("reviewIntervalMinutes".into(), js::num(interval));
        let verdict = set(t, "ai_review_person_commit") && get(t, "ai_review_person_commit") == get(t, "delivery_commit");
        task.insert("reviewVerdictPerson".into(), verdict.into());
        let comments = comments_of.get(str_of(t, "id")).map(Vec::as_slice).unwrap_or(&[]);
        if rules.waits_on_person(&Value::Object(task), comments, &owner_names, now_ms) {
            waiting.insert(project_id.to_string());
        }
    }
    let areas = rows(
        db,
        &format!(
            "SELECT id, project_id, name, position FROM plan_areas {} ORDER BY position, created_at",
            if project.is_some() { "WHERE project_id = ?" } else { "" }
        ),
        rusqlite::params_from_iter(filter.iter()),
    )?;
    let milestones = rows(db, "SELECT * FROM plan_milestones ORDER BY position, created_at", [])?;
    let links = rows(db, "SELECT task_id, milestone_id FROM plan_task_links", [])?;
    let sources = rows(db, "SELECT id, task_id, milestone_id, kind, label, url FROM plan_sources ORDER BY created_at", [])?;

    let registered = load_registered_projects(db);
    let known: Vec<Value> = options.known_dirs.iter().map(|d| Value::from(d.as_str())).collect();
    let names = build_project_names(&registered, &known, ids);
    let name_of = |id: &str| names.get(id).map(|e| e.name.clone()).unwrap_or_else(|| rules.unregistered_project_name(id));

    let mut milestone_of: HashMap<String, String> =
        links.iter().map(|l| (str_of(l, "task_id").to_string(), str_of(l, "milestone_id").to_string())).collect();
    let task_by_id: HashMap<&str, &Row> = tasks.iter().map(|t| (str_of(t, "id"), t)).collect();
    // A sub-card lives where its mother lives: walk up, a cycle stops at the first repeat.
    let root_id_of: HashMap<String, String> = tasks
        .iter()
        .map(|t| {
            let mut seen = HashSet::from([str_of(t, "id")]);
            let mut current = t;
            while set(current, "parent_task_id") {
                let Some(up) = task_by_id.get(str_of(current, "parent_task_id")) else { break };
                if str_of(up, "project_id") != str_of(current, "project_id") || !seen.insert(str_of(up, "id")) {
                    break;
                }
                current = up;
            }
            (str_of(t, "id").to_string(), str_of(current, "id").to_string())
        })
        .collect();
    let root_of = |id: &str| root_id_of.get(id).map(String::as_str).unwrap_or(id).to_string();
    let area_of_milestone: HashMap<&str, &str> = milestones.iter().map(|m| (str_of(m, "id"), str_of(m, "area_id"))).collect();
    let project_of_area: HashMap<&str, &str> = areas.iter().map(|a| (str_of(a, "id"), str_of(a, "project_id"))).collect();
    // A link to a milestone of another project does not count.
    let valid_for = |t: &Row, mid: Option<&String>| {
        mid.and_then(|m| area_of_milestone.get(m.as_str()))
            .and_then(|area| project_of_area.get(area))
            .is_some_and(|p| *p == str_of(t, "project_id"))
    };
    // Up first: a mother with no milestone goes where most of her sub-cards are.
    let mut kids: Ordered<(Vec<String>, HashMap<String, usize>)> = Ordered::default();
    for t in &tasks {
        let id = str_of(t, "id");
        let root = root_of(id);
        let Some(mid) = milestone_of.get(id) else { continue };
        if root == id || !valid_for(t, Some(mid)) {
            continue;
        }
        let tally = kids.entry(&root);
        if !tally.1.contains_key(mid) {
            tally.0.push(mid.clone());
        }
        *tally.1.entry(mid.clone()).or_default() += 1;
    }
    for root in &kids.keys {
        let (Some(task), Some(tally)) = (task_by_id.get(root.as_str()), kids.get(root)) else { continue };
        if valid_for(task, milestone_of.get(root)) {
            continue;
        }
        let mut best: Option<(&String, usize)> = None;
        for mid in &tally.0 {
            let n = tally.1[mid];
            if best.is_none_or(|(_, top)| n > top) {
                best = Some((mid, n));
            }
        }
        if let Some((mid, _)) = best {
            milestone_of.insert(root.clone(), mid.clone());
        }
    }
    // Then down: a sub-card with no milestone follows its mother.
    for t in &tasks {
        let id = str_of(t, "id");
        let root = root_of(id);
        if root != id && !milestone_of.contains_key(id) {
            if let Some(mid) = milestone_of.get(&root).cloned() {
                milestone_of.insert(id.to_string(), mid);
            }
        }
    }
    let mut open_kids: HashMap<&str, u32> = HashMap::new();
    for t in &tasks {
        if set(t, "parent_task_id") && str_of(t, "status") != "done" {
            *open_kids.entry(str_of(t, "parent_task_id")).or_default() += 1;
        }
    }
    let grouping: HashSet<&str> = tasks
        .iter()
        .filter(|t| rules.is_grouping_parent(&Value::Object((*t).clone()), open_kids.get(str_of(t, "id")).copied().unwrap_or(0)))
        .map(|t| str_of(t, "id"))
        .collect();
    let milestone_by_id: HashMap<&str, &Row> = milestones.iter().map(|m| (str_of(m, "id"), m)).collect();
    let mut src_by_task: HashMap<String, Vec<Value>> = HashMap::new();
    let mut src_by_milestone: HashMap<String, Vec<Value>> = HashMap::new();
    for s in &sources {
        let map = if set(s, "task_id") { &mut src_by_task } else { &mut src_by_milestone };
        let key = if s.get("task_id").is_some_and(|v| !v.is_null()) { str_of(s, "task_id") } else { str_of(s, "milestone_id") };
        map.entry(key.to_string()).or_default().push(
            json!({ "id": get(s, "id"), "kind": get(s, "kind"), "label": get(s, "label"), "url": get(s, "url"), "implicit": false }),
        );
    }

    // Duplicates: per project and on open cards only.
    let mut duplicate_of: HashMap<String, String> = HashMap::new();
    let mut by_project: Ordered<Vec<usize>> = Ordered::default();
    for (i, t) in tasks.iter().enumerate() {
        by_project.entry(str_of(t, "project_id")).push(i);
    }
    for key in &by_project.keys {
        let open: Vec<Value> = by_project
            .get(key)
            .into_iter()
            .flatten()
            .map(|i| &tasks[*i])
            .filter(|t| str_of(t, "status") != "done")
            .map(|t| json!({ "id": get(t, "id"), "text": get(t, "text"), "description": get(t, "description"), "createdAt": get(t, "created_at") }))
            .collect();
        for (survivor, duplicates) in rules.duplicate_groups(&open) {
            for d in duplicates {
                duplicate_of.insert(d, survivor.clone());
            }
            duplicate_of.insert(survivor.clone(), survivor);
        }
    }

    let cards: Vec<Value> = tasks
        .iter()
        .map(|t| {
            let id = str_of(t, "id");
            let owner = milestone_of.get(id).and_then(|m| milestone_by_id.get(m.as_str())).is_some_and(|m| set(m, "owner"));
            let is_grouping = grouping.contains(id);
            let mut signals = card_signals(t, owner, now_ms, is_grouping);
            let survivor = duplicate_of.get(id);
            let mut card = Map::new();
            for (key, column) in [("id", "id"), ("text", "text"), ("status", "status"), ("stage", "stage"), ("dispatchState", "dispatch_state")] {
                card.insert(key.into(), get(t, column));
            }
            if is_grouping {
                card.insert("grouping".into(), true.into());
            }
            for (key, column) in [("projectId", "project_id"), ("assignedTopicId", "assigned_topic_id"), ("originTopicId", "origin_topic_id"), ("updatedAt", "updated_at")] {
                card.insert(key.into(), get(t, column));
            }
            // The survivor only heads the group: the signal goes on the duplicates.
            let duplicate = survivor.filter(|s| *s != id);
            if duplicate.is_some() {
                signals.insert(0, "duplicate".to_string());
            }
            card.insert("signals".into(), signals.into());
            let mut all_sources = implicit_sources(t);
            all_sources.extend(src_by_task.get(id).cloned().unwrap_or_default());
            card.insert("sources".into(), all_sources.into());
            let root = root_of(id);
            if root != id {
                card.insert("parentTaskId".into(), root.into());
            }
            if let Some(survivor) = duplicate {
                card.insert("duplicateOf".into(), survivor.clone().into());
            }
            Value::Object(card)
        })
        .collect();

    let visible = |t: &Row| include_done || str_of(t, "status") != "done";
    let mut cards_by_milestone: HashMap<String, Vec<usize>> = HashMap::new();
    let mut unplaced_by_project: HashMap<String, Vec<usize>> = HashMap::new();
    let mut all_by_milestone: HashMap<String, Vec<usize>> = HashMap::new();
    let mut all_unplaced: HashMap<String, Vec<usize>> = HashMap::new();
    let place_of = |t: &Row| -> (bool, String) {
        let mid = milestone_of.get(str_of(t, "id"));
        match mid.filter(|m| valid_for(t, Some(m))) {
            Some(m) => (true, m.clone()),
            None => (false, str_of(t, "project_id").to_string()),
        }
    };
    for (i, t) in tasks.iter().enumerate() {
        let own = place_of(t);
        let bucket = if own.0 { &mut all_by_milestone } else { &mut all_unplaced };
        bucket.entry(own.1.clone()).or_default().push(i);
        if visible(t) {
            // A sub-card is listed under her visible mother, wherever its own link points.
            let root_id = root_of(str_of(t, "id"));
            let root = task_by_id.get(root_id.as_str()).filter(|_| root_id != str_of(t, "id"));
            let shown = match root {
                Some(root) if visible(root) => place_of(root),
                _ => own,
            };
            let bucket = if shown.0 { &mut cards_by_milestone } else { &mut unplaced_by_project };
            bucket.entry(shown.1).or_default().push(i);
        }
    }
    let pick = |list: Option<&Vec<usize>>| -> Vec<&Value> { list.into_iter().flatten().map(|i| &cards[*i]).collect() };

    let mut project_ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for row in tasks.iter().chain(&areas) {
        let id = str_of(row, "project_id");
        if seen.insert(id) {
            project_ids.push(id.to_string());
        }
    }
    let labels = rules.family_labels(&project_ids, &name_of);
    let mut built: Vec<(String, String, Value)> = Vec::new();
    for (index, pid) in project_ids.iter().enumerate() {
        let mut project_areas = Vec::new();
        let mut in_milestones: Vec<&Value> = Vec::new();
        for a in areas.iter().filter(|a| str_of(a, "project_id") == pid) {
            let mut list = Vec::new();
            let mut in_area: Vec<&Value> = Vec::new();
            for m in milestones.iter().filter(|m| str_of(m, "area_id") == str_of(a, "id")) {
                let mid = str_of(m, "id");
                let all = pick(all_by_milestone.get(mid));
                let shown = nest(cards_by_milestone.get(mid).cloned().unwrap_or_default(), &cards);
                let mut signals: Vec<Value> = Vec::new();
                for signal in shown.iter().flat_map(|c| c["signals"].as_array().cloned().unwrap_or_default()) {
                    if !signals.contains(&signal) {
                        signals.push(signal);
                    }
                }
                list.push(json!({
                    "id": mid, "areaId": get(m, "area_id"), "title": get(m, "title"),
                    "expectedResult": get(m, "expected_result"), "completionCriteria": get(m, "completion_criteria"),
                    "owner": get(m, "owner"), "status": get(m, "status"), "targetDate": get(m, "target_date"), "position": get(m, "position"),
                    "progress": progress_of(&all), "activity": activity_of(&all, rules), "signals": signals,
                    "sources": src_by_milestone.get(mid).cloned().unwrap_or_default(), "tasks": shown,
                }));
                in_area.extend(all);
            }
            project_areas.push(json!({
                "id": get(a, "id"), "projectId": pid, "name": get(a, "name"), "position": get(a, "position"),
                "progress": progress_of(&in_area), "milestones": list,
            }));
            in_milestones.extend(in_area);
        }
        let unplaced_all = pick(all_unplaced.get(pid));
        let everything: Vec<&Value> = in_milestones.into_iter().chain(unplaced_all.iter().copied()).collect();
        let open: Vec<&Value> = everything.iter().copied().filter(|c| c["status"] != "done").collect();
        let open_set: HashSet<&str> = open.iter().filter_map(|c| c["id"].as_str()).collect();
        let board = |c: &&&Value| c.get("parentTaskId").and_then(Value::as_str).is_none_or(|p| !open_set.contains(p));
        let open_count = open.iter().filter(board).count();
        let sub_count = open.len() - open_count;
        let name = labels.get(index).cloned().unwrap_or_else(|| name_of(pid));
        if include_done || open_count + sub_count > 0 || !project_areas.is_empty() {
            let unplaced = nest(unplaced_by_project.get(pid).cloned().unwrap_or_default(), &cards);
            let value = json!({
                "projectId": pid, "name": name, "path": names.get(pid).and_then(|e| e.path.clone()),
                "openCount": open_count, "openSubCount": sub_count,
                "progress": progress_of(&everything), "activity": activity_of(&everything, rules), "areas": project_areas,
                "unplaced": { "progress": progress_of(&unplaced_all), "tasks": unplaced },
            });
            built.push((pid.clone(), name, value));
        }
    }
    let items: Vec<(String, String, bool)> = built.iter().map(|(id, name, _)| (id.clone(), name.clone(), waiting.contains(id))).collect();
    let projects: Vec<Value> = rules.sort_project_groups(&items).into_iter().filter_map(|i| built.get(i).map(|b| b.2.clone())).collect();
    Ok(json!({ "projects": projects, "includeDone": include_done }))
}
