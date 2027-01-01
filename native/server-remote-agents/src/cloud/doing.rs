//! `server/providers/claude-cloud/doing.ts`: what a cloud session is doing now,
//! read from the events the round already reads.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;
use topics_server_tasks::pure::task_session_peek::{last_message_lines, TaskSessionDoing};

use super::events::{blocks, text};
use super::js;

#[derive(Clone, Debug, Default)]
pub struct DoingWatch {
    /// `(id, name)` of the tool calls with no result yet, in the order they started.
    open_tools: Vec<(String, String)>,
    said: Vec<String>,
    turn_started_at: Option<String>,
}

/// The bridge request carries the card's token: it never reaches the board.
static BRIDGE_ASK: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\[\[mac-bridge [^\]]*\]\]").ok());

impl DoingWatch {
    pub fn watch(&mut self, ev: &Value) {
        let kind = text(ev, "type").unwrap_or_default();
        if kind == "result" {
            self.open_tools.clear();
            self.turn_started_at = None;
            return;
        }
        // A subagent's events are not the turn's: its parent's call stays the open tool.
        if (kind != "assistant" && kind != "user") || js::truthy(ev.get("parent_tool_use_id")) {
            return;
        }
        if self.turn_started_at.is_none() {
            self.turn_started_at = text(ev, "created_at").map(Into::into);
        }
        for b in blocks(ev) {
            let block = text(b, "type");
            if kind == "user" {
                if let (Some("tool_result"), Some(id)) = (block, text(b, "tool_use_id")) {
                    self.open_tools.retain(|(open, _)| open != id);
                }
            } else if let (Some("tool_use"), Some(id)) = (block, text(b, "id")) {
                let name = js::string_or(b.get("name"), "tool");
                match self.open_tools.iter_mut().find(|(open, _)| open == id) {
                    Some(call) => call.1 = name,
                    None => self.open_tools.push((id.into(), name)),
                }
            } else if let (Some("text"), Some(said), Some(ask)) = (block, text(b, "text"), BRIDGE_ASK.as_ref()) {
                let all = format!("{}\n{}", self.said.join("\n"), ask.replace_all(said, ""));
                self.said = last_message_lines(&all, 3);
            }
        }
    }

    pub fn doing(&self) -> TaskSessionDoing {
        TaskSessionDoing { tool: self.open_tools.last().map(|(_, name)| name.clone()), lines: self.said.clone(), since: self.turn_started_at.clone() }
    }
}
