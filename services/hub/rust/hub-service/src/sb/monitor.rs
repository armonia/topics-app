//! The session monitor of `/api/sessions` (updateSessionTimeline of dashboard.mjs), on only with `sessionMonitor`.
//! Switchboard summarised turns with a Haiku call; here the timeline uses its rule-based fallback (formatTurnFallback)
//! only: no request of ours goes upstream and no quota is spent to describe a session.
use serde_json::{Value, json};
use std::collections::HashMap;

pub const SESSION_INACTIVITY_MS: f64 = 10.0 * 60_000.0;
const SESSION_HISTORY_MAX: usize = 200;
const SESSION_MAX_ACTIVE: usize = 30;
const SESSION_TIMELINE_MAX: usize = 50;
const SESSION_FILES_MAX: usize = 100;
pub const SESSION_AWAITING_THRESHOLD: f64 = 120_000.0;

#[derive(Clone, Debug, Default)]
pub struct Session {
    pub id: String,
    pub account: String,
    pub model: String,
    pub cwd: String,
    pub repo: String,
    pub branch: String,
    pub timeline: Vec<Value>,
    pub current_activity: Option<String>,
    pub files: Vec<String>,
    pub requests: u64,
    pub input: f64,
    pub output: f64,
    pub last_user_hash: Option<u32>,
    pub started_at: f64,
    pub last_active_at: f64,
}

impl Session {
    pub fn to_json(&self) -> Value {
        json!({"id": self.id, "account": self.account, "model": self.model, "cwd": self.cwd, "repo": self.repo, "branch": self.branch,
               "timeline": self.timeline, "currentActivity": self.current_activity, "requestCount": self.requests,
               "totalInputTokens": super::acct::num(self.input), "totalOutputTokens": super::acct::num(self.output),
               "startedAt": super::acct::num(self.started_at), "lastActiveAt": super::acct::num(self.last_active_at)})
    }

    fn completed(&self, now: f64) -> Value {
        json!({"id": self.id, "account": self.account, "model": self.model, "cwd": self.cwd, "repo": self.repo, "branch": self.branch,
               "timeline": self.timeline, "requestCount": self.requests, "totalInputTokens": super::acct::num(self.input),
               "totalOutputTokens": super::acct::num(self.output), "startedAt": super::acct::num(self.started_at),
               "completedAt": super::acct::num(now), "duration": super::acct::num(now - self.started_at)})
    }
}

#[derive(Default)]
pub struct Monitor {
    pub active: HashMap<String, Session>,
    pub history: Vec<Value>,
}

pub fn fnv1a(s: &str) -> String {
    let mut h: u32 = 0x811c9dc5;
    for c in s.encode_utf16() {
        h ^= c as u32;
        h = h.wrapping_mul(0x01000193);
    }
    format!("{h:x}")
}

fn simple_hash(s: &str) -> u32 {
    s.encode_utf16().fold(0u32, |h, c| h.wrapping_mul(31).wrapping_add(c as u32))
}

fn basename(p: &str) -> String {
    p.rsplit('/').next().unwrap_or(p).to_string()
}

fn strip_reminders(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find("<system-reminder>") {
        out.push_str(&rest[..i]);
        match rest[i..].find("</system-reminder>") {
            Some(j) => rest = &rest[i + j + "</system-reminder>".len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

fn tool_arg(input: &Value, keys: &[&str]) -> String {
    keys.iter().find_map(|k| input.get(*k).and_then(|v| v.as_str())).unwrap_or("").replace('\n', " ")
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// formatCurrentActivity: the last tool the assistant called.
pub fn current_activity(body: &Value) -> Option<String> {
    for m in body.get("messages")?.as_array()?.iter().rev() {
        if m["role"] != "assistant" {
            continue;
        }
        for b in m["content"].as_array().into_iter().flatten().rev() {
            if b["type"] == "tool_use" {
                let name = b["name"].as_str().unwrap_or("unknown");
                let arg = tool_arg(&b["input"], &["command", "file_path", "pattern", "query"]);
                let t = if arg.is_empty() { name.to_string() } else { format!("{name} {arg}") };
                return Some(if t.chars().count() > 60 { format!("{}...", truncate(&t, 57)) } else { t });
            }
        }
    }
    None
}

struct Turn {
    user: String,
    tools: Vec<Value>,
}

fn detect_turn(body: &Value, s: &mut Session) -> Option<Turn> {
    let msgs = body.get("messages")?.as_array()?;
    let (mut user, mut tools, mut seen_asst) = (String::new(), Vec::new(), false);
    for m in msgs.iter().rev() {
        if m["role"] == "user" && user.is_empty() {
            user = match &m["content"] {
                Value::String(t) => t.clone(),
                Value::Array(a) => a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(" "),
                _ => String::new(),
            };
        }
        if m["role"] == "assistant" && !seen_asst {
            seen_asst = true;
            for b in m["content"].as_array().into_iter().flatten() {
                if b["type"] == "tool_use" {
                    tools.push(b.clone());
                }
            }
        }
        if !user.is_empty() && seen_asst {
            break;
        }
    }
    if user.is_empty() {
        return None;
    }
    let user = strip_reminders(&user);
    let h = simple_hash(&user);
    if s.last_user_hash == Some(h) {
        return None;
    }
    s.last_user_hash = Some(h);
    Some(Turn { user, tools })
}

/// formatTurnFallback.
fn fallback(t: &Turn) -> (String, Vec<String>) {
    let input = truncate(&t.user, 60).replace('\n', " ").trim().to_string();
    let actions = t
        .tools
        .iter()
        .take(3)
        .map(|tu| {
            let name = tu["name"].as_str().unwrap_or("unknown");
            let arg = tu["input"]["file_path"].as_str().map(basename).unwrap_or_else(|| truncate(&tool_arg(&tu["input"], &["command"]), 40));
            if arg.is_empty() { name.to_string() } else { format!("{name}: {arg}") }
        })
        .collect();
    (if input.is_empty() { "working...".into() } else { input }, actions)
}

fn files_modified(tools: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for tu in tools {
        let name = tu["name"].as_str().unwrap_or("");
        if name == "Edit" || name == "Write" {
            if let Some(fp) = tu["input"]["file_path"].as_str() {
                out.push(basename(fp));
            }
        }
    }
    out
}

impl Monitor {
    /// One completed request: `cwd` and `account` name the session, `repo`/`branch` come from git.
    #[allow(clippy::too_many_arguments)]
    pub fn record(&mut self, body: &Value, cwd: &str, account: &str, repo: &str, branch: &str, input: f64, output: f64, now: f64) -> bool {
        let id = fnv1a(&format!("{cwd}::{account}"));
        let mut evicted = false;
        if !self.active.contains_key(&id) && self.active.len() >= SESSION_MAX_ACTIVE {
            if let Some(old) = self.active.values().min_by(|a, b| a.last_active_at.partial_cmp(&b.last_active_at).unwrap_or(std::cmp::Ordering::Equal)).map(|s| s.id.clone()) {
                if let Some(s) = self.active.remove(&old) {
                    self.history.insert(0, s.completed(now));
                    evicted = true;
                }
            }
        }
        let s = self.active.entry(id.clone()).or_insert_with(|| Session { id, account: account.into(), cwd: cwd.into(), repo: repo.into(), branch: branch.into(), started_at: now, ..Default::default() });
        s.last_active_at = now;
        s.requests += 1;
        if let Some(m) = body["model"].as_str().filter(|m| !m.is_empty()) {
            s.model = m.into();
        }
        s.input += input;
        s.output += output;
        if let Some(a) = current_activity(body) {
            s.current_activity = Some(a);
        }
        if let Some(t) = detect_turn(body, s) {
            for f in files_modified(&t.tools) {
                if !s.files.contains(&f) {
                    s.files.push(f);
                    if s.files.len() > SESSION_FILES_MAX {
                        s.files.remove(0);
                    }
                }
            }
            let (inp, actions) = fallback(&t);
            s.timeline.push(json!({"type": "input", "text": inp}));
            for a in actions {
                s.timeline.push(json!({"type": "action", "text": a}));
            }
            let over = s.timeline.len().saturating_sub(SESSION_TIMELINE_MAX);
            s.timeline.drain(..over);
        }
        self.history.truncate(SESSION_HISTORY_MAX);
        evicted
    }

    /// Sessions idle for 10 minutes move to the history. True when the history changed.
    pub fn expire(&mut self, now: f64) -> bool {
        let gone: Vec<String> = self.active.values().filter(|s| now - s.last_active_at > SESSION_INACTIVITY_MS).map(|s| s.id.clone()).collect();
        for id in &gone {
            if let Some(s) = self.active.remove(id) {
                self.history.insert(0, s.completed(now));
            }
        }
        self.history.truncate(SESSION_HISTORY_MAX);
        !gone.is_empty()
    }

    /// shutdown(): every live session goes to the history, so a restart shows it under `recent`.
    pub fn close_all(&mut self, now: f64) -> bool {
        let mut live: Vec<Session> = self.active.drain().map(|(_, s)| s).collect();
        live.sort_by(|a, b| a.last_active_at.partial_cmp(&b.last_active_at).unwrap_or(std::cmp::Ordering::Equal));
        let any = !live.is_empty();
        for s in live {
            self.history.insert(0, s.completed(now));
        }
        self.history.truncate(SESSION_HISTORY_MAX);
        any
    }

    /// getFileConflicts: a file touched by two live sessions.
    pub fn conflicts(&self) -> Vec<Value> {
        let mut by: std::collections::BTreeMap<String, Vec<(&str, &str)>> = Default::default();
        for s in self.active.values() {
            for f in &s.files {
                by.entry(f.clone()).or_default().push((&s.id, &s.account));
            }
        }
        by.into_iter()
            .filter(|(_, v)| v.len() >= 2)
            .map(|(file, v)| {
                let mut accts: Vec<&str> = v.iter().map(|x| x.1).collect();
                accts.dedup();
                json!({"file": file, "accounts": accts, "count": v.len()})
            })
            .collect()
    }

    pub fn api(&self, enabled: bool, now: f64) -> Value {
        let mut active: Vec<&Session> = self.active.values().collect();
        active.sort_by(|a, b| {
            let pa = now - a.last_active_at < SESSION_AWAITING_THRESHOLD;
            let pb = now - b.last_active_at < SESSION_AWAITING_THRESHOLD;
            pb.cmp(&pa).then(b.last_active_at.partial_cmp(&a.last_active_at).unwrap_or(std::cmp::Ordering::Equal))
        });
        json!({"enabled": enabled, "active": active.iter().map(|s| s.to_json()).collect::<Vec<_>>(),
               "recent": self.history.iter().take(20).cloned().collect::<Vec<_>>(),
               "overhead": {"inputTokens": 0, "outputTokens": 0}, "conflicts": self.conflicts()})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv_matches_js() {
        // _fnv1a('a') in Node: 'e40c292c'
        assert_eq!(fnv1a("a"), "e40c292c");
    }

    #[test]
    fn timeline_files_and_conflicts() {
        let mut m = Monitor::default();
        let body = json!({"model": "claude-opus", "messages": [
            {"role": "user", "content": "fix the bug <system-reminder>x</system-reminder>"},
            {"role": "assistant", "content": [{"type": "tool_use", "name": "Edit", "input": {"file_path": "/a/b/main.rs"}}]},
        ]});
        m.record(&body, "/a", "acc1", "a", "main", 10.0, 2.0, 1000.0);
        m.record(&body, "/a", "acc1", "a", "main", 1.0, 1.0, 2000.0);
        m.record(&body, "/b", "acc2", "b", "main", 1.0, 1.0, 2000.0);
        let api = m.api(true, 2000.0);
        assert_eq!(api["active"].as_array().unwrap().len(), 2);
        let s = &m.active[&fnv1a("/a::acc1")];
        assert_eq!(s.requests, 2);
        assert_eq!(s.timeline.len(), 2, "the repeated turn is not added twice");
        assert_eq!(s.timeline[0]["text"], "fix the bug");
        assert_eq!(s.timeline[1]["text"], "Edit: main.rs");
        assert_eq!(s.current_activity.as_deref(), Some("Edit /a/b/main.rs"));
        assert_eq!(m.conflicts()[0]["file"], "main.rs");
        assert!(m.expire(2000.0 + SESSION_INACTIVITY_MS + 1.0));
        assert_eq!(m.history.len(), 2);
    }
}
