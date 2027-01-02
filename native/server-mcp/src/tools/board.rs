//! `board-tools.ts`, `review-tools.ts`, `mail-wait-tools.ts`, `pr-wait-tools.ts`
//! and `mail-read-tools.ts`: the cards, and what a card can wait for.

use serde_json::{json, Map, Value};
use topics_server_core::card_questions::card_answer_lines;

use super::task_lines::{filter_listed_tasks, format_task_list};
use crate::http::Tool;
use crate::js;
use crate::server::{fail, Bridge};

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

/// How a question for a person is said, passed on as the call wrote it: the server judges it.
fn copy_ask_fields(into: &mut Map<String, Value>, args: &Value) {
    for key in ["human_ask_short", "human_ask_yes", "human_ask_kind", "human_ask_topic"] {
        copy(into, args, key, key, is_text);
    }
    copy(into, args, "human_ask_options", "human_ask_options", Value::is_array);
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

    /// A delivery runs the pre-review checks, which last minutes: it waits for a
    /// verdict only the port's short leg, then leaves it to the server.
    pub(crate) async fn update_task(&self, args: &Value, endpoint: Option<String>) -> Tool {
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
        copy_ask_fields(&mut patch, args);
        copy(&mut patch, args, "blockedByTaskIds", "blockedByTaskIds", Value::is_array);
        if let Some(by) = blocked_by(args) {
            patch.insert("blockedByTaskId".into(), if by.is_empty() { Value::Null } else { json!(by) });
        }
        if let Some(pr) = js::field(args, "blocked_by_pr").filter(|v| v.is_number()) {
            patch.insert("blockedByPr".into(), if js::truthy(Some(pr)) { pr.clone() } else { Value::Null });
        }
        copy(&mut patch, args, "requires", "requires", Value::is_array);
        if patch.is_empty() {
            return fail("update_task: provide at least one of 'status', 'priority', 'assignee', 'output_url', 'text', 'description', 'bar', 'source', 'preview_image'");
        }
        let global = endpoint.is_some();
        let path = endpoint.unwrap_or_else(|| self.task_path(id, ""));
        let leg_ms = self.ports.checks_leg_ms();
        let asked = patch.get("status").and_then(Value::as_str).map(String::from);
        if asked.as_deref() == Some("review") {
            patch.insert("legMs".into(), json!(leg_ms));
        }
        let payload = Value::Object(patch);
        let body = self.call("PATCH", &path, Some(&payload)).await?;
        // The gates are still running: the server finishes the delivery by
        // itself, so the agent is answered now instead of being held for them.
        if js::truthy(js::field(&body, "pending")) {
            let woken = if js::truthy(js::field(&body, "wakes")) { " and you are woken with it. " } else { ". Nothing will wake you for this card. " };
            return Ok(format!("task {id}: delivery accepted, checks and preview are running in the background. The card moves to review by itself when they are green; if they fail, the reason is written on the card{woken}Do NOT wait, poll or call update_task again: end your turn now."));
        }
        let title = js::field(&body, "text").filter(|t| js::truthy(Some(t))).map_or_else(String::new, |t| format!(" «{}»", js::text(Some(t))));
        let status = or_value(&body, "status", asked.as_deref().unwrap_or("updated"));
        Ok(format!("task {id} → {status}{title}{}", self.idle_parent(&body, global).await))
    }

    /// What an agent cannot see from a step in Todo: the queue serves no card with a parent, so
    /// it starts only if the parent is at work. Empty for any other card, or a parent not read.
    async fn idle_parent(&self, card: &Value, global: bool) -> String {
        let Some(parent) = js::filled(card, "parentTaskId").filter(|_| js::string(card, "status") == Some("todo")) else { return String::new() };
        let path = if global { self.global_task(parent) } else { self.task_path(parent, "") };
        let status = self.get(&path).await.ok().and_then(|read| Some(js::filled(js::field(&read, "task")?, "status")?.to_string()));
        let Some(status) = status.filter(|status| status != "in_progress") else { return String::new() };
        format!("\nWARNING: this card will NOT start by itself. The queue never takes a card that has a parent, and its parent {parent} is in {status}, with no agent at work on its steps. To have it run on its own, create it without parent_task_id and put the cards it must wait for in blockedByTaskIds.")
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
        if let Some(pr) = js::field(args, "blocked_by_pr").filter(|v| v.is_number() && js::truthy(Some(v))) {
            body.insert("blocked_by_pr".into(), pr.clone());
        }
        copy(&mut body, args, "blockedByTaskIds", "blockedByTaskIds", Value::is_array);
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
        copy(&mut body, args, "cure_repo", "cure_repo", has_words);
        copy(&mut body, args, "cure_repo", "cure_repo", has_words);
        copy(&mut body, args, "wait_reason", "wait_reason", has_words);
        copy(&mut body, args, "wait_minutes", "wait_minutes", is_number);
        let res = self.call("POST", &self.session_path("/tasks"), Some(&Value::Object(body))).await?;
        let nested = js::filled(args, "parent_task_id").map_or_else(String::new, |p| format!(" (subtask of {p})"));
        let (id, status) = (or_value(&res, "id", "?"), or_value(&res, "status", "backlog"));
        if js::truthy(js::field(&res, "deduped")) {
            return Ok(format!("deduplicated into existing task {id} [{status}]{nested}: {text}{}", self.idle_parent(&res, false).await));
        }
        let born = js::filled(&res, "otherProject").map_or_else(String::new, |project| {
            format!("\nBORN ON ANOTHER BOARD: it is on «{project}», the project this card belongs to, not on this chat's. From here you can comment on it and move it from backlog to todo, nothing else.")
        });
        Ok(format!("created task {id} [{status}]{nested}: {text}{born}{}", self.idle_parent(&res, false).await))
    }

    /// The card, its bar, the answers given to its questions, its steps and its thread.
    fn card_lines(&self, res: &Value, task: &Value, answers: &[Value]) -> String {
        let t = |v: &Value, k: &str| js::text(js::field(v, k));
        let who = js::some(task, "assignedTo").or_else(|| js::some(task, "assigned_to")).filter(|w| js::truthy(Some(w)));
        let who = who.map_or_else(String::new, |w| format!(" @{}", js::text(Some(w))));
        let mut lines = vec![format!("[{}] {} (id={}{who})", t(task, "status"), t(task, "text"), t(task, "id"))];
        if let Some(project) = js::string(res, "otherProject") {
            lines.push(if js::truthy(js::field(res, "createdHere")) {
                format!("On the board of «{project}», another project. You created it: from here you can comment on it and move it from backlog to todo, nothing else.")
            } else {
                format!("On the board of «{project}», another project: from here you can read this card, not change it or comment on it.")
            });
        }
        let comments = js::array(res, "comments");
        if js::truthy(js::field(task, "archived")) {
            lines.push(format!("ARCHIVED: this card is off the board ({}). Do not update it.", self.ports.archived_sentence(js::field(res, "comments"))));
        }
        if let Some(bar) = js::field(task, "bar").filter(|b| js::truthy(Some(b))) {
            lines.push(self.ports.acceptance_bar_line(bar));
        }
        lines.extend(card_answer_lines(answers));
        if let Some(why) = self.ports.unclear_ask(task) {
            lines.push(format!("THIS CARD'S QUESTION CANNOT BE UNDERSTOOD IN THE PERSON'S LIST, so it may be put aside. Ask it again. {why}"));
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
        let tags = self.ports.feedback_tags(comments);
        for c in comments {
            let tag = tags.iter().find(|(id, _)| Some(id.as_str()) == js::string(c, "id")).map_or_else(String::new, |(_, tag)| format!("[{tag}] "));
            lines.push(format!("  {tag}{}: {}", self.ports.comment_author_label(js::field(c, "author")), js::or(c, "content", "")));
        }
        lines.join("\n")
    }

    pub(crate) async fn get_task(&self, args: &Value) -> Tool {
        let id = need("get_task", "task_id", args)?;
        let res = self.get(&self.task_path(id, "")).await?;
        let Some(task) = js::field(&res, "task").filter(|t| js::truthy(Some(t))) else { return Ok(format!("Task {id} not found.")) };
        Ok(self.card_lines(&res, task, js::array(task, "owedAnswers").map_or(&[] as &[Value], Vec::as_slice)))
    }

    pub(crate) async fn get_global_task(&self, args: &Value) -> Tool {
        let id = need("get_global_task", "task_id", args)?;
        let res = self.get(&self.global_task(id)).await?;
        let Some(task) = js::field(&res, "task").filter(|t| js::truthy(Some(t))) else { return Ok(format!("Task {id} not found.")) };
        Ok(self.card_lines(&res, task, &[]))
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
        // Moved, or taken by a person, while the wait was being written: nothing waits.
        if js::string(&res, "dispatchState") != Some("waiting") {
            return Ok(format!("task {id} is NOT waiting: somebody moved it or took it while you asked, and it stays as they left it. This wait will not re-dispatch it. Your turn is done: do not move it, and do not call wait_for_condition again."));
        }
        let until = js::field(&res, "dispatchDeferredUntil").filter(|u| js::truthy(Some(u))).map_or_else(String::new, |u| format!(" until {}", js::text(Some(u))));
        Ok(format!("task {id} released to the queue, waiting{until}. It will be re-dispatched automatically. Your turn is done — do not move it to review."))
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
        if js::string(&res, "status") == Some("cancelled") {
            return Ok(format!("The task is NOT waiting for the mail: somebody moved it or took it while you asked, and it stays as they left it. The wait {wait} was withdrawn. Your turn is done: do not move the task, and do not wait for this mail again."));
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

    pub(crate) async fn wait_for_local(&self, args: &Value) -> Tool {
        if args.get("expires_at").is_none() && args.get("expires_in_minutes").is_none() {
            return fail("wait_for_local: a deadline is required ('expires_at' or 'expires_in_minutes')");
        }
        let res = self.call("POST", &self.session_path("/local-waits"), Some(args)).await?;
        if js::string(&res, "status") == Some("matched") {
            return Ok(format!("ALREADY there: {}. Nothing to wait for: carry on.", js::text(js::field(&res, "happened"))));
        }
        Ok(format!(
            "Waiting (wait {}, until {}). You will get ONE message in this chat at the outcome or at the deadline, with no model turn in between. End your turn now.",
            js::text(js::field(&res, "waitId")),
            or_value(&res, "expiresAt", "the deadline")
        ))
    }

    pub(crate) async fn cancel_local_wait(&self, args: &Value) -> Tool {
        let id = need("cancel_local_wait", "wait_id", args)?;
        let res = self.call("DELETE", &self.session_path(&format!("/local-waits/{}", js::encode(id))), None).await?;
        Ok(if js::truthy(js::field(&res, "cancelled")) {
            format!("Wait {id} cancelled: no wake will follow.")
        } else {
            format!("Wait {id} was not open any more (already completed or cancelled).")
        })
    }

    pub(crate) async fn cancel_pr_wait(&self, args: &Value) -> Tool {
        let id = need("cancel_pr_wait", "wait_id", args)?;
        let res = self.call("DELETE", &self.session_path(&format!("/pr-waits/{}", js::encode(id))), None).await?;
        Ok(if js::truthy(js::field(&res, "cancelled")) {
            format!("Wait {id} cancelled: no wake will follow.")
        } else {
            format!("Wait {id} was not open any more (already completed or cancelled).")
        })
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
        copy_ask_fields(&mut body, args);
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

    pub(crate) async fn update_global_task(&self, args: &Value) -> Tool {
        let id = need("update_global_task", "task_id", args)?;
        let mut allowed = Map::new();
        allowed.insert("task_id".into(), json!(id));
        copy(&mut allowed, args, "status", "status", is_text);
        copy(&mut allowed, args, "priority", "priority", is_number);
        for key in ["assignee", "text", "description", "summary", "human_ask", "human_ask_class"] {
            copy(&mut allowed, args, key, key, is_text);
        }
        copy_ask_fields(&mut allowed, args);
        for key in ["bar", "source"] {
            copy(&mut allowed, args, key, key, is_text);
        }
        let out = self.update_task(&Value::Object(allowed), Some(self.global_task(id))).await?;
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
