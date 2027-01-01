//! Every road into the attention engine has somebody who takes it. The engine was once complete,
//! tested and dark: two of its entries were called by their own tests and by nobody else.

use std::path::{Path, PathBuf};

/// Entries no other crate calls, each with the file of the engine that does.
const INSIDE: [(&str, &str); 11] = [
    ("finish_background_tasks", "tracker.rs"),
    ("finished_tasks_of_transcript_line", "tracker.rs"),
    ("lit_subject_count", "store.rs"),
    ("merge_needs_you", "needs_you.rs"),
    ("note_changed", "external.rs"),
    ("push_badge_count", "store.rs"),
    ("queued_tasks_of_transcript_line", "tracker.rs"),
    ("set_background_tasks", "wire.rs"),
    ("set_card", "card_sync.rs"),
    ("task_changes_of_hook", "tracker.rs"),
    ("wait_subject_of_session", "wire.rs"),
];

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for path in entries.flatten().map(|e| e.path()) {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if path.is_dir() && !matches!(name.as_str(), "tests" | "bin" | "testing") {
            sources(&path, out);
        } else if name.ends_with(".rs") && !name.ends_with("tests.rs") && !matches!(name.as_str(), "fake.rs" | "drive.rs" | "driver.rs") {
            out.push(path);
        }
    }
}

/// The product's half of a file: no comments and nothing of its test module.
fn product(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let before = text.find("#[cfg(test)]\nmod ").filter(|at| text[*at..].lines().nth(1).is_some_and(|l| l.ends_with('{')));
    text[..before.unwrap_or(text.len())].lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n")
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// `name(`, or `name` handed over as a value; its definition and its import do not count.
fn calls(text: &str, name: &str) -> bool {
    text.match_indices(name).any(|(at, _)| {
        let (before, after) = (&text[..at], &text[at + name.len()..]);
        !before.ends_with(word) && !before.ends_with("fn ") && after.trim_start().starts_with('(')
    })
}

/// The functions `api.rs` exports from the engine, and the methods of what it exports.
fn entries(src: &Path) -> Vec<String> {
    let api = std::fs::read_to_string(src.join("api.rs")).expect("api.rs");
    let engine = api.split("// ---- attention end ----").next().unwrap_or_default();
    let mut names: Vec<String> = engine
        .split("pub use crate::attention::")
        .skip(1)
        .filter_map(|part| part.split(';').next())
        .flat_map(|part| part.rsplit("::").next().unwrap_or(part).split(|c: char| !word(c)).map(str::to_string).collect::<Vec<_>>())
        .filter(|n| n.contains('_') && n.chars().all(|c| c.is_lowercase() || c.is_numeric() || c == '_'))
        .collect();
    for file in ["store.rs", "wire.rs", "external.rs"] {
        let text = product(&src.join("attention").join(file));
        names.extend(text.split("    pub fn ").skip(1).filter_map(|f| f.split(['(', '<']).next()).filter(|n| n.contains('_')).map(str::to_string));
    }
    names.sort();
    names.dedup();
    names
}

#[test]
fn every_entry_of_the_engine_is_called_by_the_product() {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let native = here.parent().expect("native");
    let mut files = Vec::new();
    for krate in std::fs::read_dir(native).expect("the crates").flatten().map(|e| e.path()).filter(|p| p != here) {
        sources(&krate.join("src"), &mut files);
    }
    sources(&native.with_file_name("server-rs").join("src"), &mut files);
    let texts: Vec<String> = files.iter().map(|f| product(f)).collect();
    assert!(texts.iter().any(|t| calls(t, "turn_started")), "the product was not found from {}", native.display());
    let entries = entries(&here.join("src"));
    assert!(entries.len() > 30, "only {} entries found: {entries:?}", entries.len());
    let nobody: Vec<&String> = entries.iter().filter(|n| !INSIDE.iter().any(|(inside, _)| inside == n) && !texts.iter().any(|t| calls(t, n))).collect();
    assert!(nobody.is_empty(), "nobody in the product calls {nobody:?}: wire them, or say in INSIDE who does");
    let engine = here.join("src/attention");
    let dark: Vec<_> = INSIDE.iter().filter(|(name, file)| !calls(&product(&engine.join(file)), name)).collect();
    assert!(dark.is_empty(), "the engine does not call these either: {dark:?}");
    let stale: Vec<_> = INSIDE.iter().filter(|(n, _)| !entries.iter().any(|e| e == n)).collect();
    assert!(stale.is_empty(), "no longer entries of the engine: {stale:?}");
}
