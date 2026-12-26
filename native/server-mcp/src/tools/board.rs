//! `board-tools.ts`, `review-tools.ts`, `mail-wait-tools.ts`, `pr-wait-tools.ts`
//! and `mail-read-tools.ts`: the cards, and what a card can wait for.

use serde_json::{json, Map, Value};

use super::task_lines::{filter_listed_tasks, format_task_list};
use crate::http::{OutageClock, Tool};
use crate::js;
use crate::server::{fail, Bridge, Progress};

fn need<'a>(tool: &str, key: &str, args: &'a Value) -> Tool<&'a str> {
    match js::filled(args, key) {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: '{key}' (string) is required")),
    }
}

/// A string that says something once trimmed.
fn need_words<'a>(tool: &str, key: &str, args: &'a Value) -> Tool<&'a str> {
    match js::string(args, key).filter(|v| !js::trim(v).is_empty()) {
        Some(v) => Ok(v),
        None => fail(format!("{tool}: '{key}' (string) is required")),
    }
}

/// Copies `key` into `body` under `as_name` when `wanted` takes its value.
fn copy(body: &mut Map<String, Value>, args: &Value, key: &str, as_name: &str, wanted: fn(&Value) -> bool) {
    if let Some(v) = js::field(args, key).filter(|v| wanted(v)) {
        body.insert(as_name.into(), v.clone());
    }
}

fn is_text(v: &Value) -> bool {
    v.is_string()
}
fn is_number(v: &Value) -> bool {
    v.is_number()
}
fn has_text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}
fn has_words(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !js::trim(s).is_empty())
}

fn words(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| !js::trim(s).is_empty())
        .map(String::from)
        .collect()
}

fn blocked_by(args: &Value) -> Option<&str> {
    js::string(args, "blockedByTaskId").or_else(|| js::string(args, "blocked_by_task_id"))
}

fn or_value(v: &Value, key: &str, fallback: &str) -> String {
    js::or(v, key, fallback)
}

impl Bridge {
    fn task_path(&self, id: &str, rest: &str) -> String {
        self.session_path(&format!("/tasks/{}{rest}", js::encode(id)))
    }

    fn global_tasks(&self) -> String {
        format!("/api/orchestrator-sessions/{}/tasks", js::encode(&self.args.session_key))
    }

    fn global_task(&self, id: &str) -> String {
        format!("{}/{}", self.global_tasks(), js::encode(id))
    }

    pub(crate) async fn list_tasks(&self, args: &Value) -> Tool {
        let mut pairs: Vec<(&str, String)> = Vec::new();
        if let Some(s) = js::filled(args, "status") {
            pairs.push(("status", s.into()));
        }
        let all = js::string(args, "scope") == Some("all");
        if all {
            pairs.push(("scope", "all".into()));
        }
        let q = if pairs.is_empty() { String::new() } else { format!("?{}", js::query(&pairs)) };
        let body = self.get(&self.session_path(&format!("/tasks{q}"))).await?;
        let tasks = js::array(&body, "tasks").map_or(&[] as &[Value], Vec::as_slice);
        let query = js::string(args, "query").unwrap_or("");
        let matching = filter_listed_tasks(tasks, query);
        if matching.is_empty() {
            return Ok(if tasks.is_empty() { "No tasks.".into() } else { format!("No tasks match '{query}'.") });
        }
        Ok(format_task_list(&matching, all, topics_server_core::js::now_ms()))
    }

    /// A delivery runs the pre-review checks, which last minutes: the call is
    /// asked again, leg after leg, until they answer.
    pub(crate) async fn update_task(&self, args: &Value, endpoint: Option<String>, progress: &Progress<'_>) -> Tool {
        let id = need("update_task", "task_id", args)?;
        let mut patch = Map::new();
        copy(&mut patch, args, "status", "status", has_text);
        copy(&mut patch, args, "priority", "priority", is_number);
        copy(&mut patch, args, "assignee", "assignee", is_text);
        copy(&mut patch, args, "output_url", "output_url", is_text);
        copy(&mut patch, args, "text", "text", has_words);
        copy(&mut patch, args, "description", "description", is_text);
        copy(&mut patch, args, "bar", "bar", is_text);
        copy(&mut patch, args, "source", "source", is_text);
        if let Some(preview) = js::string(args, "preview_image").or_else(|| js::string(args, "previewImage")) {
            patch.insert("previewImage".into(), json!(preview));
        }
        if patch.contains_key("status") {
            copy(&mut patch, args, "summary", "summary", is_text);
        }
        copy(&mut patch, args, "human_ask", "humanAsk", is_text);
        copy(&mut patch, args, "human_ask_class", "human_ask_class", is_text);
        if let Some(by) = blocked_by(args) {
            patch.insert("blockedByTaskId".into(), if by.is_empty() { Value::Null } else { json!(by) });
        }
        copy(&mut patch, args, "requires", "requires", Value::is_array);
        if patch.is_empty() {
            return fail("update_task: provide at least one of 'status', 'priority', 'assignee', 'output_url', 'text', 'description', 'bar', 'source', 'preview_image'");
        }
        let path = endpoint.unwrap_or_else(|| self.task_path(id, ""));
        let leg_ms = self.ports.checks_leg_ms();
        let asked = patch.get("status").and_then(Value::as_str).map(String::from);
        if asked.as_deref() == Some("review") {
            patch.insert("legMs".into(), json!(leg_ms));
        }
        let payload = Value::Object(patch);
        let t = &self.timings;
        let mut failures = 0;
        let mut outage = OutageClock::new(t.request + std::time::Duration::from_secs(10));
        for leg in 0..t.checks_max_legs {
            let body = match self.call("PATCH", &path, Some(&payload)).await {
                Ok(body) => body,
                Err(e) => {
                    let spoke = e.message.strip_prefix("HTTP ").is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit()));
                    if spoke || leg == 0 {
                        return Err(e);
                    }
                    failures += 1;
                    let down = outage.fail(topics_server_core::js::now_ms());
                    if down > t.ask_grace.as_millis() as i64 {
                        return fail(format!("update_task: lost contact with topics-app for {}s over {failures} attempts ({})", (down as f64 / 1000.0).round(), e.message));
                    }
                    self.pause(failures).await;
                    continue;
                }
            };
            failures = 0;
            outage.reset();
            if js::truthy(js::field(&body, "pending")) {
                progress.beat(leg + 1, "i check pre-review stanno girando");
                continue;
            }
            let title = js::field(&body, "text").filter(|t| js::truthy(Some(t))).map_or_else(String::new, |t| format!(" «{}»", js::text(Some(t))));
            let status = or_value(&body, "status", asked.as_deref().unwrap_or("updated"));
            return Ok(format!("task {id} → {status}{title}"));
        }
        let minutes = (t.checks_max_legs as f64 * leg_ms as f64 / 60_000.0).round();
        fail(format!("update_task: i check pre-review girano da oltre {minutes} minuti e non hanno ancora un esito. La consegna si completa DA SOLA quando finiscono: la card passa in review se sono verdi, resta in lavorazione con il rosso nel thread se no. Non richiamare update_task e non consegnare di nuovo: chiudi il turno."))
    }

    /// The wait before attempt `failures` is repeated.
    pub(crate) async fn pause(&self, failures: usize) {
        let backoff = &self.timings.ask_backoff;
        if let Some(wait) = backoff.get((failures - 1).min(backoff.len().saturating_sub(1))) {
            tokio::time::sleep(*wait).await;
        }
    }

    pub(crate) async fn create_task(&self, args: &Value) -> Tool {
        let text = need_words("create_task", "text", args)?;
        let mut body = Map::new();
        body.insert("text".into(), json!(text));
        copy(&mut body, args, "description", "description", is_text);
        copy(&mut body, args, "priority", "priority", is_number);
        copy(&mut body, args, "assignee", "assignee", is_text);
        copy(&mut body, args, "idempotency_key", "idempotency_key", is_text);
        copy(&mut body, args, "parent_task_id", "parent_task_id", has_text);
        if let Some(by) = blocked_by(args).filter(|b| !b.is_empty()) {
            body.insert("blockedByTaskId".into(), json!(by));
        }
        copy(&mut body, args, "requires", "requires", Value::is_array);
        copy(&mut body, args, "bar", "bar", has_words);
        match js::string(args, "auto_merge_intent") {
            Some("yes") => return fail("auto_merge_intent yes is a person's choice: an agent can only send no (or omit it)"),
            Some("no") => {
                body.insert("autoMergeIntent".into(), json!("no"));
            }
            _ => {}
        }
        if js::field(args, "allow_duplicate") == Some(&Value::Bool(true)) {
            body.insert("allow_duplicate".into(), json!(true));
        }
        copy(&mut body, args, "wait_reason", "wait_reason", has_words);
        copy(&mut body, args, "wait_minutes", "wait_minutes", is_number);
        let res = self.call("POST", &self.session_path("/tasks"), Some(&Value::Object(body))).await?;
        let nested = js::filled(args, "parent_task_id").map_or_else(String::new, |p| format!(" (subtask of {p})"));
        let (id, status) = (or_value(&res, "id", "?"), or_value(&res, "status", "backlog"));
        if js::truthy(js::field(&res, "deduped")) {
            return Ok(format!("deduplicated into existing task {id} [{status}]{nested}: {text}"));
        }
        Ok(format!("created task {id} [{status}]{nested}: {text}"))
    }

    /// The card, its bar, its steps and its thread.
    fn card_lines(&self, res: &Value, task: &Value) -> String {
        let t = |v: &Value, k: &str| js::text(js::field(v, k));
        let who = js::some(task, "assignedTo").or_else(|| js::some(task, "assigned_to")).filter(|w| js::truthy(Some(w)));
        let who = who.map_or_else(String::new, |w| format!(" @{}", js::text(Some(w))));
        let mut lines = vec![format!("[{}] {} (id={}{who})", t(task, "status"), t(task, "text"), t(task, "id"))];
        let comments = js::array(res, "comments");
        if js::truthy(js::field(task, "archived")) {
            lines.push(format!("ARCHIVED: this card is off the board ({}). Do not update it.", self.ports.archived_sentence(js::field(res, "comments"))));
        }
        if let Some(bar) = js::field(task, "bar").filter(|b| js::truthy(Some(b))) {
            lines.push(self.ports.acceptance_bar_line(bar));
        }
        let children = js::array(res, "children").map_or(&[] as &[Value], Vec::as_slice);
        if !children.is_empty() {
            lines.push("subtasks:".into());
            for c in children {
                lines.push(format!("  [{}] {} (id={})", t(c, "status"), t(c, "text"), t(c, "id")));
            }
        }
        let comments = comments.map_or(&[] as &[Value], Vec::as_slice);
        if comments.is_empty() {
            lines.push("(no comments)".into());
            return lines.join("\n");
        }
        lines.push("comments:".into());
        for c in comments {
            lines.push(format!("  {}: {}", self.ports.comment_author_label(js::field(c, "author")), js::or(c, "content", "")));
        }
        lines.join("\n")
    }

    pub(crate) async fn get_task(&self, args: &Value) -> Tool {
        let id = need("get_task", "task_id", args)?;
        let res = self.get(&self.task_path(id, "")).await?;
        let Some(task) = js::field(&res, "task").filter(|t| js::truthy(Some(t))) else { return Ok(format!("Task {id} not found.")) };
        Ok(self.card_lines(&res, task))
    }

    pub(crate) async fn get_global_task(&self, args: &Value) -> Tool {
        let id = need("get_global_task", "task_id", args)?;
        let res = self.get(&self.global_task(id)).await?;
        let Some(task) = js::field(&res, "task").filter(|t| js::truthy(Some(t))) else { return Ok(format!("Task {id} not found.")) };
        Ok(self.card_lines(&res, task))
    }

    pub(crate) async fn wait_for_condition(&self, args: &Value) -> Tool {
        let id = need("wait_for_condition", "task_id", args)?;
        let reason = need_words("wait_for_condition", "reason", args)?;
        let mut body = Map::new();
        body.insert("reason".into(), json!(reason));
        copy(&mut body, args, "minutes", "minutes", is_number);
        if let Some(until) = js::string(args, "until_task_id").map(js::trim).filter(|u| !u.is_empty()) {
            body.insert("until_task_id".into(), json!(until));
        }
        let res = self.call("POST", &self.task_path(id, "/defer"), Some(&Value::Object(body))).await?;
        if js::string(&res, "dispatchState") == Some(self.ports.parked_waited_out().as_str()) {
            return Ok(format!("task {id} has already waited on this same condition, so it is now PARKED in the backlog for a human to decide. It will NOT be re-dispatched automatically. Your turn is done: do not move it to review, and do not call wait_for_condition again."));
        }
        let until = js::field(&res, "dispatchDeferredUntil").filter(|u| js::truthy(Some(u))).map_or_else(String::new, |u| format!(" until {}", js::text(Some(u))));
        Ok(format!("task {id} released to the queue, waiting{until}. It will be re-dispatched automatically. Your turn is done — do not move it to review."))
    }

    /// "I'll do this one": the chat hands the card, or one step, to the person with their words.
    pub(crate) async fn hand_card_to_person(&self, args: &Value) -> Tool {
        let id = need("hand_card_to_person", "task_id", args)?;
        let Some(quote) = js::string(args, "quote").filter(|q| !js::trim(q).is_empty()) else {
            return fail("hand_card_to_person: 'quote' (the person's own words) is required");
        };
        let mut body = Map::new();
        body.insert("quote".into(), json!(quote));
        let step = js::filled(args, "step");
        if let Some(step) = step {
            body.insert("step".into(), json!(step));
        }
        self.call("POST", &self.task_path(id, "/person"), Some(&Value::Object(body))).await?;
        Ok(match step {
            Some(step) => format!("the {step} step of task {id} is now the person's. Only they can give it back to the AI, from the card."),
            None => format!("task {id} is now in the person's hands: no automation touches it. Only they can give it back, from the card."),
        })
    }

    /// Big cards of the Plan: read, create and edit on the session's board.
    pub(crate) async fn big_card(&self, args: &Value) -> Tool {
        let base = self.session_path("/big-cards");
        let title = js::string(args, "title").map_or("", js::trim);
        if args.get("branches").is_none() && !js::truthy(args.get("new_title")) {
            let path = if title.is_empty() { base } else { format!("{base}?title={}", js::encode(title)) };
            let res = self.call("GET", &path, None).await?;
            let cards: Vec<String> = res["bigCards"].as_array().into_iter().flatten().map(big_card_lines).collect();
            return Ok(if cards.is_empty() { "No big card found on this board.".into() } else { cards.join("\n\n") });
        }
        if title.is_empty() {
            return fail("big_card: 'title' (string) is required to create or edit");
        }
        let mut body = Map::new();
        body.insert("title".into(), json!(title));
        copy(&mut body, args, "new_title", "newTitle", |_| true);
        copy(&mut body, args, "branches", "branches", |_| true);
        let res = self.call("PUT", &base, Some(&Value::Object(body))).await?;
        let card = &res["bigCard"];
        Ok(if card.is_object() { big_card_lines(card) } else { format!("Big card «{title}» has no branches left.") })
    }

    pub(crate) async fn wait_for_mail(&self, args: &Value) -> Tool {
        let mut body = Map::new();
        for key in ["mailbox", "from"] {
            body.insert(key.into(), json!(need_words("wait_for_mail", key, args)?));
        }
        for key in ["subject_contains", "thread_id", "in_reply_to", "since", "expires_at", "task_id"] {
            copy(&mut body, args, key, key, has_text);
        }
        copy(&mut body, args, "expires_in_minutes", "expires_in_minutes", is_number);
        if !js::truthy(body.get("expires_at")) && !body.contains_key("expires_in_minutes") {
            return fail("wait_for_mail: a deadline is required ('expires_at' or 'expires_in_minutes')");
        }
        let res = self.call("POST", &self.session_path("/mail-waits"), Some(&Value::Object(body))).await?;
        let wait = js::text(js::field(&res, "waitId"));
        if js::string(&res, "status") == Some("matched") {
            return Ok(format!("The mail had ALREADY arrived (wait {wait}). Nothing to wait for: carry on."));
        }
        let tail = if js::truthy(js::field(&res, "parked")) {
            "The task is parked on this wait until the mail arrives or the deadline passes. Your turn is done: do not move it to review, and do not call wait_for_condition."
        } else {
            "You will get ONE message in this chat when the mail arrives, or when the deadline passes without it. You may end your turn."
        };
        Ok(format!("Waiting for the mail (wait {wait}, until {}). {tail}", or_value(&res, "expiresAt", "the deadline")))
    }

    pub(crate) async fn wait_for_pr(&self, args: &Value) -> Tool {
        let Some(repo) = js::string(args, "repo").filter(|r| !js::trim(r).is_empty()) else { return fail("wait_for_pr: 'repo' (owner/name) is required") };
        let Some(number) = js::field(args, "number").filter(|n| n.is_number()) else { return fail("wait_for_pr: 'number' is required") };
        let Some(until) = js::string(args, "until") else { return fail("wait_for_pr: 'until' is required") };
        let mut body = Map::new();
        body.insert("repo".into(), json!(repo));
        body.insert("number".into(), number.clone());
        body.insert("until".into(), json!(until));
        copy(&mut body, args, "expires_at", "expires_at", has_text);
        copy(&mut body, args, "expires_in_minutes", "expires_in_minutes", is_number);
        if !js::truthy(body.get("expires_at")) && !body.contains_key("expires_in_minutes") {
            return fail("wait_for_pr: a deadline is required ('expires_at' or 'expires_in_minutes')");
        }
        let res = self.call("POST", &self.session_path("/pr-waits"), Some(&Value::Object(body))).await?;
        Ok(format!(
            "Waiting for {repo}#{} ({until}; wait {}, until {}). You will get ONE message in this chat at the outcome or at the deadline, with no model turn in between. End your turn now.",
            js::text(Some(number)),
            js::text(js::field(&res, "waitId")),
            or_value(&res, "expiresAt", "the deadline")
        ))
    }

    pub(crate) async fn cancel_mail_wait(&self, args: &Value) -> Tool {
        let id = need("cancel_mail_wait", "wait_id", args)?;
        let res = self.call("DELETE", &self.session_path(&format!("/mail-waits/{}", js::encode(id))), None).await?;
        Ok(if js::truthy(js::field(&res, "cancelled")) {
            format!("Wait {id} cancelled: no wake will follow.")
        } else {
            format!("Wait {id} was not open any more (already completed or cancelled).")
        })
    }

    pub(crate) async fn read_mail(&self, args: &Value) -> Tool {
        let mailbox = need_words("read_mail", "mailbox", args)?;
        let id = need_words("read_mail", "id", args)?;
        let res = self.call("POST", &self.session_path("/mail/read"), Some(&json!({ "mailbox": mailbox, "id": id }))).await?;
        Ok(or_value(&res, "text", ""))
    }

    pub(crate) async fn search_mail(&self, args: &Value) -> Tool {
        let mut body = Map::new();
        body.insert("mailbox".into(), json!(need_words("search_mail", "mailbox", args)?));
        for key in ["from", "subject_contains", "since"] {
            copy(&mut body, args, key, key, has_text);
        }
        copy(&mut body, args, "limit", "limit", is_number);
        let res = self.call("POST", &self.session_path("/mail/search"), Some(&Value::Object(body))).await?;
        Ok(or_value(&res, "text", ""))
    }

    pub(crate) async fn label_task(&self, args: &Value) -> Tool {
        let id = need("label_task", "task_id", args)?;
        if js::array(args, "labels").is_none() {
            return fail("label_task: 'labels' (array of strings) is required — send the FULL set to keep");
        }
        let labels = words(js::field(args, "labels"));
        let res = self.call("PUT", &self.task_path(id, "/labels"), Some(&json!({ "labels": labels }))).await?;
        let set: Vec<String> = js::array(&res, "labels").into_iter().flatten().map(|l| js::field(l, "label").filter(|v| !v.is_null()).map_or_else(String::new, |v| js::text(Some(v)))).collect();
        Ok(if set.is_empty() { format!("task {id} has no labels") } else { format!("task {id} labels: {}", set.join(", ")) })
    }

    pub(crate) async fn comment_task(&self, args: &Value) -> Tool {
        let id = need("comment_task", "task_id", args)?;
        let content = need_words("comment_task", "content", args)?;
        let mut body = Map::new();
        body.insert("content".into(), json!(content));
        copy(&mut body, args, "mentions", "mentions", Value::is_array);
        if js::field(args, "for_person") == Some(&Value::Bool(true)) {
            body.insert("forPerson".into(), json!(true));
        }
        let media: Vec<&str> = js::array(args, "media").into_iter().flatten().filter_map(Value::as_str).filter(|m| m.starts_with('/')).collect();
        if !media.is_empty() {
            body.insert("media".into(), json!(media));
        }
        let options = words(js::field(args, "options"));
        if !options.is_empty() {
            body.insert("options".into(), json!(options));
            if self.ports.question_asks_human(&options) {
                let texts: Vec<Value> = std::iter::once(&content.to_string()).chain(options.iter()).map(|s| json!(s)).collect();
                self.pictures_attached("comment_task", "media", &texts, media.len(), js::field(args, "media"))?;
            }
        }
        let res = self.call("POST", &self.task_path(id, "/comments"), Some(&Value::Object(body))).await?;
        let shown = |k: &str| js::field(&res, k).filter(|v| js::truthy(Some(v))).map(|v| js::text(Some(v)));
        let title = shown("taskTitle").map_or_else(String::new, |t| format!(" «{t}»"));
        let comment = shown("id").map_or_else(String::new, |c| format!(" ({c})"));
        let suffix = if options.is_empty() { String::new() } else { format!(" with {} quick-reply options", options.len()) };
        Ok(format!("commented on {id}{title}{comment}{suffix}"))
    }

    pub(crate) async fn list_global_tasks(&self, args: &Value) -> Tool {
        let q = js::filled(args, "status").map_or_else(String::new, |s| format!("?{}", js::query(&[("status", s.to_string())])));
        let body = self.get(&format!("{}{q}", self.global_tasks())).await?;
        let tasks = js::array(&body, "tasks").map_or(&[] as &[Value], Vec::as_slice);
        if tasks.is_empty() {
            return Ok("No global tasks.".into());
        }
        let rows: Vec<String> = tasks
            .iter()
            .map(|t| {
                let pick = |a: &str, b: &str| js::some(t, a).or_else(|| js::some(t, b));
                let parent = pick("parentTaskId", "parent_task_id").filter(|p| js::truthy(Some(p)));
                let parent = parent.map_or_else(String::new, |p| format!(" step of={}", js::text(Some(p))));
                let board = pick("projectId", "project_id").map_or_else(|| "?".to_string(), |p| js::text(Some(p)));
                let f = |k| js::text(js::field(t, k));
                format!("[{}] {} (id={} board={board}{parent})", f("status"), f("text"), f("id"))
            })
            .collect();
        Ok(rows.join("\n"))
    }

    pub(crate) async fn create_global_task(&self, args: &Value) -> Tool {
        let Some(board) = js::string(args, "board_id").map(js::trim).filter(|b| !b.is_empty()) else {
            return fail("create_global_task: 'board_id' (string) is required and must name an existing board");
        };
        let text = need_words("create_global_task", "text", args)?;
        let mut body = Map::new();
        body.insert("board_id".into(), json!(board));
        body.insert("text".into(), json!(text));
        copy(&mut body, args, "description", "description", is_text);
        copy(&mut body, args, "priority", "priority", is_number);
        copy(&mut body, args, "assignee", "assignee", is_text);
        copy(&mut body, args, "idempotency_key", "idempotency_key", is_text);
        copy(&mut body, args, "bar", "bar", has_words);
        if js::field(args, "allow_duplicate") == Some(&Value::Bool(true)) {
            body.insert("allow_duplicate".into(), json!(true));
        }
        let res = self.call("POST", &self.global_tasks(), Some(&Value::Object(body))).await?;
        let raw_board = js::string(args, "board_id").unwrap_or(board);
        Ok(format!("created task {} [{}] on board {raw_board}: {text}", or_value(&res, "id", "?"), or_value(&res, "status", "backlog")))
    }

    pub(crate) async fn update_global_task(&self, args: &Value, progress: &Progress<'_>) -> Tool {
        let id = need("update_global_task", "task_id", args)?;
        let mut allowed = Map::new();
        allowed.insert("task_id".into(), json!(id));
        copy(&mut allowed, args, "status", "status", is_text);
        copy(&mut allowed, args, "priority", "priority", is_number);
        for key in ["assignee", "text", "description", "summary", "human_ask", "human_ask_class", "bar", "source"] {
            copy(&mut allowed, args, key, key, is_text);
        }
        let out = self.update_task(&Value::Object(allowed), Some(self.global_task(id)), progress).await?;
        Ok(match out.strip_prefix("task ") {
            Some(rest) => format!("global task {rest}"),
            None => out,
        })
    }

    pub(crate) async fn comment_global_task(&self, args: &Value) -> Tool {
        let id = need("comment_global_task", "task_id", args)?;
        let content = need_words("comment_global_task", "content", args)?;
        let mut body = json!({ "content": content });
        let options = words(js::field(args, "options"));
        if !options.is_empty() {
            body["options"] = json!(options);
        }
        let res = self.call("POST", &format!("{}/comments", self.global_task(id)), Some(&body)).await?;
        let comment = js::field(&res, "id").filter(|v| js::truthy(Some(v))).map_or_else(String::new, |c| format!(" ({})", js::text(Some(c))));
        Ok(format!("commented on {id}{comment}"))
    }

    /// The card a reference names, on this board first, then on any.
    async fn find_card(&self, reference: &str) -> Tool<Value> {
        let card = |v: Value| js::field(&v, "task").filter(|t| js::truthy(Some(t))).cloned();
        let encoded = js::encode(reference);
        let mut found = match self.get(&self.task_path(reference, "")).await {
            Ok(v) => card(v),
            Err(e) if e.status == Some(404) => None,
            Err(e) => return Err(e),
        };
        if found.is_none() {
            found = card(self.get(&format!("/api/all-boards/tasks/{encoded}")).await?);
        }
        let Some(found) = found else { return fail(format!("review_task: no card {reference}")) };
        let path = format!("/api/boards/{}/tasks/{}", js::encode(&js::text(js::field(&found, "projectId"))), js::encode(&js::text(js::field(&found, "id"))));
        match card(self.get(&path).await?) {
            Some(full) => Ok(full),
            None => fail(format!("review_task: card {reference} could not be read")),
        }
    }

    pub(crate) async fn review_task(&self, args: &Value) -> Tool {
        let reference = js::string(args, "task_id").map_or("", js::trim);
        if reference.is_empty() {
            return fail("review_task: 'task_id' (string) is required");
        }
        let decision = match js::string(args, "decision") {
            Some(d @ ("merge" | "send_back")) => d,
            _ => return fail("review_task: 'decision' must be 'merge' or 'send_back'"),
        };
        let reason = js::string(args, "reason").map_or("", js::trim);
        let back = decision == "send_back";
        if back && reason.is_empty() {
            return fail("review_task: 'reason' is required to send a card back");
        }
        if self.ports.is_board_action_label(reason) {
            return fail(format!("review_task: '{reason}' is a board button, not a reason. Say why in your own words"));
        }
        let card = self.find_card(reference).await?;
        let title = format!("«{}»", js::squash(&js::or(&card, "text", "")));
        if js::string(&card, "status") != Some("review") {
            return fail(format!("review_task: {title} is in {}, not in review", js::text(js::field(&card, "status"))));
        }
        let has_code = self.ports.has_code_to_land(&card)
            || (!js::truthy(js::field(&card, "deliveryBranch")) && js::truthy(js::field(&card, "priorBranch")));
        let body = if back {
            json!({ "decision": "reject", "comment": reason })
        } else {
            let mut body = json!({ "decision": "approve" });
            if has_code {
                body["comment"] = json!(self.ports.land_action_label());
            }
            if !reason.is_empty() {
                body["note"] = json!(reason);
            }
            body
        };
        let id = js::text(js::field(&card, "id"));
        let path = format!("/api/boards/{}/tasks/{}/review", js::encode(&js::text(js::field(&card, "projectId"))), js::encode(&id));
        let after = self.call("POST", &path, Some(&body)).await?;
        let head = format!("reviewed {} {title}", js::head(&id, 8));
        let status = js::string(&after, "status");
        Ok(if back {
            format!("{head}: sent back → {}", or_value(&after, "status", "in_progress"))
        } else if status == Some("done") {
            format!("{head}: approved → done")
        } else if js::truthy(js::field(&after, "landing")) {
            format!("{head}: approved, merge queued. The card stays in review until main confirms it: check with get_task")
        } else if js::string(&after, "stage") == Some("ci") {
            format!("{head}: approved, waiting for CI before the merge: check with get_task")
        } else {
            format!("{head}: approved, but the card is still in {}: read its thread with get_task", or_value(&after, "status", "review"))
        })
    }
}

fn big_card_lines(card: &Value) -> String {
    let mut lines = vec![format!("Big card «{}»", js::text(card.get("title")))];
    for branch in card["branches"].as_array().into_iter().flatten() {
        let cards = branch["cards"].as_array().map_or(&[][..], Vec::as_slice);
        let done = cards.iter().filter(|c| c["status"] == "done").count();
        lines.push(format!("  {}: {done}/{} done", js::string(branch, "area").unwrap_or("(no area)"), cards.len()));
        for c in cards {
            let id: String = js::text(c.get("id")).chars().take(8).collect();
            lines.push(format!("    - {id} [{}] {}", js::text(c.get("status")), js::text(c.get("text"))));
        }
    }
    lines.join("\n")
}
