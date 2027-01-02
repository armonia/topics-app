//! The board writes the trailer when the branch itself says which one
//! (KANBAN-WORK-REF-01, spec-flow D24): a planted branch that
//! touches exactly ONE requirement or change gets an empty commit declaring it.
//! "Touches" = the text of a `### Requirement:` section, or a file of an
//! `openspec/changes/<name>/` folder. A test's `@covers` tag is only listed.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use super::js;
use super::work_ref_gate::{default_base, work_ref_refusal_for_branch};
use crate::ports::WorkRefRunner;

const MAX_HINTS: usize = 10;
const ID: &str = r"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]+[a-z]?";

fn fixed(pattern: &str) -> Regex {
    #[allow(clippy::expect_used)]
    Regex::new(pattern).expect("a fixed pattern")
}

static REQUIREMENT: LazyLock<Regex> = LazyLock::new(|| fixed(&format!(r"^###[ \t]+Requirement:[ \t]*({ID})")));
static HEADING: LazyLock<Regex> = LazyLock::new(|| fixed(r"^#{1,3}[ \t]"));
static ANY_ID: LazyLock<Regex> = LazyLock::new(|| fixed(&format!(r"(?-u:\b){ID}(?-u:\b)")));
static COVERS: LazyLock<Regex> = LazyLock::new(|| fixed(r"@covers[ \t]+([^\n*]+)"));
static TEST_FILE: LazyLock<Regex> = LazyLock::new(|| fixed(r"\.(test|spec)\.[cm]?[jt]sx?$"));
static CHANGE: LazyLock<Regex> = LazyLock::new(|| fixed(r"^openspec/changes/([^/]+)/"));

/// What the D24 door says of a planted branch that has something to say.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkRefVerdict {
    /// The message for the agent, with what the branch touches.
    Refused(String),
    /// The board declared the trailer: the delivery goes on from this commit.
    Declared { tip: String },
}

/// Every requirement section of the text, blank lines dropped so a neighbour appended below changes nothing.
fn add_sections(into: &mut BTreeMap<String, String>, text: &str) {
    let mut id: Option<String> = None;
    for line in text.split('\n') {
        match REQUIREMENT.captures(line) {
            Some(head) => id = Some(head[1].to_owned()),
            None if HEADING.is_match(line) => id = None,
            None => {}
        }
        let line = js::trim(line);
        if let Some(id) = id.as_ref().filter(|_| !line.is_empty()) {
            let section = into.entry(id.clone()).or_default();
            section.push_str(line);
            section.push('\n');
        }
    }
}

/// The trailers the branch speaks for, and the `@covers` tags of its tests.
fn touched(runner: &dyn WorkRefRunner, repo: &Path, branch: &str) -> (Vec<String>, Vec<String>) {
    // A stale base would count its own changes as the branch's: fetch first, compare against what is here if it fails.
    runner.git_write(repo, &["fetch", "--quiet", "origin", &topics_server_core::work_branch::of(repo)]);
    let none = (Vec::new(), Vec::new());
    let Some(base) = default_base(runner, repo) else { return none };
    let fork = runner.git(repo, &["merge-base", &base, branch]);
    let diff = runner.git(repo, &["diff", "--name-only", "--no-renames", &format!("{base}...{branch}")]);
    if fork.code != 0 || diff.code != 0 {
        return none;
    }
    let read = |reference: &str, path: &str| runner.git(repo, &["show", &format!("{reference}:{path}")]).stdout;
    // Read across all the files at once: a requirement moved to its own file is not a changed one.
    let (mut before, mut after) = (BTreeMap::new(), BTreeMap::new());
    let (mut changes, mut hints) = (BTreeSet::new(), BTreeSet::new());
    for path in diff.stdout.split('\n').filter(|p| !p.is_empty()) {
        if path.starts_with("openspec/specs/") && path.ends_with(".md") {
            add_sections(&mut before, &read(js::trim(&fork.stdout), path));
            add_sections(&mut after, &read(branch, path));
        }
        // `_` folders are written by the board itself (the visual proof), and an archived change is not this work.
        if let Some(change) = CHANGE.captures(path).map(|c| c[1].to_owned()) {
            if change != "archive" && !change.starts_with('_') {
                changes.insert(change);
            }
        }
        if TEST_FILE.is_match(path) {
            for tag in COVERS.captures_iter(&read(branch, path)) {
                hints.extend(ANY_ID.find_iter(&tag[1]).map(|m| m.as_str().to_owned()));
            }
        }
    }
    let mut candidates: Vec<String> = after.iter().filter(|(id, text)| before.get(*id) != Some(*text)).map(|(id, _)| format!("Req: {id}")).collect();
    for name in &changes {
        if runner.git(repo, &["cat-file", "-e", &format!("{branch}:openspec/changes/{name}")]).code == 0 {
            candidates.push(format!("Change: {name}"));
        }
    }
    (candidates, hints.into_iter().take(MAX_HINTS).collect())
}

/// An empty commit with the trailer on top of the branch, kept only when the check turns green on it.
fn declare(runner: &dyn WorkRefRunner, repo: &Path, branch: &str, trailer: &str) -> std::io::Result<Option<String>> {
    let reference = format!("refs/heads/{branch}");
    let tip = runner.git(repo, &["rev-parse", "--verify", "--quiet", &format!("{reference}^{{commit}}")]).stdout;
    let tip = js::trim(&tip);
    if tip.is_empty() {
        return Ok(None);
    }
    let tree = format!("{tip}^{{tree}}");
    let made = runner.git_committing(repo, &["commit-tree", &tree, "-p", tip, "-m", "chore: declare the requirement this branch changes", "-m", trailer]);
    let commit = js::trim(&made.stdout).to_owned();
    if made.code != 0 || commit.is_empty() || work_ref_refusal_for_branch(runner, repo, &commit)?.is_some() {
        return Ok(None);
    }
    // `tip` as the expected old value: a branch moved meanwhile is left as it is.
    let moved = runner.git_write(repo, &["update-ref", &reference, &commit, tip]);
    Ok((moved.code == 0).then_some(commit))
}

/// The D24 door of a planted branch: `None` = nothing to say.
pub fn work_ref_or_declare(runner: &dyn WorkRefRunner, repo: &Path, branch: &str) -> std::io::Result<Option<WorkRefVerdict>> {
    let Some(refusal) = work_ref_refusal_for_branch(runner, repo, branch)? else { return Ok(None) };
    let (candidates, hints) = touched(runner, repo, branch);
    if let [only] = candidates.as_slice() {
        if let Some(tip) = declare(runner, repo, branch, only)? {
            println!("[work-ref-gate] {branch}: declared `{only}` on {}, the only one the branch touches", js::head_units(&tip, 8));
            return Ok(Some(WorkRefVerdict::Declared { tip }));
        }
    }
    let found = if !candidates.is_empty() {
        format!("\nYour branch touches: {}. The board declares it by itself only when there is exactly one and nothing else is wrong: name the ones this work is about.", candidates.join(", "))
    } else if !hints.is_empty() {
        format!("\nYour branch changes no requirement and no change folder. The tests you touched say @covers {}: name the one this work is about, if one is.", hints.join(", "))
    } else {
        String::new()
    };
    Ok(Some(WorkRefVerdict::Refused(format!("{refusal}{found}"))))
}
