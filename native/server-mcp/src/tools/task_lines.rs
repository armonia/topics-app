//! `task-list-lines.ts`: the list of cards an agent reads, within a budget.

use serde_json::Value;

use crate::js;

pub const LIST_TASKS_MAX_CHARS: usize = 9_500;
const TITLE_MAX: usize = 70;
const REASON_MAX: usize = 60;
const STATUS_ORDER: [&str; 5] = ["review", "in_progress", "todo", "backlog", "done"];

fn clip(value: &str, max: usize) -> String {
    let line = js::squash(value);
    if js::len(&line) > max {
        format!("{}…", js::head(&line, max - 1))
    } else {
        line
    }
}

fn is_uuid(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

fn short(tasks: &[Value], id: &str) -> String {
    if !is_uuid(id) {
        return id.to_string();
    }
    let prefix = &id[..8];
    let same = tasks.iter().filter_map(|t| js::filled(t, "id")).filter(|i| js::head(i, 8) == prefix).count();
    if same <= 1 { prefix.to_string() } else { id.to_string() }
}

fn text_of(t: &Value, key: &str) -> Option<String> {
    js::field(t, key).filter(|v| js::truthy(Some(v))).map(|v| js::text(Some(v)))
}

fn waiting_on(tasks: &[Value], t: &Value, now: i64, parse_time: &dyn Fn(&str) -> Option<i64>) -> Option<String> {
    if js::string(t, "status") == Some("done") {
        return None;
    }
    if let Some(ask) = text_of(t, "humanAsk") {
        return Some(format!("asks a person: {ask}"));
    }
    if let Some(by) = js::field(t, "blockedBy").filter(|b| js::truthy(Some(b))) {
        if js::string(by, "status") != Some("done") {
            return Some(format!("waits for {} «{}»", short(tasks, js::string(by, "id").unwrap_or("")), js::text(js::field(by, "text"))));
        }
    }
    if let Some(until) = text_of(t, "dispatchDeferredUntil") {
        if parse_time(&until).is_some_and(|at| at > now) {
            let reason = text_of(t, "waitReason").map_or_else(String::new, |r| format!(": {r}"));
            let cut: String = until.chars().skip(5).take(11).collect();
            return Some(format!("waits until {cut}Z{reason}"));
        }
    }
    if js::string(t, "dispatchState") == Some("needs_input") {
        return Some("needs an answer".into());
    }
    if let Some(e) = text_of(t, "dispatchError") {
        return Some(e);
    }
    js::field(t, "queueReason").and_then(|q| text_of(q, "kind")).map(|k| format!("queue: {k}"))
}

/// `Date.parse` of the ISO instants the server writes, with `Z` or an offset.
pub fn parse_iso(text: &str) -> Option<i64> {
    let pattern = regex::Regex::new(r"^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|[+-]\d\d:?\d\d)?)?$").ok()?;
    let c = pattern.captures(text)?;
    let n = |i: usize| c.get(i).map_or(Some(0), |m| m.as_str().parse::<i64>().ok());
    let (y, m, d) = (n(1)?, n(2)?, n(3)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    let millis = c.get(7).map_or(0, |f| format!("{:0<3}", f.as_str()).get(..3).and_then(|s| s.parse().ok()).unwrap_or(0));
    let offset = match c.get(8).map(|m| m.as_str()) {
        Some(z) if z != "Z" => {
            let digits: String = z.chars().filter(char::is_ascii_digit).collect();
            let v: i64 = digits.parse().ok()?;
            let minutes = v / 100 * 60 + v % 100;
            if z.starts_with('-') { -minutes } else { minutes }
        }
        // A time without a zone is local in JavaScript; the server writes none.
        _ => 0,
    };
    Some((days * 86_400 + n(4)? * 3600 + n(5)? * 60 + n(6)? - offset * 60) * 1000 + millis)
}

pub fn filter_listed_tasks(tasks: &[Value], query: &str) -> Vec<Value> {
    let needle = js::trim(query).to_lowercase();
    if needle.is_empty() {
        return tasks.to_vec();
    }
    tasks
        .iter()
        .filter(|t| {
            format!("{}\n{}", js::or(t, "text", ""), js::or(t, "description", "")).to_lowercase().contains(&needle)
                || js::filled(t, "id").is_some_and(|id| id.to_lowercase().starts_with(&needle))
        })
        .cloned()
        .collect()
}

pub fn format_task_list(tasks: &[Value], all_projects: bool, now: i64) -> String {
    let rank = |t: &Value| STATUS_ORDER.iter().position(|s| Some(*s) == js::string(t, "status")).unwrap_or(STATUS_ORDER.len());
    let mut sorted: Vec<&Value> = tasks.iter().collect();
    sorted.sort_by_key(|t| rank(t));
    let rows: Vec<String> = sorted
        .iter()
        .map(|t| {
            let id = text_of(t, "id").map_or_else(|| "?".to_string(), |id| short(tasks, &id));
            let mut parts = vec![format!("{id} [{}] {}", js::text(js::field(t, "status")), clip(&js::or(t, "text", ""), TITLE_MAX))];
            let parent = js::some(t, "parentTaskId").or_else(|| js::some(t, "parent_task_id")).filter(|p| js::truthy(Some(p)));
            if let Some(p) = parent {
                parts.push(format!("step of={}", short(tasks, &js::text(Some(p)))));
            }
            let machine = js::some(t, "runComputerName").or_else(|| js::some(t, "machineId")).filter(|m| js::truthy(Some(m)));
            if let Some(m) = machine {
                parts.push(format!("@{}", clip(&js::text(Some(m)), 24)));
            }
            if all_projects {
                let project = js::some(t, "projectId").or_else(|| js::some(t, "project_id"));
                parts.push(format!("project={}", project.map_or_else(|| "?".to_string(), |p| js::text(Some(p)))));
            }
            if let Some(wait) = waiting_on(tasks, t, now, &parse_iso) {
                parts.push(format!("({})", clip(&wait, REASON_MAX)));
            }
            parts.join(" ")
        })
        .collect();
    let budget = LIST_TASKS_MAX_CHARS - 300;
    let (mut used, mut shown) = (0, 0);
    while shown < rows.len() && used + js::len(&rows[shown]) + 1 <= budget {
        used += js::len(&rows[shown]) + 1;
        shown += 1;
    }
    if shown == rows.len() {
        return rows.join("\n");
    }
    let mut counts: Vec<(String, usize)> = Vec::new();
    for t in tasks {
        let status = js::or(t, "status", "?");
        match counts.iter_mut().find(|(s, _)| *s == status) {
            Some((_, n)) => *n += 1,
            None => counts.push((status, 1)),
        }
    }
    let totals = counts.iter().map(|(s, n)| format!("{s} {n}")).collect::<Vec<_>>().join(", ");
    format!("{}\n… {} more not shown ({} in all: {totals}). Narrow with status= or query=.", rows[..shown].join("\n"), rows.len() - shown, tasks.len())
}
