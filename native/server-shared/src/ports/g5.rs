//! What group g5 asks of code owned elsewhere, and the JavaScript string rules
//! its modules share.

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

/// `shared/board*.ts` (card of the tasks).
pub trait BoardText {
    /// `HUMAN_AUTHOR`.
    fn human_author(&self) -> &str;
    /// `TASK_STATUSES`, in board order.
    fn task_statuses(&self) -> Vec<String>;
    /// `parseStatusEvent`: `(from, to)`, `None` when `content` is not an event.
    fn parse_status_event(&self, content: &str) -> Option<(String, String)>;
    /// `isThreadSpeech` for a comment of this `kind`.
    fn is_thread_speech(&self, kind: Option<&str>) -> bool;
    /// `parseQuestionBlock`: the question and its options.
    fn parse_question_block(&self, text: &str) -> Option<(String, Vec<String>)>;
    /// `questionAsksHuman` for a parsed block with these options.
    fn question_asks_human(&self, options: &[String]) -> bool;
    /// `normalizeActionLabel`.
    fn normalize_action_label(&self, text: &str) -> String;
    /// `LAND_ACTION_LABEL`.
    fn land_action_label(&self) -> &str;
    /// `PLAN_REVISE_LABEL`.
    fn plan_revise_label(&self) -> &str;
}

/// `shared/comment-author.ts` (module `shared::comment_author`, another group).
pub trait CommentAuthors {
    /// `commentAuthorLabel(author).kind`.
    fn comment_author_kind(&self, author: Option<&str>) -> String;
}

/// `shared/ask-class.ts` (module `shared::ask_class`, another group).
pub trait AskClasses {
    /// `askClassNeedsPerson(parseAskClass(raw))`; `None` when the words decide.
    fn ask_class_needs_person(&self, raw: Option<&str>) -> Option<bool>;
}

/// `shared/tab-link.ts` (module `shared::tab_link`, another group).
pub trait TabLinks {
    /// `parseTabRef`: `{kind, key, projectPath?, taskId?}`.
    fn parse_tab_ref(&self, reference: &str) -> Option<TabTargetRef>;
    /// `describeTabTarget`.
    fn describe_tab_target(&self, target: &TabTargetRef) -> String;
}

/// `TabTarget` of `shared/tab-link.ts`.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabTargetRef {
    pub kind: String,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
}

/// `server/lib/task-id-prefix.ts` (card of the tasks).
pub trait TaskIds {
    /// `resolveTaskIdRef(db, reference)`; `Err` when it throws.
    fn resolve_task_id_ref(&self, db: &Connection, reference: &str) -> Result<TaskIdRef, String>;
}

pub enum TaskIdRef {
    Id(String),
    /// The `conflict` object, passed through.
    Conflict(Value),
}

/// The defaults half of `LimitContext` (`server/usage/project-limit.ts`).
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct LimitContext {
    pub default_value: f64,
    pub default_unit: String,
    pub no_default: Vec<String>,
}

/// `server/usage/project-limit.ts` (card of the usage).
pub trait ProjectLimits {
    /// `limitContext(db, nowMs)`.
    fn limit_context(&self, db: &Connection, now_ms: i64) -> LimitContext;
    /// `storedLimit`: `Ok(None)` is the chosen "None", `Err(())` is unset.
    #[allow(clippy::result_unit_err)]
    fn stored_limit(&self, limit_24h_pct: Option<f64>, limit_none: bool) -> Result<Option<f64>, ()>;
    /// `unitOfRow`.
    fn unit_of_row(&self, row_unit: Option<&str>) -> String;
    /// `resolveProjectLimit`; `stored` as `stored_limit` answers it.
    fn resolve_project_limit(&self, project_id: &str, stored: Result<Option<f64>, ()>, ctx: Option<&LimitContext>) -> Option<f64>;
}

/// `server/lib/task-timer-reads.ts` (card of the tasks).
pub trait TaskTimerReads {
    /// `WORKING_TASKS_COUNT_SQL`.
    fn working_tasks_count_sql(&self) -> &str;
    /// `OLDEST_WORKING_BOARD_SQL`.
    fn oldest_working_board_sql(&self) -> &str;
}

/// `server/attention/wire.ts` (card of the attention).
pub trait AttentionPanes {
    /// `paneTombstoned(terminalSubject(sessionId))`.
    fn terminal_pane_tombstoned(&self, session_id: &str);
}

/// JavaScript string rules.
pub mod js_text {
    /// The characters of `\s`, for a regex class.
    pub const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

    pub fn is_space(c: char) -> bool {
        matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    }

    /// What `.` does not match.
    pub fn is_terminator(c: char) -> bool {
        matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
    }

    pub fn trim(s: &str) -> &str {
        s.trim_matches(is_space)
    }

    pub fn len(s: &str) -> usize {
        s.encode_utf16().count()
    }

    /// `s.slice(start, end)` in UTF-16 units; half a surrogate pair becomes U+FFFD.
    pub fn slice(s: &str, start: usize, end: usize) -> String {
        let units: Vec<u16> = s.encode_utf16().collect();
        let end = end.min(units.len());
        let start = start.min(end);
        String::from_utf16_lossy(&units[start..end])
    }

    /// The default order of `Array.prototype.sort` on strings.
    pub fn cmp(a: &str, b: &str) -> std::cmp::Ordering {
        a.encode_utf16().cmp(b.encode_utf16())
    }

    /// `String(value)` of a parsed JSON value.
    pub fn string(value: &serde_json::Value) -> String {
        use serde_json::Value;
        match value {
            Value::Null => "null".into(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
            Value::String(s) => s.clone(),
            Value::Array(items) => join(items, ","),
            Value::Object(_) => "[object Object]".into(),
        }
    }

    /// `array.join(separator)`.
    pub fn join(items: &[serde_json::Value], separator: &str) -> String {
        items.iter().map(|v| if v.is_null() { String::new() } else { string(v) }).collect::<Vec<_>>().join(separator)
    }

    /// The keys of an object or array in the order `Object.entries` gives them.
    pub fn entries(value: &serde_json::Value) -> Vec<(String, &serde_json::Value)> {
        use serde_json::Value;
        match value {
            Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
            Value::Object(map) => {
                let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
                let mut numbered: Vec<_> = map.iter().filter_map(|(k, v)| Some((index(k)?, k.clone(), v))).collect();
                numbered.sort_by_key(|e| e.0);
                let others = map.iter().filter(|(k, _)| index(k).is_none()).map(|(k, v)| (k.clone(), v));
                numbered.into_iter().map(|(_, k, v)| (k, v)).chain(others).collect()
            }
            _ => Vec::new(),
        }
    }

    /// `JSON.parse`. A lone surrogate escape, which `JSON.stringify` writes and
    /// serde refuses, is read as U+FFFD.
    pub fn parse_json(text: &str) -> Option<serde_json::Value> {
        serde_json::from_str(text).ok().or_else(|| serde_json::from_str(&without_lone_surrogates(text)?).ok())
    }

    fn without_lone_surrogates(text: &str) -> Option<String> {
        let bytes = text.as_bytes();
        let unit = |at: usize| -> Option<u32> {
            if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
                return None;
            }
            u32::from_str_radix(std::str::from_utf8(bytes.get(at + 2..at + 6)?).ok()?, 16).ok()
        };
        let mut out = text.to_string();
        let mut changed = false;
        let mut at = 0;
        while at < bytes.len() {
            if bytes[at] != b'\\' {
                at += 1;
                continue;
            }
            match unit(at) {
                Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => at += 12,
                Some(0xD800..=0xDFFF) => {
                    out.replace_range(at..at + 6, "\\ufffd");
                    changed = true;
                    at += 6;
                }
                _ => at += 2,
            }
        }
        changed.then_some(out)
    }
}
