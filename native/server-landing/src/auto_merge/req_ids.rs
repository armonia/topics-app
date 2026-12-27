//! `reqIdCollisions` of `scripts/pr-overlap-lib.ts`: a requirement id defined
//! twice in the main specs, or added by a change while somebody else has it.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

/// `REQ_HEADING`. Its `\d` and `\b` are ASCII, as in JavaScript.
static HEADING: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^### Requirement:\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]+)(?-u:\b)").ok()
});
static SECTION: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^## (?i-u:ADDED)(?-u:\b)").ok());

/// One spec file: its path and its text.
#[derive(Clone, Copy, Debug)]
pub struct SpecText<'a> {
    pub path: &'a str,
    pub text: &'a str,
}

/// `None` when the pattern did not compile: nothing can be said.
fn heading_ids<'a>(lines: impl Iterator<Item = &'a str>) -> Option<Vec<&'a str>> {
    let heading = HEADING.as_ref()?;
    Some(
        lines
            .filter_map(|line| {
                heading
                    .captures(line)
                    .and_then(|c| c.get(1))
                    .map(|id| id.as_str())
            })
            .collect(),
    )
}

/// Only the `## ADDED Requirements` part of a delta spec.
fn added_section(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut in_added = false;
    for line in text.split('\n') {
        if line.starts_with("## ") {
            in_added = SECTION.as_ref().is_some_and(|added| added.is_match(line));
        } else if in_added {
            out.push(line);
        }
    }
    out
}

/// One sentence per clash. `Err`: the rule could not be applied.
pub fn req_id_collisions(
    main_specs: &[SpecText<'_>],
    change_specs: &[SpecText<'_>],
) -> Result<Vec<String>, String> {
    let unreadable = || "the requirement id rule could not be built".to_string();
    let mut errors = Vec::new();
    let mut main_ids: HashMap<&str, &str> = HashMap::new();
    for doc in main_specs {
        for id in heading_ids(doc.text.split('\n')).ok_or_else(unreadable)? {
            match main_ids.get(id) {
                Some(prev) => {
                    errors.push(format!("{id} definito due volte: {prev} e {}", doc.path))
                } // allow-italian: the line the CI script writes
                None => {
                    main_ids.insert(id, doc.path);
                }
            }
        }
    }
    let mut added: HashMap<&str, &str> = HashMap::new();
    for doc in change_specs {
        for id in heading_ids(added_section(doc.text).into_iter()).ok_or_else(unreadable)? {
            if let Some(there) = main_ids.get(id) {
                errors.push(format!(
                    "{id} aggiunto da {} ma esiste già in {there}",
                    doc.path
                )); // allow-italian: the line the CI script writes
            }
            match added.get(id) {
                Some(prev) if *prev != doc.path => {
                    errors.push(format!("{id} aggiunto sia da {prev} sia da {}", doc.path))
                } // allow-italian: the line the CI script writes
                _ => {
                    added.insert(id, doc.path);
                }
            }
        }
    }
    Ok(errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc<'a>(path: &'a str, text: &'a str) -> SpecText<'a> {
        SpecText { path, text }
    }

    #[test]
    fn an_id_taken_twice_is_named_with_its_files() {
        let main = [
            doc(
                "a",
                "### Requirement: AB-01 one\n### Requirement: AB-02a two\n",
            ),
            doc("b", "### Requirement: AB-01 again\r\n"),
        ];
        // `AB-02a` has no boundary after its digits: the script does not read it.
        assert_eq!(
            req_id_collisions(&main, &[]).unwrap(),
            ["AB-01 definito due volte: a e b"]
        );
        let changes = [
            doc("c1", "## MODIFIED Requirements\n### Requirement: AB-01\n## added Requirements\n### Requirement: CD-1 x\n"),
            doc("c2", "## ADDED Requirements\n### Requirement: CD-1\n### Requirement: AB-01\n## REMOVED\n### Requirement: EF-9\n"),
        ];
        assert_eq!(
            req_id_collisions(&main[..1], &changes).unwrap(),
            [
                "CD-1 aggiunto sia da c1 sia da c2",
                "AB-01 aggiunto da c2 ma esiste già in a"
            ]
        );
        assert!(req_id_collisions(&main[..1], &changes[..1])
            .unwrap()
            .is_empty());
    }
}
