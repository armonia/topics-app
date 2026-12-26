//! Which of an agent's commands is in the background, from the tool call itself
//! (`server/lib/background-bash-record.ts`). In memory only.

use super::js;
use serde::Serialize;
use serde_json::Value;

const MAX_PER_SESSION: usize = 20;
const MAX_ENDED_PER_SESSION: usize = 64;
const MAX_SESSIONS: usize = 200;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundBashRecord {
    pub command: String,
    pub started_at: f64,
}

#[derive(Debug, PartialEq)]
pub enum BashHookReading {
    Background(String),
    Foreground(String),
    Other,
}

pub fn read_bash_hook(tool_name: Option<&str>, tool_input: &Value) -> BashHookReading {
    if tool_name != Some("Bash") {
        return BashHookReading::Other;
    }
    let command = tool_input.get("command").and_then(Value::as_str).map_or("", js::trim);
    if command.is_empty() {
        BashHookReading::Other
    } else if tool_input.get("run_in_background") == Some(&Value::Bool(true)) {
        BashHookReading::Background(command.to_string())
    } else {
        BashHookReading::Foreground(command.to_string())
    }
}

struct ForegroundCall {
    id: Option<String>,
    command: String,
}

#[derive(Default)]
struct SessionRecord {
    background: Vec<BackgroundBashRecord>,
    foreground: Vec<ForegroundCall>,
    /// Calls whose `PostToolUse` already arrived: the hooks race to the server.
    ended: Vec<String>,
    touched_at: f64,
}

fn keep_last<T>(list: &mut Vec<T>, max: usize) {
    if list.len() > max {
        list.drain(..list.len() - max);
    }
}

fn use_id(raw: Option<&str>) -> Option<&str> {
    raw.filter(|s| !s.is_empty())
}

/// Records per Claude session id, in the order the sessions were first seen.
#[derive(Default)]
pub struct BashRecords {
    sessions: Vec<(String, SessionRecord)>,
}

impl BashRecords {
    fn position(&self, sid: &str) -> Option<usize> {
        self.sessions.iter().position(|(k, _)| k == sid)
    }

    fn record_for(&mut self, sid: &str, now: f64) -> Option<&mut SessionRecord> {
        if self.position(sid).is_none() {
            self.sessions.push((sid.to_string(), SessionRecord { touched_at: now, ..Default::default() }));
            if self.sessions.len() > MAX_SESSIONS {
                let oldest = self
                    .sessions
                    .iter()
                    .enumerate()
                    .min_by(|a, b| a.1 .1.touched_at.total_cmp(&b.1 .1.touched_at))
                    .map(|(i, _)| i);
                if let Some(i) = oldest {
                    self.sessions.remove(i);
                }
            }
        }
        // The source still writes into a record it has just evicted: nothing to keep.
        let at = self.position(sid)?;
        let record = &mut self.sessions[at].1;
        record.touched_at = now;
        Some(record)
    }

    /// A `PreToolUse`.
    pub fn note(&mut self, sid: &str, tool_name: Option<&str>, tool_input: &Value, now: f64, tool_use_id: Option<&str>) {
        let reading = read_bash_hook(tool_name, tool_input);
        if sid.is_empty() || reading == BashHookReading::Other {
            return;
        }
        let Some(entry) = self.record_for(sid, now) else { return };
        match reading {
            BashHookReading::Foreground(command) => {
                let id = use_id(tool_use_id);
                if id.is_some_and(|id| entry.ended.iter().any(|e| e == id)) {
                    return;
                }
                entry.foreground.push(ForegroundCall { id: id.map(str::to_string), command });
                keep_last(&mut entry.foreground, MAX_PER_SESSION);
            }
            BashHookReading::Background(command) => {
                entry.background.retain(|b| b.command != command);
                entry.background.push(BackgroundBashRecord { command, started_at: now });
                keep_last(&mut entry.background, MAX_PER_SESSION);
            }
            BashHookReading::Other => {}
        }
    }

    /// The `PostToolUse` of one call: only that call stops being in flight.
    pub fn end(&mut self, sid: &str, tool_name: Option<&str>, tool_input: &Value, tool_use_id: Option<&str>, now: f64) {
        let id = use_id(tool_use_id);
        let reading = read_bash_hook(tool_name, tool_input);
        let command = match &reading {
            BashHookReading::Foreground(c) => Some(c.as_str()),
            _ => None,
        };
        let remember = id.filter(|_| command.is_some());
        if sid.is_empty() || (remember.is_none() && self.position(sid).is_none()) {
            return;
        }
        let Some(entry) = self.record_for(sid, now) else { return };
        if let Some(id) = remember {
            if !entry.ended.iter().any(|e| e == id) {
                entry.ended.push(id.to_string());
                keep_last(&mut entry.ended, MAX_ENDED_PER_SESSION);
            }
        }
        let index = entry.foreground.iter().position(|f| match (id, f.id.as_deref()) {
            (Some(a), Some(b)) => a == b,
            _ => command == Some(f.command.as_str()),
        });
        if let Some(i) = index {
            entry.foreground.remove(i);
        }
    }

    pub fn background_for(&self, sid: &str) -> Vec<BackgroundBashRecord> {
        self.position(sid).map_or_else(Vec::new, |i| self.sessions[i].1.background.clone())
    }

    pub fn foreground_for(&self, sid: &str) -> Vec<String> {
        self.position(sid)
            .map_or_else(Vec::new, |i| self.sessions[i].1.foreground.iter().map(|f| f.command.clone()).collect())
    }

    pub fn forget(&mut self, sid: &str) {
        if let Some(i) = self.position(sid) {
            self.sessions.remove(i);
        }
    }
}
