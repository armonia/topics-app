//! The declared checks, the tail of a failure and the `checks_json` column:
//! the pure half of `review-checks.ts`, and `tasks-checks.ts`.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use super::text::{is_blank, is_js_space, js_string, parse_json, trim};
use crate::ports::checks::{CheckWords, ReviewCheck};

const TAIL_LINES: usize = 40;

fn check(name: &str, cmd: &str) -> ReviewCheck {
    ReviewCheck { name: name.into(), cmd: cmd.into() }
}

/// The static rails, chained: the board has six slots and the repository more gates than that.
pub fn static_rails_check() -> ReviewCheck {
    let rails = [
        "tmp-canonical", "api-door", "route-shadowing", "any", "ref-callbacks", "any-budget", "eslint-disable", "emdash", "backup-residue",
        "conflict-markers", "migrations", "identifier-language", "comment-language", "gates-orfani", "untraced-tests", "module-mock-restore", "spec-coverage", "sleeps",
        "test-skips", "ui-language", "words", "text-drafts", "ui-fixtures", "ui-isolation", "bloat", "security --only=data,home,secrets", "eol", "nul", "typography",
    ];
    check("static-rails", &rails.map(|r| format!("bun run check:{r}")).join(" && "))
}

/// `test:touched:review`: the unit tests of the files a delivery touched.
pub fn touched_tests_check() -> ReviewCheck {
    check("test:touched:review", "bun run test:touched:review")
}

/// The board setting: `{ name, cmd }` or a bare command. Unreadable is no check, not an error.
pub fn parse_review_checks(words: &dyn CheckWords, raw: Option<&str>) -> Vec<ReviewCheck> {
    let Some(Value::Array(items)) = raw.filter(|r| !is_blank(r)).and_then(parse_json) else { return Vec::new() };
    let field = |item: &Value, name: &str| Some(&item[name]).filter(|v| !v.is_null()).map(|v| trim(&js_string(v)).to_string()).unwrap_or_default();
    items
        .iter()
        .filter_map(|item| {
            let (name, cmd) = match item {
                Value::String(s) => (String::new(), trim(s).to_string()),
                Value::Object(_) => (field(item, "name"), field(item, "cmd")),
                _ => return None,
            };
            (!cmd.is_empty()).then(|| ReviewCheck { name: if name.is_empty() { cmd.clone() } else { name }, cmd })
        })
        .take(words.max_checks())
        .collect()
}

/// `None` switches the gate off.
pub fn serialize_review_checks(words: &dyn CheckWords, checks: &[ReviewCheck]) -> Option<String> {
    let clean: Vec<ReviewCheck> = checks
        .iter()
        .filter(|c| !is_blank(&c.cmd))
        .take(words.max_checks())
        .map(|c| check(trim(if is_blank(&c.name) { &c.cmd } else { &c.name }), trim(&c.cmd)))
        .collect();
    if clean.is_empty() {
        return None;
    }
    serde_json::to_string(&clean).ok()
}

/// Green and skipped tests, and the colour warnings of Node.
fn is_noise(row: &str) -> bool {
    static COLOR: OnceLock<Option<Regex>> = OnceLock::new();
    let start = row.trim_start_matches(is_js_space);
    if start.starts_with("(pass)") || start.starts_with("(skip)") {
        return true;
    }
    let escape = COLOR.get_or_init(|| Regex::new(r"^(?:\x1b\[[0-9;]*[A-Za-z])*").ok());
    let plain = escape.as_ref().and_then(|r| r.find(row)).map_or(row, |m| &row[m.end()..]).trim_start_matches(is_js_space);
    if plain.starts_with("(Use `node --trace-warnings") {
        return true;
    }
    plain.strip_prefix("(node:").is_some_and(|rest| {
        let after = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        after.len() < rest.len() && after.starts_with(") Warning: The 'NO_COLOR' env is ignored")
    })
}

/// The first of each repeated line, with its count.
fn collapse_repeats(rows: &[&str]) -> Vec<String> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    for row in rows {
        *seen.entry(row).or_default() += 1;
    }
    let mut done = HashSet::new();
    rows.iter()
        .filter_map(|row| match seen.get(row) {
            Some(&n) if n > 1 && !is_blank(row) => done.insert(*row).then(|| format!("{row}   [x{n}]")),
            _ => Some(row.to_string()),
        })
        .collect()
}

/// The last lines of an output that say something, and how many were left out.
pub fn failure_tail(text: &str) -> String {
    let rows: Vec<&str> = text.trim_end_matches(is_js_space).split('\n').collect();
    let told: Vec<&str> = rows.iter().copied().filter(|r| !is_noise(r)).collect();
    let kept = collapse_repeats(&told);
    let dropped = rows.len() - kept.len();
    let body = kept[kept.len().saturating_sub(TAIL_LINES)..].join("\n");
    if dropped == 0 {
        return body;
    }
    format!("[{dropped} righe di rumore omesse: (pass)/(skip), avvisi colore di Node, e righe ripetute (la prima resta, col conteggio)]\n{body}")
}

fn has_script(cwd: &Path, name: &str) -> bool {
    std::fs::read(cwd.join("package.json")).ok().and_then(|bytes| parse_json(&String::from_utf8_lossy(&bytes))).is_some_and(|pkg| pkg["scripts"][name].is_string())
}

/// The checks a round adds ahead of the declared ones, for what this checkout declares.
pub fn own_review_checks(cwd: &Path) -> Vec<ReviewCheck> {
    [check("gates:fast", "bun run gates:fast"), check("check:spec-append", "bun run check:spec-append --base origin/main")]
        .into_iter()
        .filter(|c| has_script(cwd, &c.name))
        .collect()
}

pub fn has_touched_tests(cwd: &Path) -> bool {
    has_script(cwd, &touched_tests_check().name)
}

const GIT_TIMEOUT: Duration = Duration::from_secs(5);

/// The output of a git command that ended well within the timeout.
fn git(cwd: &Path, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git").args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let reader = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            let _ = out.read_to_end(&mut bytes);
            bytes
        })
    })?;
    let until = Instant::now() + GIT_TIMEOUT;
    let ended = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    ended.then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// `(^|/)<word>(/|[._-])`
fn names_segment(path: &str, word: &str) -> bool {
    path.match_indices(word).any(|(at, _)| (at == 0 || path[..at].ends_with('/')) && path[at + word.len()..].starts_with(['/', '.', '_', '-']))
}

/// Does the delivery touch only what a macOS build or launcher reads? The CI runs
/// on Linux, so its green would say nothing about it. An empty or unreadable diff
/// is an ordinary one. Blocks on git.
pub fn is_mac_only_diff(cwd: &Path, bases: &[&str]) -> bool {
    let Some(diff) = bases.iter().find_map(|base| git(cwd, &["diff", "--name-only", &format!("{base}...HEAD")])) else { return false };
    let mut files = diff.split('\n').map(trim).filter(|l| !l.is_empty()).peekable();
    files.peek().is_some() && files.all(|f| f.starts_with("desktop-tauri/") || names_segment(f, "launchd") || names_segment(f, "darwin"))
}

// ---- checks_json ----

fn column(raw: Option<&str>) -> Option<Value> {
    raw.filter(|r| !is_blank(r)).and_then(parse_json)
}

/// The runs of a card as they were written: a list, or `{ progress, runs }` while a round is on.
pub fn parse_checks_json(raw: Option<&str>) -> Option<Vec<Value>> {
    let runs = match column(raw)? {
        Value::Array(runs) => runs,
        Value::Object(mut map) => match map.remove("runs") {
            Some(Value::Array(runs)) => runs,
            _ => return None,
        },
        _ => return None,
    };
    (!runs.is_empty()).then_some(runs)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ChecksProgress {
    pub done: f64,
    pub total: f64,
    /// What each declared check is doing (`shared/check-steps.ts`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<Value>,
}

const STEP_STATES: [&str; 8] = ["waiting", "queued", "running", "frozen", "pass", "fail", "unknown", "skipped"];

/// `readCheckSteps`: what does not read as a step is left out.
fn read_steps(raw: &Value) -> Vec<Value> {
    let step = |item: &Value| {
        let (name, state) = (item["name"].as_str()?, item["state"].as_str().filter(|s| STEP_STATES.contains(s))?);
        let mut out = serde_json::Map::new();
        out.insert("name".into(), name.into());
        out.insert("state".into(), state.into());
        for key in ["since", "ms"] {
            if let Some(number) = item.get(key).filter(|v| v.is_number()) {
                out.insert(key.into(), number.clone());
            }
        }
        Some(Value::Object(out))
    };
    raw.as_array().into_iter().flatten().filter_map(step).collect()
}

/// How far the round is. Numbers that do not hold together are nothing.
pub fn parse_checks_progress(raw: Option<&str>) -> Option<ChecksProgress> {
    let parsed = column(raw)?;
    let (done, total) = (parsed["progress"]["done"].as_f64()?, parsed["progress"]["total"].as_f64()?);
    (total > 0.0 && done >= 0.0 && done <= total).then(|| ChecksProgress { done, total, steps: read_steps(&parsed["progress"]["steps"]) })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecksCi {
    pub pr_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_url: Option<String>,
}

/// The pull request and the CI run a delivery waits on: `https://` links only.
pub fn parse_checks_ci(raw: Option<&str>) -> Option<ChecksCi> {
    let parsed = column(raw)?;
    let link = |name: &str| parsed["ci"][name].as_str().filter(|v| v.starts_with("https://")).map(str::to_string);
    Some(ChecksCi { pr_url: link("prUrl")?, run_url: link("runUrl") })
}
