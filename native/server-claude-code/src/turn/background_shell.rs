//! Background shells, read from the results of the tools. The CLI answers in
//! prose and tags, so every reading is lenient and gives `None` over guessing.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::text::trim;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellStatus {
    Running,
    Completed,
    Failed,
    Killed,
}

/// What a tool result does to the registry of shells.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ShellToolAction {
    Start {
        shell_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_path: Option<String>,
    },
    Output {
        shell_id: Value,
        output: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<ShellStatus>,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<f64>,
    },
    Kill {
        shell_id: Value,
    },
}

/// JavaScript's truthiness, for the fields of a detail.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `classifyShellToolResult`; `detail` is the `ToolCallDetail`.
pub fn classify_shell_tool_result(detail: Option<&Value>, result: Option<&str>, is_error: bool) -> Option<ShellToolAction> {
    let detail = detail?;
    let kind = detail.get("type").and_then(Value::as_str)?;
    if kind == "shell" && detail.get("background") == Some(&Value::Bool(true)) && !is_error {
        let shell_id = parse_background_shell_id(result)?;
        return Some(ShellToolAction::Start {
            shell_id,
            command: detail.get("command").cloned(),
            cwd: detail.get("cwd").filter(|c| truthy(Some(c))).cloned(),
            output_path: parse_background_shell_output_path(result),
        });
    }
    let shell_id = detail.get("shellId").filter(|id| truthy(Some(id)))?.clone();
    match kind {
        "bash_output" => {
            let status = parse_shell_status(result);
            Some(ShellToolAction::Output {
                shell_id,
                output: parse_shell_output(result),
                status: status.map(|s| s.0),
                exit_code: status.and_then(|s| s.1),
            })
        }
        "kill_shell" => Some(ShellToolAction::Kill { shell_id }),
        _ => None,
    }
}

// The patterns are matched against an ASCII-lowercased copy: that is what the
// `/i` of a JavaScript pattern without `u` folds, and offsets stay the same.
static ID_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r#""(?:shell_?id|bash_?id|id)"[\s\x{feff}]*:[\s\x{feff}]*"([^"]+)""#,
        r"(?-u:\b)id[:=][\s\x{feff}]*([a-z0-9][a-z0-9_.:-]*)",
        r"(?-u:\b)id[\s\x{feff}]+([a-z0-9][a-z0-9_.:-]*)",
        r"(?-u:\b)(bash_[a-z0-9]+)(?-u:\b)",
    ]
    .iter()
    .filter_map(|p| Regex::new(p).ok())
    .collect()
});

fn capture<'a>(re: &Regex, text: &'a str, lower: &str) -> Option<&'a str> {
    let m = re.captures(lower)?.get(1)?;
    text.get(m.range())
}

fn pattern(source: &str) -> Option<Regex> {
    Regex::new(source).ok()
}

pub fn parse_background_shell_id(result: Option<&str>) -> Option<String> {
    let text = result.filter(|r| !r.is_empty())?;
    let lower = text.to_ascii_lowercase();
    ID_PATTERNS.iter().find_map(|re| {
        // The id's sentence ends with a full stop, which the class accepts.
        let id = capture(re, text, &lower)?.trim_end_matches('.');
        (!id.is_empty()).then(|| id.to_owned())
    })
}

static OUTPUT_PATH: LazyLock<Option<Regex>> =
    LazyLock::new(|| pattern(r"output is being written to:[\s\x{feff}]*([^\s\x{feff}]+)"));

pub fn parse_background_shell_output_path(result: Option<&str>) -> Option<String> {
    let text = result?;
    let path = capture(OUTPUT_PATH.as_ref()?, text, &text.to_ascii_lowercase())?.trim_end_matches('.');
    (!path.is_empty()).then(|| path.to_owned())
}

static STATUS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [r"<status>[\s\x{feff}]*([a-z_]+)[\s\x{feff}]*</status>", r#""status"[\s\x{feff}]*:[\s\x{feff}]*"([a-z_]+)""#]
        .iter()
        .filter_map(|p| Regex::new(p).ok())
        .collect()
});

static EXIT: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [r"<exit_?code>[\s\x{feff}]*(-?[0-9]+)[\s\x{feff}]*</exit_?code>", r#""exit_?code"[\s\x{feff}]*:[\s\x{feff}]*(-?[0-9]+)"#]
        .iter()
        .filter_map(|p| Regex::new(p).ok())
        .collect()
});

/// `None` when the result says nothing about the status.
pub fn parse_shell_status(result: Option<&str>) -> Option<(ShellStatus, Option<f64>)> {
    let text = result.filter(|r| !r.is_empty())?;
    let lower = text.to_ascii_lowercase();
    let raw = STATUS.iter().find_map(|re| capture(re, &lower, &lower))?;
    let exit = EXIT.iter().find_map(|re| capture(re, &lower, &lower)).and_then(|n| n.parse::<f64>().ok());
    let status = match raw {
        "running" | "in_progress" => ShellStatus::Running,
        "completed" | "complete" | "done" | "success" => {
            if exit.is_some_and(|c| c != 0.0) {
                ShellStatus::Failed
            } else {
                ShellStatus::Completed
            }
        }
        "failed" | "error" => ShellStatus::Failed,
        "killed" | "terminated" => ShellStatus::Killed,
        _ => return None,
    };
    Some((status, exit))
}

/// Removes every `<status>`, `<exit_code>` and `<timestamp>` element.
fn strip_metadata(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::new();
    let (mut kept, mut from) = (0, 0);
    while let Some(found) = lower.get(from..).and_then(|rest| rest.find('<')) {
        let start = from + found;
        let end = ["status", "exit_code", "exitcode", "timestamp"].iter().find_map(|name| {
            let open = format!("<{name}>");
            let body = lower.get(start..)?.strip_prefix(open.as_str())?;
            let close = format!("</{name}>");
            Some(start + open.len() + body.find(close.as_str())? + close.len())
        });
        match end {
            Some(end) => {
                out.push_str(text.get(kept..start).unwrap_or(""));
                kept = end;
                from = end;
            }
            None => from = start + 1,
        }
    }
    out.push_str(text.get(kept..).unwrap_or(""));
    out
}

static CHANNELS: LazyLock<Option<Regex>> = LazyLock::new(|| pattern(r"</?(stdout|stderr)>"));

/// What the shell really printed.
pub fn parse_shell_output(result: Option<&str>) -> String {
    let stripped = strip_metadata(result.unwrap_or(""));
    let lower = stripped.to_ascii_lowercase();
    let mut out = String::new();
    let mut kept = 0;
    if let Some(re) = CHANNELS.as_ref() {
        for m in re.find_iter(&lower) {
            out.push_str(stripped.get(kept..m.start()).unwrap_or(""));
            kept = m.end();
        }
    }
    out.push_str(stripped.get(kept..).unwrap_or(""));
    trim(&out).to_owned()
}
