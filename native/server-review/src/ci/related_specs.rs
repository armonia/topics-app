//! `relatedSpecs` of `server/services/ci-card-evidence.ts`, with the pure part
//! of `selectSpecs` in `scripts/check-e2e-touched.ts` it relies on.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::{Component, Path};

use regex::Regex;

use crate::ports::ci::SpecPick;

const E2E_DIR: &str = "tests/e2e";

/// A testid named by more specs than this is furniture, not the subject of any.
const FURNITURE_AT: usize = 8;

// Signal strength, lowest first. The area comes before the testid on purpose.
const RANK_SPEC: u8 = 0;
const RANK_IMPORTED: u8 = 1;
const RANK_AREA: u8 = 2;
const RANK_TESTID: u8 = 3;

/// The e2e specs related to the touched files, strongest link first, each with
/// its source. Best effort: empty when the specs cannot be read.
pub fn related_specs(cwd: &Path, touched: &[String]) -> Vec<SpecPick> {
    let Some(all) = list_specs(cwd) else {
        return Vec::new();
    };
    // Unlike Bun, a path that leaves the checkout is never followed.
    let changed: Vec<&str> = touched.iter().map(String::as_str).filter(|f| stays_inside(f)).collect();
    let picks = select_specs(&changed, &all, |f| std::fs::read(cwd.join(f)).ok().map(lossy));
    picks
        .into_iter()
        .map(|(file, rank)| {
            let text = all.iter().find(|(f, _)| *f == file).map(|(_, t)| t.clone()).unwrap_or_default();
            SpecPick { file, text, rank: f64::from(rank) }
        })
        .collect()
}

fn lossy(bytes: Vec<u8>) -> String {
    String::from_utf8_lossy(&bytes).into_owned()
}

fn stays_inside(file: &str) -> bool {
    Path::new(file).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

/// `(path, source)` of every spec directly under `tests/e2e`; one unreadable entry fails the lot.
fn list_specs(cwd: &Path) -> Option<Vec<(String, String)>> {
    let mut all = Vec::new();
    for entry in std::fs::read_dir(cwd.join(E2E_DIR)).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".spec.ts") {
            all.push((format!("{E2E_DIR}/{name}"), lossy(std::fs::read(entry.path()).ok()?)));
        }
    }
    Some(all)
}

/// `selectSpecs` without `failed`, which this caller never passes.
fn select_specs(changed: &[&str], all: &[(String, String)], read: impl Fn(&str) -> Option<String>) -> Vec<(String, u8)> {
    let mut picks: BTreeMap<String, u8> = BTreeMap::new();
    let mut keep = |file: &str, rank: u8| {
        let had = picks.entry(file.to_string()).or_insert(rank);
        *had = rank.min(*had);
    };

    for &file in changed {
        if file.starts_with(E2E_DIR) && file.ends_with(".spec.ts") {
            keep(file, RANK_SPEC);
            continue;
        }
        // Only the code that draws a surface.
        if !["client/src/", "server/", "shared/", "relay/", "cli/"].iter().any(|p| file.starts_with(p)) {
            continue;
        }
        if !(file.ends_with(".ts") || file.ends_with(".tsx")) || file.ends_with(".test.ts") || file.ends_with(".test.tsx") {
            continue;
        }
        let Some(source) = read(file) else { continue };

        let (dir, module) = dir_and_module(file);
        // Bun puts the file names in the pattern unescaped; escaped here.
        // A UTF-16 length, as `moduleName.length` in Bun.
        let import = (module.encode_utf16().count() >= 5).then(|| Regex::new(&format!(r#"from\s+["'][^"']*{}["']"#, regex::escape(&format!("{dir}/{module}")))).ok()).flatten();
        let tokens = area_tokens(file);
        // The testids of this file that are not furniture, with the specs naming each.
        let own: Vec<Vec<&str>> = test_ids_of(&source)
            .iter()
            .map(|id| all.iter().filter(|(_, text)| text.contains(id.as_str())).map(|(f, _)| f.as_str()).collect::<Vec<_>>())
            .filter(|users| users.len() <= FURNITURE_AT)
            .collect();

        for (spec, text) in all {
            if import.as_ref().is_some_and(|re| re.is_match(text)) {
                keep(spec, RANK_IMPORTED);
                continue;
            }
            // A spec can measure a surface without naming any testid of it.
            let base = spec.rsplit('/').next().unwrap_or(spec);
            let name = base.strip_suffix(".spec.ts").unwrap_or(base);
            if tokens.iter().any(|t| name.strip_prefix(t.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))) {
                keep(spec, RANK_AREA);
                continue;
            }
            if own.iter().any(|users| users.contains(&spec.as_str())) {
                keep(spec, RANK_TESTID);
            }
        }
    }

    let mut out: Vec<(String, u8)> = picks.into_iter().collect();
    out.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| locale_compare(&a.0, &b.0)));
    out
}

/// `localeCompare` for ASCII paths: case only breaks ties (lowercase first),
/// and `_` sorts before `-` and `.`.
fn locale_compare(a: &str, b: &str) -> Ordering {
    let key = |s: &str| s.bytes().map(|c| if c == b'_' { b',' } else { c.to_ascii_lowercase() }).collect::<Vec<u8>>();
    key(a).cmp(&key(b)).then_with(|| b.cmp(a))
}

/// The parent folder name and the file name without its extension.
fn dir_and_module(file: &str) -> (&str, &str) {
    let mut parts = file.rsplit('/');
    let base = parts.next().unwrap_or_default();
    let dir = parts.next().unwrap_or_default();
    let module = match base.rfind('.') {
        Some(dot) if dot > 0 => &base[..dot],
        _ => base,
    };
    (dir, module)
}

/// `areaTokens`: folder and module name, lowercased, when long enough to mean a surface.
fn area_tokens(file: &str) -> Vec<String> {
    let (dir, module) = dir_and_module(file);
    [dir, module].iter().map(|t| t.to_lowercase()).filter(|t| t.encode_utf16().count() >= 5).collect()
}

/// `testIdsOf`: only the three places that declare a testid are read.
fn test_ids_of(source: &str) -> Vec<String> {
    // `(?-u:\b)` is the ASCII word boundary of JavaScript.
    let patterns = [r#"data-testid\s*=\s*[{]?\s*["'`]([a-z0-9][a-z0-9-]*)"#, r#"(?-u:\b)testId:\s*["'`]([a-z0-9][a-z0-9-]*)"#, r#"(?-u:\b)getByTestId\(\s*["'`]([a-z0-9][a-z0-9-]*)"#];
    let mut ids: Vec<String> = Vec::new();
    for re in patterns.iter().filter_map(|p| Regex::new(p).ok()) {
        for found in re.captures_iter(source) {
            let id = found[1].trim_end_matches('-');
            if id.len() >= 8 && id.contains('-') && !ids.iter().any(|had| had == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway checkout, removed on drop.
    struct Checkout(std::path::PathBuf);

    impl Checkout {
        fn new(files: &[(&str, &str)]) -> Self {
            let root = std::env::temp_dir().join(format!("related-specs-{}", uuid::Uuid::new_v4()));
            for (file, text) in files {
                let path = root.join(file);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, text).unwrap();
            }
            Self(root)
        }

        fn picks(&self, touched: &[&str]) -> Vec<(String, f64)> {
            let touched: Vec<String> = touched.iter().map(|f| f.to_string()).collect();
            related_specs(&self.0, &touched).into_iter().map(|p| (p.file, p.rank)).collect()
        }
    }

    impl Drop for Checkout {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_touched_spec_comes_with_its_source() {
        let repo = Checkout::new(&[("tests/e2e/add-menu.spec.ts", "// body")]);
        let picks = related_specs(&repo.0, &["tests/e2e/add-menu.spec.ts".to_string()]);
        assert_eq!(picks, vec![SpecPick { file: "tests/e2e/add-menu.spec.ts".into(), text: "// body".into(), rank: 0.0 }]);
    }

    #[test]
    fn an_import_must_name_the_folder_too() {
        let repo = Checkout::new(&[("tests/e2e/model-labels.spec.ts", r#"import type { Task } from "../../shared/types";"#), ("shared/types.ts", ""), ("server/types.ts", "")]);
        assert!(repo.picks(&["server/types.ts"]).is_empty());
        assert_eq!(repo.picks(&["shared/types.ts"]), vec![("tests/e2e/model-labels.spec.ts".to_string(), 1.0)]);
    }

    #[test]
    fn the_area_beats_a_testid_mention() {
        let repo = Checkout::new(&[
            ("tests/e2e/sidebar-chevron-column.spec.ts", "page.locator('[role=tree]')"),
            ("tests/e2e/add-menu.spec.ts", r#"getByTestId("topic-row-item")"#),
            ("client/src/components/Sidebar/TopicItem.tsx", r#"<div data-testid="topic-row-item" />"#),
        ]);
        assert_eq!(repo.picks(&["client/src/components/Sidebar/TopicItem.tsx"]), vec![("tests/e2e/sidebar-chevron-column.spec.ts".to_string(), 2.0), ("tests/e2e/add-menu.spec.ts".to_string(), 3.0)],);
    }

    #[test]
    fn a_testid_stops_linking_once_it_is_furniture() {
        for (count, linked) in [(FURNITURE_AT, FURNITURE_AT), (FURNITURE_AT + 1, 0)] {
            let repo = Checkout::new(&[("client/src/ui/Xy.tsx", r#"const row = { testId: `pane-add-menu-${kind}` };"#)]);
            std::fs::create_dir_all(repo.0.join(E2E_DIR)).unwrap();
            for i in 0..count {
                std::fs::write(repo.0.join(format!("{E2E_DIR}/s{i}.spec.ts")), "pane-add-menu").unwrap();
            }
            assert_eq!(repo.picks(&["client/src/ui/Xy.tsx"]).len(), linked);
        }
    }

    #[test]
    fn paths_leaving_the_checkout_are_skipped() {
        let repo = Checkout::new(&[("tests/e2e/topic-item.spec.ts", "")]);
        assert!(repo.picks(&["client/src/../Topic/item.ts", "tests/e2e/../x.spec.ts", "/tests/e2e/x.spec.ts"]).is_empty());
    }

    #[test]
    fn testids_and_order_follow_javascript() {
        assert_eq!(test_ids_of(r#"<a data-testid={"identity-row-me"} /> <i data-testid="ab" />"#), vec!["identity-row-me"]);
        assert_eq!(locale_compare("a_b", "a-b"), Ordering::Less);
        assert_eq!(locale_compare("abc", "Abd"), Ordering::Less);
        assert_eq!(locale_compare("ab", "Ab"), Ordering::Less);
    }
}
