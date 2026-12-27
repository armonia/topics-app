//! What a commit changes, whatever a replay renumbers.

use super::scripts::generated_baseline_script;
use super::text::trim;

/// A diff without blob ids, hunk line numbers and the sections of generated
/// baselines: two commits with the same one carry the same change. `None` = an
/// empty diff, which proves nothing about main.
pub fn normalize_patch(diff: &str) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in diff.split('\n') {
        if line.starts_with("diff --git ") {
            skipping = generated_baseline_script(changed_path(line)).is_some();
        }
        if skipping || line.starts_with("index ") {
            continue;
        }
        out.push(if line.starts_with("@@") { "@@" } else { line });
    }
    let text = out.join("\n");
    let text = trim(&text);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `/^diff --git a\/(.+?) b\//`.
fn changed_path(line: &str) -> &str {
    let Some(rest) = line.strip_prefix("diff --git a/") else {
        return "";
    };
    // `.+?` takes one character at least.
    let from = rest.chars().next().map_or(0, char::len_utf8);
    match rest.get(from..).and_then(|r| r.find(" b/")) {
        Some(at) => rest.get(..from + at).unwrap_or_default(),
        None => "",
    }
}
