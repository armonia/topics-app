use std::collections::HashMap;
use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::ports::{BoardOwner, Clock, Completion, GitRun, RunPorts};
use crate::side::runs::auto_plan::CodingModel;

use super::FakePorts;

impl FakePorts {
    fn listed(&self, name: &str, value: &str) -> bool {
        self.answer(name).as_array().is_some_and(|a| a.iter().any(|v| v == value))
    }

    fn strings(&self, name: &str, key: &str) -> Option<Vec<String>> {
        self.answer(name)[key].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
    }
}

/// `claude-<family>-<major>[-<minor>][[1m]]`.
fn parsed(id: &str) -> Option<(&str, (u32, u32))> {
    let body = id.trim().strip_prefix("claude-")?;
    let body = body.strip_suffix("[1m]").unwrap_or(body);
    let mut parts = body.split('-');
    let family = parts.next().filter(|f| ["opus", "sonnet", "haiku", "fable"].contains(f))?;
    let number = |s: &str| (s.len() <= 2).then(|| s.parse().ok()).flatten();
    let major = number(parts.next()?)?;
    let minor = match parts.next() {
        Some(m) => number(m)?,
        None => 0,
    };
    parts.next().is_none().then_some((family, (major, minor)))
}

fn undated(id: &str) -> &str {
    match id.rsplit_once('-') {
        Some((head, date)) if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) => head,
        _ => id,
    }
}

impl RunPorts for FakePorts {
    fn now_ms(&self) -> i64 {
        self.answer("nowMs").as_i64().unwrap_or_else(topics_server_core::js::now_ms)
    }

    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun {
        let failed = || GitRun { code: 1, stdout: String::new() };
        let mut command = Command::new("git");
        command.arg("-C").arg(cwd).args(args).stdout(Stdio::piped()).stderr(Stdio::null());
        command.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() });
        let Ok(mut child) = command.spawn() else { return failed() };
        if let (Some(mut pipe), Some(input)) = (child.stdin.take(), stdin) {
            let _ = pipe.write_all(input.as_bytes());
        }
        match child.wait_with_output() {
            Ok(out) => GitRun { code: out.status.code().unwrap_or(1), stdout: String::from_utf8_lossy(&out.stdout).into_owned() },
            Err(_) => failed(),
        }
    }

    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        self.strings("own", &format!("{repo}|{branch}|{main_ref}"))
    }

    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        self.strings("others", &format!("{repo}|{branch}|{main_ref}"))
    }

    fn preview_mime(&self, path: &str) -> Option<String> {
        self.answer("mime")[path].as_str().map(str::to_string)
    }

    fn workspace_twin_context_id(&self, context_id: &str) -> String {
        if context_id.ends_with("_ws") {
            context_id.into()
        } else {
            format!("{context_id}_ws")
        }
    }

    fn task_tab_context_id_of(&self, context_id: &str) -> String {
        context_id.strip_suffix("_ws").unwrap_or(context_id).into()
    }

    fn is_provider_error(&self, text: &str) -> bool {
        text.trim().to_ascii_lowercase().starts_with("error:")
    }

    fn ask_image_path(&self, image: &str) -> String {
        self.answer("imagePaths")[image].as_str().unwrap_or(image).into()
    }

    fn provider_snapshot(&self) -> Value {
        self.answer("snapshot").clone()
    }

    fn codex_models(&self) -> Vec<CodingModel> {
        serde_json::from_value(self.answer("codex").clone()).unwrap_or_default()
    }

    fn is_provider_held(&self, provider: &str) -> bool {
        self.listed("held", provider)
    }

    fn provider_hold_key(&self, provider: &str) -> String {
        self.answer("holdKeys")[provider].as_str().unwrap_or(provider).into()
    }

    fn claude_early_stop(&self) -> bool {
        self.answer("earlyStop").as_bool().unwrap_or(false)
    }

    fn claude_model_generations(&self, models: &[String]) -> HashMap<String, bool> {
        let mut newest: HashMap<&str, (u32, u32)> = HashMap::new();
        for (family, version) in models.iter().filter_map(|m| parsed(undated(m))) {
            let best = newest.entry(family).or_insert(version);
            *best = version.max(*best);
        }
        models.iter().filter_map(|m| parsed(undated(m)).map(|(f, v)| (m.clone(), newest.get(f) == Some(&v)))).collect()
    }

    fn claude_family(&self, model: &str) -> Option<String> {
        parsed(model).map(|(family, _)| family.to_string())
    }

    fn complete(&self, r: &Completion) -> Result<String, String> {
        self.record(json!({
            "complete": {
                "provider": r.provider, "model": r.model, "prompt": r.prompt, "effort": r.reasoning_effort,
                "purpose": r.purpose, "timeoutMs": r.timeout_ms, "isolated": r.isolated,
            }
        }));
        self.answer("complete").as_str().map(str::to_string).ok_or_else(|| "disconnected".into())
    }

    fn local_files_verdict(&self, text: &str, description: Option<&str>, judge: &Completion) -> Option<bool> {
        self.record(json!({ "verdict": { "text": text, "description": description, "provider": judge.provider, "model": judge.model, "effort": judge.reasoning_effort } }));
        self.answer("verdict").as_bool()
    }

    fn mark_system_chat(&self, db: &Connection, topic_id: &str, kind: &str) {
        // A database without the table: nothing to mark.
        let _ = db.execute("INSERT OR IGNORE INTO system_chats (topic_id, kind, created_at) VALUES (?, ?, ?)", [topic_id, kind, self.now().as_str()]);
    }

    fn attempt_finished(&self, attempt: &Value) {
        self.record(json!({ "finished": attempt["id"] }));
    }

    fn board_task_for_session(&self, _db: &Connection, session_key: &str) -> Option<BoardOwner> {
        let owner = &self.answer("owners")[session_key];
        Some(BoardOwner {
            task_id: owner["taskId"].as_str()?.into(),
            project_id: owner["projectId"].as_str()?.into(),
            is_child: owner["isChild"].as_bool().unwrap_or(false),
        })
    }

    fn has_pending_ask(&self, session_key: &str) -> bool {
        self.listed("pending", session_key)
    }

    fn cancel_ask(&self, session_key: &str, reason: &str) {
        self.record(json!({ "cancel": [session_key, reason] }));
    }

    fn ask_comment(&self, comment: Value) -> Option<String> {
        self.record(json!({ "comment": comment }));
        self.answer("commentId").as_str().map(str::to_string)
    }

    fn holds_answer(&self, _session_key: &str) -> bool {
        self.answers["holdsAnswer"].as_bool().unwrap_or(true)
    }
    fn take_reply(&self, _comment_id: &str) -> crate::ports::ReplyTaken {
        crate::ports::ReplyTaken::Fresh
    }
    fn ask_deliver(&self, session_key: &str, answers: Value) -> Result<bool, String> {
        self.record(json!({ "deliver": [session_key, answers] }));
        Ok(self.answer("delivers").as_bool().unwrap_or(true))
    }

    fn broadcast(&self, frame: Value) {
        self.record(json!({ "broadcast": frame }));
    }

    fn destroy_browser_context(&self, context_id: &str) {
        self.record(json!({ "destroy": context_id }));
    }

    fn log(&self, _message: &str) {}
}
