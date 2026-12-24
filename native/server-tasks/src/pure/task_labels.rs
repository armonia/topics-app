//! `shared/task-labels.ts`: the vocabulary of the labels and how they are derived.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::js_text::pattern;

pub const CLOSER_LABELS: [&str; 3] = ["visibile", "decisione", "invisibile"];
pub const KIND_LABELS: [&str; 4] = ["bugfix", "feature", "chore", "misura"];
pub const TASK_LABELS: [&str; 7] = ["visibile", "decisione", "invisibile", "bugfix", "feature", "chore", "misura"];
/// `derived`, `human`, `agent`.
pub const LABEL_SOURCES: [&str; 3] = ["derived", "human", "agent"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskLabelRow {
    pub label: String,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct TaskFile {
    pub path: String,
    pub added: bool,
}

pub fn is_task_label(value: &str) -> bool {
    TASK_LABELS.contains(&value)
}
pub fn is_closer_label(value: &str) -> bool {
    CLOSER_LABELS.contains(&value)
}
pub fn is_kind_label(value: &str) -> bool {
    KIND_LABELS.contains(&value)
}

fn clean(path: &str) -> &str {
    path.strip_prefix("./").unwrap_or(path)
}

fn is_spec_name(path: &str) -> bool {
    static SPEC: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.(test|spec)\.[cm]?[jt]sx?$"));
    SPEC.is_match(path)
}

pub fn is_user_visible_file(path: &str) -> bool {
    let p = clean(path);
    p.starts_with("client/src/") && !is_spec_name(p)
}

pub fn is_document_file(path: &str) -> bool {
    let p = clean(path);
    p.ends_with(".md") || p.starts_with("openspec/") || p.starts_with("docs/")
}

pub fn derive_closer<S: AsRef<str>>(files: &[S]) -> &'static str {
    if files.iter().any(|f| is_user_visible_file(f.as_ref())) {
        return "visibile";
    }
    if files.iter().all(|f| is_document_file(f.as_ref())) {
        "decisione"
    } else {
        "invisibile"
    }
}

pub fn is_test_file(path: &str) -> bool {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(^|/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$"));
    let p = clean(path);
    p.starts_with("tests/") || NAMED.is_match(p)
}

pub fn is_build_file(path: &str) -> bool {
    static BASE: LazyLock<Regex> = LazyLock::new(|| {
        pattern(r"^(?:tsconfig(\.[^\n\r\u{2028}\u{2029}]+)?\.json|(package(-lock)?\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)|(Cargo\.(toml|lock)|bunfig\.toml|knip\.jsonc|Dockerfile|tauri\.conf\.json)|\.(gitignore|gitattributes|env\.example))$")
    });
    static CONFIG: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.config\.[cm]?[jt]s$"));
    let p = clean(path);
    if p.starts_with(".github/") {
        return true;
    }
    let base = p.rsplit('/').next().unwrap_or(p);
    BASE.is_match(base) || CONFIG.is_match(base)
}

/// `bugfix`, `feature`, `chore`, `misura`, or nothing for documents alone.
pub fn derive_kind(files: &[TaskFile]) -> Option<&'static str> {
    if files.is_empty() {
        return None;
    }
    let product: Vec<&TaskFile> = files.iter().filter(|f| !is_test_file(&f.path) && !is_build_file(&f.path) && !is_document_file(&f.path)).collect();
    if product.is_empty() {
        if files.iter().any(|f| is_test_file(&f.path)) {
            return Some("misura");
        }
        return files.iter().any(|f| is_build_file(&f.path)).then_some("chore");
    }
    Some(if product.iter().any(|f| f.added) { "feature" } else { "bugfix" })
}

/// `human` or `conductor`.
pub fn who_closes<S: AsRef<str>>(labels: &[S], checks_state: Option<&str>) -> &'static str {
    if labels.iter().any(|l| l.as_ref() == "invisibile") && checks_state == Some("pass") {
        "conductor"
    } else {
        "human"
    }
}

/// The known labels of `raw`, once each, with the last closer winning.
pub fn normalize_labels(raw: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in raw.iter().filter_map(Value::as_str).filter(|l| is_task_label(l)) {
        if is_closer_label(item) {
            out.retain(|l| !is_closer_label(l));
        } else if out.iter().any(|l| l == item) {
            continue;
        }
        out.push(item.into());
    }
    out
}
