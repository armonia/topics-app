//! `selectSpecs` of `scripts/check-e2e-touched.ts`: the e2e specs that have to do
//! with the files a branch touched, strongest link first. Nothing is written by
//! hand: a spec that changed, one that imports the file, one named after its area,
//! one that uses a testid only few specs use.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::ports::ci::SpecPick;

const E2E_DIR: &str = "tests/e2e";
/// A testid in more specs than this is furniture on the way somewhere else.
const FURNITURE_AT: usize = 8;

const CHANGED: f64 = 0.0;
const IMPORTED: f64 = 1.0;
/// Before the testid: a spec of the same area is about that surface.
const AREA: f64 = 2.0;
const TESTID: f64 = 3.0;

/// The three places that declare a testid; of a template, its static prefix.
static TESTIDS: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        r#"data-testid\s*=\s*[{]?\s*["'`]([a-z0-9][a-z0-9-]*)"#,
        r#"\btestId:\s*["'`]([a-z0-9][a-z0-9-]*)"#,
        r#"\bgetByTestId\(\s*["'`]([a-z0-9][a-z0-9-]*)"#,
    ]
    .map(|p| Regex::new(p).expect("a constant pattern"))
});

struct Spec {
    file: String,
    text: String,
}

fn test_ids_of(source: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for found in TESTIDS.iter().flat_map(|p| p.captures_iter(source)) {
        let id = found[1].trim_end_matches('-');
        // Two words at least, or the match is about a syllable.
        if id.len() >= 8 && id.contains('-') && !ids.iter().any(|known| known == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// The folder of a file and its name without the extension.
fn place(file: &str) -> (&str, &str) {
    let (dir, name) = file.rsplit_once('/').unwrap_or(("", file));
    let folder = dir.rsplit('/').next().unwrap_or("");
    (folder, name.rsplit_once('.').map_or(name, |(stem, _)| if stem.is_empty() { name } else { stem }))
}

/// Only the code that draws a surface: the strings of a test are quoted examples.
fn draws(file: &str) -> bool {
    let inside = ["client/src/", "server/", "shared/", "relay/", "cli/"].iter().any(|root| file.starts_with(root));
    let source = file.ends_with(".ts") || file.ends_with(".tsx");
    inside && source && !file.ends_with(".test.ts") && !file.ends_with(".test.tsx")
}

fn select(changed: &[String], all: &[Spec], read: impl Fn(&str) -> Option<String>) -> Vec<(String, f64)> {
    let mut picks: HashMap<String, f64> = HashMap::new();
    let mut keep = |file: &str, rank: f64| {
        let had = picks.entry(file.to_owned()).or_insert(rank);
        *had = had.min(rank);
    };
    for file in changed {
        if file.starts_with(E2E_DIR) && file.ends_with(".spec.ts") {
            keep(file, CHANGED);
            continue;
        }
        let Some(source) = draws(file).then(|| read(file)).flatten() else { continue };
        let (folder, module) = place(file);
        // With its folder: `server/types.ts` is not `shared/types.ts`.
        let import = Regex::new(&format!(r#"from\s+["'][^"']*{}["']"#, regex::escape(&format!("{}/{module}", if folder.is_empty() { "." } else { folder }))));
        let import = import.ok().filter(|_| module.len() >= 5);
        let tokens: Vec<String> = [folder, module].iter().map(|t| t.to_lowercase()).filter(|t| t.len() >= 5).collect();
        let own: Vec<String> =
            test_ids_of(&source).into_iter().filter(|id| all.iter().filter(|s| s.text.contains(id.as_str())).count() <= FURNITURE_AT).collect();
        for spec in all {
            let name = spec.file.rsplit('/').next().unwrap_or_default().trim_end_matches(".spec.ts");
            if import.as_ref().is_some_and(|re| re.is_match(&spec.text)) {
                keep(&spec.file, IMPORTED);
            } else if tokens.iter().any(|t| name.strip_prefix(t.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))) {
                keep(&spec.file, AREA);
            } else if own.iter().any(|id| spec.text.contains(id.as_str())) {
                keep(&spec.file, TESTID);
            }
        }
    }
    let mut picks: Vec<(String, f64)> = picks.into_iter().collect();
    picks.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| by_locale(&a.0, &b.0)));
    picks
}

/// `localeCompare` over the characters of a spec path: `_` before the other
/// marks, letters whatever their case, the small one first on a tie.
fn by_locale(a: &str, b: &str) -> Ordering {
    let key = |s: &str| s.chars().map(|c| if c == '_' { ' ' } else { c.to_ascii_lowercase() }).collect::<String>();
    key(a).cmp(&key(b)).then_with(|| b.cmp(a))
}

/// `relatedSpecs` of `ci-card-evidence.ts`: the same choice over the specs of the
/// checkout `cwd`, each with its source. Empty when it cannot tell. Reads the disk.
pub fn related_specs(cwd: &Path, touched: &[String]) -> Vec<SpecPick> {
    let source = |file: &str| std::fs::read(cwd.join(file)).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    let Ok(listed) = std::fs::read_dir(cwd.join(E2E_DIR)) else { return Vec::new() };
    let names = listed.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".spec.ts"));
    let all: Option<Vec<Spec>> = names
        .map(|name| {
            let file = format!("{E2E_DIR}/{name}");
            Some(Spec { text: source(&file)?, file })
        })
        .collect();
    let Some(all) = all else { return Vec::new() };
    let text = |file: &str| all.iter().find(|s| s.file == file).map(|s| s.text.clone()).unwrap_or_default();
    select(touched, &all, source).into_iter().map(|(file, rank)| SpecPick { text: text(&file), file, rank }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(name: &str, text: &str) -> Spec {
        Spec { file: format!("{E2E_DIR}/{name}"), text: text.into() }
    }

    fn picked(changed: &[&str], all: &[Spec], source: &str) -> Vec<(String, f64)> {
        let changed: Vec<String> = changed.iter().map(|c| c.to_string()).collect();
        let found = select(&changed, all, |_| Some(source.to_owned()));
        found.into_iter().map(|(file, rank)| (file.trim_start_matches("tests/e2e/").to_owned(), rank)).collect()
    }

    fn suite() -> Vec<Spec> {
        vec![
            spec("sidebar-chevron-column.spec.ts", "page.locator('[role=\"tree\"]')"),
            spec("share-project.spec.ts", "getByTestId(\"project-share\")"),
            spec("add-menu.spec.ts", "import { X } from \"../../shared/terminal-session-types\";"),
            spec("model-labels.spec.ts", "import type { Task } from \"../../shared/types\";"),
        ]
    }

    #[test]
    fn a_spec_is_linked_by_its_change_its_import_its_area_or_a_testid() {
        let all = suite();
        assert_eq!(picked(&["tests/e2e/add-menu.spec.ts"], &all, ""), [("add-menu.spec.ts".into(), CHANGED)]);
        assert_eq!(picked(&["shared/types.ts"], &all, ""), [("model-labels.spec.ts".into(), IMPORTED)]);
        // A namesake in another folder, and what draws nothing.
        assert_eq!(picked(&["server/types.ts", "docs/whatever.md", "package.json", "shared/types.test.ts"], &all, ""), []);
        // The area comes before the testid.
        let drawn = "<b data-testid={`project-share-${id}`} />";
        assert_eq!(
            picked(&["client/src/components/Sidebar/TopicItem.tsx"], &all, drawn),
            [("sidebar-chevron-column.spec.ts".into(), AREA), ("share-project.spec.ts".into(), TESTID)]
        );
    }

    #[test]
    fn a_testid_of_many_specs_links_none() {
        let named = |n: usize| (0..n).map(|i| spec(&format!("s{i}.spec.ts"), "pane-add-menu")).collect::<Vec<_>>();
        let drawn = "testId: 'pane-add-menu'";
        assert_eq!(picked(&["client/src/ui/x.tsx"], &named(8), drawn).len(), 8);
        assert_eq!(picked(&["client/src/ui/x.tsx"], &named(9), drawn), []);
    }
}
