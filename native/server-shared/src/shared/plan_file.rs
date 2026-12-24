//! `shared/plan-file.ts`: a file the CLI writes a plan into.

use crate::ports::js_text;

/// `…/.claude/plans/<name>.md`, with either separator.
pub fn is_plan_file(file_path: &str) -> bool {
    let parts: Vec<&str> = js_text::trim(file_path).split(['/', '\\']).collect();
    let n = parts.len();
    if n < 3 {
        return false;
    }
    let name = parts[n - 1];
    // The `i` flag without `u` folds ASCII letters only.
    parts[n - 3].eq_ignore_ascii_case(".claude")
        && parts[n - 2].eq_ignore_ascii_case("plans")
        && name.len() > 3
        && name.as_bytes()[name.len() - 3..].eq_ignore_ascii_case(b".md")
}
